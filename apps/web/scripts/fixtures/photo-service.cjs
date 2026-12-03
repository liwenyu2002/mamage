const fs = require('node:fs');
const vm = require('node:vm');
const { parseSync } = require('@babel/core');
const filename = require.resolve('../../src/services/photoService.js');
const source = fs.readFileSync(filename, 'utf8');
const nodes = parseSync(source, { filename, configFile: false, babelrc: false }).program.body;
const declarations = new Map();
for (const node of nodes) {
  if (node.type === 'FunctionDeclaration') declarations.set(node.id.name, node);
  if (node.type === 'VariableDeclaration' && node.declarations.length === 1) declarations.set(node.declarations[0].id.name, node);
}

// Exercise the selected production declarations with controlled transports, independent of their source order.
module.exports = function loadPhotoService(context, names) {
  const script = names.map(name => {
    const node = declarations.get(name);
    if (!node) throw new Error('Photo service declaration missing: ' + name);
    return source.slice(node.start, node.end);
  }).join('\n');
  vm.runInNewContext(script, context, { filename });
};
