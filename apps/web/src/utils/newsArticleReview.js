// Shared by the editor and Word export. Keep this module independent of the editor schema.
const role = /(?:[-*]\s+)?[（(【]?[*_]{0,2}(文[／/]图|图[／/]文|图文|文案|文字|撰稿|供稿(?:单位)?|作者|通讯员|记者|摄[^\S\r\n]*影|摄像|供[^\S\r\n]*图|图源|图片来源|来源|编辑|责编|责任编辑|校对|审核|审校|初审|复审|终审|文|图(?!\s*[0-9０-９]))[*_]{0,2}(?=\s|[：:｜|/／]|\\\|)/;
const firstRole = new RegExp('^' + role.source);
const roles = new RegExp('(^|[\\s；;｜|]|(?=[（(]))' + role.source, 'g');
const photoRole = /^(?:摄影|供图|图源|图片来源|图|图文|文[／/]图|图[／/]文)$/;
const inline = /[（(](通讯员|记者|供稿|(?:摄[^\S\r\n]*影|供[^\S\r\n]*图|图源|图片来源)(?=\s|[：:｜|/／]|\\\|))[^()（）]+[）)]/g;
const isPhotoRole = label => photoRole.test(label.replace(/\s/g, ''));

const date = /(?:[0-9０-９]{4}\s*年\s*)?[0-9０-９]{1,2}\s*月\s*[0-9０-９]{1,2}\s*[日号]|[0-9０-９]{4}\s*[-./]\s*[0-9０-９]{1,2}\s*[-./]\s*[0-9０-９]{1,2}/;

// Whitespace is also used between a topic and a heading. Keep explicit credit
// separators and the original character positions for editing.
function photoHeading(value) {
  const role = firstRole.exec(value);
  if (!role || !isPhotoRole(role[1])) return false;
  const rest = value.slice(role[0].length).replace(/[*_]/g, '').trim();
  if (/^(?:[：:｜|/／]|\\\|)/.test(rest)) return false;
  return /(?:规范|流程|指南|须知|通知|要求|说明|教程|征集|培训|活动)$/.test(rest);
}

// Keep sentences, quotations and dated reports out of the editable byline ranges.
const standaloneCredit = line => firstRole.test(line) && !/[。！？!?“”]/.test(line) && !date.test(line) && !photoHeading(line);

export function leadBody(line) {
  const body = line.replace(inline, '').trim();
  return standaloneCredit(body) ? '' : body;
}

// Keep original offsets, including the backslash in a Word-imported \| separator.
export function articleCredits(line) {
  const standalone = standaloneCredit(line);
  if (!standalone || /^[（(]/.test(line)) {
    const parts = Array.from(line.matchAll(inline), match => ({
      value: match[0], offset: match.index, photo: isPhotoRole(match[1]),
    }));
    if (parts.length || !standalone) return parts;
  }
  const labels = [...line.matchAll(roles)];
  return labels.map((match, i) => {
    const offset = match.index + match[1].length; // exclude the separator between roles
    const value = line.slice(offset, labels[i + 1]?.index).trimEnd();
    return { offset, value, photo: isPhotoRole(match[2]) };
  }).filter(part => !part.photo || !photoHeading(part.value));
}

export function leadDates(lead) {
  return Array.from((lead.dateSource ?? lead.value).matchAll(new RegExp(date.source, 'g')), match => {
    const from = lead.from + match.index;
    return { value: match[0].replace(/\s/g, ''), from, to: from + match[0].length };
  });
}
