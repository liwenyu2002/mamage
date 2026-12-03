import { clearExplicitLogout } from './logoutHold.js';

export async function redeemLoginCode(encodedCode, endpoint, { location, storage, request }) {
  const code = decodeURIComponent(encodedCode);
  if (!/^[\w-]{43}$/.test(code)) throw Error('Invalid handoff');
  const response = await request(endpoint, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.token !== 'string' || !result.token) throw Error('Login unavailable');
  const target = new URL(result.returnTo || '/', location.origin);
  if (target.origin !== location.origin || target.pathname.startsWith('/api/')) throw Error('Invalid destination');
  storage.setItem('mamage_jwt_token', result.token);
  clearExplicitLogout(storage);
  return { token: result.token, returnTo: target.pathname + target.search };
}
