// Read only the primary image orientation (IFD0). Some Word readers use the
// stored pixel order even when EXIF asks them to rotate or mirror the JPEG.
function transformedExif(view, tiff, end) {
  if (tiff + 8 > end) return false;
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) return false;
  const little = order === 0x4949;
  if (view.getUint16(tiff + 2, little) !== 42) return false;
  const directory = tiff + view.getUint32(tiff + 4, little);
  if (directory < tiff + 8 || directory + 2 > end) return false;
  const count = view.getUint16(directory, little);
  for (let i = 0, entry = directory + 2; i < count && entry + 12 <= end; i++, entry += 12) {
    if (view.getUint16(entry, little) !== 0x0112 || view.getUint16(entry + 2, little) !== 3
      || view.getUint32(entry + 4, little) !== 1) continue;
    const orientation = view.getUint16(entry + 8, little);
    return orientation >= 2 && orientation <= 8;
  }
  return false;
}

export function jpegNeedsOrientation(data) {
  const view = new DataView(data);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return false;
  let pos = 2;
  while (pos < view.byteLength && view.getUint8(pos) === 0xff) {
    while (pos < view.byteLength && view.getUint8(pos) === 0xff) pos++;
    if (pos + 3 > view.byteLength) break;
    const marker = view.getUint8(pos++);
    if (marker === 0xda || marker === 0xd9) break; // Start of scan or end of image.
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const length = view.getUint16(pos);
    const end = pos + length;
    if (length < 2 || end > view.byteLength) break;
    if (marker === 0xe1 && length >= 8 && view.getUint32(pos + 2) === 0x45786966
      && view.getUint16(pos + 6) === 0 && transformedExif(view, pos + 8, end)) return true;
    pos = end;
  }
  return false;
}
