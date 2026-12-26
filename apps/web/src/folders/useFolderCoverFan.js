import React from 'react';

const supportsDepth = typeof CSS !== 'undefined' && CSS.supports('translate', '0 0 1px');

// The cover under a mouse can differ from the button that receives the click because the covers overlap.
export default function useFolderCoverFan(count, { blocked, onOpen, onDirectOpen }) {
  const card = React.useRef(null);
  const stage = React.useRef(null);
  const footer = React.useRef(null);
  const buttons = React.useRef([]);
  const bounds = React.useRef(null);
  const pointer = React.useRef('mouse');
  const selected = React.useRef(0);
  const pending = React.useRef(0);
  const frame = React.useRef(null);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const [expanded, setExpanded] = React.useState(false);
  const [folderTarget, setFolderTarget] = React.useState(false);

  const select = React.useCallback(index => {
    if (selected.current === index) return;
    selected.current = index;
    setActiveIndex(index);
  }, []);
  const cancelFrame = React.useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);
  const collapse = React.useCallback(() => {
    cancelFrame();
    setExpanded(false);
  }, [cancelFrame]);
  function targetFolder() {
    if (expanded) setFolderTarget(true);
    collapse();
  }
  const fit = React.useCallback(() => {
    const element = card.current;
    const coverStage = stage.current;
    if (!element || !coverStage) return;
    const rect = element.getBoundingClientRect();
    bounds.current = coverStage.getBoundingClientRect();
    const main = element.closest('.acp-main')?.getBoundingClientRect();
    const atScreenEdge = Math.min(rect.left, window.innerWidth - rect.right) < 40;
    const atColumnEdge = main && Math.min(rect.left - main.left, main.right - rect.right) < 40;
    const style = element.style;
    style.setProperty('--fan-open-spread', atScreenEdge ? '22%' : atColumnEdge ? '28%' : '43%');
    style.setProperty('--fan-open-angle', atScreenEdge ? '5deg' : atColumnEdge ? '12deg' : '15deg');
    style.setProperty('--fan-active-extra', atScreenEdge ? '1%' : '4%');
    style.setProperty('--fan-edge-scale', atScreenEdge ? '1.04' : '');
  }, []);
  React.useEffect(() => {
    cancelFrame();
    select(Math.min(selected.current, Math.max(0, count - 1)));
    if (!count) collapse();
  }, [count, cancelFrame, select, collapse]);
  React.useEffect(() => cancelFrame, [cancelFrame]);
  React.useEffect(() => {
    if (blocked) collapse();
  }, [blocked, collapse]);
  React.useEffect(() => {
    if (!expanded) return;
    const outside = event => { if (!card.current?.contains(event.target)) collapse(); };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', fit);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', fit);
    };
  }, [expanded, collapse, fit]);

  function scrub(event, immediate = false) {
    if (blocked || event.pointerType !== 'mouse' || !count || !bounds.current?.width) return;
    const fraction = (event.clientX - bounds.current.left) / bounds.current.width;
    pending.current = Math.max(0, Math.min(count - 1, Math.floor(fraction * count)));
    if (immediate) {
      cancelFrame();
      select(pending.current);
    } else if (frame.current === null && pending.current !== selected.current) {
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        select(pending.current);
      });
    }
  }
  function show(index) {
    if (!expanded) fit();
    cancelFrame();
    select(index);
    setExpanded(true);
  }
  function keyDown(event) {
    if (blocked) return;
    if (event.key === 'Escape') {
      collapse();
      footer.current?.focus();
      return;
    }
    const focused = buttons.current.indexOf(event.target);
    if (focused < 0 || !count) return;
    const next = { Home: 0, End: count - 1, ArrowRight: (focused + 1) % count,
      ArrowLeft: (focused + count - 1) % count }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons.current[next]?.focus();
  }
  function coverProps(index) {
    const position = count <= 1 ? 0 : index / (count - 1) * 2 - 1;
    const active = expanded && index === activeIndex;
    return {
      ref: element => { buttons.current[index] = element; },
      'aria-pressed': active,
      style: { '--fan-position': position, '--fan-arc': Math.abs(position), '--fan-depth': 10 + count - index,
        zIndex: supportsDepth ? undefined : active ? 30 : 10 + count - index },
      onFocus(event) {
        if (!blocked && event.currentTarget.matches(':focus-visible')) show(index);
      },
      onClick(event) {
        if (blocked) return;
        if (onDirectOpen) { onDirectOpen(); return; }
        const keyboard = event.detail === 0;
        if (!keyboard && pointer.current === 'touch' && (!expanded || selected.current !== index)) {
          show(index);
          return;
        }
        onOpen(!keyboard && expanded && pointer.current === 'mouse' ? selected.current : index);
      },
    };
  }
  return { expanded, folderTarget, activeIndex, targetFolder, collapse, coverProps,
    cardProps: {
      ref: card, onKeyDown: keyDown,
      onPointerDown: event => { pointer.current = event.pointerType; },
      onPointerLeave(event) {
        if (event.pointerType === 'mouse') { collapse(); setFolderTarget(false); }
      },
      onBlur(event) {
        if (!event.currentTarget.contains(event.relatedTarget)) collapse();
      },
    },
    stageProps: {
      ref: stage,
      onPointerEnter(event) {
        if (blocked || !count || event.pointerType !== 'mouse') return;
        fit();
        setFolderTarget(false);
        setExpanded(true);
        scrub(event, true);
      },
      onPointerMove: scrub,
    },
    footerProps: { ref: footer, onFocus: collapse,
      onPointerEnter(event) { if (event.pointerType === 'mouse') targetFolder(); },
    },
  };
}
