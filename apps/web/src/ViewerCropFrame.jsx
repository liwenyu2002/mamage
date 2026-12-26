import React from 'react';
import ReactCrop from 'react-image-crop';
import 'react-image-crop/dist/ReactCrop.css';

export default function ViewerCropFrame({ crop, aspect, disabled, onChange, onDragStart, onDragEnd, children }) {
  const { x, y, width, height } = crop || { x: 0, y: 0, width: 1, height: 1 };
  return <ReactCrop className="tone-crop is-cropping" disabled={disabled}
    crop={{ unit: '%', x: x * 100, y: y * 100, width: width * 100, height: height * 100 }}
    aspect={aspect} keepSelection ruleOfThirds minWidth={16} minHeight={16}
    onDragStart={onDragStart} onDragEnd={onDragEnd}
    onChange={(_, percent) => {
      if (percent.width > 0 && percent.height > 0) {
        onChange?.({ x: percent.x / 100, y: percent.y / 100, width: percent.width / 100, height: percent.height / 100 });
      }
    }}>{children}</ReactCrop>;
}
