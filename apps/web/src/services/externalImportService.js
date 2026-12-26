import { request } from './request';

export const startExternalImport = (data) => request('/api/external-imports/jobs', {
  method: 'POST', data, timeoutMs: 20000,
});

export const listExternalImports = (projectId, signal, view) => request('/api/external-imports/jobs', {
  data: { projectId, view }, signal, timeoutMs: 15000, retryGateway: true,
});

export const getExternalImport = (jobId, signal) => request(`/api/external-imports/jobs/${jobId}`, {
  signal, timeoutMs: 15000, retryGateway: true,
});

export const cancelExternalImport = (jobId) => request(`/api/external-imports/jobs/${jobId}/cancel`, {
  method: 'POST', timeoutMs: 15000,
});

export const resumeExternalImport = (jobId) => request(`/api/external-imports/jobs/${jobId}/resume`, {
  method: 'POST', timeoutMs: 15000,
});

export const getExternalImportUpdates = (jobId, afterPhotoId = 0, signal) => request(`/api/external-imports/jobs/${jobId}/updates`, {
  data: { afterPhotoId }, signal, timeoutMs: 15000, retryGateway: true,
});

export const getExternalImportIssues = (jobId, afterItemId = 0, signal) => request(`/api/external-imports/jobs/${jobId}/issues`, {
  data: { afterItemId }, signal, timeoutMs: 15000, retryGateway: true,
});

export const hideExternalImportSource = (sourceId) => request(`/api/external-imports/sources/${sourceId}/hide`, {
  method: 'POST', timeoutMs: 15000,
});
