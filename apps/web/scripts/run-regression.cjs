const { readdirSync, existsSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');

const web = path.resolve(__dirname, '..');
const sharedDist = (names, variable = 'MAMAGE_WEB_DIST') => Object.fromEntries(names.map(name => [name, variable]));
const studioDist = names => sharedDist(names, 'MAMAGE_STUDIO_DIST');
const test = name => 'test-' + name + (path.extname(name) ? '' : '.cjs');
const suites = {
  'report-search': { files: ['related-albums-browser', 'related-reports-browser', 'search-video-cover-browser'] },
  'node': { files: [
    'album-page-continuation', 'article-album-refresh', 'article-preview-photos', 'deferred-component', 'news-original-history',
    'photo-search-snapshots', 'upload-staging-section', 'wechat-backup-merge',
    'activity-intel-import', 'album-organization', 'news-preview-server', 'personal-annotations', 'personal-image-layout', 'manuscript-handoff', 'media-delivery', 'news-draft-codec', 'news-history-photos', 'published-text', 'publication-clips', 'news-station-photos', 'photo-upload-intent', 'project-gallery-service', 'related-news-drafts', 'similarity-photos', 'social-note', 'xhs-canvas', 'xhs-export', 'xhs-page-edits.mjs', 'transfer-store', 'video-delivery-version.mjs', 'video-preview-audio.mjs', 'video-publication.mjs', 'video-publication-platforms.mjs', 'wechat-doc-model', 'wechat-placeholders', 'wechat-template-history'], node: true },
  'workspace-fixtures': { files: ['membership-refresh-browser', 'album-desktop-workspace-browser', 'external-import-polling-browser', 'gallery-image-loading-browser', 'glass-color-browser', 'mobile-viewer-controls-browser', 'project-gallery-browser', 'public-share-selection-browser', 'station-drag-scope-browser', 'station-shared-preview-workspace-browser'] },
  'activity': { cssGlass: true, files: ['activity-assets-panel-browser', 'activity-lookup-browser', 'activity-writer-browser', 'activity-material-browser', 'activity-source-handoff-browser', 'person-activities-browser', 'article-usage-browser'] },
  'article': { files: ['news-gallery-export-browser', 'news-export-browser', 'news-fact-location', 'news-intake-browser', 'news-photo-picker-browser', 'read-manuscript', 'social-editor-browser', 'xhs-local-images-browser', 'xhs-preview-browser', 'news-article-tools', 'news-article-typing-performance', 'word-photo-matches'] },
  'drafts': { cssGlass: true, files: ['news-submission', 'wechat-cover-editor-browser', 'news-writer-switch-browser', 'wechat-clipboard-export', 'wechat-delivery-check-browser', 'wechat-new-manuscript-browser', 'wechat-photo-delivery-browser', 'wechat-draft-persistence-browser', 'wechat-content-conflicts-browser', 'wechat-long-editor-performance', 'wechat-workspace-persistence-browser'], repoConfig: true },
  'wechat-recovery': { files: ['wechat-photo-permissions-browser', 'wechat-handoff-safety-browser', 'wechat-recovery-photos-browser', 'wechat-layout-transfer-browser', 'wechat-layout-cover-handoff-browser'] },
  'media-fixtures': { cssGlass: true, files: ['media-transfer-browser', 'transfer-zip-recovery-browser', 'video-editor-framing-browser', 'video-editor-mobile-browser', 'video-delivery-version-browser', 'video-publication-sync-browser', 'video-publication-platforms-browser'], ffmpeg: true },
  'news-desk': { files: ['editor-keyboard-viewport-browser', 'studio-deferred-loading-browser', 'news-plain-text-browser', 'editor-job-polling-browser', 'news-rejected-submission-browser', 'news-usability-browser', 'news-task-recovery-hooks-browser'] },
  'article-access': { files: ['album-article-reader-browser', 'article-album-scope-browser', 'public-share-management-browser'] },
  'tooling': { files: ['dev-server', 'project-hardening-browser'], repoConfig: true },
  'studio-entry': { dist: studioDist([
    'studio-entry-budget', 'news-excerpt-browser', 'studio-platforms-browser',
    'studio-navigation-browser', 'studio-interactions-browser',
  ]) },
  'studio-publication': { dist: studioDist([
    'studio-headline-browser', 'studio-related-drafts-browser', 'studio-published-browser', 'studio-publication-cycle-browser',
    'studio-publication-destinations-browser', 'studio-published-wechat-batch-browser', 'wechat-published-reference-browser',
  ]) },
  'studio-social-video': { dist: studioDist([
    'xhs-pages-browser', 'xhs-mixed-browser', 'xhs-reference-browser', 'xhs-recover-browser',
    'video-published-reference-browser', 'studio-video-routes-browser',
  ]) },
  'navigation': { cssGlass: true, dist: { 'navigation-browser': 'NAV_DIST' } },
  'people': { dist: sharedDist(['user-name-browser', 'account-password', 'personal-documents-browser', 'personal-workspace-browser']),
    outputs: ['MAMAGE_PERSONAL_DOCUMENTS_QA_DIR', 'MAMAGE_PERSONAL_WORKSPACE_QA_DIR'] },
  'folders': { cssGlass: true, dist: {
    'album-header-browser': 'ALBUM_HEADER_DIST', 'shared-album-folders-browser': 'MAMAGE_SHARE_FOLDER_QA_DIST',
    'album-organization-browser': 'MAMAGE_ORGANIZATION_DIST',
    ...sharedDist(['department-share-browser', 'album-library-ux-browser', 'album-desktop-dock-browser']),
  }, flags: { 'album-header-browser': ['--path'] }, outputs: ['ALBUM_HEADER_ARTIFACTS'] },
  'editor-controls': { files: [
    'news-draft-setup-browser', 'wechat-entry-browser', 'wechat-layout-loading', 'news-block-controls', 'news-editor-selection',
  ], repoConfig: true },
  'editorial': { files: ['news-insights-browser', 'wechat-monitor-browser'], repoConfig: true },
  'photo-tools': { dist: sharedDist(['media-download-browser', 'media-viewer-browser', 'photo-original-browser', 'photo-tone-browser']) },
  'station': { dist: {
    'station-find-browser': 'STATION_FIND_DIST',
    'mobile-station-safe-area-browser': 'NAV_DIST',
    'mobile-navigation-browser': 'MAMAGE_WEB_DIST',
  } },
  'sharing': { cssGlass: true, dist: { 'folder-sharing-browser': 'MAMAGE_FOLDER_SHARE_QA_DIST', 'share-original-browser': 'MAMAGE_SHARE_QA_DIST' }, ffmpeg: true },
  'browse': { dist: {
    'video-processing-refresh-browser': 'MAMAGE_WEB_DIST',
    'college-window-browser': 'MAMAGE_WEB_DIST',
    'scoped-search': 'MAMAGE_WEB_DIST',
    'search-suggestion-browser': 'MAMAGE_SEARCH_QA_DIST',
  } },
  'operations': { dist: {
    'mobile-upload-browser': 'MAMAGE_WEB_DIST', 'upload-staging-browser': 'MAMAGE_UPLOAD_STAGING_DIST',
    'upload-receipts-browser': 'MAMAGE_UPLOAD_RECEIPTS_DIST',
    'wechat-style-drawer-browser': 'NAV_DIST',
    'user-access-admin-browser': 'MAMAGE_WEB_DIST',
    'import-status-recovery-browser': 'MAMAGE_WEB_DIST',
    'person-face-intent-browser': 'MAMAGE_WEB_DIST',
  } },
  'albums': { dist: {
    'compact-album-list-browser': 'MAMAGE_COMPACT_LIST_DIST',
    'album-first-screen-browser': 'MAMAGE_FIRST_SCREEN_DIST', 'desktop-catalog-browser': 'MAMAGE_CATALOG_QA_DIST',
    'viewer-deferred-tools-browser': 'MAMAGE_TONE_QA_DIST',
    'project-detail-work-browser': 'MAMAGE_DETAIL_QA_DIST', 'project-gallery-handoff-browser': 'MAMAGE_DETAIL_QA_DIST',
    'project-gallery-visibility-browser': 'MAMAGE_DETAIL_QA_DIST',
  } },
  'album-detail': { cssGlass: true, dist: { 'project-detail-integration-browser': 'MAMAGE_DETAIL_QA_DIST' }, outputs: ['MAMAGE_DETAIL_QA_DIR'] },
  'album-tools': { dist: {
    'group-rescue-browser': 'MAMAGE_GROUP_RESCUE_DIST', 'album-recommendation-browser': 'ALBUM_REVIEW_DIST',
    'album-transfer-browser': 'ALBUM_TRANSFER_DIST', 'similarity-locate-browser': 'MAMAGE_SIMILARITY_QA_DIST',
    'video-download-browser': 'MAMAGE_VIDEO_QA_DIST', 'shared-albums-browser': 'MAMAGE_SHARE_QA_DIST',
  }, ffmpeg: true, outputs: ['ALBUM_REVIEW_EVIDENCE', 'ALBUM_TRANSFER_ARTIFACTS'] },
  'viewer': { dist: {
    'photo-focus-browser': 'MAMAGE_FOCUS_QA_DIST', 'photo-inspector-browser': 'MAMAGE_VIEWER_QA_DIST',
    'viewer-tone-consistency-browser': 'MAMAGE_TONE_QA_DIST',
  } },
  'appearance': { dist: {
    ...sharedDist(['photo-geometry-browser', 'glass-library-browser', 'embedded-webview-browser']),
    'glass-fallback-browser': 'MAMAGE_GLASS_DIST',
  } },
  'access': { dist: {
    'access-policy-browser': 'MAMAGE_ACCESS_QA_DIST', 'iam-login-browser': 'MAMAGE_IAM_QA_DIST', 'iam-qr-browser': 'MAMAGE_IAM_QA_DIST',
  } },
};

// Existing opt-in tools and legacy fixtures stay outside the required matrix.
const manual = {
  'live sandbox': ['news-auto-reference-live', 'news-backend-browser', 'news-observed-ai-live', 'news-observed-layout-live', 'news-revision-live'],
  'collected article corpus (test:gallery)': [
    'editor-flow-regressions', 'gallery-styles-browser', 'news-gallery-browser', 'news-generation-photos',
    'news-pending-result-browser', 'observed-gallery-browser', 'style-replacement-browser',
  ],
  'prestarted local UI or explicit fixture assets': [
    'album-form-browser', 'album-form-dark-browser', 'album-functions-glass-browser',
    'intranet-entry', 'transfer-dock-browser',
  ],
  'legacy individual regression': [
    'album-dock-browser', 'project-detail-integration',
  ],
};

function checkCoverage() {
  const claimed = new Map();
  const claim = (name, category) => {
    const file = name.startsWith('check-') ? name + '.cjs' : test(name);
    if (claimed.has(file)) throw new Error(`${file} is classified twice: ${claimed.get(file)} and ${category}`);
    claimed.set(file, category);
  };
  for (const [suite, spec] of Object.entries(suites)) {
    for (const name of spec.files || Object.keys(spec.dist)) claim(name, suite);
  }
  for (const [reason, names] of Object.entries(manual)) {
    for (const name of names) claim(name, reason);
  }
  for (const name of [
    'check-album-collection-actions', 'check-album-collections-performance', 'check-album-desktop',
    'check-folder-delete-permissions', 'check-folder-workspace', 'check-person-profile', 'check-person-split',
    'check-project-calendar', 'check-project-card', 'check-project-preview-navigation',
    'check-project-preview-warmup', 'check-project-previews',
  ]) claim(name, 'manual browser probe');
  claim('check-delivery', 'Webpack build plugin');
  claim('photo-api-contracts', 'scripts/ci.sh');
  const packageScripts = require('../package.json').scripts;
  const auditFiles = new Set([
    'test:audit', 'pretest:audit', 'test:iam', 'test:oidc-login', 'test:glass-compatibility', 'test:media-download',
  ].flatMap(key => [...packageScripts[key].matchAll(/scripts\/([\w.-]+\.(?:cjs|mjs|js))\b/g)].map(([, file]) => file)));
  const files = readdirSync(__dirname).filter(file => /^(?:test|check)-.*\.(?:cjs|mjs|js)$/.test(file));
  const missing = files.filter(file => !claimed.has(file) && !auditFiles.has(file));
  const removed = [...claimed.keys()].filter(file => !files.includes(file));
  if (missing.length || removed.length) {
    throw new Error([
      missing.length && 'Unclassified web tests: ' + missing.join(', '),
      removed.length && 'Classified files missing: ' + removed.join(', '),
    ].filter(Boolean).join('\n'));
  }
  return files.length;
}

function matrix(kind) {
  return { include: Object.entries(suites)
    .filter(([, spec]) => kind === (spec.dist ? 'dist' : 'fixtures'))
    .map(([suite, spec]) => ({ suite, chromium: !spec.node, ffmpeg: Boolean(spec.ffmpeg) })) };
}

function run(suite) {
  if (!Object.hasOwn(suites, suite)) throw new Error('Unknown offline suite. Use --list.');
  const spec = suites[suite];
  if (spec.repoConfig && readdirSync(web).some(file => /^\.env(?:$|\.(?:local|development|production|test)(?:\.local)?$)/.test(file))) {
    throw new Error('This fixture loads repository build configuration. Run from a checkout without web .env files.');
  }
  const override = process.env.MAMAGE_WEB_DIST;
  const dist = override ? path.resolve(override) : path.join(web, 'dist');
  if (spec.dist && !existsSync(path.join(dist, 'index.html'))) {
    throw new Error(`Web build missing in ${dist}. Provide the CI artifact or build once before running this suite.`);
  }
  const env = Object.fromEntries([
    'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'TMPDIR', 'TMP', 'TEMP',
    'LANG', 'LC_ALL', 'CI', 'PLAYWRIGHT_BROWSERS_PATH', 'FFMPEG_PATH',
  ].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  env.PLAYWRIGHT_BROWSERS_PATH ||= path.resolve(web, '../../.local/playwright');
  const baseArgs = ['--require', __filename];
  const tasks = spec.node ? [['--test', ...spec.files.map(name => path.join('scripts', test(name)))]] :
    (spec.files || Object.keys(spec.dist)).map(name => [path.join('scripts', test(name)), ...(spec.flags?.[name] || [])]);
  let failed = false;
  for (const args of tasks) {
    const filename = path.basename(args[0]);
    const distVariable = Object.entries(spec.dist || {}).find(([name]) => test(name) === filename)?.[1];
    if (spec.dist && !distVariable && dist !== path.join(web, 'dist')) {
      throw new Error(`${filename} reads apps/web/dist directly. Run it with the CI artifact in the default checkout location.`);
    }
    const start = Date.now();
    const output = spec.outputs ? mkdtempSync(path.join(tmpdir(), 'mamage-' + suite + '-')) : null;
    let result;
    try {
      result = spawnSync(process.execPath, [...baseArgs, ...args], {
        cwd: web, stdio: 'inherit',
        timeout: (suite === 'navigation' ? 12 : 7) * 60_000, killSignal: 'SIGKILL',
        env: {
          // Input and workflow tests use the CSS fallback on software-only runners.
          // Appearance, gesture and geometry suites retain the WebGL renderer.
          ...env, ...(spec.cssGlass ? { MAMAGE_UI_TEST_CSS_GLASS: '1' } : {}),
          ...(distVariable ? { [distVariable]: dist } : {}),
          ...(output ? Object.fromEntries(spec.outputs.map(name => [name, output])) : {}),
        },
      });
    } finally {
      if (output) rmSync(output, { recursive: true, force: true });
    }
    console.log(`[web regression] ${args[0]}: ${Math.round((Date.now() - start) / 1000)}s (${result.status ?? result.signal ?? 'failed to start'})`);
    if (result.error) console.error(result.error.message);
    failed ||= result.status !== 0;
  }
  if (failed) process.exitCode = 1;
}

// Installed in each test process before fixture code can open connections.
function restrictTestNetwork() {
  const net = require('node:net');
  const connect = net.Socket.prototype.connect;
  const localHosts = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);
  net.Socket.prototype.connect = function (...args) {
    // Node's net.connect can pass the normalized [options, callback] as one argument.
    const [target, host] = Array.isArray(args[0]) ? args[0] : args;
    const destination = typeof target === 'object' && target !== null ? target.host
      : typeof host === 'string' ? host : undefined;
    if (destination && !localHosts.has(destination)) throw new Error('Offline web regression blocked a non-loopback connection');
    return connect.apply(this, args);
  };
  const serverRequire = createRequire(path.resolve(web, '../server/package.json'));
  const { chromium } = serverRequire('playwright');
  const launch = chromium.launch.bind(chromium);
  chromium.launch = options => launch({ ...options, args: [
    ...(options?.args || []),
    ...(process.env.MAMAGE_UI_TEST_CSS_GLASS === '1' ? ['--disable-webgl'] : []),
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
  ] });
}

if (require.main !== module) {
  restrictTestNetwork();
} else {
  try {
    const [command, kind] = process.argv.slice(2);
    // Matrix planning must account for every test. A focused local replay can
    // run while a different suite is still under development.
    const count = Object.hasOwn(suites, command) ? undefined : checkCoverage();
    if (command === '--check') console.log(`Classified ${count} web tests.`);
    else if (command === '--list') console.log(Object.keys(suites).join('\n'));
    else if (command === '--matrix' && ['dist', 'fixtures'].includes(kind)) console.log(JSON.stringify(matrix(kind)));
    else if (command === 'studio-budget') {
      // Keep the original one-command local replay while CI schedules smaller jobs.
      for (const suite of Object.keys(suites).filter(name => name.startsWith('studio-'))) run(suite);
    } else run(command);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
