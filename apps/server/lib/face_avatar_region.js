// Face detection supplies bounds in the displayed orientation. The source can be a smaller thumbnail.
function avatarRegion(face, width, height) {
  if (!(width > 0 && height > 0) || face.bbox_x == null || face.bbox_y == null) return null;
  let [x, y, w, h] = [face.bbox_x, face.bbox_y, face.bbox_w, face.bbox_h].map(Number);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  if (['pixel', 'px'].includes(face.bbox_unit) || w > 1.5 || h > 1.5) {
    if (!(face.image_width > 0 && face.image_height > 0)) return null;
    x /= face.image_width; y /= face.image_height; w /= face.image_width; h /= face.image_height;
  }
  if (x >= 1 || y >= 1 || x+w <= 0 || y+h <= 0) return null;
  const side = Math.min(width, height, Math.max(1, Math.round(Math.max(w*width, h*height)*1.9)));
  const left = Math.max(0, Math.min(width-side, Math.round((x+w/2)*width-side/2)));
  const top = Math.max(0, Math.min(height-side, Math.round((y+h/2)*height-side/2)));
  return {left, top, width:side, height:side};
}

function thumbnailRegion(face) {
  const width = Number(face.image_width), height = Number(face.image_height);
  const box = avatarRegion(face, width, height);
  return box && {left:box.left/width, top:box.top/height, width:box.width/width, height:box.height/height};
}

module.exports = { avatarRegion, thumbnailRegion };
