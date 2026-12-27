export function videoPublicationKey(userId, workspaceId, projectId, localId) {
  if (userId == null || userId === '' || !(projectId || localId)) return null;
  return 'mamage_video_publication_v1:' + JSON.stringify([
    String(userId), String(workspaceId || 'legacy'), projectId ? 'project' : 'local', String(projectId || localId),
  ]);
}

const platforms = ['wechat', 'douyin', 'xiaohongshu'];
const revisionPrefix = key => key + ':revision:';
const aliasPrefix = key => key + ':source:';
const recoveryKey = key => key + ':working';

function storedObject(storage, key) {
  const raw = storage.getItem(key);
  if (raw === null) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid publication storage record');
  return value;
}

function prefixedKeys(storage, prefix) {
  const keys = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

function aliases(storage, key) {
  return prefixedKeys(storage, aliasPrefix(key)).map(alias => storage.getItem(alias)).filter(Boolean);
}

function sessionAliases(key) {
  try { return aliases(sessionStorage, key); } catch { return []; }
}

function readScopedRevisions(key) {
  const scopes = new Set([key, ...aliases(localStorage, key), ...sessionAliases(key)]);
  const revisions = [];
  for (const scope of scopes) {
    const legacy = storedObject(localStorage, scope);
    for (const platform of platforms) {
      const draft = legacy[platform];
      if (draft) revisions.push({ platform, draft, id: JSON.stringify([scope, platform, draft]), legacy: true, at: 0 });
    }
    for (const revisionKey of prefixedKeys(localStorage, revisionPrefix(scope))) {
      // A cooperating tab may remove an immutable revision that has been superseded.
      const revision = storedObject(localStorage, revisionKey);
      if (revision.id) revisions.push({ ...revision, storageKey: revisionKey });
    }
  }
  return revisions;
}

function covers(a, b) {
  return b.legacy ? a.legacyBases?.includes(b.id) : a.clock?.[b.writer] >= b.sequence;
}

export function readVideoPublicationState(key) {
  if (!key) return { ok: false, heads: {} };
  try {
    const revisions = readScopedRevisions(key);
    const heads = Object.fromEntries(platforms.map(platform => {
      const records = revisions.filter(item => item.platform === platform);
      return [platform, records.filter(record => !records.some(other => other !== record && covers(other, record)))
        .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))];
    }));
    return { ok: true, heads, revisions };
  } catch {
    // An unreadable record is not an empty draft, and must never be replaced.
    return { ok: false, heads: {} };
  }
}

export function publicationHeadIds(state, platform) {
  return state.ok ? (state.heads[platform] || []).map(item => item.id).sort() : null;
}

export function samePublicationHeads(expected, actual) {
  return Array.isArray(expected) && Array.isArray(actual) && expected.length === actual.length
    && expected.every((id, index) => id === actual[index]);
}

export function saveVideoPublicationDraft(key, platform, draft, { writer, expected, resolveConflict = false }) {
  const state = readVideoPublicationState(key);
  if (!state.ok) return { status: 'unavailable', state };
  const heads = state.heads[platform];
  if (!samePublicationHeads(expected, publicationHeadIds(state, platform)) || (heads.length > 1 && !resolveConflict)) {
    return { status: 'conflict', state };
  }
  const clock = Object.create(null);
  const legacyBases = new Set();
  for (const head of heads) {
    for (const [id, sequence] of Object.entries(head.clock || {})) clock[id] = Math.max(clock[id] || 0, sequence);
    if (head.legacy) legacyBases.add(head.id);
    for (const id of head.legacyBases || []) legacyBases.add(id);
  }
  const sequence = (clock[writer] || 0) + 1;
  clock[writer] = sequence;
  const id = `${writer}:${sequence}`;
  try {
    // Publish before removing anything. No two editors share a revision key.
    localStorage.setItem(revisionPrefix(key) + platform + ':' + id, JSON.stringify({
      id, writer, sequence, platform, draft, clock, legacyBases: [...legacyBases], at: Date.now(),
    }));
  } catch {
    return { status: 'unavailable', state };
  }
  for (const previous of state.revisions) {
    if (previous.platform !== platform || !previous.storageKey?.startsWith(revisionPrefix(key)) || !covers({ clock }, previous)) continue;
    try { localStorage.removeItem(previous.storageKey); } catch { /* The newer record already supersedes it. */ }
  }
  return { status: 'saved', state: readVideoPublicationState(key), id };
}

function workingScopes(key) {
  if (!key) return [];
  let linked = [];
  try { linked = aliases(localStorage, key); } catch { /* Session aliases are still useful. */ }
  return [...new Set([...linked, ...sessionAliases(key), key])];
}

export function readVideoPublicationRecovery(key, fallback = {}) {
  try {
    return Object.assign({}, ...workingScopes(key).map(scope => storedObject(sessionStorage, recoveryKey(scope))));
  } catch { return fallback; }
}

export function writeVideoPublicationRecovery(key, platform, entry) {
  if (!key) return false;
  try {
    for (const scope of workingScopes(key)) {
      if (scope !== key && entry) continue;
      const name = recoveryKey(scope);
      const recovery = storedObject(sessionStorage, name);
      if (entry) recovery[platform] = entry;
      else delete recovery[platform];
      if (Object.keys(recovery).length) sessionStorage.setItem(name, JSON.stringify(recovery));
      else sessionStorage.removeItem(name);
    }
    return true;
  } catch { return false; }
}

export function mergePublicationVersions(draft, otherDrafts) {
  const versions = new Map();
  const snapshot = ({ previousVersions, ...value }) => value;
  const current = JSON.stringify(snapshot(draft));
  for (const item of [...(draft.previousVersions || []), ...otherDrafts.flatMap(other => [...(other.previousVersions || []), other])]) {
    const value = snapshot(item);
    const id = JSON.stringify(value);
    if (id !== current) versions.set(id, value);
  }
  return { ...draft, previousVersions: [...versions.values()] };
}

function referenceContents(references) {
  return JSON.stringify(references || [], (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}

function samePublicationContent(left, right) {
  return (left.title ?? '') === (right.title ?? '') && left.body === right.body && left.topics === right.topics &&
    (left.references === right.references || referenceContents(left.references) === referenceContents(right.references));
}

export function editVideoPublicationDraft(draft, patch, currentCut) {
  const { reviewedCut, ...unreviewed } = draft;
  const next = { ...unreviewed, ...patch };
  if (samePublicationContent(draft, next)) return draft;
  // Retain an approved copy so an exact revert can recover its review on the same cut.
  const withHistory = reviewedCut?.fingerprint ? mergePublicationVersions(next, [draft]) : next;
  if (!currentCut?.fingerprint) return withHistory;
  const history = withHistory.previousVersions || [];
  for (let index = history.length - 1; index >= 0; index--) {
    const approved = history[index];
    if (approved.reviewedCut?.fingerprint === currentCut.fingerprint && samePublicationContent(approved, next)) {
      return mergePublicationVersions({ ...withHistory, reviewedCut: approved.reviewedCut }, []);
    }
  }
  return withHistory;
}

// Kept for older callers and legacy fixtures. The editor uses revision slots.
export function readVideoPublicationDrafts(key) {
  const { heads } = readVideoPublicationState(key);
  return Object.fromEntries(Object.entries(heads).filter(([, revisions]) => revisions.length === 1)
    .map(([platform, revisions]) => [platform, revisions[0].draft]));
}

export function writeVideoPublicationDraft(key, platform, draft) {
  const state = readVideoPublicationState(key);
  return saveVideoPublicationDraft(key, platform, draft, {
    writer: globalThis.crypto.randomUUID(), expected: publicationHeadIds(state, platform),
  }).status === 'saved';
}

export function promoteVideoPublicationDraft(userId, workspaceId, localId, projectId) {
  const localKey = videoPublicationKey(userId, workspaceId, null, localId);
  const projectKey = videoPublicationKey(userId, workspaceId, projectId);
  if (!localKey || !projectKey) return;
  const local = readVideoPublicationState(localKey);
  const recovery = readVideoPublicationRecovery(localKey);
  if (local.ok && !Object.values(local.heads).some(heads => heads.length) && !Object.keys(recovery).length) return;
  const link = aliasPrefix(projectKey) + String(localId);
  try { localStorage.setItem(link, localKey); } catch { /* Retain the old scope. */ }
  try { sessionStorage.setItem(link, localKey); } catch { /* The original records are still intact. */ }
}
