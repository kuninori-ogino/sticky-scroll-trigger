# StickyScrollTrigger

A ScrollTrigger helper that uses native `position:sticky` instead of GSAP pinning.

> ScrollTrigger is part of GSAP®, a Webflow product. This project is an independent, unofficial helper and is not affiliated with or endorsed by Webflow.

The only dependency is GSAP's ScrollTrigger types.

- Pin multiple scenes in sequence, sharing a single container (no gap opens up from adjacent elements scrolling away while one is pinned)
- Pinning is handled 100% by the browser's `position:sticky`; GSAP only tweens the effect's own properties while the freeze window is active
- The "section below rises up and covers the section above" effect (overlap scroll) is achieved without changing document height
- Same-page anchor links, `scrollIntoView` and `:target` land where they should, with no code on your side (see [Same-page links](#same-page-links))

See the repository's `demo/index.html` + `demo/src/main.ts` for a live example, and `ARCHITECTURE.md` for why nested sticky was chosen over `pin`, and how it works internally.

## Demo

The [CodePen demo](https://codepen.io/editor/kuninori-ogino/pen/01a083a9-37ab-79e1-a955-cc97d7957f45) shows each effect running.

## Requirements

| requirement      | description                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GSAP             | `^3.13.0`, with the `ScrollTrigger` plugin already registered via `gsap.registerPlugin`                                                                     |
| TypeScript       | Optional. The published `.d.ts` uses GSAP's global types (`ScrollTrigger.Vars`); plain JavaScript projects can `import` the same `dist/` build without them |
| Browser          | Must support `position:sticky` (no `overflow:hidden`/`auto`/`scroll` on an ancestor inside `body`, nor on `body` once `html`'s isn't `visible`)             |
| Scroll direction | Vertical scrolling only (`horizontal` is not supported)                                                                                                     |
| Module system    | ESM only (`import`) or a `<script>` tag via the global build; CommonJS (`require`) is not supported                                                         |

This module is tested against 3.13.0 through 3.15.1, and the notes below on what raw GSAP itself does were measured there. A later 3.x satisfies the peer range but is untested.

## Installation

```bash
npm install gsap@3 sticky-scroll-trigger
```

`gsap` (with its `ScrollTrigger` plugin) is a peer dependency; register the plugin yourself (see [Usage](#usage) below).

For plain `<script>` usage without a bundler, an IIFE build is also published, exposing `window.StickyScrollTrigger`:

```html
<script src="https://cdn.jsdelivr.net/npm/sticky-scroll-trigger@0.21.0/dist/StickyScrollTrigger.global.min.js"></script>
```

Consumers should only rely on the exports of `sticky-scroll-trigger` (or `window.StickyScrollTrigger` for the global build). The internal modules under `src/` are not part of the public API.

## Usage

Pick a single "shared container" that wraps all the scenes you want to pin, and create a `StickyScrollTrigger` instance for its selector.

```html
<div class="container">
  <div class="container__inner">
    <section class="scene">...</section>
    <section class="filler">...</section>
    <section class="overlapScroll__trigger">...</section>
    <section class="overlapScroll__cover">...</section>
  </div>
</div>
```

```ts
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import StickyScrollTrigger from "sticky-scroll-trigger";

gsap.registerPlugin(ScrollTrigger);

const sticky = new StickyScrollTrigger(".container__inner");

// Scene effect. This just builds and returns the Vars passed to
// scrollTrigger, so writing the tween itself is just ordinary GSAP.
gsap.fromTo(
  scene,
  { opacity: 0 },
  {
    opacity: 1,
    scrollTrigger: sticky.createStickyTrigger({
      trigger: scene,
      start: "center center",
      end: "+=100%",
      scrub: true,
    }),
  },
);

// Overlap scroll effect. No tween involved, so pass it straight to ScrollTrigger.create().
ScrollTrigger.create(
  sticky.createOverlapScroll({ trigger: ".trigger", cover: ".cover" }),
);

// Call once, after all registrations are done.
sticky.refresh();
```

Registration order doesn't matter. `refresh()` sorts trigger elements by DOM order internally and builds the nesting from that, so you're free to register different effect types in separate loops. After the page has loaded (on a client-side route change, say), this holds from the frame after GSAP first measures the new triggers: as GSAP does after creating a pin, a ScrollTrigger made from a `createStickyTrigger` or `createOverlapScroll` result queues a `ScrollTrigger.refresh()` for that frame, which waits for a scroll in progress to end.

### Calling refresh

`createStickyTrigger`/`createOverlapScroll` do not call `refresh()` automatically. Call it once after registration. Resize/load are already covered via GSAP's `refreshInit`, so manual calls are mainly for non-resize layout changes (for example, content height changes).

`debounce` isn't provided by this library or GSAP. Bring your own (e.g. lodash's `debounce`) or use a minimal version like this:

```ts
const debounce = <Args extends unknown[]>(
  fn: (...args: Args) => void,
  wait: number,
) => {
  let timer: ReturnType<typeof setTimeout>;
  return (...args: Args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
};

const debouncedRefresh = debounce(() => {
  ScrollTrigger.refresh(); // runs refresh() first, via refreshInit
}, 100);

if (document.scrollingElement) {
  new ResizeObserver(() => debouncedRefresh()).observe(
    document.scrollingElement,
  );
}
```

Order matters: `refresh()` must run before `ScrollTrigger.refresh()`, or GSAP may read stale freeze-window values.

This binding is automatic as soon as you register at least one `createStickyTrigger`/`createOverlapScroll`/`createStickyPin` result with ScrollTrigger.

If you only use `createResolvedTrigger`/`resolveScrollPosition`, auto-binding has nothing to attach to, so bind manually:

```ts
ScrollTrigger.addEventListener("refreshInit", () => sticky.refresh());
```

Avoid debounce logic that assumes it runs before GSAP's 200ms delay. Use `refreshInit` binding.

## React / Vue

Create the instance once the component's elements are in the document, and tear it down with the component. With React, do both in `useGSAP()`, which reverts the layers and pins registered in its callback:

```ts
const root = useRef<HTMLDivElement>(null);

useGSAP(
  () => {
    const sticky = new StickyScrollTrigger(root.current!);
    // createStickyTrigger(), createOverlapScroll(), createStickyPin() ...
    sticky.refresh();
    return () => sticky.destroy();
  },
  { scope: root },
);
```

With Vue, create it in `onMounted()` inside a `gsap.context()`, and call the context's `revert()` and then `destroy()` in `onUnmounted()` or `onBeforeUnmount()`:

```ts
const root = ref<HTMLDivElement | null>(null);
let ctx: gsap.Context;
let sticky: StickyScrollTrigger;

onMounted(() => {
  ctx = gsap.context(() => {
    sticky = new StickyScrollTrigger(root.value!);
    // createStickyTrigger(), createOverlapScroll(), createStickyPin() ...
    sticky.refresh();
  });
});
onUnmounted(() => {
  ctx.revert();
  sticky.destroy();
});
```

Unmounting works at rest and mid-scroll, under React's `StrictMode` too. Call `destroy()` there, even though the revert kills every layer and pin and a `gsap.matchMedia()` setup can leave it out (see [`destroy()`](#destroy)). Without it, React can throw where the shared container is the component's top element. Like GSAP's `pin: true`, the library moves elements into wrappers the framework doesn't know about, so the framework must not change the DOM next to them while the instance is built:

- Don't insert an element directly before one the library wraps: a pin's `trigger`, a cover's `trigger` and the siblings before it, or the shared container in its parent once the instance has a `createStickyTrigger` layer. The framework looks for these where they no longer are, and throws: React unmounts the app, and Vue leaves the page half updated. The Next.js App Router inserts an element before a page's first element on some client-side navigations to the page (one that wasn't prefetched, say, as none are in `next dev`) and, with `cacheComponents`, on every one away from it. With the shared container there, Next.js shows an error page, as with GSAP's `pin: true` on that element: put the container inside an element of its own
- Don't remove a wrapped element (by rendering it conditionally, say) unless the component that creates the instance unmounts with it. React throws, and Vue leaves the wrapper behind, empty. Other elements inside the shared container can change (call `ScrollTrigger.refresh()` after, see [Calling refresh](#calling-refresh)), but a layer whose `trigger` is removed stays registered, and a `createStickyTrigger` one keeps its dwell as empty scroll, until it's killed
- Don't reorder a keyed list of pin triggers. React moves the elements out of their wrappers and leaves the wrappers empty, and Vue throws, as both do with GSAP's pin-spacers

To change those parts of the page, give the component that creates the instance a new `key` in the same update, so that it unmounts and mounts again. `useGSAP()`'s `revertOnUpdate` doesn't help here, since React changes the DOM before it reverts.

## API

### `new StickyScrollTrigger(root, options?)`

Creates an instance that treats `root` (a selector string or `HTMLElement`) as the shared container. Everything documented below is an instance method on it, apart from the static [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances), which resolves a position across more than one instance. Throws if the shared container can't be found. A `createStickyTrigger` layer wraps the shared container, so it needs one inside `<body>`: on `<body>` itself `createStickyTrigger` throws, though covers and pins work, and `<html>` isn't supported.

| option                     | default  | description                                                                                                                                                                                                                                |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scrollMarginTargets`      | `'[id]'` | Which elements inside the shared container get their `scroll-margin-top` kept in sync (see [Same-page links](#same-page-links)). `null` disables it entirely                                                                               |
| `nestedStickyOptimization` | `'auto'` | Lays out sticky elements far from their range as `position: relative` (see [Nested sticky performance](#nested-sticky-performance)). `'auto'` turns it on only where the library expects a gain, `'always'` on every engine, `'off'` never |

Call them on the instance (`sticky.createStickyTrigger(...)`) rather than destructuring them out: a destructured method loses its `this` binding.

Like `root`, every `trigger`/`endTrigger`/`cover` option below also accepts a CSS selector string (in addition to an `HTMLElement`), resolved via `document.querySelector`, the same as GSAP ScrollTrigger's own `trigger`/`endTrigger`. Throws an error if the selector matches no elements. In plain JavaScript, a `NodeList` or an array gives its first element, as in GSAP, and a ref object throws: pass the element it holds (`ref.current`).

Every `endTrigger`, and the `trigger` of `createStickyTrigger` and `createResolvedTrigger`, can be an SVG element too. An element inside an `<svg>` is read where it's painted, as in GSAP, so a tween that moves or scales it can move the window, and a rotated, skewed or scaled-to-0 `<svg>` puts the window off. Every method but `createResolvedTrigger` reads it before GSAP reverts scrubbed tweens, so those move the window on each refresh mid-page. Use the `<svg>` itself instead, which is read where it's painted only if it has a `translate`, `rotate` or `scale` property of its own (a 2D `transform` is fine) or is inside an element that's rotated, skewed, flipped, scaled to 0 or scrolled on its own.

`trigger` is required by every method here, unlike GSAP's own: a plain ScrollTrigger can leave it out and take its range from `start`/`end` alone. Every method here either wraps `trigger` or measures from it, so there is nothing to work from without one.

### `createStickyTrigger(options)`

Registers a layer that pins a scene and advances its effect, and returns `ScrollTrigger.Vars`. Pass the return value as a tween's `scrollTrigger`. ScrollTrigger options (`scrub`, `markers`, `onUpdate`, etc.) pass through as-is, except for the exclusions in the table below.

| rejected option                                                                                      | reason                                                                               |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `trigger` / `start` / `end` / `endTrigger`                                                           | This module derives these itself from the freeze window                              |
| `pin` / `pinSpacing` / `anticipatePin` / `pinnedContainer` / `pinReparent` / `pinSpacer` / `pinType` | Pinning is handled by `position:sticky`, not GSAP pinning, so these have no effect   |
| `horizontal` / `scroller` / `containerAnimation`                                                     | This module assumes vertical, window-based scrolling; setting these shifts positions |

Nested Scene layers are accounted for automatically, so `pinnedContainer` isn't needed (see [End syntax](#end-syntax)).

`refreshPriority` passes through and still sets the order GSAP refreshes its triggers in, but no layer's window changes: this module works out every window, in the orders [End syntax](#end-syntax) describes, before GSAP refreshes any trigger.

You can specify `onKill`, `invalidateOnRefresh`, and `onRefreshInit`; the module also uses them internally. `invalidateOnRefresh` defaults to `true` (GSAP defaults to `false`) so function-valued tween props are re-measured on refresh, and an explicit value is respected. Freeze-window tracking is independent of the flag, so `invalidateOnRefresh: false` won't break it.

With `invalidateOnRefresh: true`, a GSAP refresh (load, resize) while the scroll is inside the layer's window also runs `onEnter` and `onToggle` again and restarts a `toggleActions: 'restart …'` tween, unless it changes the layer's `progress` (a resize with `vh` sections, say). Pass `false` to avoid this, but then function-valued tween props aren't re-measured.

Inside GSAP's own refresh, a layer's `onRefreshInit` runs `refresh()` again only when that layer has its own callback or the DOM has changed since the last run. A change another listener makes between the layers through a variable or a stylesheet's rules alone shows in the next refresh.

| option       | default        | description                                                                                                                                                                                                                                               |
| ------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trigger`    | (required)     | The scene element to pin and animate. Must be inside the shared container; throws otherwise                                                                                                                                                               |
| `start`      | `'top top'`    | Where the scene lands in the viewport while pinned (same idea as sticky's CSS `top`). Same default GSAP itself uses for a pinned trigger. See [position syntax](#position-syntax)                                                                         |
| `end`        | `'bottom top'` | End of the freeze window. Auto-detects between a dwell distance and a position clause (see [end syntax](#end-syntax)). Same default GSAP uses too: dwell for the trigger's own height plus the dwell of the scenes nested inside it, not a fixed distance |
| `endTrigger` | `trigger`      | Reference element when `end` uses position-clause syntax. Must be inside the shared container (see below)                                                                                                                                                 |

### `createOverlapScroll(options)`

Registers an overlap-scroll effect (`trigger` gets pinned while its siblings from `cover` onward scroll normally and rise up to cover it) and returns `ScrollTrigger.Vars`. No tween or dwell spacer is created. Since the return value only describes the freeze window, the effect works even without passing it to `ScrollTrigger.create()`, unless you need `markers` or callbacks. `invalidateOnRefresh` defaults to `true` here too, so `onEnter` and `onToggle` can run again at a GSAP refresh (see [`createStickyTrigger`](#createstickytriggeroptions)).

| option       | default                  | description                                                                                                                                                                                                 |
| ------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trigger`    | (required)               | The element that gets pinned and covered. Must be inside the shared container; throws otherwise. Its own parent, which doesn't have to be the container itself, bounds how far the rise can run (see below) |
| `cover`      | `trigger`'s next sibling | The first element of the covering side; this and all following siblings cover together. Must share the same parent as `trigger` (see [Constraints and caveats](#constraints-and-caveats))                   |
| `start`      | `'bottom bottom'`        | Pinned position of `trigger`. See [position syntax](#position-syntax). Unlike `createStickyTrigger`'s `start`, this doesn't support an absolute scroll position (a bare number): it throws instead          |
| `end`        | `null` (auto-computed)   | End of the freeze window. When `null`, or a function returning `null`, computed automatically as "the distance until `cover`'s top edge reaches the top of the viewport"                                    |
| `endTrigger` | `trigger`                | Reference element when `end` uses position-clause syntax                                                                                                                                                    |

`start` and `end` are the two defaults this module doesn't take from GSAP, which pins at `'top top'` and ends at `'bottom top'`. The rise needs `cover` to begin off screen: pinned at the viewport's top, a `trigger` shorter than the viewport leaves the covering side already showing underneath it. `'bottom bottom'` rests `trigger` against the viewport's bottom edge instead, and the auto `end` measures the rise from there. While `cover` is `display: none` (a `<script>`, say, or a section hidden at a breakpoint), the auto `end` goes by the next sibling shown. With an absolutely positioned or fixed element right after `trigger`, pass the next section as `cover`: measured from such an element, the auto `end` can come out as early as `start`, so a scrubbed effect jumps to its end.

A `trigger` shorter than the viewport that also sits within a viewport height of the document top makes that default resolve to a negative freeze-window start, so part of the rise plays before scroll 0. The freeze window is not clamped here; see [Position syntax](#position-syntax) for why and how to avoid it.

`createOverlapScroll` sets `position`/`z-index` on the covering side only where they compute to `static`/`auto`, so it never overrides other values, and restores its changes on GSAP `kill()`. The restore puts back the element's own inline value, `!important` included, and only while the property still holds the value the lift wrote, so a different value you set on the covering side afterwards (a `gsap.set()`, say) survives.

Every [`refresh()`](#refresh) runs that check again over the covering side as it stands: it raises an element added since, and hands back a property your own CSS has turned on in the meantime. Where the covering side holds a `createStickyPin` `trigger`, the pin's own wrapper rises in its place and the pinned element is left alone.

The lift gives every element of the covering side that has no `z-index` the same `z-index` of 1, so whatever runs out of one of them over a later one is hidden there, however high its own `z-index`: a dropdown or tooltip past a section's bottom edge, a `position: fixed` element rendered inside it, or a [`createStickyPin`](#createstickypinoptions) pin sticking over the next section. Give the element it runs out of a `z-index` of 2 or more, below a fixed header's: the child of `trigger`'s parent, not an element inside it, or, for a pin whose `trigger` is that child, a `div` of your own around `trigger`. A `z-index` turned on later (a class added while a menu is open) takes over only at the next `refresh()`, as above, unless it's `!important`. Everything in that element then stays under the header too, so render a modal, or anything else meant to cover the page, outside `trigger`'s parent. Rendering into `body`, as many UI libraries do, works unless `body` is that parent.

#### Room for the rise

Pinning here is plain `position:sticky`, and the browser keeps a sticky element stuck only until its containing block's bottom edge catches up with it. That containing block is `trigger`'s own parent, not the shared container:

```
trigger's parent's bottom edge - trigger's bottom edge  >=  end - start - dwell
```

`dwell` is that of any Scene layer freezing mid-rise: it holds the whole container, `cover` and the parent included, so it uses no room. With the auto `end`, `end - start - dwell` is where `cover`'s top edge sits when the freeze starts: `start`'s pinned offset, plus `trigger`'s own height, plus any gap between the two. Under the defaults (`start: 'bottom bottom'`, `cover` directly after `trigger`) it comes to one viewport height; a `trigger` taller than the viewport, pinned near the top, needs more.

With less room than that, the browser releases the wrapper mid-rise: `trigger` scrolls away before `cover` has covered it, at a point that moves with the window size, since the requirement scales with the viewport while the room doesn't. Content after `trigger`'s parent never counts, however long the page is. Add the missing height below `trigger` (a taller `cover`, or a spacer after it), or keep the sections that follow inside the same parent rather than wrapping just `trigger` and `cover` in a box.

#### Delaying the rise

`cover` starts rising as soon as the freeze window opens, so a scrubbed effect on `trigger` plays out underneath it. To let the effect finish first, put a Scene layer in front of the cover layer: freezing one freezes the whole shared container, `cover` included, and the scene's dwell doubles as the hold. Since the two layers can't share a trigger element, the cover layer gets a zero-height marker between the scene and `cover`:

```html
<div class="container__inner">
  <section class="scene">...</section>
  <div class="hold" style="height: 0"></div>
  <section class="cover">...</section>
</div>
```

```ts
gsap.fromTo(
  ".scene",
  { opacity: 0 },
  {
    opacity: 1,
    scrollTrigger: sticky.createStickyTrigger({
      trigger: ".scene",
      start: "bottom bottom",
      end: "+=800",
      scrub: true,
    }),
  },
);

ScrollTrigger.create(
  sticky.createOverlapScroll({
    trigger: ".hold",
    cover: ".cover",
    start: "bottom bottom",
  }),
);
```

The rise picks up where the scrub ends, with no arithmetic on your side, because `refresh()` adds a Scene layer's dwell to a cover layer's freeze window whenever the scene freezes first, including one that freezes just as the rise would begin.

The marker sits on the scene's bottom edge, so one `'bottom bottom'` describes both layers and nothing moves at the handover. The scene pins with that edge on the viewport's bottom, and `cover`, which begins there, stays just off screen for the whole hold. Pin the scene anywhere else and you have to reconcile the two clauses by hand, since a zero-height marker resolves any clause to a plain viewport position. Its `start` has to name wherever the scene's bottom edge sits while pinned, or `trigger` jumps.

The marker is the cover layer's `trigger`, so [the room](#room-for-the-rise) the rise needs is measured below it, not below the scene.

### `createStickyPin(options)`

Pins small elements (badges, labels, etc.) with plain `position:sticky` (pinning handled entirely by CSS, not GSAP). Pinning starts when `trigger` reaches its sticky position and releases when `endTrigger` reaches the `end` clause. This is independent of Scene/Cover layers and works the same inside or outside the shared container. The only `trigger` it rejects is one that encloses the container (see [Constraints and caveats](#constraints-and-caveats)).

Because pinning is handled by CSS, the returned `ScrollTrigger.Vars` does not define GSAP `start`/`end`; it exists for hooks such as `onKill`/`onRefreshInit`. Pass it to `ScrollTrigger.create()` if you want automatic cleanup and auto refresh-binding. Callbacks you add to it (`onToggle`, `onUpdate`, say) run on GSAP's default window for `trigger`, from `'top bottom'` to `'bottom top'`, measured as GSAP measures any trigger: inside the shared container it leaves out the dwell of Scene layers that freeze before `trigger` arrives, and its end leaves out the pin's hold. As GSAP does after creating a pin, `ScrollTrigger.create()` with it queues a `ScrollTrigger.refresh()`, which waits for a scroll in progress to end.

```ts
const sticky = new StickyScrollTrigger(".container__inner");

// badge can be inside the shared container. Stays pinned until sectionEnd is reached.
// getHeaderHeight() is your own function (not part of this library) that returns the
// current header height in px.
ScrollTrigger.create(
  sticky.createStickyPin({
    trigger: ".badge",
    top: () => getHeaderHeight() + 20,
    endTrigger: ".sectionEnd",
    end: "top top",
  }),
);

sticky.refresh();
```

| option       | default        | description                                                                                                                                                                                      |
| ------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `trigger`    | (required)     | The element to pin and show                                                                                                                                                                      |
| `start`      | `'top top'`    | Where `trigger` lands in the viewport while pinned, in [position syntax](#position-syntax), so the element's own side counts too (`'bottom bottom'` rests it against the viewport's bottom edge) |
| `top`        | `0`            | A px distance from the viewport's top edge, as a plain number. `top: 20` is `start: 'top 20px'`                                                                                                  |
| `endTrigger` | `trigger`      | Reference element for releasing the pin                                                                                                                                                          |
| `end`        | `'bottom top'` | Which clause of `endTrigger` releases the pin (standard GSAP [position syntax](#position-syntax))                                                                                                |

Here `start` means only where the element sits while pinned, not when pinning begins, as it does for the other methods. Pinning begins the moment `trigger` reaches that position naturally, which is CSS's decision rather than a separate number to set, so a pin's position and the scroll position it engages at are one setting.

That's why `start` throws on an [absolute scroll position](#absolute-scroll-position) (`start: 20`, which GSAP reads as scroll position 20) instead of silently treating it as a px distance. `top` is its own option for the same reason: with the bare-number slot reserved for GSAP's meaning, `'top 20px'` would otherwise be a pin's only way to say "20px below the top of the viewport". `end` does take an absolute scroll position (`end: 3000` releases at scroll 3000), since a release point is a real thing to ask for on the scroll axis. If scroll 3000 falls inside a Scene layer's freeze, a pin inside the shared container holds until that freeze ends. Pinning also starts only after the dwell of every scene that freezes first, so the pin can hold for less scroll than GSAP's, or not at all, as with a Scene layer's [absolute `end`](#absolute-scroll-position).

Clauses resolve exactly as they do elsewhere, including the one-token forms that name the element's own side: `'top 20px'` puts the element's top 20px below the viewport's top edge, while `'20px'` puts it 20px above.

`endTrigger` and `end` both default to GSAP's own values. `'bottom top'` releases the pin once `endTrigger`'s bottom edge reaches the viewport's top edge, so naming an `endTrigger` and leaving `end` alone holds the pin for that element's own height past its top. Omit both and `trigger` pins against itself, held for its own height, the duration GSAP's `pin: true` gives.

`trigger` keeps its own space in the page: every [`refresh()`](#refresh) sizes its wrapper to the room `trigger` takes, so registering a pin doesn't shorten the document or move what follows. Where `trigger`'s height would resolve against the wrapper instead (a percentage `height`, `min-height` or `max-height`), every `refresh()` also reads it with the wrappers out of the layout and writes it on `trigger` in px (`min-height` and `max-height` too, at that height, all `!important` so a stylesheet's `!important` doesn't win over them), as GSAP holds a pin's height: the percentage resolves against `trigger`'s own container, and, like an item's box below, stays as last read until the next `refresh()`. A height set by the content, in px or in viewport units isn't written, so it goes on following them between refreshes. A pin inside another pin's `trigger` keeps the percentage height it had before either was pinned, so under an outer `trigger` with an auto height it stays auto, where GSAP's resolves against the height GSAP holds on the outer pin. Margins collapse as they do unpinned, those of `trigger`'s content that pass through its edges included, and floats beside or inside `trigger` lay out as before. GSAP's pin-spacer leaves out a bottom margin that passes through `trigger`'s bottom edge from its content, so there, with `pinSpacing: false`, what follows can sit higher and the pin can release later. Three cases still lay out differently: a `trigger` with no height between two margins, whose margin below doesn't collapse with the one after it; bottom margins of both signs passing out of `trigger` (`margin-bottom: 40px` on it and `-30px` on its last child, say), which meet the next element's top margin already summed into one, so under a `margin-top: 20px` that element sits 20px down instead of 10px; and a bottom margin more negative than `trigger`'s height, which counts only down to that height. With the second and a top margin on the next element, a `refresh()` during a smooth scroll stops the scroll in Safari.

In a flex or grid container, floated, or inline-level (`inline-block`, say), the wrapper takes over `trigger`'s place, and `trigger` keeps its own box inside it, as with GSAP's pin-spacer: every `refresh()` reads the box the container gives `trigger`, holds it on the wrapper in px (a grid item's width is left to the grid), and writes `trigger`'s width, height, padding and margins in px, as GSAP writes a pin's (`max-width` at the width, `max-height` and `min-height` at the height), `!important` as above. A `clear` on `trigger` applies to the wrapper too, wherever it applied to `trigger`.

Those values stay as last read until the next `refresh()`, which a window resize runs on its own; a container resized any other way, or content or a class that changes `trigger`'s size, needs one, and so does a `trigger` that had no box when it last ran (inside a hidden tab, say), which until then sits by its own flex or grid properties alone. Each `refresh()` puts `trigger`'s own inline values for those properties back before it reads, and a kill or `destroy()` puts them back for good; a value set on one of them since the last `refresh()` (with `gsap.set`, say) is kept instead. An inline `padding` or `margin` written through `var()` loses its other sides when one side is also written on its own, inline beside it (`padding: var(--p); padding-left: 0`, as with GSAP's pin) or since. A CSS `@keyframes` animation of one of these values stops once a `refresh()` writes it, pinned or not, because the `!important` inline value outranks it. A CSS `transition` on them isn't supported (see [Constraints and caveats](#constraints-and-caveats)).

Two differences remain, since `trigger` is now a box inside the wrapper rather than the container's item. Its content's vertical margins can collapse through its top or bottom edge where it has no padding or border there, shifting `trigger`'s own box, background included, by that margin while the content stays put. And an `inline-block` `trigger` with `vertical-align: middle`, `text-top` or `bottom` sits lower, aligned in a line of the wrapper's own instead of the one around it; `baseline` and `top` line up as before, and what follows doesn't move. To avoid these, pin an element inside the item instead:

```html
<!-- the flex item, styled as before -->
<aside class="sidebar">
  <!-- createStickyPin({ trigger: '.sidebar__pin' }) -->
  <div class="sidebar__pin">…</div>
</aside>
```

The item keeps its place and size, background included, and only what's inside it is pinned, where GSAP's `pin: true` on the item moves the item's whole box.

Internally, the element wrapping `trigger` renders beyond its own section's bounds, into the visual area of following elements. Make sure the ancestor section containing `trigger` isn't hidden behind a later section in DOM order (e.g. via `position: relative; z-index: ...`). The wrapper takes no clicks there, so the content it runs over stays clickable. `trigger` takes the `pointer-events` its own rules give it, but a `none` it would only inherit, from an ancestor (a click-through overlay's, or one a modal library sets on `body` while a menu is open) or from a rule that steps from its parent (`.overlay > *`, which matches the wrapper in `trigger`'s place), doesn't reach it, though it reaches GSAP's pin. Set it on `trigger` itself (`body[style*="pointer-events: none"] .pin { pointer-events: none }` for such a modal library), or use `inert`, which reaches it. A pin in a [`createOverlapScroll`](#createoverlapscrolloptions) layer's `cover` or a sibling after it is hidden wherever it sticks over a later one, since the layer lifts them all to the same `z-index`; a `z-index` of your own keeps it in view (see that section). The lift reaches only elements inside the overlap's parent, so wrapping everything in that parent before the pinned sections in an element of its own also keeps it off them. Include the siblings before the overlap's `trigger`, which freeze with it only while they share its parent, and end the wrapper no sooner than the [room for the rise](#room-for-the-rise) below the last overlap's `trigger` needs (a viewport height under the defaults).

See the repository's `ARCHITECTURE.md` ("How `createStickyPin` accounts for nested-sticky lag") for how a pin's release allows for the dwell of Scene layers between `trigger` and `endTrigger`, and why `trigger` needs nested wrapper divs.

### `createResolvedTrigger(options)`

A thin wrapper that calls [`resolveScrollPosition`](#resolvescrollpositionelement-position) for `trigger`/`start`/`end` together and assembles the result into `ScrollTrigger.Vars`. If you just want to place a plain ScrollTrigger on an element inside the shared container, start here.

```ts
const sticky = new StickyScrollTrigger(".container__inner");

gsap.to(plainBox, {
  autoAlpha: 1,
  scrollTrigger: sticky.createResolvedTrigger({
    trigger: plainBox,
    start: "top 80%",
    end: "top 30%",
    scrub: true,
  }),
});
```

| option       | default        | description                                                                                                                   |
| ------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `trigger`    | (required)     | Reference element for `start`. Also passed through as-is to GSAP's `scrollTrigger.trigger`                                    |
| `start`      | `'top bottom'` | [Position syntax](#position-syntax), resolved relative to `trigger`                                                           |
| `end`        | `'bottom top'` | [Position syntax](#position-syntax), resolved relative to `endTrigger`                                                        |
| `endTrigger` | `trigger`      | Reference element for `end` (same idea as GSAP's standard `trigger`/`endTrigger` split). May sit outside the shared container |

Omit `start` and `end` and the range runs from `trigger`'s top edge entering the viewport at the bottom to `endTrigger`'s bottom edge leaving it at the top, GSAP's own defaults for a trigger that doesn't pin.

Where the resolved `end` is exactly 0, the `end` function returns 0.001 instead: GSAP would read a 0 as no end and use its default, and it treats 0.001 as `'0'`.

This does not register a layer, so `refresh()` does not manage it. It shares the same rejected-option table as [`createStickyTrigger`](#createstickytriggeroptions) (no pin-family options, no `horizontal`/`scroller`/`containerAnimation`).

If you need different reference elements or custom progress logic, use `resolveScrollPosition` directly.

### `resolveScrollPosition(element, position)`

For any element inside the shared container (registered or not), returns the absolute scroll position (px) for GSAP position syntax (`element` + `position`). As with `endTrigger` above, `element` is an HTML or SVG element, or a CSS selector string. Use this to keep plain ScrollTriggers inside nested sticky in sync with real scroll distance. An element outside the container gets no dwell added, since the scenes don't hold it back. If `start` and `end` use the same element, [`createResolvedTrigger`](#createresolvedtriggeroptions) is usually simpler.

```ts
const sticky = new StickyScrollTrigger(".container__inner");

// An element inside the shared container that isn't registered with
// createStickyTrigger/createOverlapScroll
ScrollTrigger.create({
  trigger: ".plainBox",
  start: () => sticky.resolveScrollPosition(".plainBox", "top 80%"),
  end: () => sticky.resolveScrollPosition(".plainBox", "top 30%"),
  scrub: true,
});
```

Call this after `refresh()`. If passed as a function to `start`/`end`, it is re-evaluated on each GSAP refresh. GSAP reads an `end` of 0, whether a number or a function's result, as no end and uses its default, so where the result can be exactly 0, use [`createResolvedTrigger`](#createresolvedtriggeroptions), which handles that, or 0.001, which GSAP treats as `'0'`.

It measures at scroll 0 too, as [`refresh()`](#refresh) does. Called at rest with a `position: sticky` element of the page's own, or another instance's wrapper or pin, around `element`, it scrolls there and back before it returns. While the page scrolls it doesn't, so as not to stop the scroll (see [Constraints and caveats](#constraints-and-caveats)).

`position` also accepts GSAP's [`'max'` keyword](#end-syntax) (e.g. `resolveScrollPosition(".plainBox", "max")`), which ignores `element` entirely and returns the scroller's max scroll position.

Using it with `pin: true` is discouraged because the element can jump when pinning starts. If you only need pinning, use [`createStickyPin`](#createstickypinoptions). See the repository's `ARCHITECTURE.md` ("Why `resolveScrollPosition` corrects for lag") for details.

Only the dwell of Scene layers registered via `createStickyTrigger` is accumulated here (`createOverlapScroll` never changes the document height, so it doesn't contribute to the lag). Neither is a pin's hold, so an element inside a pin's `trigger` resolves as if it weren't pinned.

With `ScrollTrigger.batch()`, a single `createResolvedTrigger` result would give every element the first one's window, so resolve each one's own:

```ts
ScrollTrigger.batch(".card", {
  start: (self) => sticky.resolveScrollPosition(self.trigger!, "top 80%"),
  end: (self) => sticky.resolveScrollPosition(self.trigger!, "bottom top"),
  onEnter: (cards) => gsap.to(cards, { opacity: 1, stagger: 0.1 }),
});
```

When the target might belong to some other instance than the one at hand, use the static [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances) below instead.

### `StickyScrollTrigger.getScrollTop(element, instances)`

A static method, call it on the class itself (`StickyScrollTrigger.getScrollTop(...)`), not on an instance. Returns the absolute scroll position (px) at which `element`'s own top edge reaches the viewport's top edge (`'top top'`), picking whichever of the given `instances` actually has `element` inside its shared container. When more than one does, as after a component remounts on the same shared container, the first with layers or pins built by a `refresh()` wins, so the destroyed old instance can stay in the list. Applying the wrong instance's dwell to a target it never delayed would corrupt the result, the same way plain [`resolveScrollPosition`](#resolvescrollpositionelement-position) warns against.

Same-page links don't need this: [`scrollMarginTargets`](#same-page-links) already makes them land correctly on their own. Reach for it when you want to drive the scroll yourself (custom easing, a scroll library, a target that isn't a fragment link). If you do, pass `scrollMarginTargets: null` so the correction isn't applied twice.

```ts
import StickyScrollTrigger from "sticky-scroll-trigger";

const stickyA = new StickyScrollTrigger(".sectionA", {
  scrollMarginTargets: null,
});
const stickyB = new StickyScrollTrigger(".sectionB", {
  scrollMarginTargets: null,
});

document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
  anchor.addEventListener("click", (event) => {
    const target = document.getElementById(anchor.hash.slice(1));

    if (!target) return;

    event.preventDefault();
    window.scrollTo({
      top: StickyScrollTrigger.getScrollTop(target, [stickyA, stickyB]),
      behavior: "smooth",
    });
  });
});
```

An `element` outside every given instance's shared container is measured directly (no dwell to correct for), so passing every `StickyScrollTrigger` instance on the page is always safe, whether or not the target actually belongs to any of them. It measures at scroll 0 the way `resolveScrollPosition` does.

### `refresh()`

Recomputes each layer's sticky `top`, dwell spacer height, and freeze window (`start`/`end`). It also rebuilds nested DOM when triggers are added or reordered, and updates it when triggers are removed (see below). If nothing has changed, it does not rebuild.

It measures at scroll 0, as GSAP's own refresh does, so a sticky element around what it measures, whether the page's own or another instance's, sits where GSAP sees it. Away from the top, a call of your own scrolls there and back before it returns, as `ScrollTrigger.refresh()` does. Nothing is painted in between, though a `scroll` event fires. While the page scrolls, it does so only with such a sticky element around what it measures, since the trip stops the scroll; without one it measures where the page is, with the same result. Inside GSAP's refresh it scrolls there and back too, ahead of GSAP's own trip.

Kill-driven updates are deferred to a microtask, or to a GSAP refresh later in the same task, and coalesced per task. While the page scrolls, they wait for the scroll to stop, as GSAP's own refresh does. Killing `createStickyTrigger` layers while another layer or pin is left leaves their nesting levels in the DOM, no longer sticky and with no dwell, so nothing inside the managed container moves for them; they come off at the next rebuild. Adding or reordering triggers rebuilds the nesting, and killing the last layer or pin takes it down. In Chrome and Edge 133+ and Firefox 144+ that DOM move uses `moveBefore()`, which keeps `<iframe>` elements inside the managed container loaded and focused inputs focused (Chrome still restarts a running CSS animation, and Firefox resets the scroll position of an element scrolled inside). Safari has no `moveBefore()`, so there the move reloads iframes and drops focus. This cannot be disabled, so be careful when placing iframes or focus-sensitive inputs under the controller for Safari.

A killed `createOverlapScroll` layer's wrapper, which holds `trigger` and every sibling before it, comes off during the kill instead, so the iframe and focus effects there happen then. Code later in the same task (the next breakpoint's `gsap.matchMedia()` setup, say) finds `trigger` back among those siblings, unless another overlap in the same parent still wraps it. Scene layers' updates still wait for the microtask or a GSAP refresh in the same task, unless the kill leaves the instance with no layer or pin: then everything it put on the page comes off during the kill, or once the scroll stops if the page is scrolling (see [`destroy()`](#destroy)). The iframe and focus effects also happen at a `refresh()` that finds a cover's `trigger` newly hidden (`display: none`) or shown again, as its wrapper comes off or goes back on.

If surviving layers' freeze windows change after kill, GSAP's cached `start`/`end` values are synced internally.

A kill keeps the content on screen where it is: the scroll position takes up the dwell that comes out. After the instance's last kill, or any of its kills in a `gsap.matchMedia()` switch, a layer or pin registered on the same shared container in that task (the next breakpoint's setup, say) keeps the scroll where GSAP leaves it instead, as with GSAP's own pins: the content moves by the dwell that changed above it. Once the shared container has left the page or been hidden with `display: none` (an unmount, a Suspense fallback shown instead or a route change, including one Next.js keeps hidden with `cacheComponents`), a kill leaves the scroll where the router or the browser puts it, as GSAP does. Without scroll anchoring (in Safari 18 and earlier, iOS included, or with `overflow-anchor: none`), the content below a container unmounted or hidden above the viewport moves by its dwell as well as its height. With scroll anchoring, a media query that hides the container itself at a `gsap.matchMedia()` switch still moves that content by its dwell, which sits outside the container. `kill(false)` and `once: true` remove a layer the same way `kill()` does, so GSAP's pin spacer isn't left behind and scrolling back up shows no gap where the dwell was.

A smooth-scrolling library such as [Lenis](https://github.com/darkroomengineering/lenis) keeps its own scroll position and can write it back over the one a kill leaves. Killing a `createStickyTrigger` layer while the page scrolls, as `once: true` does, can then move the content by the layer's dwell when the scroll stops or next starts. With such a library, leave `once: true` off: an animation without `scrub` still plays only once by default, but callbacks and `toggleClass` run on every pass, and scrolling back up freezes the page at that scene again.

Reverting a `gsap.context()` and rerunning its setup in the same task (from a `resize` handler, say) can still move the content in Firefox, and in Safari near the end of the page, as GSAP's own pins often do in every browser. With GSAP 3.15.1, a `gsap.matchMedia()` switch that runs the same setup leaves the content in place in every browser; with earlier versions the switch can move it too.

### `destroy()`

Tears down the controller, restores the original DOM layout, and reverts z-order changes from `createOverlapScroll`. This is also the only entry point that can clean up cover layers that were never passed to `ScrollTrigger.create()`.

It only cleans up DOM/styles managed by this module. You still need to kill active ScrollTrigger instances yourself; on a page that keeps the elements, see below before calling `destroy()`. After `destroy()`, `createStickyTrigger`, `createOverlapScroll` and `createStickyPin` throw and `refresh()` is a no-op. Calling `destroy()` twice is safe.

Killing an instance's last layer or pin hands the page back the same way, `scroll-margin-top` and `scroll` listeners included, without destroying it: the next registration puts it back to work. So an instance created in each `gsap.matchMedia()` setup needs no `destroy()` in the setup's cleanup, as long as every layer and pin it returns goes to `ScrollTrigger.create()`.

The same goes for a page that keeps the elements (with only the effect turned off, say): kill the layers and pins, or revert their context, without `destroy()`. The last kill keeps the content in view in place and runs a `ScrollTrigger.refresh()`, in a microtask or once a scroll in progress stops. `destroy()` runs none and cancels a pending one, so GSAP's other triggers stay measured with the dwell until the next refresh, as after killing GSAP's own pin: call one after `destroy()`. Before the kills, or mid-scroll, `destroy()` also lets the content in view jump by up to the dwell above it, which a refresh doesn't undo.

## Same-page links

Pinning decouples an element's position in the document from the scroll position at which it actually reaches the top of the viewport. The browser's own "scroll an element into view" is a single calculation made from the current layout, so on its own it lands short by the dwell of every scene that freezes before the element gets there. With GSAP's own `pin`, only a jump into the pinned element lands short, since the pin's spacer is part of the layout for everything after it. A cover also pins what comes before its `trigger`, so a jump to such an element from below the cover's start lands late by how far the cover has carried it.

`refresh()` declares that difference to the browser by keeping `scroll-margin-top` in sync on every element inside the shared container that matches `scrollMarginTargets` (`'[id]'` by default), or, when no Scene layer has a dwell, on those a cover pins. Nothing else is needed: plain `<a href="#target">` links, `scrollIntoView()` with its default top alignment, `:target` and a `#hash` on load all land correctly as written. For a `#hash` on load, create the instance and its ScrollTriggers straight in a module script: if you wait for `DOMContentLoaded` or `load`, the page can open off by the dwell above the target, as with GSAP's own pins.

```html
<!-- Lands correctly with no click handler and no scroll math. -->
<a href="#chapter3">Chapter 3</a>
```

- Your own `scroll-margin-top` still applies. The correction is added to whatever value the element already computes to, never written over it, re-read on every `refresh()` (so a later change, a responsive breakpoint or an inline value set from JS, is picked up too), and `destroy()` puts the element's own inline value back, `!important` included
- An inline `scroll-margin` shorthand written through `var()` (`style="scroll-margin: var(--gap)"`) is the exception: the browser can't hand back its top side alone, so that side holds only until the next `refresh()`, GSAP's own on page load included. From then on same-page links land without it, and `destroy()` leaves it off. Add the top side as its own longhand (`style="scroll-margin: var(--gap); scroll-margin-top: var(--gap)"`), or set the shorthand in a stylesheet
- A `scroll-margin-top` set only under `:target` is lost, since `refresh()` doesn't see it. Set it as `:target { --sst-scroll-margin-top-offset: 80px }` (below), or on the element itself
- A fixed header's offset is a different case, applying to every scroll rather than only those inside the shared container. CSSOM View says `scroll-padding-top` (on the scroller) and `scroll-margin-top` (on the target) add together, so in principle the header offset could live there, independently of this module's correction. In practice, don't: Firefox drops `scroll-padding-top` from a fragment jump once any `position:sticky` element on the page has engaged, landing short by exactly the header height (see ARCHITECTURE.md's "Firefox drops scroll-padding-top" for how this was verified). Set it as the targets' own `scroll-margin-top` instead, which also reaches those outside the shared container. A more specific or later rule's `scroll-margin-top` replaces it, so include the header in that value (`calc(56px + 20px)`). `refresh()` reads the value, so a height change without a resize (an announcement bar showing, say) needs a `ScrollTrigger.refresh()`. `--sst-scroll-margin-top-offset` (below) reaches only the elements `refresh()` keeps in sync, and if the header is set in both places, it counts twice

  ```css
  /* A fixed header's height. */
  [id] {
    scroll-margin-top: 56px;
  }
  ```

- To land deliberately short of or past a target, set the `--sst-scroll-margin-top-offset` custom property (a length) on it, or on any ancestor to cover several targets at once (it inherits like any other custom property). A positive value lands short, settling below the viewport's top edge instead of flush with it; negative overshoots. It adds to the target's own `scroll-margin-top`, a header's included. Write zero as `0px`: a bare `0` voids the whole `scroll-margin-top`, the correction and your own value with it. Being a plain `var()`, the browser reads it live at scroll-into-view time, so unlike the author-`scroll-margin-top` case above, no `refresh()` call is needed for a change to take effect, including when it changes which scenes' dwell the target waits out
- `scrollIntoView()` with `block: 'center'`, `'end'` or `'nearest'` lands short by up to the dwell still ahead, or late by up to how far a cover has carried the target, which can leave it out of view: the browser applies `scroll-margin-top` in full only when it aligns the target's top. To place a target lower in the viewport, keep the default alignment and give it an offset instead (`--sst-scroll-margin-top-offset: calc(50vh - 100px - 56px)` centers a 200px target in the viewport, given the 56px header rule above)
- The part of the correction that depends on where the jump was started from rides a CSS scroll-driven animation where [supported](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/animation-timeline#browser_compatibility), so nothing runs on scroll there. Where it isn't, including Safari before 26 and Firefox before 159, a `scroll` listener supplies the same value instead, so with the page at rest, the correction is exact from any starting position on every engine. It changes on every frame of a Scene layer's dwell, restyling the whole shared container, and of a cover's pin, restyling what the cover pins (only where that includes a target). Either costs about 1 to 2ms per frame for every 1,000 elements on a desktop. On a very large page, `scrollMarginTargets: null` turns off the whole correction, not only that part
- Known limitation: Chromium's own `scroll-behavior: smooth` doesn't run a native fragment jump as one continuous animation, and can under- or overshoot if `scroll-margin-top` changes at any point before it settles (which a jump started mid-dwell does, on purpose). This isn't specific to how the value is driven (CSS or JS) and has no known workaround; if you need animated same-page scrolling in Chromium, drive it yourself with [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances) and `scrollTo({ top, behavior: 'smooth' })` to a precomputed target instead
- The part of the correction that follows the scroll catches up with it a frame later, so a jump made in the same task as a scroll of your own (`window.scrollTo(0, 0); el.scrollIntoView()`) aims from where the page was before that scroll and lands off by the dwell or cover carry between the two positions. Let a frame pass between the scroll and the jump (`requestAnimationFrame`). That doesn't help while a script such as a smooth-scrolling library keeps scrolling the page: a jump started inside a dwell or a cover's pin lands off by about a frame's scroll (30px, say) in Safari and in Firefox before 159. Under such a library, a link that scrolls past a `once: true` layer can also land off by the layer's dwell (see [`refresh()`](#refresh))
- With a cover whose `trigger`'s parent is `display: contents` or inline, a link into what it pins lands late when followed from below the cover's start. A plain `div` around that parent's children avoids it
- A CSS `transition` that covers a target's `scroll-margin-top` (`transition: all .3s`, say) makes links to it land off: in Firefox, each `refresh()` can add the correction again, and in Safari 26 and later, the correction lags behind the scroll until the transition ends. List the properties to transition instead of `all`
- The shared container's own `id` gets no correction, so a link to it (a skip link to `#main`, say) followed from partway down the page lands late by the dwell already passed. Put the `id` on an element around the container or on the first one inside it
- The default `'[id]'` covers everything inside the shared container that a fragment link or `:target` can reach. Find-in-page and keyboard focus can scroll to arbitrary elements, which this doesn't cover, so a link, button or input after a Scene layer can be off screen when Tab reaches it. If that matters to you, widen the selector, and a fixed header's `scroll-margin-top` rule (above) with it: `scrollMarginTargets: '[id], a, button, input'` keeps nearly all of them in view, though Safari can then scroll for one already in view
- Each `refresh()` measures and writes to every match, so narrow the selector to skip ids no link points to, such as an inline SVG's gradients or a `<template>`. A link to an element you leave out lands short

  ```ts
  const sticky = new StickyScrollTrigger(".container__inner", {
    // An <svg>'s own id stays in.
    scrollMarginTargets: "[id]:not(svg *, template)",
    // Or name what your links target: "section[id], h2[id], h3[id]"
  });
  ```

- To take this over yourself, pass `scrollMarginTargets: null` and compute positions with [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances) instead. Don't do both: a handler that reads `scroll-margin-top` and also applies `getScrollTop` would count the correction twice

## Nested sticky performance

Every Scene layer adds one level of nested `position:sticky`, and WebKit's layout cost grows about threefold per level: 9 levels take about 17ms of layout per frame in Safari, 11 levels over 100ms, and 16 can take seconds to load. Other engines don't slow down.

While the scroll is far from a sticky element's range, holding it there with `position:sticky` buys nothing, so the library lays it out as `position: relative` at the offset sticky would give it (top 0 before the range, its full travel after) and switches it back to sticky from a passive `scroll` listener before the range comes within reach. Nothing moves differently; the engine just lays out fewer sticky levels per frame. Only the Scene/Cover wrappers the library adds are switched, and they carry an inline `transition: none !important`, so a page-wide `transition` rule doesn't animate the switch. A `createStickyPin` trigger stays sticky, as does any sticky element of your own. While the switch is on for an instance with a Scene/Cover layer, the pin triggers of every instance that can use it (`'always'`, or `'auto'` on WebKit, deep or not), and every other sticky element around the library's elements (yours, or a pin of an instance that can't), are set to `static` for a moment at each `refresh()` to measure the layout, then get back what they had: such a pin trigger the `position` the pin gave it, any other element its own inline `position`, `!important` included, in a way a strict Content Security Policy allows. A `MutationObserver` on one sees those two writes. Everything is left alone when the shared container sits inside a scroll container or `body` scrolls the page instead of the window.

Which conditions turn it on is the library's call and may change between versions as engines change. Currently: WebKit (Safari, and every browser on iOS/iPadOS), for an instance whose sticky elements nest 7 or more levels deep, counting sticky elements of other instances or your own above them. Other engines are left untouched. Pass `'always'` to turn it on regardless, or `'off'` to never touch it.

GSAP measures every ScrollTrigger at scroll 0 inside its own refresh, so the switch shows it the layout for scroll 0 there and puts back the one for the current scroll before any `onRefresh` callback runs. Telling GSAP's refresh apart takes GSAP's `ScrollTrigger` class, which an instance picks up from the Vars it hands to `ScrollTrigger.create()`. On a page where no instance's Vars reach `ScrollTrigger.create()`, the switch stays off whatever the option says.

- A `createStickyPin` trigger is never switched, so it counts as a sticky level at every scroll. Pins side by side cost next to nothing, but nested pins keep every level in every frame, at WebKit's cost per level above
- A switched element also gets `z-index: 0` and `will-change: opacity` while relative, unless it already has its own, so it keeps the stacking context and composited layer sticky gave it
- Anything inside a pin `trigger` with its own `left`, `right` or `bottom`, or a `top` or `position` of its own with `!important`, stays sticky, and so does anything inside a sticky element of your own held by anything but a plain px or % `top` (one with no inset at all never sticks and doesn't count), anything under a transform, and anything whose parent is `display: contents` or inline
- An element whose content runs past the page's end (a pin range reaching the end, say) stays sticky past its range: moved down as `position: relative`, that content would make the page taller
- Content that changes size needs a `refresh()` anyway (see [Calling refresh](#calling-refresh)), and a window resize gets GSAP's own after a short delay; until then, a switched element stays at the offset measured at the last one
- A layout read in the same task as a programmatic scroll (`window.scrollTo()` followed by `getBoundingClientRect()`, say) sees the state for the previous scroll until the `scroll` event. Same-page links and `scrollIntoView()` land the same as with `'off'`

### GPU memory of stacked covers

A browser can keep rendering a stuck layer after its cover has hidden it, each covered layer on screen holding about a viewport's worth of rendered pixels in GPU memory. Overlap layers in a row, each layer's `cover` being the next one's `trigger`, nest inside each other, so every earlier layer of the row stays stuck on screen until the row ends, and the memory can grow with its length. Past the GPU memory budget, parts of the viewport can go blank while scrolling.

To keep it down, split a long row into short ones, each wrapped in an element of its own. A row's layers are released when its wrapper's bottom edge arrives, and scroll out together:

```html
<div class="container__inner">
  <div>
    <section>...</section>
    <section>...</section>
    <section>...</section>
  </div>
  <div>
    <section>...</section>
    <section>...</section>
    <section>...</section>
  </div>
</div>
```

Between two rows the page scrolls normally instead of covering, and each row's last section needs [the room](#room-for-the-rise) its rise takes.

## Position syntax

`start` (and `end`'s position-clause form) accepts GSAP's standard `"element-side viewport-side"` syntax. With only one clause, the viewport side defaults to `top` (`"center"` is equivalent to `"center top"`, not `"center center"`). You can also pass a function that returns a string, or for the absolute scroll position case below, a number. It's re-evaluated on every `refresh()`, which is handy for reflecting variable values like header height.

| token       | example                     | meaning                                                       |
| ----------- | --------------------------- | ------------------------------------------------------------- |
| keyword     | `top` / `center` / `bottom` | 0% / 50% / 100%                                               |
| bare number | `80` / `80px` / `-50`       | ± px from the reference point (matches GSAP: only `%` scales) |
| percentage  | `80%`                       | 80% of the target's height                                    |
| px offset   | `center+=50` / `top-=20`    | ± px from the reference point                                 |
| % offset    | `top+=10%`                  | ± (relative to the target's height)                           |

```ts
// Center the scene within the visible area, excluding a 56px header.
// getHeaderHeight() is your own function (not part of this library).
start: () => `center center+=${getHeaderHeight() / 2}`,
```

A px/% offset needs the `=` when it follows a keyword or number (`top+=50`, `80-=10%`), because GSAP uses the `=` itself to split the base from the offset. `top+50` isn't recognized syntax: GSAP silently resolves it to 0, treating the whole string as unparseable, while this module throws instead. Without a base, the `=` is optional (`+=500` and `+500` are equivalent), since there's nothing to split it from, but a sign without the `=` can't be followed by another: `-5`, not `+-5`. A signed number is a base like any other and can carry an offset of its own: `-50+=100` is 50px from the reference point, because GSAP splits at the `=` and reads everything before it with `parseFloat`. Either number may carry an exponent, and the offset a sign after the `=` (`top+=-28`), so a clause built from a finite computed number parses: `'+=' + (0.1 + 0.2 - 0.3)` is `'+=5.551115123125783e-17'`. `end`'s `'+='` and `'max'` forms read their number the same way.

A token carrying `%` on both the base and the offset (`'50%+=10%'`) is one deliberate divergence. GSAP scales the offset only when the token's first `%` sits after the `=`, so a `%` base hides the offset's own and leaves it a plain px value: against a 400px element, GSAP reads `'50%+=10%'` as 210 where this module reads 240. Both units are honored here rather than reproducing that.

A trailing `px` (`top 100px`, `center+=50px`) is accepted and ignored, the same idea as GSAP's own `_offsetToPx`, which only special-cases `%` and otherwise passes the value through `parseFloat`. This module isn't as lenient as GSAP toward other unrecognized suffixes, though: an actually-unsupported unit like `top 100vh` still throws, rather than silently behaving like `top 100`.

The table above is the whole accepted grammar. GSAP's `clamp()` wrapper (`start: 'clamp(top center)'`, which holds the resolved position inside the scroller's own range) is not part of it and throws. Nothing clamps the freeze window either, so a clause that resolves past the top of the document keeps its negative value: a Scene layer sitting at the very start of the container with `start: 'top bottom'` begins one viewport height before scroll 0, its wrapper torn that far down the flow and its dwell cut to match, so a scrubbed tween is already part-done at load. [`createOverlapScroll`](#createoverlapscrolloptions)'s `'bottom bottom'` default reaches this with no `start` passed when the covered `trigger` sits within a viewport height of the document top and is shorter than the viewport (`freezeStart` is `triggerTop - (viewportHeight - triggerHeight)`), so part of the rise is already showing at scroll 0. To avoid it, give `trigger` at least a viewport's height, or move it further down the page. There is no opt-out here: `clamp()` is rejected, and a cover layer's sticky offset does not reference the freeze window's start, so clamping the window would not move it. `end` is the exception, already clamped to `start`.

GSAP passes the `ScrollTrigger` instance to its own function-valued `start`/`end` (`start: (self) => ...`), and this module doesn't, so a function declaring that parameter is a TypeScript error. There is nothing to pass: this module's `refresh()` resolves these functions, and it runs whether or not the returned `ScrollTrigger.Vars` was ever handed to `ScrollTrigger.create()`. `self.start`/`self.end` would be circular anyway, since the freeze window they report is what `refresh()` is in the middle of computing.

A [`createStickyTrigger`](#createstickytriggeroptions) `end` function can read the layout, as a GSAP pin's can: where an element sits, or the page's height. GSAP calls a pin's `end` with the spacers of the pins before it in place and those after it taken out. So when the function returns a dwell or an absolute position, `refresh()` calls it again in that layout: the dwell of the instance's earlier layers in place right after their triggers, and the dwell of its own layers and of every instance further down the page taken out. Page order stands in for GSAP's creation order, so this matches pins created top to bottom. What differs from GSAP:

- The function runs once or twice more per `refresh()` (at most six times more). Meanwhile the page is shorter and holds an empty `div` after each earlier trigger for its dwell, and lets out a margin the library holds in after a shared container, which a `MutationObserver` sees, as does a stylesheet rule that counts siblings (`:nth-child`, `+`). If the shorter page cut the scroll back, `refresh()` scrolls back. Firefox and Safari can fire one `scroll` event during such a `refresh()`, with the scroll where it was
- That `div` is a box of its own, where GSAP's pin-spacer takes the trigger's place. A position below it comes out late where the trigger's bottom margin collapses with the next element's top margin, by what the collapse takes off (30px for a `margin-bottom: 30px` above a `margin-top: 50px`, which GSAP's pin gets right), and in a flex column or one-column grid by the gap. In a flex row or a grid with several columns, it's one more item. An `endTrigger` clause gets where the element arrives, as [`resolveScrollPosition`](#resolvescrollpositionelement-position) gives it: `endTrigger: footer, end: 'top top'` in place of `end: () => footer.getBoundingClientRect().top + scrollY`
- [`resolveScrollPosition`](#resolvescrollpositionelement-position) called from the function measures the page `refresh()` left, as anywhere else, so a function built on it returns what it did before

### Absolute scroll position

GSAP treats a value as an absolute scroll position rather than a clause whenever it's just a number: a plain JS number, or a string `Number()` converts on its own with no keyword, second token, or `%`/`px` suffix, `'-50'` and `'1e3'` included. It ignores the reference element entirely in that case (`ScrollTrigger.js`'s `_parsePosition`: `isNaN(value) || (value = +value)`). This module follows the same rule for `start` and `end`, and for [`createStickyPin`](#createstickypinoptions)'s `end`, [`createResolvedTrigger`](#createresolvedtriggeroptions)'s `start`/`end`, and [`resolveScrollPosition`](#resolvescrollpositionelement-position)'s `position`.

`start: '500'` (or `start: 500`) freezes starting at absolute scroll position 500px, ignoring the trigger's natural position and any preceding dwell. `end: '500'` ends the freeze window at 500px the same way, clamped to `start` if that would put `end` before it, matching GSAP's own `end = Math.max(start, ...)`. `end: 0` is scroll 0 too, on every method that takes an `end`, as `'0'` is in GSAP, where a numeric `0` (or a function returning one) counts as no `end` and gets the default, `'bottom top'` of `endTrigger`.

When an absolute `start` falls inside another Scene layer's freeze window, the reported window (what GSAP gets, and so `self.start`/`self.end` and callbacks) keeps the written `start` and its length, as GSAP's own pins overlap. The page itself can't freeze twice at once, so it freezes only for the part of that window the other scene hasn't already frozen; positions (`resolveScrollPosition`, same-page links, cover layers and pins) follow the page.

An absolute `end` can give a Scene layer's window a different length than GSAP's pin. A position-clause `start` waits out the dwell of every scene that freezes first, including one enclosing `trigger`, one inside it, or one later in the DOM, while GSAP's pin starts after the spacers already placed above it. The wait doesn't change the length of a dwell or position-clause `end`, which is measured from that start, but an absolute one stays at the written value, so the window is shorter by however much later it starts than GSAP's, down to zero once the start passes the end. GSAP's `pinnedContainer` also delays the start for an enclosing scene, but moves an absolute `end` along with it. A scene above `trigger` that freezes later doesn't delay the start, which can make the window longer, as GSAP's pins created in another order would give. An absolute `start` doesn't wait, so with an absolute `end` the window keeps the written length.

`'500 top'` (two tokens) and `'500px'` (a suffix) don't qualify; they resolve as offsets via the bare-number row in the table above, same as GSAP.

> [`createOverlapScroll`](#createoverlapscrolloptions)'s `start` doesn't support absolute scroll positions: a cover layer's sticky position is always computed relative to its own wrapper (see the repository's `ARCHITECTURE.md`), which has no equivalent for one. It throws instead; use a position clause.

> [`createStickyPin`](#createstickypinoptions)'s `start` throws on one too, for a different reason than the cover layer above. The scroll position a pin engages at follows from where it sits, so honoring an absolute value would mean inverting it back into a viewport position the caller never chose. A trigger 2000px down the document, asked to engage at scroll 500, would sit 1500px below the viewport's top edge, off-screen. Its `end` does take one.

## End syntax

`end` auto-detects between an absolute scroll position, dwell distance, GSAP's `'max'` keyword, and a position clause, by the same rules whether written out or returned by a function.

A bare number (or numeric string with no sign/`%`/`px`) is an absolute scroll position; see [Absolute scroll position](#absolute-scroll-position) above. `end` follows the same rule `start` uses, matching GSAP.

"Dwell distance": how many px to keep pinning after the freeze starts. Matching GSAP, only a string starting with the literal `'+='` prefix and holding no space counts (or a `%`-suffixed `'+=...'`, resolved against the viewport height). A leading `-=`/`+`/`-` without `=`, or a `%` without `+=`, is a position clause instead (see below), as is a `'+='` value with a space in it. A dwell `end` never consults `endTrigger`, again matching GSAP: the distance runs from wherever the freeze starts, or from the resolved `start` in [`createResolvedTrigger`](#createresolvedtriggeroptions), which has no freeze window. A negative dwell (`'+=-28'`) ends where it starts, as GSAP clamps `end` to `start`.

| example                           | meaning                                            |
| --------------------------------- | -------------------------------------------------- |
| `500` / `'500'`                   | End at absolute scroll position 500px              |
| `'+=500'` / `'+=500px'`           | Pin for 500px                                      |
| `'+=100%'`                        | Pin for one viewport height                        |
| `() => '+=' + panel.offsetHeight` | Pin for `panel`'s height, read on each `refresh()` |

"Position clause": ends the freeze window at the absolute scroll position where the given clause of `endTrigger` (defaults to `trigger` itself) reaches the given clause of the viewport, the same idea as GSAP's own `end`. This also covers offset-only notation with no keyword before it, resolved against `endTrigger`'s own dimensions instead of the viewport's: `'-=500'` means 500px before `endTrigger`'s top, and `'+100%'`/`'50%'` mean a fraction of `endTrigger`'s own height, not a dwell distance.

```ts
sticky.createStickyTrigger({
  trigger: ".scene",
  end: "bottom top",
  endTrigger: ".nextSection",
});
```

A `'+='` value with a space in it (`'+=100 bottom'`) is a position clause too, and GSAP gives it a base before resolving it: the element token from `start`. So `start: 'bottom bottom'` with `end: '+=100 bottom'` reads as `'bottom+=100 bottom'`, 100px past `endTrigger`'s own bottom edge. A `'top'` or `'0'` element token contributes nothing, which covers the `start` defaults of [`createStickyTrigger`](#createstickytriggeroptions) (`'0 0'`), [`createStickyPin`](#createstickypinoptions) (`'top top'`) and [`createResolvedTrigger`](#createresolvedtriggeroptions) (`'top bottom'`). [`createOverlapScroll`](#createoverlapscrolloptions) is the exception: its `'bottom bottom'` default puts a full `endTrigger` height into this `end` form even when the caller never passes `start`. Every method that takes a `start` and an `end` does this prefixing itself, since it resolves both sides into numbers before GSAP ever sees them.

One pair can't compose: a `start` whose element token already carries an offset (`'top+=50 bottom'`) throws. GSAP splits a token at its first `=`, so it would keep the `50` and silently discard the `end`'s own offset. A signed number (`'-50 top'`) composes normally, matching GSAP.

If `endTrigger` points to another registered layer's `trigger`, it's resolved like any other element, by the rules in the next paragraph, and that layer's own `trigger` counts as enclosing it. A forward reference (pointing to a layer later in DOM order) only works from `createOverlapScroll`'s cover layer; a `createStickyTrigger` Scene layer throws instead.

For any `endTrigger` inside the container, registered or not, its raw DOM position is measured directly, then adjusted the way GSAP's own pins would move the point on it that `end` names, by the dwell of other registered Scene layers, including ones registered after this call. A scene whose `trigger` ends above `endTrigger` counts in full. One whose `trigger` sits inside `endTrigger` in the DOM grows it rather than moving it, so it counts by the share of `endTrigger`'s height in `end`'s element side: all of it for `'bottom top'`, half for `'center top'`, none for `'top+=100 top'`. A scene that encloses `endTrigger` counts in full if it freezes before that point reaches its viewport anchor. No other scene counts, even one that freezes first. The point `start` names on `trigger`, which the window's length is measured from, moves by the same rule.

An `end` on `trigger` itself counts the scenes nested inside `trigger` by the difference between `end`'s share and `start`'s, so the default `'bottom top'` after `'top top'` takes in their whole dwell. An absolute `start` has no share, and its `end` also counts every scene whose `trigger` ends above `trigger`.

These rules assume the elements holding a scene's `trigger` grow with its spacer, as auto-height elements do under GSAP's pins. With a fixed CSS `height`, the spacer overflows the element instead, so GSAP's pins would move no point inside or after that element. This module still counts the scene as inside or above such points.

Counting an enclosing scene departs from plain GSAP pins, which measure a point inside a pinned element as if the pin weren't there, so whichever of `start` and `end` sits inside it lands early by the pin's duration unless `pinnedContainer` names that element. This module finds the nesting itself and counts an enclosing scene the way `pinnedContainer` does, but decides at each point rather than once at `start`, and for every enclosing scene rather than one. So it also counts a scene that freezes after `start` but before the point `end` names arrives, which `pinnedContainer` leaves out. The same goes for an `endTrigger` that is another Scene layer's `trigger`, which counts as enclosing itself. GSAP's `end` there lands early by that scene's dwell, and naming that element in `pinnedContainer` doesn't move it.

Some sets of Scene layers never settle on a layout where every `end` agrees with what it counts, such as two nested scenes whose `endTrigger`s each lie past the other's `trigger`. Others settle on one only because two ends each count the other's dwell, which GSAP's pins never do in any creation order: a pair whose ends count a share of each other would grow toward `1 / (1 - share)` times their own length. Others still settle on one no creation order gives: GSAP sizes a pin's spacer when that pin refreshes, so a scene refreshed first holds in the spacers added inside it later, yet one `end` can count a spacer through a scene's `trigger` while another counts that scene's dwell, which needs it refreshed first. The first two resolve the way GSAP's pins would if created in dependency order: each layer after the layers its `end` counts and after the scenes whose `trigger` encloses its own, in DOM order among layers that depend on each other. The third resolves the way they would if created in DOM order, close to the top-to-bottom order GSAP recommends creating them in. Either way, each `end` then counts only the layers before it, and a scene enclosed by an earlier one no longer pushes points outside that scene. If that order doesn't settle either, absolute starts and ends are read as each pin sees them when refreshed in that order.

A few rare layouts with nested Scene layers still end up with windows no creation order of GSAP's pins gives. This is a known limit with no fix planned. It happens when a layer whose window has shrunk to zero hides what another `end` depends on, when an enclosing scene delays both a `start` and its `end` by the same dwell, or, with an absolute `end` among ends that count each other, after falling back to one of the creation orders above. If a layer's window comes out a different length than you expect, write its `end` as a dwell (`'+='` and the length you want), which no other scene changes, and do the same for any layer whose length then changes. Giving every such layer the length GSAP's pins give when created top to bottom, each scene after the scenes nested inside it, usually takes one round. Rewriting only an absolute `end` isn't enough. A dwell doesn't follow later layout changes, though.

A `createOverlapScroll` cover layer's `end` instead counts a scene's dwell exactly when that scene freezes before the point arrives, for any `endTrigger` inside the container, registered or not: its window describes the rise on screen, and a cover has no pin spacer to match.

> Keep `createStickyTrigger`'s `endTrigger` inside the shared container: pointing at an element outside it throws. If you need to reference something outside the container, use a dwell distance (e.g. `'+=500'`) instead.
>
> `createOverlapScroll` isn't subject to this restriction.

"`'max'` keyword": the scroller's max scroll position, optionally offset (`'max-=100'`, `'max+=10%'`). Ignores `endTrigger` entirely.

Bare `'max'` matches GSAP's own `end: 'max'` notation exactly. The offset forms are this module's own extension, not a GSAP reproduction: raw GSAP 3.15.1 silently drops both the offset and the `'max'` itself for `end: 'max-=100'`/`'max+=10%'`, collapsing `end` down to `start`'s position.

```ts
sticky.createOverlapScroll({
  trigger: ".trigger",
  cover: ".cover",
  end: "max",
}); // pin until the very bottom of the page
```

As an `end`, `'max'` is only supported by [`createOverlapScroll`](#createoverlapscrolloptions) and [`resolveScrollPosition`](#resolvescrollpositionelement-position)/[`createResolvedTrigger`](#createresolvedtriggeroptions). `createStickyTrigger` throws on it: a Scene layer's dwell padding is part of the document height `'max'` measures and as long as the freeze window, so lengthening the window moves `'max'` by the same amount and `'max'` can't settle the length. `createStickyPin` throws on it too. GSAP defines `'max'` for `end`, not `start`, and raw GSAP 3.15.1 silently resolves `start: 'max'` to `0`. `createStickyTrigger`, `createOverlapScroll` and `createStickyPin` throw on it instead, while `createResolvedTrigger` resolves it to the scroller's max, as `resolveScrollPosition` does.

## How the wrappers meet your CSS

Like GSAP's `pin: true`, which adds a pin-spacer, the library adds `div` wrappers around the elements it makes sticky, and aims to leave your layout as it is without them. A wrapper that takes an element's place (the outermost Scene wrapper, a cover's wrapper, a pin's outer one) takes the rules that reached that element through its place (a pin's outer one all but the few the pin writes for itself), so a rule that steps from the parent (`.row > *`, a grid's gutters) still applies there. What can't be kept: a selector that steps across a wrapper stops matching, a flex or grid `gap` doesn't reach between the elements a cover's wrapper holds, and a rule on every `div` reaches the wrappers too, where it can take a dwell or apply twice (see [Constraints and caveats](#constraints-and-caveats)). Select your own elements by class or id, not by `div` or `> *`, to keep your rules off the wrappers.

## Constraints and caveats

- The structure directly under the shared container changes because of the added wrapper elements. Direct-child selectors like `.container__inner > .scene`, `:nth-child()`, adjacent-sibling selectors (`+`/`~`), and flex/grid layout on the shared container itself may break across the wrapper boundary
- The same goes for selector strings, including those you pass to this module (`trigger`, `endTrigger`, `cover`, `element`, `scrollMarginTargets`). After `refresh()`, Scene layers wrap the shared container itself, `createOverlapScroll` wraps `trigger` and the siblings before it, and `createStickyPin` wraps `trigger`. A selector that steps from parent to child or between siblings across a wrapper then stops matching (`main > .container__inner`, `.container__inner > p:first-child`, `scrollMarginTargets: ':scope > section'`), and `'div'` or `'*'` matches the wrappers too ([How the wrappers meet your CSS](#how-the-wrappers-meet-your-css)). The library can't tell a rule that steps from the parent from one on `div`s, so a rule on `div`s reaches the wrappers in an element's place even where that element isn't a `div`, and where it is one, its padding and a percentage width apply on both. On a Scene level's wrappers, such a rule takes the dwell where it sizes, offsets or lays out a box, as a top padding or top border, a height, a `position`, an `overflow`, an inline or flex `display`, a float or `columns` does (`.prose div { padding-top: 20px }`, say), a margin or a bottom padding moves the dwell's end by its size, and a `min-height` or an `aspect-ratio` adds to the page's height; on a cover's wrapper, a float, `display: flex` or `columns` breaks the rise, and a padding, border or height moves what it holds. A pin's outer wrapper takes all of it but its `display`, `position` and offsets, an `overflow`, `columns`, `clip-path` or `mask`, even where `trigger`'s own style overrides the rule: under `.stack > * { margin-top: 40px }`, a `trigger` with `margin-top: 0` sits 40px lower than it does without the library or under GSAP's pin. The inner one takes all of it but its `display`, height and `pointer-events`, an `overflow` or `columns`, so a rule that pads, borders or offsets every `div` moves the pin, its release or what follows on both, a `max-height` releases it early, and an `align-content`, an absolute position or an `aspect-ratio` keeps it out of view. The outer one's place among its siblings (`order`, `flex`, `grid-column`, `align-self`, `float`, `clear`, `vertical-align`) follows `trigger`'s own rules only where they set something other than the default, taken per shorthand (`flex`, `grid-column`, `grid-row`; an inline value always counts): under `.row > * { order: 1 }`, a `trigger` whose class sets `order: 0` still moves to the end of the row, and under `.row > * { flex-basis: 50% }`, a `trigger` with `flex-grow: 1` loses the rule's basis, as if it set `flex: 1 1 auto`. Where such a rule is `!important` (`.row > * { flex: 0 0 50% !important }`), a value `trigger`'s own rules set (`flex: 0 0 200px`) still wins, though the rule wins without the library and under GSAP's pin. On a flex or grid item, a size such a rule sets (`width`, `min-width`, `max-width`) doesn't reach `trigger`, which keeps the size its own rules give it: under Bootstrap's `.row > * { width: 100% }`, a `trigger` with no column class of its own shrinks to its content. Give `trigger` its size itself (`.col-12`, say), or pin an element inside the item. A rule's paint, transform, containment and inherited values (`opacity`, `filter`, `transform`, `contain`, `visibility`, a `font-size` in `em`) apply on every wrapper, two for each Scene level around the content and two around a pin's `trigger`, so `.prose div { opacity: 0.5 }` leaves a single Scene level or a pin at 0.25 where GSAP's pin leaves it at 0.5. A rule's `!important` still wins over what the library writes on them (a Scene wrapper's sticky `position`, say). Class and id selectors, the default `'[id]'` included, match as before
- A shared container that's a flex or grid item sized or placed by its own rules loses that size and place once a Scene layer wraps it: the wrapper in its place gets only the rules that reach it through that place, such as `.row > *`, so a Tailwind `col-span-9` column shrinks to one track, a Bootstrap `.col-9` one moves under its sidebar, and a `flex-1` one takes its content's width. Wrap the column's content in a plain `div` and pass that as the shared container instead
- A custom element that creates the instance in `connectedCallback` and destroys it in `disconnectedCallback` can't be the shared container of `createStickyTrigger` layers. Wrapping it runs both callbacks, so each `refresh()` creates another instance, and one called from `connectedCallback` freezes the page. Put a `div` inside the element and pass that instead. Nor can an element in a cover's `trigger`, or before it, create and kill that cover in those callbacks: wrapping the element runs both, so creating the cover again throws, and a cover whose `trigger` is hidden on load is lost once it shows. Create the cover outside the element
- What follows a shared container with Scene layers (a footer, say) sits where it does without the library, past the dwell, except under bottom margins of both signs ending the container in block flow while a layer has dwell (`margin-bottom: -10px` on it and `40px` on its last child, say). The library holds those in, summed into one, which adds to the next element's top margin instead of collapsing with it, so under a `margin-top: 30px` that element sits 30px lower than without the library or with GSAP's pins (10px higher under `-25px`). [`resolveScrollPosition`](#resolvescrollpositionelement-position) and [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances) give where it sits, while a `createStickyTrigger` `end` function of that instance, or of one above it, reading it gets the place it has without the library, past the earlier dwell, here 30px short of that. The freezes still end where their windows do
- `position:sticky` doesn't work if any ancestor of the pinned target has `overflow` set to `hidden`, `auto` or `scroll` on either axis. `clip` keeps it working. So does any value on `html`, and on `body` while `html`'s is `visible`, since the browser then applies it to the viewport. A scroll lock with `overflow: hidden` on both lets go of what's pinned while it's on, so set it on one of them. After a `refresh()` under a lock with `position: fixed` on `body` (on a resize, say), `createStickyPin` pins don't hold, so call `ScrollTrigger.refresh()` once the lock is off. GSAP's ScrollSmoother puts the page inside an `overflow: hidden` ancestor, so nothing sticks under it, except on touch-only devices, where it doesn't smooth by default. [Lenis](https://github.com/darkroomengineering/lenis) scrolls the page itself and works (see [`refresh()`](#refresh))
- A percentage `height` or `min-height` is lost on a shared container with Scene layers, and on what a cover's wrapper holds, since the wrapper has no height of its own: a `min-height: 100%` container shrinks to its content. Use a length such as `100vh`. A fixed `height` shorter than the content doesn't work either, on that container or on a cover's parent: under `height: 100vh` on the container, the page ends early by up to the dwell, and with the sections directly in `<body>`, `html, body { height: 100% }` keeps a cover from holding. Use `min-height` there
- The wrapper around a shared container with Scene layers, and a cover's, is a stacking context and a containing block, as any `position: sticky` box is. A `position: fixed` modal inside is painted under a fixed header outside that has a `z-index`, however high its own, and an absolutely positioned element inside is placed against the wrapper instead of an ancestor outside it. Render both outside the shared container (into `body`, say)
- Content that loads or grows above the viewport (an image without dimensions, an ad) pushes down what's in view inside a shared container with Scene layers or a cover's wrapper, unlike with GSAP's pins: the browser's scroll anchoring leaves out what's in a `position: sticky` box. Reserve its space, with `width` and `height` on an image or `min-height` on an ad slot
- `createOverlapScroll`'s `trigger` and `cover` must be siblings sharing the same parent. They're read in the page's own markup, through the wrappers of pins, Scene layers and the instance's own overlaps (not another instance's overlaps), so an overlap gets the same `cover` and wrapper whether it registers before or after those are built
- That shared parent also caps how far `cover` can rise: it needs `end - start` worth of content below `trigger`, or the browser releases the wrapper mid-rise, at a point that shifts with the window size (see [Room for the rise](#room-for-the-rise))
- Everything in that parent up to and including `trigger` is pinned with `trigger` until the rise runs out of room. A position such an element reaches before the pin starts resolves correctly, and a same-page link to it lands there from anywhere on the page. A later one is only reached after `cover` has risen over the element, so it has no uncovered scroll position: [`resolveScrollPosition`](#resolvescrollpositionelement-position) and [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances) don't account for that pin, and a same-page link lands where one followed from the top of the page does, with the element pinned below the viewport's top edge and possibly already under `cover`. With that parent `display: contents` or inline, a link to such an element followed from below the cover's start lands late (see [Same-page links](#same-page-links)). Under `display: contents`, a `createStickyPin` pin among them can release late too. Put a plain `div` around that parent's children
- In a flex column or one-column grid, the cover's wrapper holds the elements of that parent up to and including `trigger` in block flow, so the gaps between them are lost and `trigger` and what follows move up by their sum. Space them with margins set by class instead (`.item:not(:first-child) { margin-top: 32px }`, say). A grid with several columns isn't supported: those elements stack in one cell and the rise breaks
- `createStickyTrigger` and `createOverlapScroll` throw if `trigger` isn't inside the shared container. Both build their structure inside it, so a `trigger` elsewhere would wrap, move and style elements the instance doesn't own
- `createStickyPin` works on either side of the container, and throws only for a `trigger` that encloses it (the container itself, or an ancestor). A pin makes `trigger` itself `position:sticky` inside a box holding the pin range, which would pin the container and the layers' dwell padding along with it. A relative offset on `trigger` moves the pin as it does with GSAP's `pin: true`, a percentage one by the px it resolves to at each `refresh()`. A page rule's `!important` `position` other than `sticky` on `trigger` (Bootstrap's `position-relative`, say) keeps it from pinning, as it keeps GSAP's `pin: true` from pinning
- A CSS `transition` on a `createStickyPin` `trigger`'s box, offset or place (its size, padding, margins, `top`, `flex` or `order`, say) isn't supported, including Tailwind's `transition-all` and rules like `* { transition: all .3s }`. A `refresh()` can read a value partway through and leave the pin there. On a flex or grid item, or with a relative `top`, the `refresh()` starts the transition itself, so the pin stays off for good. GSAP's `pin: true` handles box transitions but slides into place as it pins when `top` or `all` transitions. Transitions on `transform`, `opacity`, colors and shadows work, Bootstrap's `.btn` and Tailwind's default `transition` included
- `display: contents` on a `createStickyPin` `trigger` leaves it no box to pin, so it never sticks, as with GSAP's `pin: true`
- A `createOverlapScroll` `trigger`, `cover` or sibling after `cover` that is `display: contents` (Astro's `<astro-island>`, say) has no box. Such a `trigger` starts the freeze window at 0, as in GSAP, and holds the elements before it from the top of the page. Such a `cover` doesn't rise over `trigger`, and its default `end` equals `start`, so a tween scrubbed on the layer jumps to its end there. Such a sibling scrolls under `trigger` instead of over it. Wrap the element in a plain `div` and pass that as `trigger` or `cover` where the element was one
- A `createStickyTrigger` or `createOverlapScroll` layer holds nothing while its `trigger` is `display: none`, from the next `refresh()` until one finds it shown. Hide it by class or id: a rule that counts siblings or steps from the parent (`section:last-child`, `.stack > .card`) matches other elements once a wrapper holds some of them. It can then show a section it should hide, or leave one shown without its layer, and each `refresh()` can move what the wrapper holds, without end if something in there refreshes as it moves. While hidden, the freeze window is 0 to 1 (GSAP keeps it where the section would be), so the layer's animation and callbacks run as soon as the page scrolls, and `once: true` kills it. If they act on something still shown, create the layer in `gsap.matchMedia()` at the widths that show the section. A section that hides itself at the end of its own animation gives up its dwell: what follows moves up by it, and the section comes back only at the top of the page. Use `autoAlpha` or `visibility: hidden` there, which keep the section's place
- Pins inside another pin's `trigger` that reach their sticky position while the outer pin holds release late, by the part of their range that passes during that hold
- A cover's absolutely positioned `endTrigger` inside a `createStickyPin` `trigger` of the same instance reads too early (an end at 400 for an element at 2250, say), since the read takes the pin out of place, and the element's containing block with it. Point `endTrigger` at an element that isn't absolutely positioned
- Moving a `createOverlapScroll` cover's `trigger` to another parent stops the rise when the cover is its instance's only layer: the next `refresh()` doesn't rebuild it. Kill it and create it again after the move
- `disable()` on a layer or pin, or `ScrollTrigger.disable()`, stops its animation and callbacks but not the pinning, where GSAP's own pins come off. Kill it instead, and create it again to turn it back on
- Take a layer's elements out of the document only after killing it or calling `destroy()`. A `refresh()` with a registered layer's `trigger` detached throws and leaves the wrappers it had built, which `destroy()` doesn't remove either
- Selector strings for `trigger`/`endTrigger`/`cover`/`element` resolve against the whole document, as GSAP's own `trigger` does, rather than within the shared container; only the `trigger` rules above restrict where a match may land
- Every option, including ScrollTrigger options passed through, is meant to come from the page's own code. If some come from a configuration other people can edit, build the options object from values you allow instead of passing the configuration through: selectors reach the whole document, callbacks and function-valued `start`/`end` run in the page, and `scrollMarginTargets` writes to every element it matches on each `refresh()`
- ScrollTrigger's `pin`/`pinSpacing`/`anticipatePin` can't be used (pinning is handled by sticky; these are already excluded at the type level)
- GSAP's `clamp()` position wrapper isn't accepted, and a function-valued `start`/`end` is called with no arguments rather than with the `ScrollTrigger` instance GSAP passes (see [Position syntax](#position-syntax))
- A function-valued `start`/`end` (or `top`) of `createStickyTrigger`, `createOverlapScroll` or `createStickyPin` runs inside `refresh()`, in the middle of its measurement. A `refresh()` from there, of any instance, does nothing, as GSAP ignores a ScrollTrigger's `refresh()` during its refresh. `destroy()` and the `create*` methods throw there without doing anything. A `ScrollTrigger.refresh()` or a `kill()` of a layer or pin still takes effect in GSAP. Once a layer or pin of any instance has been handed to `ScrollTrigger.create()`, the `refresh()` calling the function then throws once the function returns, as it does for an error the function throws, and a killed layer or pin comes off right after. A `ScrollTrigger.refresh()` there measures GSAP's triggers in the layout that `refresh()` set up to measure (a Scene's dwell out, during an `end` function's second call), at scroll 0 when the page is at rest, and runs their callbacks there, and inside GSAP's own refresh it leaves the page at scroll 0, so call it again once the function is fixed. Inside GSAP's refresh, that error is reported off GSAP's stack, as any error from `refresh()` there. Change the layout or the triggers outside these functions, then call `ScrollTrigger.refresh()` (see [Calling refresh](#calling-refresh))
- A `createStickyTrigger` Scene layer can't point `endTrigger` at a registered layer later in DOM order; `createOverlapScroll`'s cover layer can (see [End syntax](#end-syntax))
- If a Scene layer's `end` uses a position clause, don't set `endTrigger` to an element that gets pushed down by that same scene's own dwell; the value won't converge
- `end: 'max'` throws on `createStickyTrigger` and `createStickyPin` (see [End syntax](#end-syntax)). End a Scene layer on a dwell distance and a pin on a position clause against `endTrigger` instead, or use `createOverlapScroll`, which takes `'max'`
- If Scene layers' `endTrigger`s depend on each other in a way that never settles, or only settles by counting each other's dwell or in a way no creation order gives, the layers resolve the way GSAP's pins would in one creation order (see [End syntax](#end-syntax)). `refresh()` throws only if that order doesn't settle either
- A few rare layouts with nested Scene layers still resolve to window lengths no creation order of GSAP's pins gives; writing the affected `end` as a dwell avoids it (see [End syntax](#end-syntax))
- Using the same element as the `trigger` of two different `createStickyTrigger`/`createOverlapScroll`/`createStickyPin` calls on one instance throws. Nothing checks this across instances, so give each element to one instance: `createStickyPin` on one element from two instances nests one instance's wrapper inside the other's, and once the outer one's pin (the one whose `refresh()` wrapped the element first) is killed, the inner one's range is wrong
- You must call `refresh()` once manually after registration. Window resize/load recomputation is automatically wired to GSAP's own `refreshInit`, but for layout changes that don't involve those (e.g. content height changes), call `ScrollTrigger.refresh()` yourself (see [Calling refresh](#calling-refresh))
- A layout change made from the `onRefreshInit` of a ScrollTrigger created after every layer and pin (one from `createResolvedTrigger` included), or from a `refreshInit` listener added after them, reaches this module's windows only in the next refresh: GSAP runs those callbacks in the order they were added, and the layers and pins have measured by then. Call `sticky.refresh()` at the end of that callback. Creating the ScrollTrigger before them works too, but the order counts at run time: one re-created in a `gsap.matchMedia()` setup comes after layers created outside the setup once it has switched, so only the `sticky.refresh()` call covers it there. Likewise, an `endTrigger` inside an earlier instance's shared container that a later instance's layer resizes from its `onRefreshInit` stays as the earlier instance last measured it until the next refresh
- Resizes from mobile browsers showing/hiding their address bar are absorbed automatically (see the repository's `ARCHITECTURE.md`, "Two-pass position measurement"), but other causes like `visualViewport` zoom are not handled
- A CSS `zoom` other than 1 on the page (`html { zoom: 1.25 }`, say) isn't supported. Scene layers' windows keep the unzoomed numbers while the page lays out zoomed: under `zoom: 1.25`, a layer 300px down with a 400px dwell sticks from scroll 375 to 875 while its window runs from 300 to 700, so its callbacks and animations run early. GSAP's own pins are partly off under it too
- CSS scroll snapping (`scroll-snap-type`) stops in the wrong places in Safari, which snaps a section where it would be without the dwell. Use ScrollTrigger's `snap` instead
- A CSS animation with `animation-timeline: view()` starts early in Chromium and Safari under two or more of the library's sticky wrappers (Scene or cover), since those browsers count only the nearest one: with two Scene layers of 400px dwell above it, 400px before its element enters the viewport. Use [`createResolvedTrigger`](#createresolvedtriggeroptions) with a scrubbed tween instead
- `refresh()` writes an inline `scroll-margin-top: ... !important` on every element matching `scrollMarginTargets` inside the shared container (when no Scene layer has a dwell, on those a cover pins), and, on engines that drive the correction's ramps in CSS, adopts one stylesheet of its own per instance. That sheet is a constructed one, so a Content Security Policy needs no `style-src` exception for it. Both are undone by `destroy()`, and when the instance's last layer or pin is killed. Page code that assigns `document.adoptedStyleSheets` a new array without that sheet drops it for as long as the instance keeps its layers: on those engines, a same-page link followed from partway down the page then lands late. Add your own sheets to the existing array (`[...document.adoptedStyleSheets, sheet]`) instead. Pass `scrollMarginTargets: null` to opt out (see [Same-page links](#same-page-links))
- Where the browser supports scroll-driven animations, the part of that correction that follows the scroll runs as a CSS animation on the outermost Scene wrapper and on each cover's wrapper that holds a `scrollMarginTargets` element, so a page rule's `animation` that reaches those wrappers from their place (`.section > * { animation: fade-up 1s both }`, say) competes with it. At equal specificity the library's wins and the page's animation doesn't play on the wrapper, and on Safari a link into what a cover pins can still land late. A more specific rule (`.section > div`) wins instead, as does `* { animation: none !important }`, and a same-page link followed from partway down the page lands late. A reduced-motion reset that sets `animation-duration: 0s !important` on every element, or pairs a short duration with a negative `animation-delay` at least as long (`* { animation-delay: -1ms !important; animation-duration: 1ms !important }`, say), makes these animations jump to their end as each window opens, and such a link lands off. One that only shortens the duration (`* { animation-duration: 0.01ms !important }`) or only sets the delay leaves them alone. Where the browser doesn't support scroll-driven animations, none of this applies. These animations also fire `animationstart` and `animationend` events, which bubble through the page's elements as any CSS animation's do
- A ScrollTrigger of your own that pins with GSAP (its `pin` option) outside the shared container leaves what this module measured stale when the pin's spacing changes in a GSAP refresh (a resize with an `end` in `%` of the viewport, say), because GSAP sizes its pins after the `refreshInit` in which this module measures: below the pin, a layer's window opens early or late by the change, and what reads the document's height, such as a cover's `'max'` end, misses the new height. One more `ScrollTrigger.refresh()` puts it right. To avoid the gap, pin that section with `createStickyTrigger` instead, as a layer of the instance it leaves stale, inside that instance's shared container. `createStickyPin` can't replace it, since, unlike GSAP's pin spacing, it adds no scroll distance
- Don't put a shared container inside a pin, GSAP's `pin: true` or a pin of another instance. The layers' windows don't count the pin's hold, as GSAP's own triggers inside a pin don't without `pinnedContainer`, which this module has no counterpart for. Inside another instance's pin, a scene freezes on screen later than its window by the length of the hold; inside GSAP's `pin: true`, a scene may not freeze at all and jumps by its dwell when the pin releases
- A cover's or a pin's `endTrigger` inside GSAP's `pin: true` or a pin of another instance is read as if the pin weren't there, as GSAP reads a trigger inside a pin without `pinnedContainer` (see [End syntax](#end-syntax)). Inside GSAP's `pin: true`, a `refresh()` or `ScrollTrigger.refresh()` while that pin is pinned also moves the cover's end, or the release of the pin that names it, early, until the next refresh outside the pinned range, and a `resolveScrollPosition` or `getScrollTop` call made while it's pinned reads an element inside it where it sits on screen. GSAP's own ScrollTriggers on elements inside the pin, created after it, misread the same way. Use an `endTrigger` outside the pin
- A `resolveScrollPosition` or `getScrollTop` call made while the page scrolls (while `ScrollTrigger.isScrolling()` says so, which lasts a moment past the scroll's end, or from a ScrollTrigger callback the scroll runs) measures an element inside another instance's pin, or inside a `position: sticky` element of the page's own, where it sits at that moment, since going to scroll 0 would stop the scroll. When that element is stuck, the result comes out late by however far it is stuck. For an element in another instance's Scene or cover layer whose window opens before scroll 0 (see [Position syntax](#position-syntax)), it comes out early instead, by how far that layer carries the element at scroll 0. Call it at rest, or from a function-valued `start`/`end`, which runs inside a refresh
- Shared containers inside a shadow root aren't supported. Where the browser supports scroll-driven animations, the correction's stylesheet isn't adopted there, so a same-page link followed from partway down the page lands late, and a layout change inside it made from the `onRefreshInit` of a ScrollTrigger created between two layers reaches their windows only in the next refresh
- Don't nest one `StickyScrollTrigger` instance's shared container inside another's. The inner instance's layers don't count the outer one's dwell, so their windows open too early by however much of that dwell comes before them. For a target inside both, [`getScrollTop`](#stickyscrolltriggergetscrolltopelement-instances)'s ownership check also picks the first one listed with layers or pins built, and a same-page link to such a target lands by one instance's correction only. Give each instance its own part of the page instead
- Use one instance with layers per shared container at a time. Each instance counts only its own Scene layers' dwell: with two on one container, layers lower on the page open early by the other instance's dwell above them, whichever was created first, and if the two instances' layers alternate down the page, all dwell is lost. A new instance in each `gsap.matchMedia()` setup is fine when every layer and pin goes to `ScrollTrigger.create()`, since the setup's revert kills the previous instance's layers and hands the container back (see [`destroy()`](#destroy))

## License

[MIT](LICENSE)
