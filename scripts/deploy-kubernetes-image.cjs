const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const manifestTypes = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
]);
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const imageIdPattern = /^(?:(?:containerd|cri-o|crio|docker(?:-pullable)?):\/\/)?(?:[a-zA-Z0-9_.:\/\[\]-]+@)?((?:sha256:)?[a-f0-9]{64})$/;

function runtimeDigest(ref) {
  const value = typeof ref === 'string' ? imageIdPattern.exec(ref)?.[1] : undefined;
  return value?.length === 64 ? 'sha256:' + value : value;
}

function createPodImageVerifier(readContent, getNode) {
  const proofs = new Map();
  function read(digest) {
    assert.match(digest, digestPattern, 'Invalid image descriptor digest');
    if (!proofs.has(digest)) {
      const content = readContent(digest);
      assert.equal('sha256:' + createHash('sha256').update(content).digest('hex'), digest,
        'Image identity proof content digest mismatch');
      proofs.set(digest, JSON.parse(content));
    }
    return proofs.get(digest);
  }

  return function verifyPodImage(pod, component, requested, baseline) {
    const id = runtimeDigest([...(pod.status?.containerStatuses || []), ...(pod.status?.initContainerStatuses || [])]
      .find(container => container.name === component)?.imageID);
    const pinned = requested.includes('@');
    const digest = pinned ? runtimeDigest(requested) : undefined;
    const failure = 'Unexpected running image for ' + component + ' Pod ' + pod.metadata.name;
    assert.ok(id, failure + ': missing or invalid imageID');
    if (pinned) assert.match(digest || '', digestPattern, failure + ': invalid requested digest');
    if (!pinned) {
      // A legacy tagged guard must run the same image as the baseline on its
      // scheduled node. Fetching the mutable tag cannot prove that identity.
      assert.ok(baseline && baseline.spec.nodeName === pod.spec.nodeName &&
        runtimeDigest(baseline.status?.containerStatuses?.find(container => container.name === component)?.imageID) === id,
      failure + ': tagged guard differs from its node baseline');
      return;
    }
    if (id === digest) return;

    assert.ok(readContent, failure);
    const target = read(digest);
    if (!Array.isArray(target.manifests)) {
      assert.ok(Array.isArray(target.layers) && target.config?.digest === id, failure);
      return;
    }

    const node = getNode(pod.spec.nodeName);
    const os = node.status?.nodeInfo?.operatingSystem || node.metadata?.labels?.['kubernetes.io/os'];
    const arch = node.status?.nodeInfo?.architecture || node.metadata?.labels?.['kubernetes.io/arch'];
    assert.ok(os && arch, failure + ': missing node platform');
    const platform = target.manifests.filter(({mediaType, digest, platform}) =>
      manifestTypes.has(mediaType) && digestPattern.test(digest) && platform?.os === os && platform.architecture === arch);
    if (platform.some(manifest => manifest.digest === id)) return;
    // Some CRIs return the config ID. Only a verified manifest for this node's
    // platform can bind that ID to the requested image index.
    let unreadable;
    for (const manifest of platform) {
      try {
        const proof = read(manifest.digest);
        if (Array.isArray(proof.layers) && proof.config?.digest === id) return;
      } catch (error) { unreadable ??= error; }
    }
    if (unreadable) throw Error(failure + ': platform manifest could not be verified', { cause: unreadable });
    assert.fail(failure);
  };
}

module.exports = { createPodImageVerifier };
