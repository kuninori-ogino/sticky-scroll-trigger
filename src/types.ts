/**
 * Type definitions for the public options and the internal layer (Layer) representation.
 */

import type { InlinePosition } from './dom';
import type { NestedStickyOptimization } from './dormancy';
import type { CoverEndInput, EndInput, PositionInput } from './position';
import type { EXCLUDED_VAR_KEYS } from './vars';

// ScrollTrigger.Vars keys this module decides for itself. See vars.ts for the full list and why
// each is excluded; index.ts's #assertNoExcludedVars enforces the same list at runtime, since
// PassThroughVars only stops a TypeScript caller.
export type PassThroughVars = Omit<ScrollTrigger.Vars, typeof EXCLUDED_VAR_KEYS[number]>;

export interface StickyScrollTriggerOptions {
  // Which elements inside the shared container get their scroll-margin-top kept in sync, so the
  // browser's own scroll-into-view accounts for Scene layer dwell and for what a cover pins with
  // its trigger (see scrollMargin.ts).
  // Defaults to '[id]', the set that same-page fragment links and ':target' can actually reach.
  // Pass null to leave scroll-margin-top alone entirely.
  scrollMarginTargets?: string | null;
  // Whether sticky elements far from their range are laid out as position:relative at the same
  // offset, to spare WebKit's slow nested-sticky layout (see dormancy.ts). 'auto' (the default)
  // turns it on only where the library expects a gain, 'always' on every engine, 'off' never.
  nestedStickyOptimization?: NestedStickyOptimization;
}

// trigger/endTrigger/cover also accept a CSS selector string, resolved via document.querySelector
// (same as GSAP ScrollTrigger's own trigger/endTrigger). Where only a position is read, any Element
// will do, an SVG one included; one the library wraps has to be an HTMLElement.
export interface CreateStickyTriggerOptions extends PassThroughVars {
  trigger: string | Element;
  start?: PositionInput;
  end?: EndInput;
  // Reference element for a position-clause end. Defaults to trigger itself.
  endTrigger?: string | Element;
}

export interface CreateResolvedTriggerOptions extends PassThroughVars {
  trigger: string | Element;
  start?: PositionInput; // Defaults to 'top bottom'.
  end?: PositionInput; // Defaults to 'bottom top'.
  // start is relative to trigger, end to this element. Defaults to trigger itself.
  endTrigger?: string | Element;
}

export interface CreateOverlapScrollOptions extends PassThroughVars {
  // The pinned side that gets covered. Must sit directly inside the shared container.
  trigger: string | HTMLElement;
  // The first element of the covering side. Defaults to trigger.nextElementSibling.
  cover?: string | HTMLElement;
  start?: PositionInput; // trigger's pinned position. Defaults to 'bottom bottom'.
  // When omitted (null), or a function returns null, auto-computed as "the distance until cover's
  // top edge arrives".
  end?: CoverEndInput | null;
  endTrigger?: string | Element; // Defaults to trigger itself.
}

interface LayerBase {
  trigger: Element;
  endTrigger: Element;
  wrapper: HTMLDivElement | null;
  start: PositionInput;
  // The freeze window (absolute scroll positions, px) handed to GSAP, computed by refresh().
  // Invariant: freezeEnd >= freezeStart (clamped for every end mode).
  freezeStart: number;
  freezeEnd: number;
  // Where the page stands still for this layer, which every page position uses (see
  // freezeWindow.ts's LayerPlan).
  engagedStart: number;
  engagedEnd: number;
  // Whether the last refresh() found trigger display: none. The layer holds nothing then.
  hidden: boolean;
}

export interface SceneLayer extends LayerBase {
  kind: 'scene';
  container: HTMLDivElement | null; // Assigned during build().
  padding: HTMLDivElement | null;
  end: EndInput;
}

export interface CoverLayer extends LayerBase {
  kind: 'cover';
  trigger: HTMLElement;
  cover: HTMLElement;
  end: CoverEndInput | null; // null means "auto-compute the distance to fully cover it".
}

export type Layer = SceneLayer | CoverLayer;

export interface CreateStickyPinOptions extends PassThroughVars {
  trigger: string | HTMLElement;
  // Where trigger lands in the viewport while pinned, in the same position syntax as the other
  // methods' start (e.g. 'top top', 'bottom bottom', 'top 20%'). Defaults to 'top top'.
  // A bare number means GSAP's absolute scroll position here, and passing one throws: a pin
  // engages when position:sticky engages, so it has nothing to set on the scroll axis. Use `top`
  // for a px distance instead.
  start?: PositionInput;
  // A px distance from the viewport's top edge, i.e. sticky's own CSS `top`, as a plain number:
  // the one thing the syntax above can't spell. top: 20 is start: 'top 20px'. Defaults to 0.
  // Passing both start and top is an error; a null top counts as omitted, as does any start GSAP
  // replaces with its default (null, false, NaN or '').
  top?: number | (() => number);
  endTrigger?: string | Element; // Defaults to trigger itself.
  // Which position of endTrigger releases the pin. Defaults to 'bottom top', which holds the pin
  // for endTrigger's own height.
  end?: PositionInput;
}

export interface PinLayer {
  trigger: HTMLElement;
  // Captured by #wrapUnwrappedPins, and put back by unwrapPin (see InlinePosition in dom.ts).
  savedPosition: InlinePosition;
  // Nesting assigned by #wrapUnwrappedPins during refresh() (outer: the room trigger takes,
  // inner: the pin range).
  outer: HTMLDivElement | null;
  inner: HTMLDivElement | null;
  // Writes the pin range and sticky top the last refresh() planned, given the cover wrappers that
  // hold the pin now.
  applyRange: (() => void) | null;
  // Always a position clause: createStickyPin normalizes a `top` option into one at registration
  // (see its topToStartClause).
  start: PositionInput;
  endTrigger: Element;
  end: PositionInput;
}
