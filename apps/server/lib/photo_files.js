const fs = require('node:fs');
const path = require('node:path');
const keys = require('../config/keys');
const storage = require('./cos_storage');

const configured = path.resolve(keys.UPLOAD_ABS_DIR || path.join(__dirname, '..', 'uploads'));
const uploadRoot = path.basename(configured).toLowerCase() === 'uploads' ? configured : path.join(configured, 'uploads');
const baseUrl = (keys.UPLOAD_BASE_URL || '').trim();
const remoteBase = /^https?:\/\//i.test(baseUrl) && !/localhost|127\.0\.0\.1/.test(baseUrl);
const skipLocalFileCheck = !keys.UPLOAD_ABS_DIR || remoteBase || /^(?:1|true|yes)$/i.test(String(process.env.UPLOAD_SKIP_LOCAL_FILE_CHECK || '').trim());

function localUploadPath(value, root = uploadRoot) {
  if (typeof value !== 'string' || !value || /^[a-z][a-z\d+.-]*:/i.test(value)) return null;
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('//') || normalized.includes('\0')) return null;
  const relative = normalized.replace(/^\/?uploads\//i, '').replace(/^\/+/, '');
  if (!relative || relative.split('/').includes('..')) return null;
  const file = path.resolve(root, relative);
  return file.startsWith(path.resolve(root) + path.sep) ? file : null;
}

async function cleanupPhotoFiles(rows, { root = uploadRoot, local = !skipLocalFileCheck, objects = storage } = {}) {
  const result = { storageDeleted: [], storageErrors: [], deletedFiles: [], notFoundFiles: [] };
  try {
    const stored = await objects.deleteObjectsForPhotoRows(rows);
    result.storageDeleted = stored.deleted || [];
    result.storageErrors = stored.errors || [];
  } catch (error) {
    result.storageErrors.push({ code: error.code || 'STORAGE_CLEANUP_FAILED' });
  }
  if (result.storageErrors.length) console.error('[photos.cleanup] storage errors:', result.storageErrors.length);
  if (!local) return result;
  const files = new Set();
  for (const row of rows) {
    for (const value of [row.url, row.thumbUrl || row.thumb_url]) {
      const file = localUploadPath(value, root);
      if (file) files.add(file);
    }
  }
  if (!files.size) return result;
  let realRoot;
  try { realRoot = await fs.promises.realpath(root); }
  catch (error) {
    if (error.code === 'ENOENT') result.notFoundFiles = [...files];
    else console.error('[photos.cleanup] local root:', error.code);
    return result;
  }
  for (const file of files) {
    try {
      const directory = await fs.promises.realpath(path.dirname(file));
      if (directory !== realRoot && !directory.startsWith(realRoot + path.sep)) continue;
      await fs.promises.unlink(path.join(directory, path.basename(file)));
      result.deletedFiles.push(file);
    } catch (error) {
      if (error.code === 'ENOENT') result.notFoundFiles.push(file);
      else console.error('[photos.cleanup] local file:', error.code);
    }
  }
  return result;
}

module.exports = { uploadRoot, skipLocalFileCheck, localUploadPath, cleanupPhotoFiles };
