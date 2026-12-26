import React from 'react';

// Call with a stable module-level loader. Only successful imports are reused.
// Every open view owns its retry state and can close while the import is pending.
const components = new WeakMap();

export default function useDeferredComponent(load, enabled = true) {
  const [state, setState] = React.useState(null);
  const [attempt, retry] = React.useReducer(n => n + 1, 0);
  const Component = components.get(load);
  const status = state?.load === load && state.attempt === attempt ? state.status : '';

  React.useEffect(() => {
    if (!enabled || Component) return;
    let active = true;
    const report = value => {
      if (active) setState({ load, attempt, status: value });
    };
    const timer = setTimeout(() => report('loading'), 120);
    load().then(module => {
      components.set(load, module.default);
      report('ready');
    }, () => report('error')).finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); };
  }, [enabled, load, attempt, Component]);

  return { Component, failed: status === 'error', loading: status === 'loading', retry };
}
