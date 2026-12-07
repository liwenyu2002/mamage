import React from 'react';
import { RangeSlider } from '../components/liquid-glass/controls/RangeSlider';
import { Switch } from '../components/liquid-glass/controls/Switch';
import { Checkbox } from '../components/liquid-glass/controls/Checkbox';
import { GLASS_APPEARANCE_EVENT } from './glassAppearance';
import './editorControls.css';

let rendererReady;
let rendererCheck;

function loadEditorRenderer() {
  rendererCheck ??= import('../components/liquid-glass/controls/glass/runtime')
    .then(({ getGlassRuntime }) => getGlassRuntime())
    .then(runtime => { rendererReady = true; return runtime; }, () => { rendererReady = false; return null; });
  return rendererCheck;
}

export function prepareEditorControls() {
  void loadEditorRenderer().then(runtime => runtime?.warm());
}

function subscribeToRenderer(onStoreChange) {
  let subscribed = true;
  loadEditorRenderer().then(() => { if (subscribed) onStoreChange(); });
  return () => { subscribed = false; };
}

function useGlassRenderer() {
  return React.useSyncExternalStore(subscribeToRenderer, () => rendererReady === true, () => false);
}

function subscribeToTheme(onStoreChange) {
  window.addEventListener(GLASS_APPEARANCE_EVENT, onStoreChange);
  window.addEventListener('storage', onStoreChange);
  return () => {
    window.removeEventListener(GLASS_APPEARANCE_EVENT, onStoreChange);
    window.removeEventListener('storage', onStoreChange);
  };
}

function useSiteTheme() {
  return React.useSyncExternalStore(subscribeToTheme,
    () => document.documentElement.dataset.glassTheme, () => undefined);
}

const rangeKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);

export function EditorRange({ id, className = '', label, hideLabel, onLabelDoubleClick, min, max, step = 1,
  value, onChange, disabled, onGestureStart, onGestureEnd, color, theme }) {
  const glass = useGlassRenderer();
  const siteTheme = useSiteTheme();
  const inputId = React.useId();
  const gesture = React.useRef(null);
  const endCallback = React.useRef(onGestureEnd);
  endCallback.current = onGestureEnd;
  const finish = React.useCallback(() => {
    if (!gesture.current) return;
    gesture.current = null;
    endCallback.current?.();
  }, []);
  const tracksGesture = Boolean(onGestureEnd);
  React.useEffect(() => {
    if (!tracksGesture) return undefined;
    const finishPointer = event => { if (gesture.current === event.pointerId) finish(); };
    window.addEventListener('blur', finish);
    window.addEventListener('pointerup', finishPointer);
    window.addEventListener('pointercancel', finishPointer);
    return () => {
      window.removeEventListener('blur', finish);
      window.removeEventListener('pointerup', finishPointer);
      window.removeEventListener('pointercancel', finishPointer);
      finish();
    };
  }, [finish, tracksGesture]);
  React.useEffect(() => {
    if (disabled) finish();
  }, [disabled, finish]);

  function begin(token) {
    if (!tracksGesture || gesture.current === token) return;
    finish();
    gesture.current = token;
    onGestureStart?.();
  }

  // Canvas drag math can emit binary rounding tails. Keep the persisted unit and precision.
  const precision = Math.max(...[min, max, step].map(number => (String(number).split('.')[1] || '').length));
  const update = next => {
    const rounded = Number(next.toFixed(precision));
    if (!disabled && rounded !== value) onChange(rounded);
  };

  return <fieldset id={id} className={`editor-range ${className}`} data-hide-label={hideLabel || undefined}
    title={onLabelDoubleClick ? '双击标签归零' : undefined} disabled={disabled}
    onDoubleClick={event => {
      if (!disabled && event.target.closest('label')) onLabelDoubleClick?.();
    }}
    onPointerDownCapture={event => {
      if (disabled) {
        event.stopPropagation();
        return;
      }
      if (event.button !== 0 || !event.isPrimary) return;
      if (!event.target.closest('[data-slot="slider-track"], input[type="range"]')) return;
      // The kit prevents pointerdown's default focus when starting its own drag.
      event.currentTarget.querySelector('input[type="range"]')?.focus({ preventScroll: true });
      begin(event.pointerId);
    }}
    onPointerUp={event => { if (gesture.current === event.pointerId) finish(); }}
    onPointerCancel={event => { if (gesture.current === event.pointerId) finish(); }}
    onLostPointerCapture={event => { if (gesture.current === event.pointerId) finish(); }}
    onKeyDownCapture={event => { if (!disabled && rangeKeys.has(event.key)) begin(event.code || event.key); }}
    onKeyUp={event => { if (gesture.current === (event.code || event.key)) finish(); }}
    onBlur={finish}>
    {glass ? <RangeSlider min={min} max={max} step={step} value={value} onChange={update} label={label}
      showValue={false} size="sm" color={color} theme={theme ?? siteTheme} />
      : <><label htmlFor={inputId}>{label}</label>
        <input className="editor-range-native" id={inputId} type="range" min={min} max={max} step={step}
          value={value} onChange={event => update(Number(event.target.value))} /></>}
  </fieldset>;
}

export function EditorToggle({ kind = 'checkbox', className = '', label, checked, disabled, onChange, color,
  labelSide, theme, name }) {
  const glass = useGlassRenderer();
  const siteTheme = useSiteTheme();
  const Control = kind === 'switch' ? Switch : Checkbox;
  return <div className={`editor-toggle ${className}`}>
    {glass ? <Control label={label} checked={checked} disabled={disabled} onChange={onChange}
      size="sm" color={color} labelSide={labelSide} theme={theme ?? siteTheme} name={name} />
      : <label className="editor-toggle-native" data-label-side={labelSide}>
        <input type="checkbox" role={kind === 'switch' ? 'switch' : undefined} checked={checked} name={name}
          disabled={disabled} onChange={event => onChange?.(event.target.checked)}
          onKeyDown={event => {
            if (kind !== 'switch' || event.key !== 'Enter') return;
            event.preventDefault();
            if (!event.repeat) onChange?.(!checked);
          }} />
        <span>{label}</span>
      </label>}
  </div>;
}
