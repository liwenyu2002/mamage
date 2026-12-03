export function toNameList(input) {
  const values = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[;,，、|]/) : [];
  const names = new Set();
  for (const value of values) {
    const raw = typeof value === 'string' ? value : value?.personName || value?.person_name || value?.name || value?.label;
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (name && name !== '[object Object]') names.add(name);
  }
  return [...names];
}

export function extractFaceNames(photo, viewerFaces) {
  const direct = photo?.faceNames || photo?.personNames || photo?.personNameList
    || photo?.face_name_list || photo?.person_name_list || photo?.people;
  const usableNames = values => toNameList(values).filter(name => !/^(?:人脸|face)#?\d+$/i.test(name));
  const names = usableNames(direct);
  if (names.length) return names;
  return usableNames(Array.isArray(viewerFaces) ? viewerFaces : photo?.faces);
}
