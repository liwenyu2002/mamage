export function downloadBlob(blob, filename, { onRelease } = {}) {
  const url = URL.createObjectURL(blob);
  const release = () => {
    URL.revokeObjectURL(url);
    onRelease?.();
  };
  let anchor;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
  } catch (error) {
    release();
    throw error;
  } finally {
    anchor?.remove();
  }
  window.setTimeout(release, 5000);
}
