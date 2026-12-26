import React from 'react';
import { IconSimilarStack } from '../ui/icons';

export default function FolderCoverImage({ src }) {
  const [result, setResult] = React.useState(null);
  const settled = src && result?.src === src;
  const loaded = settled && result.loaded;
  return <>
    {!loaded && <span className="acp-fan-cover-placeholder" aria-hidden="true"><IconSimilarStack /></span>}
    {src && (!settled || loaded) && <img key={src} src={src} alt="" loading="lazy" decoding="async" draggable={false}
      className={loaded ? undefined : 'acp-fan-cover-loading'}
      onLoad={() => setResult({ src, loaded: true })} onError={() => setResult({ src, loaded: false })} />}
  </>;
}
