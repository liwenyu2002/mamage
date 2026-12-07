import React from 'react';

export default function PhotoImage({ src, fallbackSrc, unavailable = null, onUnavailable, ...props }) {
  const [failedSources, setFailedSources] = React.useState([]);
  const source = [src, fallbackSrc].find(candidate => candidate && !failedSources.includes(candidate));
  if (!source) return unavailable;

  return <img {...props} key={source} src={source} onError={() => {
    setFailedSources(failed => [...failed, source]);
    if (!fallbackSrc || source === fallbackSrc || failedSources.includes(fallbackSrc)) onUnavailable?.();
  }} />;
}
