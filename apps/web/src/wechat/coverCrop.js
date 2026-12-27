const MAX_COVER_SIDE = 1280;
// Two encoded covers fit comfortably within a normal local draft and the server's per-cover limit.
const MAX_COVER_BYTES = 700 * 1024;
const MIN_COVER_SIDE = 320;

function hasTransparency(context, width, height) {
  const pixels = context.getImageData(0, 0, width, height).data;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] < 255) return true;
  }
  return false;
}

function encode(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.type === type) resolve(blob);
      else reject(new Error('无法生成封面文件，已保留原封面'));
    }, type, quality);
  });
}

function asDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取裁剪结果，已保留原封面'));
    reader.readAsDataURL(blob);
  });
}

export async function cropCover(image, { sourceFormat, box, rotation, flipH, flipV, filter, signal }) {
  const { naturalWidth, naturalHeight } = image;
  const turned = rotation % 180 !== 0;
  const orientedWidth = turned ? naturalHeight : naturalWidth;
  const orientedHeight = turned ? naturalWidth : naturalHeight;
  const longest = Math.max(box.w, box.h);
  const minimum = Math.min(longest, MIN_COVER_SIDE);
  const initial = Math.min(longest, MAX_COVER_SIDE);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法生成封面文件，已保留原封面');
  let type = sourceFormat === 'png' ? 'image/png' : 'image/jpeg';
  try {
    for (let side = initial; ; side = Math.max(minimum, Math.floor(side * 0.8))) {
      if (signal.aborted) throw signal.reason;
      const scale = side / longest;
      canvas.width = Math.max(1, Math.round(box.w * scale));
      canvas.height = Math.max(1, Math.round(box.h * scale));
      context.save();
      context.scale(canvas.width / box.w, canvas.height / box.h);
      context.translate(orientedWidth / 2 - box.x, orientedHeight / 2 - box.y);
      context.rotate(rotation * Math.PI / 180);
      context.scale(flipH ? -1 : 1, flipV ? -1 : 1);
      context.filter = filter;
      context.drawImage(image, -naturalWidth / 2, -naturalHeight / 2, naturalWidth, naturalHeight);
      context.restore();

      // An animated GIF was explicitly accepted as a still. Keep alpha when its still frame has it.
      if (sourceFormat === 'gif' && side === initial && hasTransparency(context, canvas.width, canvas.height)) type = 'image/png';
      if (type === 'image/jpeg') {
        context.globalCompositeOperation = 'destination-over';
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      const blob = await encode(canvas, type, side === initial ? 0.9 : 0.82);
      if (signal.aborted) throw signal.reason;
      if (blob.size <= MAX_COVER_BYTES) return await asDataUrl(blob);
      if (side === minimum) throw new Error('裁剪结果仍过大，已保留原封面。请缩小裁剪范围或更换图片。');
    }
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
