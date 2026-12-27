const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

// Match the web app's extensionless relative imports only within its source tree.
const src = pathToFileURL(__dirname + '/../src/').href;
registerHooks({
  resolve(name, context, next) {
    const local = context.parentURL?.startsWith(src) && /^\.{1,2}\/[\w/-]+$/.test(name);
    return next(local ? name + '.js' : name, context);
  },
});

// Exercise the clipboard reader before the original selfcheck exits the process.
{
  const assert = require('node:assert/strict');
  const { parseDocument } = require('htmlparser2');
  const { splitPastedToParagraphs: split } = require('../src/wechat/docModel.js');
  const previous = { parser: globalThis.DOMParser, document: globalThis.document };
  globalThis.DOMParser = class {
    parseFromString(html) { return { body: parseDocument(html) }; }
  };
  try {
    const article = '<p>正文</p><p>©甲校</p>';
    const fragment = '<section>前文<!--StartFragment-->' + article + '<!--EndFragment-->©乙校</section>';
    assert.deepEqual(split(fragment, '正文\n©甲校'), ['正文', '©甲校']);
    assert.deepEqual(split('<div>甲<!--StartFragment-->乙<br>丙<!--EndFragment-->丁</div>', ''), ['乙', '丙']);
    const nested = '<table><tr><td>甲<table><tr><td>12</td><td>34</td></tr></table>乙</td></tr></table>';
    assert.deepEqual(split(nested, '甲\r\n12\t34\r\n乙'), ['甲', '12\t34', '乙']);
    assert.deepEqual(split(nested, ''), ['甲', '12 34', '乙']);
    assert.deepEqual(split(nested, '甲\n1234\n乙'), ['甲', '12 34', '乙']);
    assert.deepEqual(split('<table><tr><th>组别</th><th>人数</th></tr><tr><td>甲</td><td>12</td></tr></table>', ''),
      ['组别 人数', '甲 12']);

    // CanvasEditor uses native text insertion for a single result, replacing the selected range.
    const node = {};
    const selection = { rangeCount: 1, isCollapsed: false, anchorNode: node, focusNode: node };
    globalThis.document = {
      activeElement: { isContentEditable: true, matches: selector => selector.includes('.cve-para'), contains: n => n === node },
      getSelection: () => selection, execCommand() {},
    };
    assert.deepEqual(split(article, '正文\n©甲校'), ['正文\n©甲校']);
    assert.deepEqual(split(fragment, '正文\n©甲校\n©乙校'), ['正文', '©甲校']);
    assert.deepEqual(split('', '甲\n乙'), ['甲', '乙']);
    selection.focusNode = {};
    assert.deepEqual(split(article, '正文\n©甲校'), ['正文', '©甲校']);
    selection.focusNode = node;
    selection.isCollapsed = true;
    assert.deepEqual(split(article, '正文\n©甲校'), ['正文', '©甲校']);
    console.log('PASS 公众号选区边界、表格分隔与段内选区替换');
  } finally {
    if (previous.parser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = previous.parser;
    if (previous.document === undefined) delete globalThis.document;
    else globalThis.document = previous.document;
  }
}

// node --test isolates this file. The original selfcheck exits with its own status.
require('../src/wechat/docModel.selfcheck.js');
