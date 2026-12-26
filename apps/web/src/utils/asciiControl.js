// U+0000–U+001F only. Callers decide whether to reject DEL and spaces as well.
export function hasAsciiControl(text) {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 0x20) return true;
  }
  return false;
}

export function replaceAsciiControls(text, replacement) {
  let result = '';
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 0x20) {
      result += text.slice(start, index) + replacement;
      start = index + 1;
    }
  }
  return start === 0 ? text : result + text.slice(start);
}
