const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { parseRecordId } = require('../lib/record_id');
const { validFolderId } = require('../lib/album_desktop');

const shareDao = require('../lib/queries/share_links');
const { pool } = require('../db');
const { buildMediaUrl, publicPhotoMedia } = require('../lib/media_access');
const { loadPublicFolderShare } = require('../lib/public_folder_share');
const { publicFolderPhotoScope } = require('../lib/folder_shares');
const { registerPublicShareDownload } = require('../lib/public_share_download');
const { requirePermission } = require('../lib/permissions');
const {
    resolveWorkspace, requireProjectAccess, requirePhotosAccess, sendWorkspaceError,
    WorkspaceAccessError,
} = require('../lib/workspace_access');

function normalizeLimit(raw, fallback) {
    let limit = parseInt(raw, 10);
    if (Number.isNaN(limit) || limit <= 0) limit = fallback;
    if (limit > 200) limit = 200;
    return limit;
}

function normalizeOffset(raw) {
    let offset = parseInt(raw, 10);
    if (Number.isNaN(offset) || offset < 0) offset = 0;
    if (offset > 1000000) offset = 1000000;
    return offset;
}

function generateCode() {
    // 24 chars-ish, URL safe
    return crypto.randomBytes(18).toString('base64url');
}

async function insertShareLinkWithRetry(conn, row, maxAttempts = 5) {
    let lastErr = null;
    for (let i = 0; i < maxAttempts; i++) {
        const code = generateCode();
        try {
            const res = await shareDao.insertShareLink(conn, { ...row, code });
            return { id: res.insertId, code };
        } catch (e) {
            lastErr = e;
            // ER_DUP_ENTRY: collision on code, retry
            if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062)) continue;
            throw e;
        }
    }
    throw lastErr || new Error('failed to generate unique share code');
}

// 创建分享（登录态）
// POST /api/share
// body: { shareType: 'project'|'collection', projectId?, photoIds?, title?, note?, expiresInSeconds? }
router.post('/', requirePermission('photos.view'), async (req, res) => {
    let conn;
    try {
        const body = req.body || {};
        const shareType = String(body.shareType || body.share_type || '').trim();
        if (shareType !== 'project' && shareType !== 'collection') {
            return res.status(400).json({ error: 'INVALID_PARAM', message: 'shareType must be project or collection' });
        }

        const orgId = req.user && req.user.organization_id !== undefined && req.user.organization_id !== null
            ? Number(req.user.organization_id)
            : null;
        if (orgId === null || Number.isNaN(orgId)) {
            return res.status(400).json({ error: 'INVALID_USER', message: 'missing organization_id' });
        }

        const createdBy = req.user && req.user.id ? Number(req.user.id) : null;
        if (!createdBy) return res.status(401).json({ error: 'UNAUTHORIZED' });
        const workspace = await resolveWorkspace(req);
        if (workspace.ownPhotosOnly && shareType === 'project') throw new WorkspaceAccessError('ORGANIZATION_PHOTO_ACCESS_REQUIRED');
        if (workspace.enabled && (!workspace.unitId || (!workspace.collegeAdmin && !['editor', 'manager'].includes(workspace.role)))) {
            throw new WorkspaceAccessError('UNIT_EDITOR_REQUIRED');
        }
        const syncMode = String(body.syncMode || 'approval').trim();
        if (!['approval', 'automatic'].includes(syncMode)) throw new WorkspaceAccessError('INVALID_SYNC_MODE', 400);
        if (workspace.enabled && syncMode === 'automatic'
            && !workspace.collegeAdmin && workspace.role !== 'manager') {
            throw new WorkspaceAccessError('UNIT_MANAGER_REQUIRED');
        }

        const title = body.title !== undefined ? String(body.title).trim() : null;
        const note = body.note !== undefined ? String(body.note).trim() : null;

        let expiresAt = workspace.enabled ? new Date(Date.now() + 30 * 24 * 3600 * 1000) : null;
        if (body.expiresInSeconds !== undefined && body.expiresInSeconds !== null && String(body.expiresInSeconds).trim() !== '') {
            let seconds = parseInt(body.expiresInSeconds, 10);
            if (Number.isNaN(seconds) || seconds <= 0) {
                return res.status(400).json({ error: 'INVALID_PARAM', message: 'expiresInSeconds must be a positive integer' });
            }
            // hard cap: 365 days
            if (seconds > 365 * 24 * 3600) seconds = 365 * 24 * 3600;
            expiresAt = new Date(Date.now() + seconds * 1000);
        }

        const projectId = shareType === 'project' ? parseRecordId(body.projectId) : null;
        const photoIds = shareType === 'collection' && Array.isArray(body.photoIds)
            ? [...new Set(body.photoIds.map(parseRecordId))] : null;
        if (shareType === 'project' && !projectId) {
            return res.status(400).json({ error: 'INVALID_PARAM', message: 'projectId is required for project share' });
        }
        if (shareType === 'collection' && (!photoIds?.length || photoIds.includes(null))) {
            return res.status(400).json({ error: 'INVALID_PARAM', message: 'photoIds must contain a valid ID for each selected photo' });
        }

        conn = await pool.getConnection();
        await conn.beginTransaction();
        if (shareType === 'project') {
            const projRows = await shareDao.findProjectInOrg(conn, { projectId, orgId });
            if (!projRows.length) {
                await conn.rollback();
                conn.release(); conn = null;
                return res.status(404).json({ error: 'NOT_FOUND', message: 'project not found' });
            }
            if (workspace.enabled) {
                const project = await requireProjectAccess(req, projectId, 'read', conn);
                if (Number(project.unit_id) !== workspace.unitId) throw new WorkspaceAccessError('SOURCE_UNIT_REQUIRED');
            }
        }

        if (shareType === 'collection') {
            if (workspace.enabled || workspace.ownPhotosOnly) {
                const sourcePhotos = await requirePhotosAccess(req, photoIds, 'read', conn);
                if (sourcePhotos.some((photo) => Number(photo.unit_id) !== workspace.unitId)) {
                    throw new WorkspaceAccessError('SOURCE_UNIT_REQUIRED');
                }
            }

            const rows = await shareDao.findPhotoIdsInOrg(conn, { photoIds, orgId });
            const found = new Set(rows.map((r) => r.id));
            const missing = photoIds.filter((id) => !found.has(id));
            if (missing.length) {
                await conn.rollback();
                conn.release(); conn = null;
                return res.status(404).json({ error: 'NOT_FOUND', message: 'some photos not found', missingPhotoIds: missing });
            }
        }

        const inserted = await insertShareLinkWithRetry(conn, {
            share_type: shareType,
            project_id: projectId,
            title,
            note,
            created_by: createdBy,
            organization_id: orgId,
            unit_id: workspace.enabled ? workspace.unitId : null,
            sync_mode: syncMode,
            expires_at: expiresAt
        });

        if (shareType === 'collection') {
            // bulk insert items
            await shareDao.insertShareItems(conn, photoIds.map((photoId, idx) => [inserted.id, photoId, idx]));
        } else if (workspace.enabled && syncMode === 'approval') {
            const currentPhotos = await shareDao.listProjectPhotoIds(conn, { projectId, orgId });
            for (let offset = 0; offset < currentPhotos.length; offset += 400) {
                await shareDao.insertShareItems(conn,
                    currentPhotos.slice(offset, offset + 400).map((photo, index) => [inserted.id, photo.id, offset + index]));
            }
        }

        await conn.commit();
        conn.release();
        conn = null;

        res.json({
            code: inserted.code,
            shareType,
            syncMode,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            url: `/api/share/${inserted.code}`
        });
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); conn.release(); } catch (_) { }
        }
        if (sendWorkspaceError(res, err)) return;
        console.error('[POST /api/share] error:', err && err.stack ? err.stack : err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// 撤销/软删除分享（登录态）
// POST /api/share/:code/revoke
router.post('/:code/revoke', requirePermission('photos.view'), async (req, res) => {
    try {
        const code = String(req.params.code || '').trim();
        if (!code) return res.status(400).json({ error: 'INVALID_PARAM' });

        const orgId = req.user && req.user.organization_id !== undefined && req.user.organization_id !== null
            ? Number(req.user.organization_id)
            : null;
        const userId = req.user && req.user.id ? Number(req.user.id) : null;
        if (!userId) return res.status(401).json({ error: 'UNAUTHORIZED' });
        if (orgId === null || Number.isNaN(orgId)) return res.status(400).json({ error: 'INVALID_USER' });

        const workspace = await resolveWorkspace(req);
        const canManageUnit = workspace.enabled && workspace.unitId
            && (workspace.collegeAdmin || workspace.role === 'manager');

        const affected = await shareDao.revokeByCode(pool, { code, orgId, userId, canManageUnit, unitId: workspace.unitId });

        if (!affected) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'share not found or already revoked' });
        }

        res.json({ ok: true });
    } catch (err) {
        if (sendWorkspaceError(res, err)) return;
        console.error('[POST /api/share/:code/revoke] error:', err && err.stack ? err.stack : err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.get('/mine', requirePermission('photos.view'), async (req, res) => {
    try {
        const workspace = await resolveWorkspace(req);
        if (!workspace.enabled || !workspace.unitId) return res.json([]);
        const projectId = parseRecordId(req.query.projectId);
        const { folderId } = req.query;
        if ((req.query.projectId !== undefined && !projectId) ||
            (folderId !== undefined && !validFolderId(folderId)) ||
            (projectId && folderId !== undefined)) {
            return res.status(400).json({ error: 'INVALID_SHARE_SCOPE' });
        }
        const rows = await shareDao.queryMineShares(pool, { sql:
            `SELECT s.code, s.share_type AS shareType, COALESCE(folder.folder_name, s.title) AS title, s.project_id AS projectId, s.folder_share_id AS folderShareId,
                    folder.source_folder_id AS folderId,
                    s.sync_mode AS syncMode, s.expires_at AS expiresAt, s.created_at AS createdAt,
                    p.name AS albumName,
                    CASE WHEN s.share_type = 'project' AND s.sync_mode = 'approval'
                      THEN (SELECT COUNT(*) FROM photos ph
                            LEFT JOIN share_link_items si ON si.share_id = s.id AND si.photo_id = ph.id
                            WHERE ph.project_id = s.project_id AND ph.organization_id = s.organization_id
                              AND ph.unit_id = s.unit_id AND si.photo_id IS NULL)
                      WHEN s.folder_share_id IS NOT NULL AND s.sync_mode = 'approval'
                      THEN (SELECT COUNT(*) FROM photos ph JOIN projects original ON original.id = ph.project_id
                        LEFT JOIN share_link_items si ON si.share_id = s.id AND si.photo_id = ph.id
                        WHERE ph.organization_id = s.organization_id AND ph.unit_id = s.unit_id
                          AND original.restricted_to_user_id IS NULL AND si.photo_id IS NULL
                          AND EXISTS (SELECT 1 FROM internal_shares membership WHERE membership.folder_share_id = s.folder_share_id
                            AND membership.project_id = ph.project_id AND membership.revoked_at IS NULL))
                      ELSE 0 END AS pendingCount
             FROM share_links s LEFT JOIN projects p ON p.id = s.project_id
             LEFT JOIN folder_shares folder ON folder.id = s.folder_share_id
             WHERE s.organization_id = ? AND s.unit_id = ? AND s.revoked_at IS NULL
               ${projectId ? 'AND s.project_id = ?' : folderId ? 'AND folder.source_folder_id = ?' : ''}
               ${workspace.ownPhotosOnly ? `AND s.share_type = 'collection' AND s.folder_share_id IS NULL AND s.created_by = ?
                 AND NOT EXISTS (SELECT 1 FROM share_link_items si JOIN photos ph ON ph.id = si.photo_id
                   WHERE si.share_id = s.id AND NOT (ph.photographer_id <=> ?))` : ''}
               AND (s.expires_at IS NULL OR s.expires_at > NOW())
             ORDER BY s.created_at DESC, s.id DESC LIMIT 100`,
            params: [workspace.orgId, workspace.unitId, ...(projectId || folderId ? [projectId || folderId] : []), ...(workspace.ownPhotosOnly ? [workspace.userId, workspace.userId] : [])] });
        res.json(rows);
    } catch (err) {
        if (!sendWorkspaceError(res, err)) res.status(500).json({ error: 'INTERNAL_ERROR' });
    }
});

async function requireShareManager(req, code) {
    const workspace = await resolveWorkspace(req);
    if (workspace.ownPhotosOnly) throw new WorkspaceAccessError('ORGANIZATION_PHOTO_ACCESS_REQUIRED');
    if (!workspace.enabled || !workspace.unitId
        || (!workspace.collegeAdmin && workspace.role !== 'manager')) {
        throw new WorkspaceAccessError('UNIT_MANAGER_REQUIRED');
    }
    const share = await shareDao.findManageableShare(pool, { code, orgId: workspace.orgId, unitId: workspace.unitId });
    if (!share) throw new WorkspaceAccessError('SHARE_NOT_FOUND', 404);
    return { share, workspace };
}

router.get('/:code/pending', requirePermission('photos.view'), async (req, res) => {
    try {
        const { share, workspace } = await requireShareManager(req, String(req.params.code || ''));
        if ((!share.folder_share_id && share.share_type !== 'project') || share.sync_mode !== 'approval') {
            return res.json({ photos: [] });
        }
        const scope = share.folder_share_id ? publicFolderPhotoScope(share) : { sql: 'p.project_id = ? AND p.organization_id = ? AND p.unit_id = ?', params: [share.project_id, workspace.orgId, workspace.unitId] };
        const rows = await shareDao.listPendingPhotos(pool, { shareId: share.id, scope, limit: 500 });
        res.json({ photos: rows.map((photo) => ({ ...photo,
            thumbUrl: photo.thumbUrl ? buildMediaUrl(photo.thumbUrl,
                { userId: req.user.id, photoId: photo.id }) : null })) });
    } catch (err) {
        if (!sendWorkspaceError(res, err)) res.status(500).json({ error: 'INTERNAL_ERROR' });
    }
});

router.post('/:code/approve', requirePermission('photos.view'), async (req, res) => {
    try {
        const { share, workspace } = await requireShareManager(req, String(req.params.code || ''));
        if ((!share.folder_share_id && share.share_type !== 'project') || share.sync_mode !== 'approval') {
            throw new WorkspaceAccessError('SHARE_NOT_APPROVAL_MODE', 400);
        }
        const ids = Array.from(new Set((req.body?.photoIds || [])
            .map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
        if (!ids.length || ids.length > 500) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
        const scope = share.folder_share_id ? publicFolderPhotoScope(share) : { sql: 'p.project_id = ? AND p.organization_id = ? AND p.unit_id = ?', params: [share.project_id, workspace.orgId, workspace.unitId] };
        const rows = await shareDao.findPhotosInScope(pool, { ids, scope });
        if (rows.length !== ids.length) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
        await shareDao.insertShareItemsIgnore(pool, ids.map((id, index) => [share.id, id, index]));
        res.json({ approved: ids.length });
    } catch (err) {
        if (!sendWorkspaceError(res, err)) res.status(500).json({ error: 'INTERNAL_ERROR' });
    }
});

registerPublicShareDownload(router, pool);

// 公开访问分享（无需登录）
// GET /api/share/:code?limit=100&offset=0
router.get('/:code', async (req, res) => {
    try {
        const code = String(req.params.code || '').trim();
        if (!code) return res.status(400).json({ error: 'INVALID_PARAM' });

        const shareRow = await shareDao.findPublicShare(pool, code);
        if (!shareRow) return res.status(404).json({ error: 'NOT_FOUND' });
        const rows = [shareRow];

        const share = rows[0];
        const expiresAtIso = share.expires_at ? new Date(share.expires_at).toISOString() : null;
        const createdAtIso = share.created_at ? new Date(share.created_at).toISOString() : null;
        const revokedAtIso = share.revoked_at ? new Date(share.revoked_at).toISOString() : null;
        const remainingSeconds = share.expires_at
            ? Math.max(0, Math.floor((new Date(share.expires_at).getTime() - Date.now()) / 1000))
            : null;

        if (share.revoked_at) {
            return res.status(410).json({
                error: 'REVOKED',
                message: '链接已撤销',
                code: share.code,
                shareType: share.share_type,
                title: share.title || null,
                note: share.note || null,
                createdBy: share.created_by || null,
                creatorName: share.creatorName || null,
                createdAt: createdAtIso,
                expiresAt: expiresAtIso,
                revokedAt: revokedAtIso,
                remainingSeconds: 0
            });
        }

        if (share.expires_at && new Date(share.expires_at).getTime() <= Date.now()) {
            return res.status(410).json({
                error: 'EXPIRED',
                message: '链接已过期',
                code: share.code,
                shareType: share.share_type,
                title: share.title || null,
                note: share.note || null,
                createdBy: share.created_by || null,
                creatorName: share.creatorName || null,
                createdAt: createdAtIso,
                expiresAt: expiresAtIso,
                revokedAt: null,
                remainingSeconds: 0
            });
        }

        const photoId = parseRecordId(req.query.photoId);
        if (req.query.photoId != null && !photoId) return res.status(400).json({ error: 'INVALID_PHOTO' });
        const cursor = req.query.cursor;
        const limit = photoId ? 1 : normalizeLimit(req.query.limit, 100);
        const offset = photoId ? 0 : normalizeOffset(req.query.offset);
        if (share.folder_share_id) {
            const projectId = req.query.projectId == null ? null : Number(req.query.projectId);
            if (req.query.projectId != null && (!Number.isSafeInteger(projectId) || projectId <= 0)) return res.status(400).json({ error: 'INVALID_PROJECT' });
            const data = await loadPublicFolderShare(pool, share, { projectId, photoId, limit, offset, cursor });
            if (!data) return res.status(404).json({ error: 'NOT_FOUND' });
            return res.json({ ...data, remainingSeconds });
        }

        let timelineSections = [];
        if (share.share_type === 'project' && !photoId) {
            timelineSections = await shareDao.listTimelineSections(pool, share.project_id).catch(() => []);
        }
        const { photos, hasMore, nextCursor } = await shareDao.listPublicPhotos(pool, share, { photoId, limit, offset, cursor });
        const mapped = photos.map(photo => ({ ...photo, ...publicPhotoMedia(photo, share.id) }));

        res.json({
            code: share.code,
            shareType: share.share_type,
            title: share.title || share.projectName || null,
            organizationName: share.organizationName || null,
            note: share.note || null,
            createdBy: share.created_by || null,
            creatorName: share.creatorName || null,
            createdAt: createdAtIso,
            expiresAt: expiresAtIso,
            revokedAt: revokedAtIso,
            remainingSeconds,
            timelineSections,
            photos: mapped, hasMore, nextCursor,
            limit,
            offset
        });
    } catch (err) {
        if (err.code === 'INVALID_CURSOR') return res.status(400).json({ error: err.code });
        console.error('[GET /api/share/:code] error:', err && err.stack ? err.stack : err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = router;
