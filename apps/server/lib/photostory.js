const { oidcConfig } = require('./oidc_config');
const { createOidcClient, readJson } = require('./oidc_client');
const { createServiceVerifier, serviceIssuer } = require('./keycloak_service');

const IDENTITY = 'https://story.lab.bza.edu.cn/api/v1/auth/user';

// Explicit operator check only. Never accept a browser token or a caller-provided destination.
async function checkPhotoStory({ env = process.env, request = fetch } = {}) {
  const cfg = oidcConfig(env);
  // Only the existing school login issuer may receive this client's credentials.
  const issuer = serviceIssuer(cfg.issuer);
  if (!issuer || !new URL(issuer).hostname.endsWith('.bza.edu.cn') || cfg.clientId !== 'mamage' || !cfg.clientSecret) {
    return { ok:false, stage:'config', error:'MAMAGE_OIDC_CONFIG_REQUIRED' };
  }
  const oidc = createOidcClient({ request });
  let token;
  try { token = await oidc.clientCredentials(cfg); }
  catch (err) {
    return err.code === 'OIDC_CLIENT_GRANT_DENIED'
      ? { ok:false, stage:'sso', status:err.status, error:'CLIENT_GRANT_DENIED' }
      : { ok:false, stage:'sso', error:'TOKEN_UNAVAILABLE' };
  }
  const accountCaller = env.MAMAGE_PHOTOSTORY_ACCOUNT_SUB
    ? { azp:cfg.clientId, sub:env.MAMAGE_PHOTOSTORY_ACCOUNT_SUB } : undefined;
  const verify = createServiceVerifier({ issuer, audience:'story-api', accountCaller, oidc });
  try {
    const caller = await verify(token);
    if (caller?.azp !== cfg.clientId || (accountCaller && caller.sub !== accountCaller.sub)) {
      return { ok:false, stage:'verify', error:'INVALID_STORY_ACCESS_TOKEN' };
    }
  } catch { return { ok:false, stage:'verify', error:'SIGNING_KEYS_UNAVAILABLE' }; }

  try {
    const response = await request(IDENTITY, {
      // A cold PhotoStory instance can make two sequential 10s discovery/JWKS requests.
      method:'GET', redirect:'error', signal:AbortSignal.timeout(Math.max(25000,cfg.timeoutMs)),
      headers:{ Authorization:'Bearer ' + token, Accept:'application/json' }
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return { ok:false, stage:'story', status:response.status, error:'IDENTITY_REQUEST_FAILED' };
    }
    const user = await readJson(response, 64 * 1024);
    if (user?.id !== 0 || user.name !== 'svc:mamage' || user.service_account_azp !== cfg.clientId
      || user.is_service_account !== true || user.isAdmin !== false) {
      return { ok:false, stage:'story', status:200, error:'UNEXPECTED_IDENTITY' };
    }
    return { ok:true, stage:'story', status:200, name:user.name };
  } catch { return { ok:false, stage:'story', error:'STORY_UNAVAILABLE' }; }
}

module.exports = { checkPhotoStory };
