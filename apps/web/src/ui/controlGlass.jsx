import React from 'react';
import { GlassLayer, lightGlass } from '../components/liquid-glass/glass-layer';

export function ControlGlass({ enabled = true, material = 'tinted', tint, blur }) {
  return enabled ? <GlassLayer material={material} tint={tint} blur={blur} swell={false} pull={false} /> : null;
}

export function FixedGlassButton({ children, glassEnabled = true, glassMaterial, glassTint, glassBlur,
  onDemand = false, glassActive = false, onClick, ...props }) {
  const [interacting, events] = useControlGlass(props);
  const glass = glassEnabled && !props.disabled && (!onDemand || interacting || glassActive);

  return (
    <button {...props} {...(onDemand ? events : {})} data-glass-host={glass ? '' : undefined}
      onClick={(event) => {
        if (glass) lightGlass(event.currentTarget);
        onClick?.(event);
      }}>
      <ControlGlass enabled={glass} material={glassMaterial} tint={glassTint} blur={glassBlur} />
      {children}
    </button>
  );
}

// Repeated actions only allocate a canvas while a pointer or the keyboard is on them.
export function useControlGlass(props) {
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);

  return [hovered || focused, {
    onPointerEnter(event) {
      props.onPointerEnter?.(event);
      if (event.pointerType !== 'touch') setHovered(true);
    },
    onPointerLeave(event) {
      props.onPointerLeave?.(event);
      setHovered(false);
    },
    onFocus(event) {
      props.onFocus?.(event);
      setFocused(event.currentTarget.matches(':focus-visible'));
    },
    onBlur(event) {
      props.onBlur?.(event);
      setFocused(false);
    },
  }];
}
