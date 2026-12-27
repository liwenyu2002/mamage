"""Offline ranking and montage tests with synthetic inputs."""
import base64
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import activity_photo_match as photos


class SceneCandidatesTest(unittest.TestCase):
    def compare(self, contents, **options):
        gallery = [dict(id=i, section=1, data=data) for i, data in enumerate(contents)]
        batch = dict(gallery=gallery, queries=[dict(section=1, data="query")], **options)
        # One vote per entry. Duplicates tie, so the existing reverse sort
        # places the larger gallery index first.
        votes = [[8 * i] * 3 for i in range(len(gallery))]
        search = SimpleNamespace(knnSearch=lambda *a, **kw: (votes, [[1, 1, 1]] * len(votes)))
        sample = (SimpleNamespace(shape=()), None, photos.np.zeros((8, 1)))
        scores = [(.95, True) if data == "same" else (.92, False) for data in contents]
        with patch.object(photos, "decode", return_value=sample), \
             patch.object(photos, "shared_corner_edges", return_value={}), \
             patch.object(photos.cv, "flann_Index", return_value=search), \
             patch.object(photos, "verify", side_effect=scores) as verify:
            ranking, = photos.compare(batch)
            self.assertEqual(verify.call_count, min(8, len(gallery)))
        return ranking

    def test_duplicate_leaders_keep_exact_margin_and_expose_distinct_scene(self):
        contents = ["same", "same", "other"]
        exact = self.compare(contents)
        self.assertEqual(exact, [(.95, True, 1), (.95, True, 0)])
        scene = self.compare(contents, sceneCandidates=True)
        self.assertEqual(scene, exact + [(.92, False, 2)])
        first = scene[0][2]
        second = next(i for _, _, i in scene if contents[i] != contents[first])
        self.assertEqual((first, second), (1, 2))

    def test_only_one_extra_if_needed_within_original_verification_budget(self):
        for contents, expected in [
            (["same", "other", "other"], [0, 2]),
            (["same"] * 3 + ["other", "other"], [2, 1, 4]),
            (["same"] * 8 + ["other"], [7, 6]),
        ]:
            with self.subTest(contents=contents):
                scene = self.compare(contents, sceneCandidates=True)
                self.assertEqual([i for _, _, i in scene], expected)


def texture(height=251, width=512):
    return np.random.default_rng(42).integers(32, 224, (height, width), dtype=np.uint8)


def triptych():
    gray = texture()
    gray[:4, :] = gray[:, :3] = gray[:, -1:] = 255
    gray[:, 168:174] = gray[:, 340:346] = 250
    gray[4:, [3, 167, 174, 339, 346, 510]] = 230
    return gray


def encode(gray):
    return base64.b64encode(photos.cv.imencode(".png", gray)[1]).decode()


class PanelTest(unittest.TestCase):
    def test_interpolated_borders_and_order_on_both_axes(self):
        gray = triptych()
        gray[1:3, 10:34] = 196  # compression noise in the outer margin
        for image in (gray, gray.T):
            parts = photos.split_panels(image)
            self.assertEqual(len(parts), 3)
            for part, x in zip(parts, [slice(4, 167), slice(175, 339), slice(347, 510)]):
                expected = gray[4:250, x]
                np.testing.assert_array_equal(part, expected if image is gray else expected.T)

    def test_dark_pair_and_rejected_layouts(self):
        pair = texture()
        pair[:, 253:259] = 6
        self.assertEqual(len(photos.split_panels(pair.T)), 2)
        broken, flat, faint, mixed, cross = (pair.copy() for _ in range(5))
        broken[100, 253:259] = 120
        flat[:, :253] = 110
        faint[:, 253:259] = 42
        mixed[:, 256:259] = 255
        cross[121:127, :] = 6
        four = texture()
        four[:, 125:130] = four[:, 253:258] = four[:, 381:386] = 255
        inset = texture()
        inset[25:225, 125:375] = 255
        inset[30:220, 130:370] = texture(190, 240)
        for image in (texture(), inset, broken, flat, faint, mixed, cross, four,
                      pair[:80], pair[::3, ::3], np.zeros_like(pair)):
            self.assertEqual(photos.split_panels(image), [])

    def test_real_index_preserves_main_scores_section_and_both_leaders(self):
        gray = triptych()
        left, middle, right = [gray[4:250, x] for x in
                               (slice(4, 167), slice(175, 339), slice(347, 510))]
        single = texture(220, 310)
        gallery = [dict(id=i+10, section=int(i != 0), data=encode(p))
                   for i, p in enumerate([right, single, left, left, middle])]
        batch = dict(gallery=gallery, queries=[dict(section=1, data=encode(p)) for p in (single, gray)],
                     sceneCandidates=True)
        with patch.object(photos, "split_panels") as split:
            baseline = photos.compare(batch)
            self.assertTrue(baseline[0][0][1])
            self.assertEqual(photos.compare(dict(batch, panelCandidates=1)), baseline)
            split.assert_not_called()
        result = photos.compare(dict(batch, panelCandidates=True))
        self.assertEqual(result["matches"], baseline)
        self.assertEqual(result["panels"][0], [])
        left_hits, middle_hits, right_hits = result["panels"][1]
        self.assertEqual({i for _, reliable, i in left_hits if reliable}, {12, 13})
        self.assertEqual(middle_hits[0][1:], (True, 14))
        self.assertEqual(right_hits, [])

    def test_budget_follows_queries_even_for_missing_section_misses_and_errors(self):
        pair = texture()
        pair[:, 253:259] = 5
        two, three = encode(pair), encode(triptych())
        queries = [dict(section=s, data=d) for s, d in
                   [(2, two), (1, two), (2, three), (1, two), (1, two)]]
        for sections in ((1,), (2,), (1, 2)):
            gallery = [dict(section=s, id=8, data=two) for s in sections]
            crops = []

            def rank(index, sample, *args):
                if args:
                    return [(.91, False, 0)]
                crops.append(sample[0].shape)
                if len(crops) == 1:
                    raise RuntimeError("synthetic crop failure")
                return [] if len(crops) % 2 else [(.88, False, 0)]

            with patch.object(photos.LocalIndex, "rank", rank):
                result = photos.compare(dict(gallery=gallery, queries=queries, panelCandidates=True))
            self.assertEqual(list(map(len, result["panels"])), [2, 2, 0, 2, 0])
            self.assertEqual(result["matches"], [[(.91, False, 8)] if q["section"] in sections
                                                 else [] for q in queries])
            self.assertEqual(len(crops), sum(2 for i in [0, 1, 3] if queries[i]["section"] in sections))
            self.assertEqual(result["panels"][0 if 2 in sections else 1], [[], [(.88, False, 8)]])


if __name__ == "__main__":
    unittest.main()
