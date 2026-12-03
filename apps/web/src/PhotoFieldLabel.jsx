import React from 'react';

const sourceLabels = new Map([['editor', '人工编辑'], ['ai', 'AI 生成']]);

export function PhotoFieldLabel({ name, source }) {
  const label = sourceLabels.get(source);
  return <>{name}{label && <small> · {label}</small>}</>;
}

export function SourceCaption({ name, source, always = false }) {
  return always || sourceLabels.has(source) ? <div className="viewer-metadata-source"><PhotoFieldLabel name={name} source={source} /></div> : null;
}
