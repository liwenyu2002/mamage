// src/services/favoritesService.js
// 用户收藏（样式块/照片）接口封装。约束：一用户一收藏，服务端已按 req.user.id 隔离，
// 本文件不做任何本地缓存/去重——列表真源永远是后端。
import { request } from './request';

async function listFavorites(kind, headers, { signal, limit, cursor } = {}) {
  const page = await request('/api/favorites', { headers, signal, data: { kind, limit, cursor } });
  if (!Array.isArray(page?.favorites)) throw Error('收藏列表未完整返回，请重试');
  return { ...page, list: page.favorites };
}

function addFavorite({ kind, refKey, payload }, headers) {
  return request('/api/favorites', { method: 'POST', data: { kind, refKey, payload }, headers });
}

function removeFavorite(id, headers) {
  return request('/api/favorites/' + id, { method: 'DELETE', headers });
}

export { listFavorites, addFavorite, removeFavorite };
