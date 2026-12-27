const { withTransaction } = require('./db_transaction');
const dao = require('./queries/video_publications');

const MAX_DRAFT_BYTES = 256 * 1024;
const MAX_DRAFT_DEPTH = 16;
const MAX_REVISION = 0xffffffff;
const platforms = new Set(['wechat', 'douyin', 'xiaohongshu']);
const publicationFingerprint = value => typeof value === 'string' && /^[a-f0-9]{1,16}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value > 0;
const text = value => typeof value === 'string';

function publicationId(value) {
  if (integer(value) || typeof value === 'bigint') value = String(value);
  return text(value) && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n ? value : null;
}

function invalid(error = 'INVALID_VIDEO_PUBLICATION', status = 400) {
  return Object.assign(new Error(error), { code: error, status });
}

function fields(source, names, matches) {
  return Object.fromEntries(names.filter(name => matches(source[name])).map(name => [name, source[name]]));
}

const credentialKey = String.raw`(?:s|sig|sign|signature|(?:[\w-]{1,40}[_-])?token|auth(?:orization)?|auth[_-]key|credential(?:s)?|client[_-]?secret|secret|password|passwd|session(?:[_-]id)?|api[_-]?key|policy|key-pair-id|cookie|set-cookie)`;
const privateParam = new RegExp(`^(?:${credentialKey}$|x-amz-|x-oss-|x-goog-|q-sign-|q-ak$|q-key-time$|q-header-list$|q-url-param-list$)`, 'i');
const remoteAddress = /\b(?:[a-z][a-z\d+.-]*:\/\/|blob:|data:)\S+/gi;
const credentialHeader = /\b(?:authorization|cookie|set-cookie)\s*:\s*[^\r\n]+/gi;
const credentialAssignment = new RegExp(String.raw`\b${credentialKey}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s&#,;]+)`, 'gi');
const authValue = /\b(?:Bearer|Basic)\s+[\w.+/=-]+/g;

function publicSourceUrl(value) {
  if (value === '') return true;
  if (!text(value) || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
    const params = [...url.searchParams, ...new URLSearchParams(url.hash.slice(1))];
    return !params.some(([key, content]) => privateParam.test(key) ||
      /(?:^|[?&#])[^=&#]+=[^&#]*/.test(content) && content.split(/[?&#]/).some(part => privateParam.test(part.split('=')[0])));
  } catch {
    return false;
  }
}

function evidenceText(source, names) {
  return Object.fromEntries(Object.entries(fields(source, names, text)).map(([name, value]) => [name, value
    .replace(remoteAddress, address => publicSourceUrl(address) ? address : '[链接已移除]')
    .replace(credentialHeader, '[凭据已移除]')
    .replace(credentialAssignment, '[凭据已移除]')
    .replace(authValue, '[凭据已移除]')]));
}

function checkDraftDepth(value, depth = 0) {
  if (!value || typeof value !== 'object') return;
  if (depth >= MAX_DRAFT_DEPTH) throw invalid();
  for (const child of Object.values(value)) checkDraftDepth(child, depth + 1);
}

function reference(value) {
  if (!record(value) || !['title', 'caption', 'quote', 'manuscript'].includes(value.kind) || !text(value.text)) throw invalid();
  const result = {
    kind: value.kind,
    ...evidenceText(value, ['text', 'original', 'source', 'sourceTitle', 'sourceVersion']),
    ...fields(value, ['start', 'end', 'sourceStart', 'sourceEnd'], Number.isFinite),
    ...fields(value, ['clipped'], field => typeof field === 'boolean'),
    ...fields(value, ['sourceUrl'], publicSourceUrl),
  };
  if (record(value.activity)) {
    const { activity } = value;
    result.activity = {
      ...fields(activity, ['eventId', 'assetId'], publicationId),
      ...evidenceText(activity, ['version']),
    };
    if (Array.isArray(activity.albums)) {
      result.activity.albums = activity.albums.filter(record).map(album => ({
        ...fields(album, ['projectId', 'sectionId'], publicationId),
        ...fields(album, ['sectionId'], field => field === null || field === 0),
        ...evidenceText(album, ['title', 'sectionName']),
      }));
    }
  }
  return result;
}

function normalizeDraft(value, withHistory) {
  if (!record(value) || !text(value.body) || !text(value.topics) || (value.title !== undefined && !text(value.title))) throw invalid();
  const draft = { ...evidenceText(value, ['title']), body: value.body, ...evidenceText(value, ['topics']) };
  if (value.reviewedCut != null) {
    const { reviewedCut } = value;
    if (!record(reviewedCut) || (reviewedCut.version != null && !integer(reviewedCut.version)) ||
        (reviewedCut.fingerprint != null && !publicationFingerprint(reviewedCut.fingerprint))) throw invalid();
    draft.reviewedCut = {
      ...fields(reviewedCut, ['version'], field => field === null || integer(field)),
      ...fields(reviewedCut, ['fingerprint'], field => field === null || publicationFingerprint(field)),
    };
  }
  if (value.references != null) {
    if (!Array.isArray(value.references)) throw invalid();
    draft.references = value.references.map(reference);
  }
  if (withHistory && value.previousVersions != null) {
    if (!Array.isArray(value.previousVersions)) throw invalid();
    draft.previousVersions = value.previousVersions.map(previous => normalizeDraft(previous, false));
  }
  return draft;
}

function validatePublicationUpdate(platform, input) {
  const { expectedRevision, draft } = input || {};
  if (!platforms.has(platform) || !Number.isInteger(expectedRevision) || expectedRevision < 0 || expectedRevision > MAX_REVISION ||
      !record(draft)) throw invalid();
  checkDraftDepth(draft);
  if (Buffer.byteLength(JSON.stringify(draft)) > MAX_DRAFT_BYTES) throw invalid('VIDEO_PUBLICATION_TOO_LARGE', 413);
  const draftJson = JSON.stringify(normalizeDraft(draft, true));
  if (Buffer.byteLength(draftJson) > MAX_DRAFT_BYTES) throw invalid('VIDEO_PUBLICATION_TOO_LARGE', 413);
  return { platform, expectedRevision, draftJson };
}

function publicationRevisionSelection(value) {
  if (value === undefined) return {};
  if (!record(value)) return null;
  for (const [platform, revision] of Object.entries(value)) {
    if (!platforms.has(platform) || !integer(revision) || revision > MAX_REVISION) return null;
  }
  return value;
}

function publicationItem(row) {
  return { platform: row.platform, revision: Number(row.revision), updatedAt: row.updated_at,
    draft: normalizeDraft(JSON.parse(row.draft_json), true) };
}

async function savePublication(pool, access, { platform, expectedRevision, draftJson }) {
  return withTransaction(pool, async connection => {
    // Lock the owning project first so concurrent creates share a lock even
    // when a platform has no row yet. Saving copy does not change the project.
    if (!await dao.lockOwnedProject(connection, access)) return null;
    const { projectId } = access;
    const current = await dao.readCurrentPublication(connection, projectId, platform);
    const item = current && publicationItem(current);
    const revision = item?.revision ?? 0;
    if (item && expectedRevision <= revision && JSON.stringify(item.draft) === draftJson) return { item };
    if (expectedRevision !== revision || revision === MAX_REVISION) return { conflict: true, item };
    if (item) await dao.updateCurrentPublication(connection, { projectId, platform, revision: revision + 1, draftJson });
    else await dao.createCurrentPublication(connection, { projectId, platform, draftJson });
    return { item: publicationItem(await dao.readCurrentPublication(connection, projectId, platform)) };
  });
}

async function snapshotPublications(connection, { projectId, jobId, fingerprint, revisions }) {
  projectId = publicationId(projectId);
  jobId = publicationId(jobId);
  if (!projectId || !jobId || !publicationFingerprint(fingerprint)) throw invalid();
  const selected = publicationRevisionSelection(revisions);
  if (!selected) throw invalid('INVALID_PUBLICATION_REVISIONS');
  const count = Object.keys(selected).length;
  if (!count) return 0;
  const inserted = await dao.insertPublicationSnapshots(connection, { projectId, jobId, fingerprint, revisions: selected });
  if (inserted !== count) throw invalid('VIDEO_PUBLICATION_CHANGED', 409);
  return inserted;
}

module.exports = { publicationFingerprint, publicationId, publicationItem, publicationRevisionSelection,
  validatePublicationUpdate, savePublication, snapshotPublications };
