"""Compare one bounded batch of local thumbnails. No network, files, or model downloads."""
import base64
from collections import Counter
import json
import sys

import cv2 as cv
import numpy as np

cv.setNumThreads(1)
cv.setRNGSeed(8362)
detector = cv.SIFT_create(nfeatures=450, contrastThreshold=0.025)
matcher = cv.BFMatcher(cv.NORM_L2)


def features(gray):
    keypoints, descriptors = detector.detectAndCompute(gray, None)
    if descriptors is None:
        descriptors = np.empty((0, 128), np.float32)
    points = np.float32([p.pt for p in keypoints]).reshape(-1, 2)
    desc = np.sqrt(descriptors / np.maximum(descriptors.sum(axis=1, keepdims=True), 1e-6))
    return gray, points, desc


def shared_corner_edges(samples):
    """Find a small, fixed graphic repeated across many same-source images."""
    by_shape = {}
    for image, _, _ in samples:
        by_shape.setdefault(image.shape, []).append(image)
    masks = {}
    for (h, w), images in by_shape.items():
        if len(images) < 8:
            continue
        votes = np.zeros((h, w), np.uint16)
        for image in images:
            votes += cv.Canny(image, 70, 140) > 0
        y, x = np.ogrid[:h, :w]
        corners = (np.minimum(y, h-1-y) < .15*h) & (np.minimum(x, w-1-x) < .4*w)
        fixed = (votes >= .55 * len(images)) & corners
        if fixed.sum() < max(48, .001 * h*w):
            continue
        radius = max(2, round(.025 * min(w, h)))
        mask = cv.dilate(fixed.astype(np.uint8), np.ones((2*radius+1, 2*radius+1), np.uint8))
        if mask.mean() < .06:
            masks[h, w] = mask
    return masks


def verify(query, gallery, overlays, article_overlay=None):
    # Reject an accidental match on a single logo, podium, or background.
    im, pts, desc = query
    target, ref, train = gallery
    if min(len(desc), len(train)) < 8:
        return None
    pairs = [a for a, b in matcher.knnMatch(desc, train, k=2) if a.distance < 0.79 * b.distance]
    unique = {p.trainIdx: p for p in sorted(pairs, key=lambda x: -x.distance)}
    if len(unique) < 8:
        return None
    a = np.float32([pts[p.queryIdx] for p in unique.values()])
    b = np.float32([ref[p.trainIdx] for p in unique.values()])
    matrix, mask = cv.estimateAffinePartial2D(a, b, method=cv.RANSAC, ransacReprojThreshold=2.6, maxIters=700)
    if matrix is None or mask.sum() < 8:
        return None
    keep = a[mask.ravel().astype(bool)]
    h, w = im.shape
    hull = cv.contourArea(cv.convexHull(keep)) / (h*w)
    if hull < .045:
        return None
    flags = cv.INTER_LINEAR | cv.WARP_INVERSE_MAP
    aligned = cv.warpAffine(target, matrix, (w, h), flags=flags)
    valid = cv.warpAffine(np.ones(target.shape, np.uint8), matrix, (w, h), flags=flags)
    if valid.mean() < .74:
        return None
    valid = cv.erode(valid, np.ones((9, 9), np.uint8)).astype(bool)
    if valid.sum() < 512:
        return None
    def corr(a, b):
        x, y = a[valid].astype(np.float32), b[valid].astype(np.float32)
        x -= x.mean()
        y -= y.mean()
        return float((x*y).sum() / max(1., np.sqrt((x*x).sum() * (y*y).sum())))
    def edges(image):
        return cv.subtract(cv.GaussianBlur(image, (3, 3), .7), cv.GaussianBlur(image, (13, 13), 2.5), dtype=cv.CV_32F)
    intensity, detail = corr(im, aligned), corr(edges(im), edges(aligned))
    if intensity < .68 or detail < .40:
        return None
    support = len(keep)/len(a)
    # A stage or presentation screen can match across a burst. Check for
    # localized differences as well as geometric and global similarity.
    delta = cv.absdiff(cv.GaussianBlur(im,(5,5),1.2), cv.GaussianBlur(aligned,(5,5),1.2))
    delta[~valid] = 0
    local = cv.blur(delta, (16, 16))
    local_error = float(np.percentile(local[valid], 99.5))
    # Only reconsider a local discrepancy after strong, widely spread geometric
    # agreement. Keep the original global checks, runner-up margin and scores.
    if local_error >= 7 and len(keep) >= 60 and hull > .25 and support > .85:
        # A publisher may stamp the article copies instead of the album.
        # Test each side independently. Never stack masks to hide more error.
        stamp = overlays.get(target.shape)
        projected = cv.warpAffine(stamp, matrix, (w, h), flags=flags) if stamp is not None else None
        for overlay in (projected, article_overlay):
            if overlay is None:
                continue
            rest = valid & (overlay == 0)
            if rest.sum() >= .92 * valid.sum():
                local_error = min(local_error, float(np.percentile(local[rest], 99.5)))
                if local_error < 7:
                    break
    score = .36 * intensity + .44 * detail + .10 * min(len(keep)/60., 1.) + .10 * min(hull/.35, 1.)
    reliable = (intensity > .967 and detail > .86 and len(keep) >= 20 and hull > .13
                and support > .5 and local_error < 7 and valid.mean() > .91)
    return score, bool(reliable)


class LocalIndex:
    def __init__(self, samples):
        self.samples = samples
        self.overlays = shared_corner_edges(samples)
        self.owner = np.repeat(np.arange(len(samples)), [len(g[2]) for g in self.samples])
        self.search = cv.flann_Index(np.vstack([s[2] for s in self.samples]), dict(algorithm=1, trees=4))

    def rank(self, sample, article_overlay=None, scene_data=None):
        if len(sample[2]) < 8:
            return []
        indices, distances = self.search.knnSearch(sample[2], 3, params=dict(checks=40))
        weights = Counter()
        for ids, distances_sq in zip(indices, distances):
            weight = 3 if distances_sq[0] < .64 * distances_sq[-1] else 1
            weights[int(self.owner[ids[0]])] += weight
            weights[int(self.owner[ids[1]])] += .25
        pool = []
        for i, _ in weights.most_common(8):
            result = verify(sample, self.samples[i], self.overlays, article_overlay)
            if result:
                pool.append((*result, int(i)))
        pool.sort(reverse=True)
        # Preserve both leaders for the exact-match margin. Scene hints only
        # need the first distinct thumbnail from the already verified pool.
        leaders = pool[:2]
        if scene_data is not None and len(pool) > 2:
            first = scene_data[pool[0][2]]
            if scene_data[pool[1][2]] == first:
                for candidate in pool[2:]:
                    if scene_data[candidate[2]] != first:
                        leaders.append(candidate)
                        break
        return leaders


def decode_gray(data):
    return cv.imdecode(np.frombuffer(base64.b64decode(data), np.uint8), cv.IMREAD_GRAYSCALE)


def decode(data):
    return features(decode_gray(data))


def split_panels(gray):
    """Only accept one axis of uninterrupted light or dark gutters."""
    if gray is None or min(gray.shape) < 98 or max(gray.shape) > 3 * min(gray.shape):
        return []
    axes = []
    for axis, size in enumerate(gray.shape[::-1]):
        lo, hi = gray.min(axis=axis), gray.max(axis=axis)
        blank = (lo >= 240) | (hi <= 15)
        spans = np.flatnonzero(np.diff(~blank, prepend=False, append=False)).reshape(-1, 2)
        # A re-encoded outer border can have a few non-white pixels. Ignore
        # slivers only within the outer trim, never across an internal gutter.
        spans = spans[(spans[:, 1] > .06 * size) & (spans[:, 0] < .94 * size)]
        if not 1 <= len(spans) <= 3 or spans[0, 0] > .06*size or spans[-1, 1] < .94*size:
            return []
        for start, end in zip(spans[:-1, 1], spans[1:, 0]):
            if not 3 <= end-start <= .06*size or hi[start:end].max() - lo[start:end].min() > 15:
                return []
        # Drop the interpolated pixel beside each seam and along the outer frame.
        pad = int(len(spans) > 1)
        axes.append([slice(max(1, a+pad), min(size-1, b-pad)) for a, b in spans])
    xs, ys = axes
    if len(xs) * len(ys) not in (2, 3):
        return []
    parts = [gray[y, x] for y in ys for x in xs]
    for part in parts:
        if (min(part.shape) < 96 or max(part.shape) > 2.5 * min(part.shape)
                or cv.meanStdDev(part)[1][0, 0] < 14
                or cv.countNonZero(cv.inRange(part, 16, 239)) < .3 * part.size):
            return []
    return parts


def rank_panels(queries, gallery, sources):
    panels = [[] for _ in queries]
    remaining = 6
    for n, query in enumerate(queries):
        if remaining < 2:
            break
        try:
            # Even an absent section consumes the same slots in each gallery round.
            if n in sources:
                gray, index, eligible = sources[n]
            else:
                gray, index, eligible = decode_gray(query["data"]), None, []
            parts = split_panels(gray)
        except Exception:
            continue
        if not parts or len(parts) > remaining:
            continue
        remaining -= len(parts)
        panels[n] = [[] for _ in parts]
        if index is None:
            continue
        for j, part in enumerate(parts):
            try:
                panels[n][j] = [(score, reliable, gallery[eligible[i]]["id"])
                                for score, reliable, i in index.rank(features(part))]
            except Exception:
                # Leave just this slot empty without changing the budget.
                continue
    return panels


def compare(batch):
    # Never compete across unrelated timeline sections. Extract a gallery image only once.
    gallery = batch["gallery"]
    samples = [decode(item["data"]) for item in gallery]
    queries = batch["queries"]
    results = [[] for _ in queries]
    sources = {} if batch.get("panelCandidates") is True else None
    for section in dict.fromkeys(q["section"] for q in queries):
        eligible = [i for i, p in enumerate(gallery) if section is None or p["section"] == section]
        if sum(len(samples[i][2]) for i in eligible) < 4:
            continue
        index = LocalIndex([samples[i] for i in eligible])
        scene_data = [gallery[i]["data"] for i in eligible] if batch.get("sceneCandidates") is True else None
        # Votes must come from distinct pictures in the same article. The
        # reverse album lookup supplies one article without a group number.
        groups = {}
        for n, q in enumerate(queries):
            if q["section"] == section:
                groups.setdefault(q.get("group"), {}).setdefault(q["data"], []).append(n)
        for group in groups.values():
            images = [decode(data) for data in group]
            overlays = shared_corner_edges(images)
            for image, positions in zip(images, group.values()):
                ranked = index.rank(image, overlays.get(image[0].shape), scene_data)
                for n in positions:
                    results[n] = [(score, reliable, gallery[eligible[i]]["id"])
                                  for score, reliable, i in ranked]
                    if sources is not None:
                        sources[n] = (image[0], index, eligible)
    if sources is None:
        return results
    return {"matches": results, "panels": rank_panels(queries, gallery, sources)}


if __name__ == "__main__":
    json.dump(compare(json.load(sys.stdin)), sys.stdout)
