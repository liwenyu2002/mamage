const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkContainerConfig } = require('../lib/container_config');
const valid = () => ({ JWT_SECRET: 'test-only-signing-key-with-more-than-32-characters', DB_HOST: 'mysql.database.svc',
  DB_PORT: '3306', DB_USER: 'mamage', DB_PASSWORD: 'test-password', DB_NAME: 'mamage',
  COS_SECRET_ID: 'test-id', COS_SECRET_KEY: 'test-key', COS_BUCKET: 'test-bucket',
  COS_BASE_URL: 'https://s3.campus.example', UPLOAD_BASE_URL: 'https://gallery.campus.example/api/image',
  INTERNAL_UPLOAD_BASE_URL: 'http://release-mamage-api:8080/api/image', FACE_DETECTOR_SERVICE_URL: 'http://face.models.svc:8009',
  ORGANIZATION_UNITS_ACTIVE: '1', MEDIA_URL_SIGNING: '1', VIDEO_TRANSCRIPT_ENABLED: '0' });

test('container contract accepts service DNS without contacting production dependencies', () => {
  assert.deepEqual(checkContainerConfig(valid()), []);
});
test('Hub faces and disabled transcription have no Mac-local service requirement', () => {
  const env = { ...valid(), FACE_INFERENCE_PROVIDER: 'zgcai', FACE_DETECTOR_SERVICE_URL: '',
    VIDEO_TRANSCRIPT_ENABLED: '0', VIDEO_TRANSCRIPT_SERVICE_URL: '' };
  assert.deepEqual(checkContainerConfig(env, () => false), []);
  assert.ok(checkContainerConfig({ ...env, FACE_INFERENCE_PROVIDER: 'local' }).some(e => e.startsWith('FACE_DETECTOR_SERVICE_URL:')));
});
test('missing and invalid configuration is reported by key, never by credential value', () => {
  const env = valid();
  env.DB_PASSWORD = ''; env.JWT_SECRET = 'tiny-secret'; env.DB_PORT = 'bad';
  env.INTERNAL_UPLOAD_BASE_URL = 'http://127.0.0.1:8080/api/image';
  env.FACE_DETECTOR_SERVICE_URL = 'http://localhost:8009';
  env.ORGANIZATION_UNITS_ACTIVE = '0';
  const errors = checkContainerConfig(env).join('\n');
  for (const key of ['DB_PASSWORD', 'JWT_SECRET', 'DB_PORT', 'INTERNAL_UPLOAD_BASE_URL', 'FACE_DETECTOR_SERVICE_URL', 'ORGANIZATION_UNITS_ACTIVE']) assert.ok(errors.includes(key));
  assert.ok(!errors.includes('tiny-secret'));
});
test('transcription cannot silently use nonexistent Mac-local binaries after migration', () => {
  const env = { ...valid(), VIDEO_TRANSCRIPT_ENABLED: '1', VIDEO_TRANSCRIPT_WHISPER_CLI: '/old/mac/whisper', VIDEO_TRANSCRIPT_MODEL_PATH: '/old/mac/model' };
  assert.equal(checkContainerConfig(env, () => false).length, 2);
  assert.deepEqual(checkContainerConfig(env, () => true), []);
});
test('remote transcription requires a reachable endpoint and a separate strong service token', () => {
  const env = { ...valid(), VIDEO_TRANSCRIPT_ENABLED: '1', VIDEO_TRANSCRIPT_SERVICE_URL: 'http://models.internal:8009',
    VIDEO_TRANSCRIPT_SERVICE_TOKEN: 'test-only-transcription-service-key-123456' };
  assert.deepEqual(checkContainerConfig(env, () => false), []);
  assert.equal(checkContainerConfig({ ...env, VIDEO_TRANSCRIPT_SERVICE_TOKEN: '' }).length, 1);
  assert.equal(checkContainerConfig({ ...env, VIDEO_TRANSCRIPT_SERVICE_URL: 'http://localhost:8009' }).length, 1);
});

test('account compatibility requires an explicit registered caller with a single peer', () => {
  const client = {name:'photostory',keycloak:{azp:'story-fixture',sub:'service-story'},workspaces:'*'};
  const env = {...valid(),OIDC_ISSUER:'https://auth.example.invalid/realms/test',
    MAMAGE_LIBRARY_GATEWAY:'10.42.0.1',MAMAGE_LIBRARY_ACCOUNT_AZP:'story-fixture',
    MAMAGE_PHOTOSTORY_ACCOUNT_SUB:'service-mamage'};
  const check = (peers, extra = {}) => checkContainerConfig({...env,
    MAMAGE_LIBRARY_SERVICES:JSON.stringify([{...client,peers}]),...extra});
  assert.deepEqual(check('10.17.3.4'),[]);
  assert.match(checkContainerConfig({...valid(),MAMAGE_LIBRARY_ACCOUNT_AZP:'other'}).join(' '),/MAMAGE_LIBRARY_ACCOUNT_AZP/);
  for (const bad of ['10.17.3.4,10.17.3.5','10.17.0.0/16']) {
    assert.match(check(bad).join(' '),/MAMAGE_LIBRARY_ACCOUNT_AZP/);
  }
  assert.match(check('10.17.3.4',{MAMAGE_LIBRARY_ACCOUNT_AZP:'another'}).join(' '),/MAMAGE_LIBRARY_ACCOUNT_AZP/);
  assert.match(check('10.17.3.4',{MAMAGE_PHOTOSTORY_ACCOUNT_SUB:'*'}).join(' '),/MAMAGE_PHOTOSTORY_ACCOUNT_SUB/);
});

test('library clients are optional, explicit, and confined to the school network', () => {
  const client = { name:'catalog', peers:'10.17.3.4,10.18.0.0/16', tokenSha256:'a'.repeat(64), workspaces:'*' };
  const config = changes => ({...valid(), MAMAGE_LIBRARY_GATEWAY:'10.42.0.1',
    MAMAGE_LIBRARY_SERVICES:JSON.stringify([{...client,...changes}])});
  assert.deepEqual(checkContainerConfig(valid()), []);
  assert.deepEqual(checkContainerConfig(config({})), []);
  assert.deepEqual(checkContainerConfig(config({workspaces:[1,2]})), []);
  const service = config({tokenSha256:undefined, keycloak:{azp:'story-fixture', sub:'service-story'}});
  assert.match(checkContainerConfig(service).join(' '),/MAMAGE_LIBRARY_SERVICES/);
  assert.deepEqual(checkContainerConfig({...service,OIDC_ISSUER:'https://auth.example.invalid/realms/test'}),[]);
  for (const fields of [{peers:'0.0.0.0/1'}, {peers:'10.0.0.0/7'}, {workspaces:[]}, {workspaces:['*']},
    {workspaces:[0]}, {tokenSha256:'not-a-digest'}, {token:'do-not-log'}]) {
    const errors = checkContainerConfig(config(fields)).join('\n');
    assert.match(errors,/MAMAGE_LIBRARY_SERVICES/);
    assert.doesNotMatch(errors,/do-not-log|not-a-digest/);
  }
  assert.match(checkContainerConfig({...config({}),MAMAGE_LIBRARY_GATEWAY:''}).join(' '),/MAMAGE_LIBRARY_GATEWAY/);
});
