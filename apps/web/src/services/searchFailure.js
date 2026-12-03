export function isSearchScopeFailure(error) {
  return ['AUTH_SESSION_CHANGED', 'SEARCH_SCOPE_CHANGED'].includes(error?.code)
    || [401, 403, 404].includes(Number(error?.status));
}

export function describeSearchFailure(error) {
  const status = Number(error?.status);
  const scopeChanged = isSearchScopeFailure(error);
  const message = error?.code === 'AUTH_SESSION_CHANGED' ? '登录账号已切换，请重新检索。'
    : status === 401 ? '登录已过期，请重新登录。'
    : scopeChanged ? '检索范围已变化或无权访问，请重新打开检索范围。'
    : status === 429 ? '检索请求较多，请稍后重试。' : '检索暂时中断，请重试。';
  return { message, scopeChanged };
}
