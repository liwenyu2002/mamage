const express = require('express');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const { pool } = require('../db');
const storage = require('../lib/cos_storage');
const { id, deliveryTags, safeText } = require('../lib/college_window_policy');
const { originalObject } = require('../lib/college_window_media');
const { libraryConfig, libraryClient, libraryPeer } = require('../lib/library_policy');
const { createLibraryAudit } = require('../lib/library_audit');
const { createServiceVerifier } = require('../lib/keycloak_service');
const { createRateLimit } = require('../lib/shared_rate_limit');
const { boundedMediaStream, discardMediaBody, isMediaErrorDocument } = require('../lib/media_read_stream');
const repo = require('../lib/queries/library');

const MAX_ORIGINAL_BYTES = 512 * 1024 * 1024;
const missing = res => res.status(404).json({ error:'NOT_FOUND' });
const invalid = res => res.status(400).json({ error:'INVALID_PARAMETERS' });
function paging(query, { photo = false, search = false } = {}) {
  const valid = ['limit', 'after', ...(photo ? ['albumId'] : []), ...(search ? ['q'] : [])];
  if (Object.entries(query).some(([key, value]) => !valid.includes(key) || typeof value !== 'string')) return null;
  const limit = id(query.limit ?? 50);
  if (!limit || limit > 100 || ('after' in query && !id(query.after)) || ('albumId' in query && !id(query.albumId))) return null;
  const q = (query.q || '').trim();
  const terms = q ? q.split(/\s+/u) : [];
  if (search && (!terms.length || q.length > 100 || terms.length > 6)) return null;
  return { limit, after:id(query.after) || 0, albumId:id(query.albumId), terms };
}
function page(field, rows, limit, shape = row => row) {
  return { [field]:rows.slice(0,limit).map(shape), nextCursor:rows.length > limit ? rows[limit-1].id : null };
}
function albumShape(row) {
  return { id:row.id, name:row.name, eventDate:row.eventDate, description:safeText(row.description, 500) };
}

async function sendFile(res, store, file, photoId) {
  if (!file) return missing(res);
  if (res.destroyed) return;
  const audit = res.locals.libraryAudit;
  await audit.startDownload();
  if (res.destroyed) return;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  res.once('close', cancel);
  const timeout = setTimeout(cancel, 15000);
  try {
    const data = await store.getObject(file.key, {signal:abort.signal});
    clearTimeout(timeout);
    // This endpoint always requests a complete raster original. A 206 can
    // have a perfectly consistent Content-Length for just its first slice.
    const type = String(data.ContentType || '').split(';', 1)[0].trim().toLowerCase();
    if (data.ContentRange || data.$metadata?.httpStatusCode === 206 || type === 'image/svg+xml') {
      if (data.Body) discardMediaBody(data.Body);
      throw new Error('MEDIA_INVALID_ORIGINAL');
    }
    if (!data.Body || isMediaErrorDocument(data.ContentType)) {
      audit.upstreamFailure();
      if (data.Body) discardMediaBody(data.Body);
      return missing(res);
    }
    const length = data.ContentLength == null ? null : Number(data.ContentLength);
    if (length != null && (!Number.isSafeInteger(length) || length < 0)) {
      discardMediaBody(data.Body);
      throw new Error('MEDIA_INVALID_LENGTH');
    }
    audit.expectBytes(length);
    const body = boundedMediaStream(data.Body, { length, signal:abort.signal,
      maxBytes:MAX_ORIGINAL_BYTES, idleTimeoutMs:30000, verifyFinalChunk:true });
    // pipeline destroys the response on read errors. Wait without consuming the
    // first bytes so empty originals and early failures can still return a 502.
    await once(body, 'readable');
    if (!body.readableLength) {
      body.destroy();
      throw new Error('MEDIA_EMPTY');
    }
    res.set('Content-Type', file.contentType);
    res.set('Content-Disposition', 'attachment; filename="photo-' + photoId + file.extension + '"');
    if (length != null) res.set('Content-Length', String(length));
    // The meter follows the bounded stream and shares the HTTP writer's
    // backpressure. Do not fetch, buffer, or decode a second copy.
    audit.observe(body);
    await pipeline(body,res);
  } catch (error) {
    if (res.headersSent || res.destroyed) return res.destroy();
    audit.upstreamFailure();
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return missing(res);
    res.status(502).json({error:'MEDIA_UNAVAILABLE'});
  } finally {
    clearTimeout(timeout);
    res.off('close', cancel);
  }
}

function createLibraryRouter({ env = process.env, db = pool, store = storage, limiter = createRateLimit('library-read'), oidc } = {}) {
  const router = express.Router();
  const config = libraryConfig(env);
  const track = createLibraryAudit(db);
  const verify = config?.issuer && createServiceVerifier({
    issuer:config.issuer, audience:'mamage-library', accountCaller:config.accountCaller, oidc
  });
  if (!config && (env.MAMAGE_LIBRARY_SERVICES || env.MAMAGE_LIBRARY_GATEWAY)) {
    console.error('[library] invalid service configuration, access disabled');
  }

  const requireLibraryClient = operation => async (req, res, next) => {
    res.set({ 'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff' });
    if (!config) return missing(res);
    const peer = libraryPeer(config,req);
    const audit = peer && track(req,res,peer,operation);
    let client;
    let reason = 'invalid-token';
    const report = code => { reason = code; };
    if (env.MAMAGE_LIBRARY_IDENTITY_LOGS === '1' && req.path === '/identity') {
      res.once('finish', () => console.info('[library]', '/identity', res.statusCode, reason));
    }
    try { client = await libraryClient(config,req,verify,report); }
    catch {
      report('identity-unavailable');
      audit?.reject(reason);
      return res.status(503).json({error:'IDENTITY_UNAVAILABLE'});
    }
    if (!client) {
      audit?.reject(reason);
      return res.set('WWW-Authenticate','Bearer realm="library"').status(401).json({error:'UNAUTHORIZED'});
    }
    audit.identify(client);
    res.locals.libraryAudit = audit;
    report('matched');
    if (env.REQUEST_LOGS !== '0' && !(env.MAMAGE_LIBRARY_IDENTITY_LOGS === '1' && operation === 'identity')) {
      res.once('finish', () => console.info('[library]', client.name, req.route?.path || '-', res.locals.workspaceId || '-', res.statusCode));
    }
    if (req.method !== 'GET') return res.set('Allow','GET').status(405).json({error:'READ_ONLY'});
    try {
      const rate = await limiter.take(client.name, 120, 60000);
      if (!rate.allowed) return res.set('Retry-After', String(rate.retryAfterSec)).status(429).json({error:'RATE_LIMITED'});
      res.locals.grant = client.workspaces;
      res.locals.identity = { name:'svc:' + (client.keycloak?.azp || client.name),
        is_service_account:true, service_account_azp:client.keycloak?.azp ?? null, readOnly:true, isAdmin:false };
      next();
    } catch (error) { next(error); }
  };

  router.get('/identity', requireLibraryClient('identity'), (req,res) => {
    if (Object.keys(req.query).length) return invalid(res);
    res.json(res.locals.identity);
  });
  router.get('/workspaces', requireLibraryClient('workspaces'), async (req,res,next) => {
    const params = paging(req.query);
    if (!params) return invalid(res);
    try {
      const rows = await repo.workspaces(db,res.locals.grant,{...params,limit:params.limit+1});
      res.json(page('workspaces', rows, params.limit));
    } catch (error) { next(error); }
  });

  function read(kind, { detail = false, search = false, download = false } = {}) {
    return async (req,res,next) => {
      const workspaceId = id(req.params.workspaceId);
      const itemId = id(req.params.albumId || req.params.photoId);
      const params = detail ? {limit:1} : paging(req.query, {photo:kind === 'photos', search});
      if (!workspaceId || !params || (detail && (!itemId || Object.keys(req.query).length))) return invalid(res);
      res.locals.workspaceId = workspaceId;
      try {
        const [workspace] = await repo.workspaces(db, res.locals.grant, {workspaceId,limit:1});
        if (!workspace) return missing(res);
        res.locals.libraryAudit.scope(workspace,params.albumId);
        const scope = {orgId:workspace.organizationId, unitId:workspace.id};
        const rows = await repo[kind](db,scope,{...params, limit:detail ? 1 : params.limit + 1,
          ...(detail ? { [kind === 'albums' ? 'albumId' : 'photoId']:itemId } : {})});
        if (detail && !rows.length) return missing(res);
        if (detail && kind === 'photos') res.locals.libraryAudit.scope(workspace,rows[0].albumId);
        const original = row => originalObject(row.sourceKey, workspace.id, store);
        if (download) return await sendFile(res,store,original(rows[0]),itemId);
        const shape = kind === 'albums' ? albumShape : row => ({
          id:row.id, albumId:row.albumId, albumName:row.albumName, title:safeText(row.title,200),
          description:safeText(row.description,500), tags:deliveryTags(row.tags), captureDate:row.captureDate,
          downloadPath:original(row) ? req.baseUrl + '/workspaces/' + workspace.id + '/photos/' + row.id + '/download' : null,
        });
        res.json(detail ? shape(rows[0]) : page(kind,rows,params.limit,shape));
      } catch (error) { next(error); }
    };
  }
  router.get('/workspaces/:workspaceId/albums', requireLibraryClient('albums'), read('albums'));
  router.get('/workspaces/:workspaceId/albums/:albumId', requireLibraryClient('album'), read('albums',{detail:true}));
  router.get('/workspaces/:workspaceId/photos', requireLibraryClient('photos'), read('photos'));
  router.get('/workspaces/:workspaceId/search', requireLibraryClient('search'), read('photos',{search:true}));
  router.get('/workspaces/:workspaceId/photos/:photoId', requireLibraryClient('photo'), read('photos',{detail:true}));
  router.get('/workspaces/:workspaceId/photos/:photoId/download', requireLibraryClient('download'), read('photos',{detail:true,download:true}));
  router.use(requireLibraryClient('other'), (req,res) => missing(res));
  router.use((error,req,res,next) => {
    if (res.headersSent) return next(error);
    console.error('[library] request failed',error.code || error.name);
    res.status(503).json({error:'LIBRARY_UNAVAILABLE'});
  });
  return router;
}
module.exports = createLibraryRouter();
module.exports.createLibraryRouter = createLibraryRouter;
