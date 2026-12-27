const { readServiceToken } = require('./activity_intel_config');
const { GATEWAY } = require('./activity_web_deepseek');
const { listingUrls } = require('./activity_web_listing');

function configuredWebScopes(env = process.env, logger = console) {
  if (env.ACTIVITY_WEB_ENABLED !== '1') return new Map();
  try {
    const raw = JSON.parse(env.ACTIVITY_WEB_SCOPES || '{}');
    const scopes = new Map();
    for (const [scope, config] of Object.entries(raw)) {
      if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(scope) ||
          Object.keys(config).some(k => !['organization', 'projects', 'dailyLimit', 'groupFaces', 'listings'].includes(k))) throw Error();
      const listings = listingUrls(config.listings === undefined ? [] : config.listings);
      const { organization, projects, dailyLimit = 48, groupFaces = false } = config;
      if (typeof organization !== 'string' || !organization.trim() || organization.length > 80 ||
          !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000 || typeof groupFaces !== 'boolean') throw Error();
      // An omitted or misspelled list must never enable a whole workspace.
      if (projects !== 'all' && (!Array.isArray(projects) || !projects.length || projects.length > 1000 ||
          projects.some(id => !Number.isSafeInteger(id) || id < 1))) throw Error();
      scopes.set(scope, { organization: organization.trim(), projects: projects === 'all' ? null : projects, dailyLimit,
        ...(groupFaces && { groupFaces }), ...(listings.length && { listings }) });
    }
    if (!scopes.size) throw Error();
    return scopes;
  } catch {
    logger.error('[activity-web] invalid ACTIVITY_WEB_SCOPES, disabled');
    return new Map();
  }
}

async function deepseekKey(env = process.env) {
  if (env.DEEPSEEK_API_KEY_FILE) return readServiceToken(env.DEEPSEEK_API_KEY_FILE);
  if (!env.DEEPSEEK_API_KEY) throw Error('MISSING_DEEPSEEK_KEY');
  return env.DEEPSEEK_API_KEY.trim();
}

async function providerOptions(env = process.env) {
  const provider = env.ACTIVITY_WEB_PROVIDER || 'deepseek';
  if (provider === 'deepseek') return { provider, apiKey: await deepseekKey(env) };
  // Never send the text service's key to a different host, or fall back to another credential.
  if (provider !== 'lightingtheword' || env.AI_TEXT_BASE_URL?.replace(/\/$/, '') !== GATEWAY
    || !env.AI_TEXT_API_KEY?.trim()) throw Error('INVALID_ACTIVITY_WEB_GATEWAY');
  return { provider, apiKey: env.AI_TEXT_API_KEY.trim() };
}

// Development may opt into reviewing offline editions without ever enabling
// the search worker. Production uses the same explicit allowlist for both.
module.exports = { configuredWebScopes, configuredReviewScopes: configuredWebScopes, deepseekKey, providerOptions };
