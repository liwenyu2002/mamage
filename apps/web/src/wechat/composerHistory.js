// Canvas edits are immutable. Keep references in memory and persist only the
// differences from the canonical draft, without copying unchanged inline photos.
const HISTORY_LIMIT = 50;
const SAVED_STEPS = 9;
const MAX_SAVED_CHARS = 256 * 1024;

function sameLayout(a, b) {
  return a.doc === b.doc && a.blockConfig === b.blockConfig;
}

function changeBetween(from, to, direction) {
  let start = 0;
  while (start < Math.min(from.doc.length, to.doc.length) && from.doc[start] === to.doc[start]) start++;
  let end = 0;
  while (end < Math.min(from.doc.length, to.doc.length) - start &&
    from.doc[from.doc.length - 1 - end] === to.doc[to.doc.length - 1 - end]) end++;
  const remove = from.doc.length - start - end;
  const fromPositions = new Map(from.doc.slice(start, start + remove).map((block, index) => [block.uid, index + start]));
  const blocks = to.doc.slice(start, to.doc.length - end).map(block => {
    const at = fromPositions.get(block.uid);
    if (at === undefined) return { block };
    const previous = from.doc[at];
    const fields = Object.fromEntries(Object.entries(block).filter(([key, value]) => previous[key] !== value));
    const unset = Object.keys(previous).filter(key => !Object.hasOwn(block, key) || block[key] === undefined);
    return { at, fields, ...(unset.length ? { unset } : {}) };
  });
  // Store the change with the step it belongs to, so it shares the step's size and quota limits.
  const { templateChange } = direction < 0 ? from : to;
  return { start, remove, blocks, templateChange,
    ...(from.appliedTemplateKey !== to.appliedTemplateKey ? { appliedTemplateKey: to.appliedTemplateKey ?? null } : {}),
    ...(from.blockConfig !== to.blockConfig ? { blockConfig: to.blockConfig } : {}) };
}

function restoreSteps(anchor, steps, direction) {
  const frames = [];
  let current = anchor;
  for (const step of steps.slice(0, SAVED_STEPS)) {
    const { start, remove, blocks } = step || {};
    if (!Number.isInteger(start) || !Number.isInteger(remove) || start < 0 || remove < 0 ||
      start + remove > current.doc.length || !Array.isArray(blocks)) break;
    const restored = blocks.map(({ block, at, fields, unset }) => {
      if (block?.uid) return block;
      if (!Number.isInteger(at) || at < start || at >= start + remove) return null;
      const next = { ...current.doc[at], ...fields };
      for (const key of Array.isArray(unset) ? unset : []) delete next[key];
      return next;
    });
    if (restored.some(block => !block)) break;
    const doc = remove || blocks.length
      ? [...current.doc.slice(0, start), ...restored, ...current.doc.slice(start + remove)] : current.doc;
    const next = { doc,
      blockConfig: Object.hasOwn(step, 'blockConfig') ? step.blockConfig : current.blockConfig,
      // An explicit null returns to a draft with no template. Omission keeps the current key.
      appliedTemplateKey: Object.hasOwn(step, 'appliedTemplateKey') ? step.appliedTemplateKey : current.appliedTemplateKey,
    };
    // Both undo and redo read the replacement from the newer of the two frames.
    const change = step.templateChange;
    if (change && [change.before, change.after].every(value =>
      typeof value?.title === 'string' && typeof value?.digest === 'string')) {
      const newer = direction < 0 ? current : next;
      newer.templateChange = change;
    }
    current = next;
    frames.push(current);
  }
  return frames;
}

export function createComposerHistory(initial, revision, keys = []) {
  let stack = [initial];
  let index = 0;
  // The first available key belongs to the opened draft. Only a matching
  // revision can identify its history after a move across keys.
  const candidates = keys.filter(Boolean);
  for (const key of new Set(revision ? candidates : candidates.slice(0, 1))) {
    try {
      const saved = JSON.parse(localStorage.getItem(key) || 'null');
      if (revision && saved?.revision === revision && Array.isArray(saved.undo) && Array.isArray(saved.redo)) {
        const anchor = { ...initial };
        const undo = restoreSteps(anchor, saved.undo, -1);
        stack = [...undo.reverse(), anchor, ...restoreSteps(anchor, saved.redo, 1)];
        index = undo.length;
        break;
      }
      if (!revision && Array.isArray(saved?.stack) && Array.isArray(saved.stack[saved.index]) &&
        JSON.stringify(saved.stack[saved.index]) === JSON.stringify(initial.doc)) {
        stack = saved.stack.map(doc => ({ ...initial, doc }));
        index = saved.index;
        stack[index] = initial;
        break;
      }
    } catch { /* A stale or unreadable history does not prevent opening the draft. */ }
  }

  return {
    current: () => stack[index],
    push(frame) {
      // Filling just a title or digest creates a step without cloning the document.
      if (sameLayout(stack[index], frame) && (!frame.templateChange || frame === stack[index])) return;
      stack = [...stack.slice(0, index + 1), frame].slice(-HISTORY_LIMIT);
      index = stack.length - 1;
    },
    canUndo: () => index > 0,
    canRedo: () => index < stack.length - 1,
    undo: () => index > 0 ? stack[--index] : null,
    redo: () => index < stack.length - 1 ? stack[++index] : null,
    persist(key, anchor, revisionId) {
      // The restored history frame may carry template metadata absent from the draft.
      const transient = !sameLayout(anchor, stack[index]);
      const undo = [], redo = [];
      let remaining = MAX_SAVED_CHARS - 128;
      const branches = [
        { steps: undo, direction: -1, at: transient ? index : index - 1, from: transient ? anchor : stack[index] },
        { steps: redo, direction: 1, at: transient ? stack.length : index + 1, from: stack[index] },
      ];
      for (let depth = 0; depth < SAVED_STEPS; depth++) {
        for (const branch of branches) {
          if (branch.at < 0 || branch.at >= stack.length) continue;
          const to = stack[branch.at];
          const encoded = JSON.stringify(changeBetween(branch.from, to, branch.direction));
          if (encoded.length + 1 > remaining) { branch.at = -1; continue; }
          remaining -= encoded.length + 1;
          branch.steps.push(encoded);
          branch.from = to;
          branch.at += branch.direction;
        }
      }
      const header = '{"revision":' + JSON.stringify(revisionId);
      // Recover as many nearby steps as quota allows. Never let a history write
      // turn a successful canonical draft save into an apparent save failure.
      while (true) {
        try {
          localStorage.setItem(key, header + ',"undo":[' + undo.join(',') + '],"redo":[' + redo.join(',') + ']}');
          return;
        } catch {
          if (!undo.length && !redo.length) break;
          (undo.length > redo.length ? undo : redo).pop();
        }
      }
      try { localStorage.removeItem(key); } catch { /* Draft remains recoverable. */ }
    },
  };
}
