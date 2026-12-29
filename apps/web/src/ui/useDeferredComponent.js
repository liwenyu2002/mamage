import React from 'react';

// A stable module-level loader shares one pending import and caches only success.
const components = new WeakMap();

async function loadComponent(load, entry) {
  entry.pending = true;
  try {
    entry.Component = (await load()).default;
  } catch {
    entry.Component = undefined;
  }
  entry.pending = false;
  for (const report of entry.listeners) report(entry.Component ? 'ready' : 'error');
}

export default function useDeferredComponent(load, enabled = true) {
  const [state, setState] = React.useState(null);
  const [attempt, retry] = React.useReducer(n => n + 1, 0);
  const Component = components.get(load)?.Component;
  const status = enabled && !Component && state?.load === load && state.attempt === attempt ? state.status : '';

  React.useEffect(() => {
    if (Component) return;
    if (!enabled) {
      setState(null);
      return;
    }
    let entry = components.get(load);
    if (!entry) {
      entry = { listeners: new Set() };
      components.set(load, entry);
    }

    // Keep failed views subscribed so a successful retry in any view recovers all.
    const timer = setTimeout(() => setState({ load, attempt, status: 'loading' }), 120);
    const report = status => {
      clearTimeout(timer);
      setState({ load, attempt, status });
    };
    if (entry.Component) return report('ready'); // Resolved between render and effect.
    entry.listeners.add(report);
    if (!entry.pending) loadComponent(load, entry);
    return () => { entry.listeners.delete(report); clearTimeout(timer); };
  }, [enabled, load, attempt, Component]);

  return { Component, failed: status === 'error', loading: status === 'loading', retry };
}
