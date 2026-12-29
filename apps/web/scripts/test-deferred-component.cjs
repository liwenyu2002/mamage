const assert = require('node:assert/strict');
const { test } = require('node:test');
const React = require('react');
const { hookRoot, loadSource } = require('./fixtures/hook.cjs');

const { default: useDeferredComponent } = loadSource('ui/useDeferredComponent.js', { react: React });
const View = () => null;

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = hookRoot(t);
  const imports = [], views = [], commits = [];
  function load() {
    const request = Promise.withResolvers();
    imports.push(request);
    return request.promise;
  }
  function Probe({ index, enabled }) {
    const view = useDeferredComponent(load, enabled);
    React.useLayoutEffect(() => {
      views[index] = view;
      commits.push(view);
    });
    return null;
  }
  const render = (...flags) => React.act(async () => root.render(flags.map((enabled, index) =>
    React.createElement(Probe, { key: index, index, enabled }))));
  const tick = ms => React.act(async () => t.mock.timers.tick(ms));
  return { imports, views, commits, render, tick };
}

test('reopening a slow import shares the request but restarts the loading delay', async t => {
  const { imports, views, render, tick } = fixture(t);
  await render(false);
  assert.equal(imports.length, 0);
  await render(true);
  await tick(120);
  assert.equal(views[0].loading, true);
  await render(false);
  assert.equal(views[0].loading, false);
  await render(true);
  assert.equal(imports.length, 1);
  await tick(119);
  assert.equal(views[0].loading, false);
  await tick(1);
  assert.equal(views[0].loading, true);
  await React.act(async () => imports[0].resolve({ default: View }));
  assert.equal(views[0].Component, View);
  assert.equal(views[0].loading, false);
});

test('reopening after rejection starts a fresh import without flashing the old error', async t => {
  const { imports, views, commits, render } = fixture(t);
  await render(true);
  await React.act(async () => imports[0].reject(new Error('chunk failed')));
  assert.equal(views[0].failed, true);
  await render(false);
  assert.equal(views[0].failed, false);
  commits.length = 0;
  await render(true);
  assert.equal(imports.length, 2);
  assert.equal(commits[0].failed, false);
});

test('one retry recovers both open consumers and caches the successful component', async t => {
  const { imports, views, render } = fixture(t);
  await render(true, true);
  assert.equal(imports.length, 1);
  await React.act(async () => imports[0].reject(new Error('chunk failed')));
  assert.deepEqual(views.map(v => v.failed), [true, true]);
  await React.act(async () => views[0].retry());
  assert.deepEqual(views.map(v => v.failed), [false, true]);
  assert.equal(imports.length, 2);
  await React.act(async () => imports[1].resolve({ default: View }));
  assert.deepEqual(views.map(v => v.Component), [View, View]);
  assert.deepEqual(views.map(v => v.failed), [false, false]);
  await render();
  views.length = 0;
  await render(true);
  assert.equal(views[0].Component, View);
  assert.equal(imports.length, 2);
});

test('closing one consumer leaves the other timer and subscription intact', async t => {
  const { imports, views, render, tick } = fixture(t);
  await render(true, false);
  await tick(90);
  await render(true, true);
  await tick(30);
  assert.deepEqual(views.map(v => v.loading), [true, false]);
  await render(false, true);
  await tick(90);
  assert.deepEqual(views.map(v => v.loading), [false, true]);
  await React.act(async () => imports[0].resolve({ default: View }));
  assert.deepEqual(views.map(v => v.Component), [undefined, View]);
});
