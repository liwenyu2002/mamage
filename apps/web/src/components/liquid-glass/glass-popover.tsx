'use client'

// GlassPopover — a small surface its button unfolds into, right where the button is. The popover
// grows around the button (`over="edge"`: from its edge), thrown a little way by its own weight
// and coming up into place from below (`from="top"`: down from above),
// then settled. The button lets go of its label, its glass gives way to the card and the
// content fades up and comes into focus inside, moving with the glass. The light the press let in grows with it, and its shadow goes
// along. Closing is a calmer motion of its own: the content fades first, the surface slides back
// into the button, slowing as it lands, and the button's label comes back letter by letter
// (GlassPopup with `opening: 'morph'`, `glass-popup.tsx`).
//
//   <GlassPopover>
//     <GlassPopoverTrigger>Remind me</GlassPopoverTrigger>
//     <GlassPopoverContent>
//       <GlassPopoverTitle>Remind me</GlassPopoverTitle>
//       <GlassPopoverClose onClick={() => remind('1h')}>In an hour</GlassPopoverClose>
//       <GlassPopoverClose onClick={() => remind('tomorrow')}>Tomorrow morning</GlassPopoverClose>
//     </GlassPopoverContent>
//   </GlassPopover>
//
// UI SDK owns the behaviour (the top layer, positioning, focus, Escape, the outside press, ARIA);
// the kit's engine owns the material. Needs @ui-sdk/core and @ui-sdk/react.
// Without WebGL2 it is a plain frosted panel.

import { Popover, PopoverClose, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger, type PopoverProps } from '@ui-sdk/react/popover'
import { Children, createContext, useContext, type ComponentProps, type ReactElement, type ReactNode } from 'react'

import type { GlassTempo } from './engine'
import { GlassPopupAnchor, GlassPopupContext, GlassPopupSurface, OVER_CENTER, OVER_EDGE, spellLabel, useGlassPopup, type GlassPopupFrom } from './glass-popup'

export type GlassPopoverProps = PopoverProps & {
  /** Use a frosted CSS surface with a short transition and no live backdrop sampling. */
  rendering?: 'canvas' | 'css'
  /** Grow a single outline from the trigger, using the same spring as GlassMenu. */
  opening?: 'morph' | 'grow'
  /**
   * Which way the popover comes into place. `bottom` (default): the button is thrown up and the
   * popover comes up from below. `top`: it comes down from above. `anchor`: both axes grow
   * directly from the trigger without a throw.
   */
  from?: GlassPopupFrom
  /** `quick`: it opens in 250 ms and shuts in 200 (Emil Kowalski's timings for a list that opens), the same motion played faster. Default: the page's tempo (`setGlassTempo`), else `default`, the time it was made with. */
  tempo?: GlassTempo
  /** Resolution cap on software WebGL. Zero keeps the trigger and uses the CSS panel fallback. */
  softwarePanelPixelRatio?: number
  /** Multiplier for the surface's frost radius. The trigger keeps its own optics. */
  surfaceBlurScale?: number
  onRevealProgress?: (progress: number) => void
}

export type GlassPopoverTriggerProps = { children?: ReactNode; className?: string; asChild?: boolean } & Omit<ComponentProps<typeof PopoverTrigger>, 'children' | 'className' | 'render'>

export type GlassPopoverContentProps = {
  children?: ReactNode
  className?: string
  /**
   * Where the popover lies over its button. `center` (default): around it, the button in its
   * middle. `edge`: from the button's own edge, growing away from it (see `side`).
   */
  over?: 'center' | 'edge'
  /** With `over="edge"`: which way the popover grows from its button, down (`bottom`) or up (`top`). It flips when there is no room. */
  side?: 'top' | 'bottom'
} & Omit<ComponentProps<typeof PopoverContent>, 'children' | 'className' | 'render' | 'side' | 'inline'>

export type GlassPopoverCloseProps = {
  /** `icon`: a compact dismiss affordance with a 44 px target. Supply its accessible name. */
  variant?: 'quiet' | 'solid' | 'icon'
  className?: string
} & Omit<ComponentProps<typeof PopoverClose>, 'className' | 'render'>

/**
 * The popover lies over its button, whatever the button's height: UI SDK keeps that height on the
 * content (`--anchor-height`). Edge on edge, it is pulled back by all of it, from whichever side
 * it landed on. Centred, by half of it and then by half of its own height. Always with a
 * transform: UI SDK places the box as if it had none, while a margin it would take for its own
 * error and undo the moment the button moves (a hover's swell), a button's height off.
 */
const OVER = {
  center: OVER_CENTER,
  edge: OVER_EDGE,
}

const CssPopoverContext = createContext(false)
const SURFACE_CORNERS = 'rounded-[26px]'

const CSS_SURFACE = `
[data-glass-css] {
  margin: 0;
  background: var(--glass-fallback-fill, rgb(248 249 250 / .97));
  border: 1px solid var(--glass-line, rgb(0 0 0 / .1));
  box-shadow: var(--glass-floating-edge, inset 0 1px 0 rgb(255 255 255 / .55)), 0 12px 28px rgb(0 0 0 / .15);
  color: var(--glass-ink, #171717);
  transition: opacity 100ms ease-out, translate 120ms ease-out;
}
[data-glass-css='panel'] {
  box-shadow: var(--glass-floating-edge, inset 0 1px 0 rgb(255 255 255 / .55));
}
[data-glass-css]:is([data-starting-style], [data-ending-style]) {
  opacity: 0;
  translate: 0 -4px;
}
[data-glass-css][data-ending-style] { transition-duration: 100ms; }
[data-glass-css-trigger] {
  background: var(--glass-floating-material, rgb(255 255 255 / .6));
  border-color: var(--glass-control-line, rgb(0 0 0 / .1));
  box-shadow: var(--glass-floating-edge, inset 0 1px 0 rgb(255 255 255 / .55)), 0 2px 6px rgb(0 0 0 / .08);
  color: var(--glass-ink, #171717);
}
[data-glass-css-trigger]:is(:hover, [aria-expanded='true']) {
  background: var(--glass-control-hover, rgb(255 255 255 / .8));
}
@media (prefers-reduced-motion: reduce) {
  [data-glass-css] { transition: none; }
}
`

function CssPopoverStyles() {
  return <style href="liquid-glass-popover-css" precedence="default">{CSS_SURFACE}</style>
}

/** Use the CSS popover material for an information panel inside an existing layout. */
export function GlassPopoverPanel({ className = '', ...props }: ComponentProps<'aside'>) {
  return <>
    <CssPopoverStyles />
    <aside className={`${SURFACE_CORNERS} ${className}`} data-glass-css="panel" data-glass-skip="" {...props} />
  </>
}

export function GlassPopover({ rendering = 'canvas', ...props }: GlassPopoverProps) {
  if (rendering === 'canvas') return <CanvasPopover {...props} />
  const { children, opening, from, tempo, onRevealProgress, softwarePanelPixelRatio, surfaceBlurScale, ...options } = props
  return (
    <Popover {...options}>
      <CssPopoverStyles />
      <GlassPopupContext.Provider value={null}>
        <CssPopoverContext.Provider value={true}>{children}</CssPopoverContext.Provider>
      </GlassPopupContext.Provider>
    </Popover>
  )
}

function CanvasPopover({ children, opening = 'morph', from = 'bottom', tempo, onRevealProgress, softwarePanelPixelRatio, surfaceBlurScale, ...options }: Omit<GlassPopoverProps, 'rendering'>) {
  const popup = useGlassPopup({ opening, from, tempo, onRevealProgress, softwarePanelPixelRatio, surfaceBlurScale })
  return (
    <Popover {...options}>
      <GlassPopupContext.Provider value={popup}>
        <CssPopoverContext.Provider value={false}>{children}</CssPopoverContext.Provider>
      </GlassPopupContext.Provider>
    </Popover>
  )
}

/** The button that unfolds into the popover: Select's button, in Button's glass with its light and shadow. */
export function GlassPopoverTrigger({ children, className = '', asChild = false, ...rest }: GlassPopoverTriggerProps) {
  const popup = useContext(GlassPopupContext)
  const css = useContext(CssPopoverContext)
  if (asChild) return <PopoverTrigger render={Children.only(children) as ReactElement} {...rest} />
  return (
    <PopoverTrigger
      data-glass-host={css ? undefined : ''}
      data-glass-css-trigger={css ? '' : undefined}
      className={`inline-flex h-12 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border border-black/10 bg-white/60 px-5 text-[15px] font-medium whitespace-nowrap text-neutral-900 outline-none select-none focus-visible:ring-2 focus-visible:ring-glass-focus focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15 dark:bg-white/10 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900 [&_svg]:size-4 [&_svg]:shrink-0 ${className}`}
      {...rest}
    >
      {popup && <GlassPopupAnchor popup={popup} />}
      {/* One element: the label goes as the glass leaves, and its text comes back letter by letter. */}
      <span className="inline-flex items-center gap-[inherit]">{css ? children : spellLabel(children)}</span>
    </PopoverTrigger>
  )
}

/** The popover, around its button (`over="edge"`: from its edge) and centred on it unless `align` says otherwise. Its children are yours. Pass `sideOffset` to place it yourself. */
export function GlassPopoverContent({ children, className = '', over = 'center', side = 'bottom', align = 'center', sideOffset, ...rest }: GlassPopoverContentProps) {
  const popup = useContext(GlassPopupContext)
  const css = useContext(CssPopoverContext)
  return (
    <PopoverContent
      data-glass-popup={css ? undefined : ''}
      data-glass-css={css ? '' : undefined}
      data-glass-skip=""
      side={over === 'center' ? 'bottom' : side}
      align={align}
      sideOffset={sideOffset ?? 0}
      className={`group/glass w-72 max-w-[calc(100vw-1rem)] ${SURFACE_CORNERS} p-4 text-[15px] text-neutral-900 outline-none data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900 ${sideOffset === undefined ? OVER[over] : ''} ${className}`}
      {...rest}
    >
      {popup && <GlassPopupSurface popup={popup} />}
      {/* A group or a menu of your own inside the popover is not this popover's anchor. */}
      <GlassPopupContext.Provider value={null}>
        <div data-glass-list="" className="flex flex-col gap-3">
          {children}
        </div>
      </GlassPopupContext.Provider>
    </PopoverContent>
  )
}

/** Names the popover (an `h2`). */
export function GlassPopoverTitle({ className = '', ...rest }: { className?: string } & Omit<ComponentProps<typeof PopoverTitle>, 'className' | 'render'>) {
  return <PopoverTitle className={`px-1 text-base font-semibold tracking-tight ${className}`} {...rest} />
}

/** Says what the popover is for (a `p`). */
export function GlassPopoverDescription({ className = '', ...rest }: { className?: string } & Omit<ComponentProps<typeof PopoverDescription>, 'className' | 'render'>) {
  return <PopoverDescription className={`-mt-2 px-1 text-sm leading-relaxed opacity-70 ${className}`} {...rest} />
}

const CLOSE_BUTTON = 'inline-flex shrink-0 cursor-pointer appearance-none items-center justify-center rounded-full border-0 whitespace-nowrap outline-none transition-[background-color,scale] duration-150 select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-glass-focus active:scale-[0.97] motion-reduce:active:scale-100 [&_svg]:size-4 [&_svg]:shrink-0'
const ICON_CLOSE = 'relative size-11 bg-transparent p-0 text-inherit before:absolute before:inset-2 before:rounded-full before:bg-current/5 hover:before:bg-current/10 active:before:bg-current/15 [&_svg]:relative [&_svg]:opacity-75'

export function GlassPanelClose({ className = '', ...props }: ComponentProps<'button'>) {
  return <button type="button" className={`${CLOSE_BUTTON} ${ICON_CLOSE} ${className}`} {...props} />
}

/** A button that closes the popover; `onClick` runs as it does. */
export function GlassPopoverClose({ variant = 'quiet', className = '', ...rest }: GlassPopoverCloseProps) {
  const look = {
    quiet: 'h-10 gap-2 bg-current/10 px-5 text-sm font-semibold hover:bg-current/15',
    solid: 'h-10 gap-2 bg-neutral-900 px-5 text-sm font-semibold text-white hover:bg-neutral-800 group-data-[glass-tone=dark]/glass:bg-white group-data-[glass-tone=dark]/glass:text-neutral-900 group-data-[glass-tone=dark]/glass:hover:bg-neutral-200',
    icon: ICON_CLOSE,
  }[variant]
  return (
    <PopoverClose
      // A press lights the surface where it lands, as a choice in a menu does.
      data-glass-pick=""
      className={`${CLOSE_BUTTON} ${look} ${className}`}
      {...rest}
    />
  )
}

export default GlassPopover
