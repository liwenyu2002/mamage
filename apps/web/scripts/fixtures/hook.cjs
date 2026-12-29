const assert = require('node:assert/strict');
const React = require('react');
const { createRoot } = require('react-dom/client');
const { transformFileSync } = require('@babel/core');

// Load a complete source module, allowing only dependencies declared by the test.
function loadSource(file, modules) {
  const { code } = transformFileSync(require.resolve('../../src/' + file), {
    babelrc: false, configFile: false, presets: [require.resolve('@babel/preset-react')],
    plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
  });
  const exports = {};
  new Function('exports', 'require', code)(exports, name => modules[name] || assert.fail(name));
  return exports;
}

// Hook probes render no DOM nodes. Use real React effects, cleanup and batching.
function hookRoot(t) {
  global.document = new EventTarget();
  global.window = { document, HTMLIFrameElement: class {}, setTimeout };
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document }));
  t.after(async () => {
    await React.act(async () => root.unmount());
    delete global.IS_REACT_ACT_ENVIRONMENT;
    delete global.window;
    delete global.document;
  });
  return root;
}

module.exports = { hookRoot, loadSource };
