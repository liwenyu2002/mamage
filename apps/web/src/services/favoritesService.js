// src/services/favoritesService.js
// 用户收藏（样式块/照片）接口封装。约束：一用户一收藏，服务端已按 req.user.id 隔离，
// 本文件不做任何本地缓存/去重——列表真源永远是后端。
import { request } from './request';

function listFavorites(kind, headers) {
  return request('/api/favorites', { headers, data: kind ? { kind } : undefined });
}

function addFavorite({ kind, refKey, payload }, headers) {
  return request('/api/favorites', { method: 'POST', data: { kind, refKey, payload }, headers });
}

function removeFavorite(id, headers) {
  return request('/api/favorites/' + id, { method: 'DELETE', headers });
}

export { listFavorites, addFavorite, removeFavorite };
