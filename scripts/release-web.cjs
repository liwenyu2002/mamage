const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

// Only the webpack entry tags in our own index are boot dependencies. Never use
// an arbitrary URL from a page as a release probe or an archive member name.
function webEvidence(read, expectedIndex) {
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const index = read('index.html');
  const indexSHA256 = digest(index);
  if (expectedIndex) assert.equal(indexSHA256,expectedIndex,'Web index changed');
  const entries = new Set();
  for (const [tag,kind] of index.toString().matchAll(/<(script|link)\b[^>]*>/gi)) {
    const js = kind.toLowerCase() === 'script';
    if (js ? !/\ssrc\s*=/i.test(tag) : !/\srel\s*=\s*["']stylesheet["']/i.test(tag)) continue;
    const attribute = js ? /\ssrc\s*=\s*["']\/([^"']+)["']/i : /\shref\s*=\s*["']\/([^"']+)["']/i;
    const file = attribute.exec(tag)?.[1];
    assert.ok(file && /^bundle\.[a-zA-Z0-9_-]+\.(js|css)$/.test(file) &&
      file.endsWith(js ? '.js' : '.css'), 'Unexpected Web entry path');
    entries.add(file);
  }
  assert.ok(entries.size <= 64 && [...entries].some(file => file.endsWith('.js')), 'Invalid Web entry count');
  const webEntries = {};
  for (const file of entries) {
    const bytes = read(file);
    assert.ok(bytes.length, 'Empty Web entry: '+file);
    webEntries[file] = digest(bytes);
  }
  return {indexSHA256,webEntries};
}

function verifyPublicWeb(publicURL, expected) {
  const { execFileSync } = require('node:child_process');
  const origin = new URL(publicURL).origin;
  const get = path => {
    const response = execFileSync('curl',['--disable','--globoff','--silent','--fail','--max-time','15',
      '--write-out','%{http_code}','--',origin+path],{stdio:'pipe',maxBuffer:8*1024**2,timeout:17000});
    assert.equal(response.subarray(-3).toString(),'200','Unexpected HTTP status: '+path);
    return response.subarray(0,-3);
  };
  assert.equal(JSON.parse(get('/api/health/ready')).status,'ready','API is not ready');
  const live = webEvidence(file => get(file === 'index.html' ? '/' : '/'+file), expected.indexSHA256);
  assert.deepEqual(live.webEntries,expected.webEntries,'Web entry content differs from CI');
}

module.exports = {webEvidence,verifyPublicWeb};
