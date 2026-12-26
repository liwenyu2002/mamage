import React from 'react';
import { GlassSelect as KitSelect } from '../components/liquid-glass/glass-select';

// The kit identifies options by string. Gallery callers also use numeric IDs
// and an empty string for choices such as “所有人”.
export default function GlassSelect({ label, value, options = [], onChange, placeholder = '请选择',
  disabled, upward, container, wrapLabels, className = '', name, ref, id, required, 'aria-label': ariaLabel,
  'aria-labelledby': labelledBy }) {
  const selected = options.find(option => String(option.value) === String(value));
  // The SDK names the combobox from SelectLabel. Keep the visible caption
  // when a caller supplies a more specific accessible name for the same field.
  const fieldLabel = label && ariaLabel && ariaLabel !== label
    ? <><span aria-hidden="true">{label}</span><span className="sr-only">{ariaLabel}</span></>
    : label;
  return <KitSelect
    tempo="quick"
    opening="anchor"
    wrapLabels={wrapLabels}
    ref={ref} container={container} className={`mamage-glass-field mamage-glass-select ${className}`} label={fieldLabel}
    triggerId={id} ariaLabel={ariaLabel || (!label && !labelledBy ? placeholder : undefined)}
    labelledBy={labelledBy} placeholder={placeholder} disabled={disabled} name={name} required={required}
    side={upward ? 'top' : undefined}
    value={selected ? String(selected.value) : null}
    options={options.map(option => ({ ...option, value: String(option.value) }))}
    onValueChange={key => {
      const option = options.find(item => String(item.value) === key);
      if (option) onChange?.(option.value, option);
    }}
  />;
}
