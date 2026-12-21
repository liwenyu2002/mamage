const { generateKeyPairSync } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { createOidcClient } = require('../../lib/oidc_client');

const issuer = 'https://fixture.bza.edu.cn/realms/test';
const story = 'https://story.lab.bza.edu.cn/api/v1/auth/user';
const service = { name:'photostory', peers:'10.5.1.2', workspaces:'*', keycloak:{ azp:'story-fixture', sub:'service-story' } };

// In-process issuer. No DNS, production secrets, network calls or live gallery data.
function serviceIssuerFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength:2048 });
  const jwk = { ...publicKey.export({format:'jwk'}), use:'sig', alg:'RS256', kid:'test' };
  const sign = (claims = {}, opts = {}) => jwt.sign({ iss:issuer, aud:'mamage-library', typ:'Bearer',
    ...service.keycloak, exp:Math.floor(Date.now()/1000)+120, ...claims }, privateKey,
  { algorithm:'RS256', keyid:jwk.kid, ...opts });
  const calls = [];
  const metadata = { issuer, authorization_endpoint:issuer+'/auth', token_endpoint:issuer+'/token', jwks_uri:issuer+'/keys' };
  const fixture = { sign, calls, metadata };
  fixture.request = async (url, options) => {
    calls.push({url, options});
    if (url === issuer+'/.well-known/openid-configuration') return Response.json(metadata);
    if (url === issuer+'/keys') return Response.json({keys:[jwk]});
    if (url === issuer+'/token') return fixture.grant();
    if (url === story) return fixture.identity();
    throw new Error('Unrecognized test URL');
  };
  fixture.oidc = createOidcClient({ request:fixture.request });
  return fixture;
}

module.exports = { issuer, story, service, serviceIssuerFixture };
