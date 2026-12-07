import React from 'react';
import { GlassSelect } from '../components/liquid-glass/glass-select';

export default function GalleryGlassSelect({ value, options, onChange, className = '', ...props }) {
  return <GlassSelect {...props} className={`gallery-glass-select ${className}`} opening="anchor" tempo="quick"
    value={value == null ? null : String(value)}
    options={options.map(option => ({ ...option, value: String(option.value) }))}
    onValueChange={next => {
      const option = options.find(item => String(item.value) === next);
      if (option) onChange?.(option.value, option);
    }} />;
}
