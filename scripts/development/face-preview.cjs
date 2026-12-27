const path = require('node:path');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { server } = require('./paths.cjs');

// Preview geometry only. Never use the auto backend (it can download a model
// and generate embeddings), or resolve arbitrary media URLs from the database.
function snapshotFacePreview(profile, run = exec) {
  const pending = new Map();
  const script = path.join(server, 'scripts', 'face_detect.py');
  const { PATH, HOME, TMPDIR, PYTHONPATH } = process.env;
  const env = { PATH, HOME, TMPDIR, PYTHONPATH, FACE_DETECTOR_BACKEND: 'opencv_haar', OPENCV_FOR_THREADS_NUM: '1' };

  async function detect(id) {
    const file = path.join(profile.snapshot, 'media', id + '.jpg');
    try {
      const { stdout } = await run('python3', [script, file], { env, timeout: 5000, maxBuffer: 128 * 1024 });
      const result = JSON.parse(stdout);
      if (result.backend !== 'opencv_haar' || !Array.isArray(result.faces)) return null;
      return result.faces.map(({ bbox: { left, top, width, height } }) => ({ left, top, width, height }));
    } catch {
      return null; // unavailable is distinct from a successful empty detection
    }
  }

  return function preview(photo) {
    const id = Number(photo.id);
    if (!Number.isSafeInteger(id) || id < 1 || photo.type === 'video' ||
        photo.url !== '/uploads/units/1/snapshot/' + id + '.jpg') return undefined;
    if (pending.has(id)) return pending.get(id);
    if (pending.size >= 2) return null;
    const job = detect(id).finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  };
}
module.exports = { snapshotFacePreview };
