import React from 'react';

export default function useMediaViewerModule(load, enabled) {
  const [Component, setComponent] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const [attempt, retry] = React.useReducer(value => value + 1, 0);

  React.useEffect(() => {
    if (!enabled || Component) return undefined;
    let active = true;
    setFailed(false);
    load().then(module => {
      if (active) setComponent(() => module.default);
    }, () => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [load, enabled, attempt, Component]);

  return { Component, failed, retry };
}
