# Shared Glass UI

`apps/web/src/ui/glass.css` owns the production chrome material, thin rim,
readable surfaces, dark palette, and spring motion. `ui/Glass.jsx` owns
the clipped panel reveal, continuous account disclosure, and persistent viewer
display controls; `ui/glassAppearance.js` owns the shared, persistent appearance.

## Contract

- Use `data-glass="clear"` for navigation, toolbars and display controls.
- Use `data-glass="readable"` for text-heavy panels and dialogs.
- Open navigation, account and display-settings menus use readable material too.
  Do not increase the clear adapter's specificity with compound selectors inside
  `:is()`; use `:where()` for their conditions so readable/floating win the cascade.
- Use `data-glass-theme="dark"` on a containing surface, not on individual controls.
- Reuse `--glass-spring`, `--glass-duration` and `--glass-layout-ease` for motion.
- Keep content, media and tools in separate layout tracks. A panel's spring
  transform must remain inside `GlassReveal`; the toolbar spans the entire viewer.
- The information sidebar fills its grid track. Only its body scrolls; expanding
  descriptions or person observations must not inherit floating-caption height
  limits. Keep its heading outside that scrolling body.
- Do not animate backdrop blur, surface opacity or filters on entry. The display
  setting may change blur explicitly. Closed controls are inert; reduced motion
  disables transitions.
- Keep component CSS limited to layout and content. Existing-selector adapters
  in the library handle older components without duplicating material recipes.
- Use the shared `Modal` header and footer for workflow dialogs. Put the
  primary action in `onOk` or `footer`, not at the end of a scrolling form.
  Both portal and native dialogs use the existing readable glass material and
  theme blur. Only the shared no-compositor fallback uses the high-opacity fill.
  Keep header, body and footer on one surface; avoid separate opaque bands.
- Use `Button`, `Input` / `TextArea`, `GlassSelect` and `SegmentedControl`
  for ordinary workflow controls. The control tokens own borders, focus,
  selected states and theme colors. Use translucent fields and the existing
  neutral capsules; do not add local button skins to forms. Destructive
  confirmations use the danger variant and name the action explicitly.
- Native focus rings, disabled/error states, and permission checks remain intact.
- Headers with dropdown children render their material on a pseudo-element;
  applying backdrop blur to the parent prevents the dropdown seeing the page.
  Expanding display settings reserves header space instead of covering controls.
- Desktop `GlassAccountMenu` uses one glass surface for the trigger and menu. Its reserved
  slot prevents navigation reflow while the surface stretches left and unfolds
  down. The body stays mounted for the reverse animation but is inert when closed.
  Never add a second backdrop inside this surface. The compact mobile variant
  keeps a fixed circular trigger and unfolds a separate, token-based glass menu
  below it; the menu must not increase header height or cover the other triggers.

## Preserved Surfaces

The existing stacked folder geometry, classic folder glyphs/column browser, album
preview images and folder hover interactions remain unchanged. Their light-theme
`--liquid-glass-*` tokens in `liquidGlass.css` are retained; dark mode adapts the
surfaces and text without changing stored folder styles, workspace state or roles.
The prototype's sample data and routes are not deployed.

Display preferences apply to the whole site and retain the existing
`mamage-viewer-appearance` key for compatibility. The saved theme is applied to
the HTML root before React mounts, including portal dialogs and login pages.
Header and viewer settings both change the same appearance. Changes synchronize
across mounted surfaces and browser tabs, including in-memory updates when storage
is blocked. `ui/darkTheme.css` adapts legacy content surfaces and controls; media
pixels, folder geometry and preview interactions are never recolored or inverted.
On mobile layouts (up to 768px), album creation and uploads use tap-to-select
controls without drag/drop targets or hints. Desktop file drops remain enabled.
Run `npm --prefix apps/web run test:mobile-upload` after building to check file
selection, preview retention, removal and timeline assignment in both themes.
`ui/navigation.css` owns the separated navigation/search/account capsule layout,
not a second material system. At 1024px and below, the header stays on one 40px
row. The account trigger shows the first character, with the full name and
workspace in its menu. Home/navigation, create-album and appearance controls
are compact circles. Album names truncate; opening one expands its grid track
while search contracts to an icon. The same album surface unfolds downward:
its title wraps in place and metadata follows underneath, without a duplicate
heading or nested glass panel. Only the closed 40px slot participates in layout.
The mounted content is measured for smooth height transitions and is inert when
closed. Focusing search reverses the allocation.
Dropdowns are viewport-bounded, keyboard-dismissible, mutually exclusive and
inert when closed. Full album titles remain available in the expanded heading.
Search stays around 340px (maximum 360px); unused wide-screen space stays blank.

Embedded browsers may predate `:has`, container units and dynamic viewport units.
Header columns must follow explicit rendered-button state, not `:has`. Keep `vh`
fallbacks for viewport-bounded menus. Folder previews use native container units
where supported; older engines measure each card with a cleaned-up ResizeObserver.
Do not leave absolute-positioned previews at their images' intrinsic dimensions.
Unsupported `color-mix` needs a feature-gated background fallback, including child
folder shells; variables can defer invalid-value detection past the cascade.

`ui/glassCompatibility.js` runs before React mounts. Mobile DingTalk and engines
without CSS backdrop-filter support set `html[data-glass-fallback="true"]`.
CSS syntax support cannot verify the embedded compositor actually paints blur.
In this mode shared clear/readable/floating tokens use a 97% opaque surface and
disable backdrop filtering, retaining the same edges, shadows and motion. Normal
browsers keep the original glass. The CSS-only unsupported-filter fallback and
nested light/dark themes use the same tokens; portals inherit the root mode.

## Verification

After `npm run build`, run from `apps/web`:

```sh
node scripts/test-glass-library-browser.cjs
node --test scripts/test-glass-compatibility.cjs
node scripts/test-glass-fallback-browser.cjs
node scripts/test-media-viewer-browser.cjs
MAMAGE_VIEWER_QA_DETAILS=1 node scripts/test-media-viewer-browser.cjs
node scripts/test-folder-sharing-browser.cjs
npm run test:user-name-browser
MAMAGE_NAV_TEST_URL=http://127.0.0.1:5197 npm run test:mobile-nav
npm run test:embedded-webview
MAMAGE_WEBVIEW_EXECUTABLE=/path/to/chromium-104 npm run test:embedded-webview
```

Set `MAMAGE_GLASS_BASELINE_DIST` to a pre-change web build for exact computed-style
comparison of both folder variants at 320, 390, 900 and 1440 pixels. Optional
`MAMAGE_GLASS_QA_DIR` saves screenshots. Browser tests use isolated local fixtures,
never live storage mutations.

The embedded-browser regression runs against the built app with isolated API and
large-image fixtures. Run it in both current Chromium and an actual older engine
(Chromium 104 reproduces the DingTalk layout failure); changing the user agent
alone does not test CSS support. It covers 320/390px, create permissions, nested
folders, resize, menus and album-title expansion. `MAMAGE_WEBVIEW_QA_DIR` saves
screenshots; `MAMAGE_WEBVIEW_TEST_URL` can check deployed static assets while all
API calls remain mocked.
