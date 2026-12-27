import { buildOffsets, transcriptCaptions, videoCaptionSegments } from '../../../server/lib/editor_shared/videoTimeline.mjs';
import { readVideoPublicationRecovery, readVideoPublicationState } from './videoPublicationDraft.mjs';
import { collectVideoPublicationEvidence, videoPublicationPlatforms } from './videoPublication.mjs';
import { revisedQuoteTexts } from './videoPublicationEdits.mjs';
import { subtitleReviewWarning } from './videoPublicationHandoff.mjs';

// A checkpoint ties a server revision to one specific local edit. The cut alone
// cannot distinguish two drafts written for the same footage.
export function publicationCheckpoint(storageKey, platform, next) {
  const key = `${storageKey}:cloud:${platform}`;
  try {
    const previous = JSON.parse(localStorage.getItem(key));
    if (next && (previous?.revision ?? 0) <= next.revision) localStorage.setItem(key, JSON.stringify(next));
    return previous;
  } catch { return null; }
}

const closingWrites = new Map();

export function pendingPublicationWrites(storageKey) {
  return closingWrites.get(storageKey);
}

export function trackPublicationClose(storageKey) {
  let resolve;
  const done = new Promise(finish => { resolve = finish; });
  closingWrites.set(storageKey, done);
  return () => {
    if (closingWrites.get(storageKey) === done) closingWrites.delete(storageKey);
    resolve();
  };
}

export function validPublicationRevisions(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([platform, version]) => Object.hasOwn(videoPublicationPlatforms, platform)
      && Number.isSafeInteger(version) && version > 0);
}

export function publicationEvidenceForProject(project) {
  const offsets = buildOffsets(project.clips);
  const spokenCaptions = transcriptCaptions(offsets);
  const previewCaptions = videoCaptionSegments(project.captions || [], spokenCaptions, offsets.at(-1)?.end || 0);
  return collectVideoPublicationEvidence({ offsets, sources: project.sources || [], spokenCaptions, previewCaptions });
}

export function renderPublicationPlan(storageKey, fingerprint, project) {
  const state = readVideoPublicationState(storageKey);
  const recovery = readVideoPublicationRecovery(storageKey, null);
  const revisions = {};
  const skipped = [];
  if (!state.ok || !recovery) return { revisions, skipped: ['无法读取本机文案'] };
  // Older drafts could acknowledge the cut without rechecking the adopted words.
  // Build the preview once, only for otherwise eligible current drafts.
  let evidence;
  function reviewReason(references) {
    if (!Array.isArray(references)) return '';
    const adopted = references.filter(item => item?.kind === 'quote' || item?.kind === 'caption');
    if (!adopted.length) return '';
    if (!Array.isArray(project?.clips)) return '原话和字幕待复核';
    evidence ??= publicationEvidenceForProject(project);
    const warning = subtitleReviewWarning(adopted, revisedQuoteTexts(adopted, evidence));
    return warning && '待复核（' + warning + '）';
  }

  for (const [platform, name] of Object.entries(videoPublicationPlatforms)) {
    const heads = state.heads[platform];
    const checkpoint = publicationCheckpoint(storageKey, platform);
    if (recovery[platform]) skipped.push(name + '有未保存的修改');
    else if (heads.length > 1) skipped.push(name + '有多个版本');
    else if (!heads.length) {
      if (checkpoint) skipped.push(name + '需重新打开文案确认');
    } else {
      const [head] = heads;
      if (!fingerprint || head.draft?.reviewedCut?.fingerprint !== fingerprint) skipped.push(name + '待核对');
      else if (checkpoint?.head !== head.id || !Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 1) {
        skipped.push(name + '尚未同步');
      } else {
        const reason = reviewReason(head.draft.references);
        if (reason) skipped.push(name + reason);
        else revisions[platform] = checkpoint.revision;
      }
    }
  }
  return { revisions, skipped };
}
