/**
 * Pins multiple ScrollTrigger effects with native position:sticky instead of GSAP pinning, by
 * wrapping the shared container in nested sticky layers. This is the only public entry point;
 * every other module under src/ is internal.
 */

import {
  captureInlinePosition,
  compareDocumentOrder,
  describeElement,
  documentTop,
  fitPinBoxes,
  insertSpacers,
  isMovingDom,
  isHidden,
  isPinRangeWrite,
  isShown,
  liftAboveStickyWrapper,
  logicalNextSibling,
  logicalParent,
  measureDocumentHeightWithoutPinRanges,
  measureDocumentMaxScroll,
  measurePageHeight,
  measureUsedHeight,
  measureViewportHeight,
  physicalHolder,
  readThenRestore,
  resolveElement,
  resolveEndTrigger,
  resolveRoot,
  sceneSentinel,
  stripStickyPositions,
  unwrapPin,
  wrapPin,
} from './dom';
import type { FittedPins, InlinePosition, PinOffsets } from './dom';
import {
  clearDormancy,
  dormancyAfterScrollZero,
  dormancyAtScrollZero,
  isWebKit,
  rebuildDormancy,
  registerDormancyClient,
  takeGsapRefreshRestore,
  unregisterDormancyClient,
} from './dormancy';
import type { DormancyClient } from './dormancy';
import {
  addGsapListener,
  classOf,
  isRefreshing,
  isScrollingOrUpdating,
  removeGsapListener,
  refreshAll,
  revertAfterMeasure,
  scrollRecord,
  syncScrollCache,
} from './gsap';
import type { ScrollTriggerClass } from './gsap';
import {
  carriedMarginOf,
  clearHeightForRead,
  clearRangeForRead,
  clearStickyForRead,
  commitCarriedMargin,
  commitCssText,
  commitHeight,
  commitHeldMargin,
  commitInert,
  commitOuterPosition,
  commitPinOffsets,
  commitPosition,
  commitRange,
  commitSticky,
  holdPinForRead,
  holdRelativeForRead,
  isMarginHeld,
} from './commit';
import {
  asLayerHandler,
  asStartEndFunction,
  assertOutsideStartEndFunction,
  evaluateLive,
  inLayerHandler,
  inStartEndFunction,
  noteStartEndFunctionCall,
  resolveOutsideEvaluation,
} from './liveEvaluation';
import {
  carriedBy,
  createScrollMarginSync,
  isPageLoading,
  reachThroughCarries,
} from './scrollMargin';
import type { CoverCarry } from './scrollMargin';
import {
  enterScrollZero,
  gsapScrollToZero,
  isGsapAtZero,
  isPageScrolling,
  isUserScrolling,
  mayBeStuckAround,
  moveScrollZeroReturn,
  realScroll,
  scrollBackTo,
  scrollZeroReturnTop,
} from './scrollZero';
import { buildCover, buildStructure, isDomOrderStale, unbuildCover, unbuildStructure } from './structure';
import {
  dwellBeforeReach,
  dwellConsumedAt,
  planLayers,
  TIE_TOLERANCE_PX,
} from './freezeWindow';
import type { EndSpec, LayerMeasurement } from './freezeWindow';
import { firstShownFrom, measureLayer } from './measure';
import {
  classifyPosition,
  endOrDefault,
  isOmitted,
  orDefault,
  prefixSpacedRelativeEnd,
  resolveAnchorTop,
  resolveDwell,
  resolveMaxOffset,
  resolveMaybeFn,
} from './position';
import type { ClassifiedPosition, PositionInput } from './position';
import { EXCLUDED_VAR_KEYS } from './vars';
import type {
  CoverLayer,
  CreateOverlapScrollOptions,
  CreateResolvedTriggerOptions,
  CreateStickyPinOptions,
  CreateStickyTriggerOptions,
  Layer,
  PinLayer,
  StickyScrollTriggerOptions,
} from './types';

export type {
  CreateOverlapScrollOptions,
  CreateResolvedTriggerOptions,
  CreateStickyPinOptions,
  CreateStickyTriggerOptions,
  StickyScrollTriggerOptions,
} from './types';
export type { EndInput, EndValue, PositionInput } from './position';
export type { NestedStickyOptimization } from './dormancy';

// createStickyPin's `top`, converted into the clause form that everything downstream works with.
// Why it's a separate option at all: see the rejection in #planPinLayers.
const topToStartClause = (top: number | (() => number)): PositionInput => {
  const toClause = (value: number): string => {
    if (!Number.isFinite(value)) {
      throw new Error(
        `StickyScrollTrigger: createStickyPin's top must be a finite number, got ${value}.`,
      );
    }

    return `top ${value}px`;
  };

  return typeof top === 'function' ? () => toClause(top()) : toClause(top);
};

// Converts createStickyPin's resolved end into the absolute scroll position where the pin lets go,
// as a function of engageScroll that reads no layout. engageScroll is where position:sticky takes
// hold, which a dwell counts from, the same as a Scene layer's freezeStart (freezeWindow.ts's
// EndSpec). toScroll turns an element's natural reach point into the scroll that really gets it
// there. Each form is read the way GSAP reads it:
// - a dwell ('+=400', '+=100%', the latter against the viewport): that distance past engageScroll,
//   with endTrigger ignored. Only a value that both starts with '+=' and holds no space is one, so
//   an ordinary clause carrying an offset ('bottom top+=40') resolves against endTrigger below, as
//   does the spaced '+=' form once prefixSpacedRelativeEnd has given it the start's element token.
// - an absolute scroll position (a bare number): that position, independent of engageScroll and
//   endTrigger alike. Same idea as an absolute start for Scene/Cover layers (see measure.ts's
//   resolveStartSpec).
// - a position clause: where endTrigger's own side reaches the viewport's.
// classifiedEnd excludes 'max' rather than handling it, because #planPinLayers rejects that
// first. The exclusion makes that rejection a precondition the compiler checks. A 'max'
// branch here would instead be dead code that starts running if the caller ever moves its throw.
const resolvePinReleaseScroll = (
  endTrigger: Element,
  classifiedEnd: Exclude<ClassifiedPosition, { kind: 'max' }>,
  viewportHeight: number,
  toScroll: (element: Element, reachedAt: number) => number,
): ((engageScroll: number) => number) => {
  switch (classifiedEnd.kind) {
    case 'dwell':
      return (engageScroll) => engageScroll + resolveDwell(classifiedEnd.value, viewportHeight);

    case 'absolute':
      return () => classifiedEnd.value;

    case 'clause': {
      const scroll = toScroll(
        endTrigger,
        documentTop(endTrigger)
        - resolveAnchorTop(classifiedEnd.value, measurePageHeight(endTrigger), viewportHeight),
      );

      return () => scroll;
    }
  }
};

const removeItem = <T>(list: T[], item: T): void => {
  const index = list.indexOf(item);

  if (index !== -1) list.splice(index, 1);
};

type MeasuredLayers = { structureTop: number; measured: LayerMeasurement[] };

type PlannedPin = { layer: PinLayer; range: () => { height: number; topPx: number | null } };

// The content at the viewport's top edge: where it sits in the unpadded layout, and how much of
// each Scene layer's dwell the scroll has gone through to get there.
type ContentPosition = {
  natural: number;
  // By trigger, unique among the layers registered at a time.
  consumed: Map<Element, { px: number; past: boolean }>;
};

// The number a re-evaluated end gives: measure.ts's liveEnd is only there for these two modes.
const liveEndValue = (spec: EndSpec): number => {
  if (spec.mode === 'dwell') return spec.distancePx;

  return spec.mode === 'absolute' ? spec.value : 0;
};

// An end function is evaluated again at most this many times per refresh(), so one whose value
// keeps moving its own layout can't loop. Two usually settle it: one moves, the next confirms.
const LIVE_END_ROUNDS = 6;
// Sub-pixel layout noise isn't a move.
const LIVE_END_TOLERANCE_PX = 0.5;
// Instances whose last kill came mid-scroll and still hold their structure.
const pendingDisarms = new Set<StickyScrollTrigger>();

// Content to keep in place after a last kill, until it is (see #disarmKeepingContent). cls
// outlives a destroy() in between, for GSAP's scroll cache.
type PendingKeep = {
  owner: StickyScrollTrigger;
  position: ContentPosition;
  cls: ScrollTriggerClass | null;
  onlyAtRest: boolean;
  // Made mid-scroll: kept only in GSAP's record (see #flushPendingDisarmForRevert).
  recordOnly: boolean;
};

const pendingKeeps = new Set<PendingKeep>();
// The kill batch each instance has yet to catch up, at most one. A batch's own refreshInit listener
// comes after those of the layers registered before the kill, so every layer's handler runs them
// all first.
const pendingCatchUps = new Map<StickyScrollTrigger, () => boolean>();
// Counts structures taken down, and levels that stop or start holding, by any instance: only such a
// change moves a container under windows measured before it (a stuck ancestor's offset doesn't).
let structureChanges = 0;
// The instances that have refreshed in the GSAP refresh under way, each with what it read outside
// its own structure (see #outsideReads). Two GSAP refreshes in one task share it.
let refreshedInGsapRefresh: Map<StickyScrollTrigger, string> | null = null;
// Every armed instance: an end function's evaluation takes out the padding of those later in the
// page (see #evaluateLiveEnd).
const armedInstances = new Set<StickyScrollTrigger>();
// The class an instance last took from GSAP, for a read with none armed (see isPageScrolling).
let lastScrollTriggerClass: ScrollTriggerClass | null = null;
// How often held work checks isScrolling(), the condition GSAP holds its own refresh on, so it
// waits as long (a finger held down, or ScrollTrigger.disable() mid-scroll). A poll, not
// scrollEnd: ScrollTrigger.killAll() drops every listener, and GSAP also fires scrollEnd from the
// first scroll event after a pause.
const REST_POLL_MS = 100;
// Refreshes skipped during a DOM move, by instance, with the GSAP class whose refresh each came in
// (see #runRefresh).
const refreshedDuringMove = new Map<StickyScrollTrigger, ScrollTriggerClass | null>();

// Runs each step even if an earlier one throws. The first error is thrown; later ones go off the
// stack, so none is lost.
const runEach = (...steps: (() => void)[]): void => {
  let failure: { error: unknown } | null = null;

  steps.forEach((step) => {
    try {
      step();
    } catch (error) {
      if (!failure) {
        failure = { error };
      } else {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  });

  if (failure) throw (failure as { error: unknown }).error;
};

export default class StickyScrollTrigger {
  #rootElement: HTMLElement;
  // The set of layers that "should" exist. Changes immediately on register, kill, and reorder.
  #layers: Layer[] = [];
  // The layers last built into the DOM. A layer that a kill removed from `#layers` stays here until
  // the batch's refresh: a Scene one still built, a cover one already unbuilt by the kill.
  #builtLayers: Layer[] = [];
  // The outermost container's top and structureChanges when the windows were measured, null before.
  // Another instance's rebuild above moves the container, and the windows with it.
  #measuredStructure: { top: number; changes: number } | null = null;
  // Restore callbacks for cover layers' z-order. Kept in a WeakMap so destroy() can call them
  // even without going through GSAP's onKill.
  #coverRestoreByLayer = new WeakMap<CoverLayer, () => void>();
  #built = false;
  #dirty = false; // Set true when a trigger is added/removed; the next refresh() catches up.
  #outermostContainer: HTMLDivElement | null = null;
  #destroyed = false;
  // #runRefresh frames on the stack: page code a DOM move runs (see #runRefresh) comes in at 1.
  #depth = 0;
  // The outermost run measures again: page code inside it asked for a refresh or registered a
  // layer.
  #measureAgain = false;
  // Set by a kill whose catch-up hasn't run: the next refresh() keeps the content in place.
  #keepContentPending = false;
  // A refresh() skipped during a DOM move, with no run measuring since (see #runRefreshesOwed).
  #refreshOwed = false;
  // The batch held for the end of the scroll, and the timer that polls for it.
  #deferredRun: (() => void) | null = null;
  #restTimer: ReturnType<typeof setTimeout> | null = null;
  // A last kill's content to keep, until #applyPendingKeep.
  #pendingKeep: PendingKeep | null = null;
  // The ScrollTrigger class, read at runtime off the `self` GSAP passes to its callbacks, so gsap
  // is never imported (see gsap.ts). Null until the first onKill/onRefreshInit, and
  // again after destroy().
  #scrollTriggerClass: ScrollTriggerClass | null = null;
  // Independent of Scene/Cover layers, implemented with plain position:sticky alone.
  #pinLayers: PinLayer[] = [];
  // Keeps scroll-margin-top on same-page-link targets in step with Scene dwell and cover carries,
  // so the browser's own scroll-into-view lands right (see scrollMargin.ts).
  // Null while the instance is disarmed.
  #scrollMarginSync: ReturnType<typeof createScrollMarginSync> | null = null;
  #scrollMarginTargets: string | null;
  // True while a layer or pin is registered (see #arm).
  #armed = false;
  // Watches the DOM through one GSAP refresh, from this instance's last refresh() on (see
  // #createAutoRefreshHandler).
  #dispatchObserver: MutationObserver | null = null;
  // Whether the last refresh() to get through planning read the page's height (a cover's 'max', a
  // pin's room), which another instance can move (see #outsideReads).
  #readsPageHeight = false;
  // This instance's share of the page-level dormancy table, or null where it stays off (see
  // dormancy.ts).
  #dormancyClient: DormancyClient | null = null;

  constructor(root: string | HTMLElement, options: StickyScrollTriggerOptions = {}) {
    this.#rootElement = resolveRoot(root);

    const scrollMarginTargets = options.scrollMarginTargets === undefined
      ? '[id]'
      : options.scrollMarginTargets;

    // Validated here rather than inside refresh(): refresh() runs from GSAP's own dispatch, so
    // an uncaught SyntaxError from querySelectorAll on an invalid selector would abort every
    // other ScrollTrigger's refresh on the page.
    if (scrollMarginTargets !== null) {
      try {
        this.#rootElement.querySelectorAll(scrollMarginTargets);
      } catch {
        throw new Error(
          `StickyScrollTrigger: scrollMarginTargets "${scrollMarginTargets}" is not a `
          + 'valid CSS selector.',
        );
      }
    }

    // Unlike scrollMarginTargets, null isn't a value here: it gets the error rather than 'auto'.
    const optimization = options.nestedStickyOptimization === undefined
      ? 'auto'
      : options.nestedStickyOptimization;

    if (!['auto', 'always', 'off'].includes(optimization)) {
      throw new Error(
        `StickyScrollTrigger: nestedStickyOptimization must be 'auto', 'always' or 'off', got `
        + `${String(optimization)}.`,
      );
    }

    this.#scrollMarginTargets = scrollMarginTargets;

    // Other engines don't slow down with depth, so 'auto' leaves them at this one check.
    if (optimization === 'always' || (optimization === 'auto' && isWebKit())) {
      this.#dormancyClient = {
        mode: optimization,
        ownedElements: () => this.#ownedStickyElements(),
        demotableElements: () => this.#builtWrappers(),
      };
    }
  }

  // Page-level side effects start with the first layer or pin, not at construction: an instance
  // created per gsap.matchMedia setup and never destroyed acts on the page only while it has one.
  #arm(): void {
    const held = pendingDisarms.delete(this);

    // Registering again before the scroll stopped: the rebuild reuses the structure, and the last
    // kill's keep goes, for the reason below.
    if (held) this.#keepContentPending = false;

    // One armed all along puts nothing back.
    if (this.#armed && !held) return;

    // A last kill's keep on an overlapping container goes: this registration puts a dwell back that
    // its windows don't count. The scroll number stays, as with GSAP's own pins.
    pendingKeeps.forEach((keep) => {
      if (!keep.owner.#overlaps(this)) return;

      keep.owner.#pendingKeep = null;
      pendingKeeps.delete(keep);
    });

    if (this.#armed) return;

    this.#armed = true;
    armedInstances.add(this);
    this.#scrollMarginSync = createScrollMarginSync(this.#rootElement, this.#scrollMarginTargets);

    if (this.#dormancyClient) registerDormancyClient(this.#dormancyClient);
  }

  // The last kill hands the page back as destroy() does, at once unless the page is scrolling,
  // and the next registration arms the instance again. The scheduled batch still refreshes GSAP
  // for the triggers left.
  #disarmIfEmpty(): void {
    if (this.#armed && !this.#destroyed && !this.#layers.length && !this.#pinLayers.length) {
      if (pendingDisarms.has(this)) return;

      const cls = this.#scrollTriggerClass;

      // Mid-scroll, the structure stays until the scroll stops, so the content keeps its place
      // without a scroll mid-fling (see #scheduleCatchUp).
      if (!isRefreshing(cls) && isScrollingOrUpdating(cls)) {
        pendingDisarms.add(this);
        // An update no scroll started (ScrollTrigger.update(), say) is over by the microtask.
        queueMicrotask(() => this.#settleWhenAtRest());

        return;
      }

      // GSAP marks a scroll only after scrollStart and the first update (ScrollTrigger.js:387-388),
      // so a kill from a scroll listener ahead of it reads as at rest: its keep is dropped if a
      // scroll has begun by the time it runs.
      this.#disarmKeepingContent(true);
    }
  }

  // A registration expects the page back as it was, on this container and any around or inside
  // it, before it reads the DOM (a cover's default is trigger's next sibling; a selector can
  // use child combinators). The content is kept as for destroy() (see #disarmKeepingContent),
  // unless the create* call then arms this instance, which cancels that keep (see #arm).
  // Only create* calls release a hold. One that throws before the flush leaves it in place; one
  // that throws after has released it already.
  #flushOverlappingDisarms(): void {
    // A registration on a destroyed instance throws without registering anything.
    if (this.#destroyed) return;

    pendingDisarms.forEach((other) => {
      // This instance's own hold is #arm's to cancel. createResolvedTrigger registers nothing: it
      // measures the held structure, as resolveScrollPosition does, and the batch's GSAP refresh
      // measures it again.
      if (other !== this && other.#overlaps(this)) other.#flushPendingDisarmForRevert();
    });
  }

  // Tears down and keeps the content at the viewport's top in place once the task is over, unless
  // an instance armed since on an overlapping container cancels it (see #arm). The keep runs
  // before GSAP next measures (in the batch's refreshInit or before its ScrollTrigger.refresh(),
  // else in a microtask); inside GSAP's refresh it moves the record at once. onlyAtRest drops it
  // if a scroll has begun, and recordOnly keeps it only in that record.
  #disarmKeepingContent(onlyAtRest = false, recordOnly = false): void {
    // With nothing built there is no dwell to take off.
    const position = this.#built ? this.#naturalScrollTop(this.#builtLayers) : null;

    this.#keepContentPending = false;
    this.#disarm();

    if (!position) return;

    // GSAP clears the record once it has scrolled back (ScrollTrigger.js:557-568), and a kill
    // from onRefresh or the update after it comes later: then the keep waits for the end of the
    // refresh like any other. A mid-scroll revert's keep waits too, so the registration that
    // usually follows can cancel it.
    if (!recordOnly && scrollRecord(this.#scrollTriggerClass)) {
      this.#keepContent(position);

      return;
    }

    this.#pendingKeep = {
      owner: this,
      position,
      cls: this.#scrollTriggerClass,
      onlyAtRest,
      recordOnly,
    };
    pendingKeeps.add(this.#pendingKeep);
    queueMicrotask(() => this.#applyPendingKeep());
  }

  #applyPendingKeep(): void {
    const keep = this.#pendingKeep;

    if (!keep) return;

    this.#pendingKeep = null;
    pendingKeeps.delete(keep);

    // Moving GSAP's record adds no scroll, so it always can; a scroll of the library's own only at
    // rest, and never for a keep made mid-scroll.
    if (scrollRecord(keep.cls) !== null
      || (!keep.recordOnly && !(keep.onlyAtRest && isUserScrolling(keep.cls)))) {
      this.#keepContent(keep.position, keep.cls);
    }
  }

  #overlaps(other: StickyScrollTrigger): boolean {
    return this.#rootElement.contains(other.#rootElement)
      || other.#rootElement.contains(this.#rootElement);
  }

  // Runs run now, or once GSAP no longer reports a scroll, after any run already waiting (a kill
  // batch with its listener to drop, say).
  #runWhenAtRest(cls: ScrollTriggerClass | null, run: () => void): void {
    // #tearDown has cleared #deferredRun for good: a run set after it would stay there.
    if (this.#destroyed || !isUserScrolling(cls)) {
      run();

      return;
    }

    const earlier = this.#deferredRun;

    this.#deferredRun = earlier ? () => runEach(earlier, run) : run;
    this.#settleWhenAtRest();
  }

  // Runs what was held for the end of the scroll (a kill's catch-up, a new pin's or layer's
  // refresh) once GSAP no longer reports one: the last kill's teardown first, so the batch's GSAP
  // refresh measures without it.
  #settleWhenAtRest(): void {
    if (this.#destroyed || this.#restTimer !== null) return;

    if (isUserScrolling(this.#scrollTriggerClass)) {
      this.#restTimer = setTimeout(() => {
        this.#restTimer = null;
        this.#settleWhenAtRest();
      }, REST_POLL_MS);

      return;
    }

    const run = this.#deferredRun;

    this.#deferredRun = null;

    runEach(() => this.#flushPendingDisarm(), () => run?.());
  }

  #flushPendingDisarm(onlyAtRest = false, recordOnly = false): void {
    if (pendingDisarms.delete(this) && !this.#destroyed && !this.#layers.length
      && !this.#pinLayers.length) {
      this.#disarmKeepingContent(onlyAtRest, recordOnly);
    }
  }

  // Mid-scroll the content is kept only in GSAP's record, which GSAP scrolls back to anyway: a
  // scroll of the library's own would stop a fling. Inside GSAP's update alone, whether a scroll
  // has begun shows only once the update is over.
  #flushPendingDisarmForRevert(): void {
    this.#flushPendingDisarm(true, isUserScrolling(this.#scrollTriggerClass));
  }

  #disarm(): void {
    this.#armed = false;
    armedInstances.delete(this);

    // Even with no client of its own, its wrappers were ancestors in the other instances' ranges.
    unregisterDormancyClient(this.#dormancyClient);

    // Before #unbuild removes the outermost container, which hosts the scroll-driven ramps.
    this.#scrollMarginSync?.restore();
    this.#scrollMarginSync = null;
    this.#restoreCoverLifts();
    this.#unbuild();
    this.#builtLayers = [];
  }

  // Every element this instance has made sticky: the wrappers still built, and the wrapped pins.
  #ownedStickyElements(): HTMLElement[] {
    return [...this.#builtWrappers(), ...this.#wrappedPinTriggers()];
  }

  // Without a hidden trigger's level: nothing there is sticky to reset, and a read that made it
  // relative would measure absolute content against it.
  #builtWrappers(): HTMLElement[] {
    return this.#builtLayers.flatMap(({ wrapper, hidden }) => (
      wrapper && !hidden ? [wrapper] : []));
  }

  #wrappedPinTriggers(): HTMLElement[] {
    return this.#pinLayers.flatMap(({ trigger, inner }) => (inner ? [trigger] : []));
  }

  #unbuild() {
    if (!this.#built) return;

    unbuildStructure(this.#rootElement, this.#builtLayers, this.#outermostContainer);
    structureChanges += 1;
    this.#measuredStructure = null;
    this.#outermostContainer = null;
    this.#built = false;
  }

  // Whether every change since the build is a removal. With only covers or pins left, taking the
  // structure down would move the container's subtree as a rebuild does.
  #onlyRemoved(): boolean {
    const built = new Set(this.#builtLayers);

    return this.#layers.every((layer) => built.has(layer));
  }

  // Rebuilding would move the container's subtree, which without moveBefore() reloads iframes and
  // drops focus inside it, so a removed Scene level stays in the DOM, static and with no padding,
  // until the next rebuild or the disarm takes the whole structure down.
  #makeRemovedInert(): void {
    const kept = new Set(this.#layers);
    const removed = this.#builtLayers.flatMap((layer) => (
      !kept.has(layer) && layer.kind === 'scene' ? [layer] : []));

    for (const layer of removed) {
      if (!layer.wrapper) continue;

      commitInert(layer.wrapper, layer.padding);
      layer.wrapper = null;
      layer.container = null;
      layer.padding = null;
    }

    // With no Scene level left, the margin collapses out through the empty paddings as unwrapped.
    const sentinel = removed.length && !this.#layers.some((layer) => layer.kind === 'scene')
      ? sceneSentinel(this.#rootElement)
      : null;

    if (sentinel) commitHeldMargin(sentinel, false);

    this.#builtLayers = [...this.#layers];
    structureChanges += 1;
    this.#measuredStructure = null;
    this.#dirty = false;
  }

  #build() {
    this.#outermostContainer = buildStructure(this.#rootElement, this.#layers);
    // buildStructure sorts layers into DOM order; keep a copy of the result.
    this.#builtLayers = [...this.#layers];
    this.#built = true;
    this.#dirty = false;
  }

  // A kill's catch-up before GSAP measures: a held last kill's teardown (GSAP measures now, so it
  // goes now), the rebuild, and a last kill's content keep.
  #catchUp(): void {
    this.#flushPendingDisarm();
    this.#runRefresh();
    this.#applyPendingKeep();
  }

  // Defers the kills' refresh() to a microtask, or to a GSAP refresh later in the task, so kills
  // within the same task coalesce into one: rebuilding per kill would be O(n^2). That refresh()
  // makes the killed Scene levels inert (see #makeRemovedInert), and rebuilds only if a layer was
  // also added or a trigger moved. The last kill tears down without a rebuild instead (see
  // #disarmIfEmpty), which moves the subtree once. While the page scrolls, both wait for the
  // scroll to stop.
  //
  // GSAP doesn't re-read function-valued start/end until ScrollTrigger.refresh() is called, so
  // refresh() alone would leave GSAP's cache holding stale freezeStart/freezeEnd. The microtask
  // calls ScrollTrigger.refresh() instead, and the batch catches up in its refreshInit, as it does
  // for a GSAP refresh later in the task: one run, before GSAP measures.
  #scheduleCatchUp() {
    if (this.#destroyed) return;

    // Set even with the batch already scheduled, since a refresh() after an earlier kill clears it.
    // Nothing built has no dwell to take off.
    if (this.#built) this.#keepContentPending = true;

    // Lifts what the unwrap put back beside an earlier cover, whose wrapper, still stuck, would
    // paint over it until the scroll stops. Per kill, since a batch held till then can take more,
    // and off the stack, since a run around the kill lifts too.
    queueMicrotask(() => {
      this.#restoreCoverLifts();
      this.#liftCovers();
    });

    if (pendingCatchUps.has(this)) return;

    // Lets that GSAP refresh measure without the killed layers, even with no layer left to run
    // refresh() from its own onRefreshInit.
    const cls = this.#scrollTriggerClass;
    // Not caught up yet; a kill after that starts the next batch, with its own GSAP refresh.
    const pending = () => pendingCatchUps.get(this) === catchUpNow;

    // True if it caught up.
    const catchUpNow = (): boolean => {
      if (!pending()) return false;

      pendingCatchUps.delete(this);

      if (this.#destroyed) return false;

      try {
        this.#catchUp();
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }

      return true;
    };

    pendingCatchUps.set(this, catchUpNow);

    // In a GSAP refresh started from a start or end function, the catch-up waits for the microtask
    // (see #createAutoRefreshHandler).
    const onRefreshInit = () => {
      if (inStartEndFunction()) {
        noteStartEndFunctionCall('ScrollTrigger.refresh()');

        return undefined;
      }

      if (!catchUpNow()) return undefined;

      const restoreDormancy = takeGsapRefreshRestore();

      return restoreDormancy ? revertAfterMeasure(restoreDormancy) : undefined;
    };

    addGsapListener(cls, 'refreshInit', onRefreshInit);

    const run = () => {
      try {
        if (pending() && !this.#destroyed) refreshAll(this.#scrollTriggerClass);
      } finally {
        // Off the stack: GSAP's dispatch maps over its live listener array.
        removeGsapListener(cls, 'refreshInit', onRefreshInit);
        // No dispatch caught it up: no class, or a listener threw before it did.
        catchUpNow();
      }
    };

    // While the page scrolls, the killed layers' padding stays until the scroll stops, as GSAP
    // holds its own refresh: keeping the content in place then needs no scroll mid-fling.
    queueMicrotask(() => (pending() ? this.#runWhenAtRest(cls, run) : run()));
  }

  // Reads the ScrollTrigger class off the `self` that onKill/onRefreshInit pass in, so gsap is
  // never imported (see gsap.ts). Shared by #registerLayer's and createStickyPin's
  // handlers.
  //
  // Does nothing once destroyed: destroy() leaves these handlers registered, and a later kill()
  // or refreshInit would otherwise re-capture the class.
  #captureScrollTriggerClass(self: ScrollTrigger) {
    if (this.#destroyed) return;

    this.#scrollTriggerClass = classOf(self);
    lastScrollTriggerClass = this.#scrollTriggerClass;
  }

  // A kill from a start or end function would take a layer out of the measurement under way: its
  // part here waits for a microtask, after the refresh() calling the function has thrown. A layer
  // already off has nothing to take out.
  #afterStartEndFunction(registered: () => boolean, handle: () => void): void {
    if (inStartEndFunction() && registered()) {
      noteStartEndFunctionCall('kill()');
      queueMicrotask(handle);
    } else {
      handle();
    }
  }

  // Binds refresh() to the refreshInit GSAP itself fires (resize/load), so callers get the right
  // ordering without writing ScrollTrigger.addEventListener('refreshInit', refresh) themselves.
  // Every layer's handler can refresh: GSAP runs all refreshInit listeners before it measures
  // anything, so a callback with no refresh() after it would leave its layout changes out of the
  // freeze window. The handler also queues the refresh a GSAP pin gets after creation (see
  // #queueRefreshAllOnCreate).
  #createAutoRefreshHandler(
    userOnRefreshInit: ScrollTrigger.Vars['onRefreshInit'],
  ): ScrollTrigger.Vars['onRefreshInit'] {
    const handle = (self: ScrollTrigger) => {
      // A GSAP refresh started from a start or end function would measure mid-measurement, so the
      // refresh() calling the function throws once it returns. Outside GSAP's refresh, this is a
      // ScrollTrigger's own refresh(), which needs nothing here: a layer's start and end read no
      // layout, and a pin's window is the caller's alone. Either way only the user's callback runs,
      // as in GSAP.
      if (inStartEndFunction()) {
        if (isRefreshing(classOf(self))) noteStartEndFunctionCall('ScrollTrigger.refresh()');

        return userOnRefreshInit?.(self);
      }

      this.#captureScrollTriggerClass(self);

      // GSAP dispatches refreshInit before any measurement, so a callback that puts something in
      // place to be measured expects to run before refresh() too. This call stays outside the
      // guard below: a plain ScrollTrigger's onRefreshInit gets the same unguarded dispatch.
      const result = userOnRefreshInit?.(self);
      const inGsapRefresh = isRefreshing(this.#scrollTriggerClass);
      // Other instances' batches first, so this one measures after them; its own is its refresh().
      let caughtUp = false;
      // Whether this handler's refresh() ran, which may move what another instance read.
      let refreshed = false;

      if (inGsapRefresh) {
        [...pendingCatchUps].forEach(([owner, catchUpNow]) => owner !== this && catchUpNow());
        caughtUp = pendingCatchUps.get(this)?.() === true;

        if (caughtUp) this.#dispatchObserver?.takeRecords();
      }

      // GSAP's refresh calls this once per layer before it measures anything. A call after the
      // first refreshes again only if this layer's own callback ran (it may have changed anything,
      // a variable a function-valued end reads included), a layer has been added or killed, or the
      // DOM has changed since: otherwise it would compute the same thing, at a cost that grows with
      // the depth on every call.
      const unchanged = inGsapRefresh && !userOnRefreshInit && !this.#dirty && (caughtUp
        || (this.#dispatchObserver?.takeRecords().every(isPinRangeWrite) ?? false));

      // GSAP's dispatch is `_listeners[type].map(f => f())` with no try/catch, so an error escaping
      // here would stop every later listener and every trigger's own refresh. The catch rethrows
      // off the stack instead of swallowing, since a stale freeze window with no signal is worse.
      // The measurements read at 0, the other instances' included (see gsapScrollToZero).
      const back = inGsapRefresh && (!unchanged || caughtUp)
        ? gsapScrollToZero(this.#scrollTriggerClass)
        : () => {};

      readThenRestore(back, () => {
        try {
          if (!unchanged) {
            refreshed = true;
            this.#refreshFrom(true);
          }
        } catch (error) {
          queueMicrotask(() => {
            throw error;
          });
        }

        if (inGsapRefresh) {
          this.#watchGsapRefresh();

          if (refreshed || caughtUp) this.#remeasureEarlierInGsapRefresh();
        }
      });

      // The render(-1) GSAP calls on the result once it has measured also puts back the
      // nested-sticky state when the table took GSAP's class too late to listen itself.
      const restoreDormancy = takeGsapRefreshRestore();

      return restoreDormancy ? revertAfterMeasure(restoreDormancy, result) : result;
    };

    return this.#queueRefreshAllOnCreate((self) => asLayerHandler(() => handle(self)));
  }

  // Starts watching for the rest of GSAP's refresh, or drops what this instance's own refresh()
  // just wrote. The watch ends with that refresh's 'refresh' event, so a second GSAP refresh in the
  // same task starts from a refresh() again; the microtask ends one that threw before the event.
  #watchGsapRefresh(): void {
    if (this.#dispatchObserver) {
      this.#dispatchObserver.takeRecords();

      return;
    }

    const observer = new MutationObserver(() => {});
    const cls = this.#scrollTriggerClass;

    const end = () => {
      observer.disconnect();

      if (this.#dispatchObserver === observer) this.#dispatchObserver = null;

      // Off the stack: GSAP's dispatch maps over its live listener array.
      queueMicrotask(() => removeGsapListener(cls, 'refresh', end));
    };

    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    this.#dispatchObserver = observer;
    addGsapListener(cls, 'refresh', end);
    queueMicrotask(end);
  }

  // GSAP runs the handlers in creation order, not page order, so an instance that refreshed earlier
  // in this GSAP refresh may have read what this one just moved or resized: its container (this
  // one sits above it), the page's end, or an endTrigger. Each such instance measures again, once
  // per handler: one whose measurement moves another's reads leaves that one to the next refresh,
  // so reads that keep moving each other can't multiply the cost.
  #remeasureEarlierInGsapRefresh(): void {
    const refreshed = refreshedInGsapRefresh ?? new Map<StickyScrollTrigger, string>();

    if (!refreshedInGsapRefresh) {
      refreshedInGsapRefresh = refreshed;
      queueMicrotask(() => {
        if (refreshedInGsapRefresh === refreshed) refreshedInGsapRefresh = null;
      });
    }

    refreshed.set(this, this.#outsideReads());
    refreshed.forEach((reads, other) => {
      if (other.#destroyed || reads === other.#outsideReads()) return;

      // As in #createAutoRefreshHandler: one instance's error must not stop the others.
      try {
        other.#refreshFrom(true);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }

      // Its own writes aren't a change for its handlers still to come.
      other.#dispatchObserver?.takeRecords();
      refreshed.set(other, other.#outsideReads());
    });
  }

  // What refresh() reads outside this instance's own structure: where its container starts, the
  // page's height when it read that, and the top and height of every endTrigger outside the root.
  #outsideReads(): string {
    const reads = [documentTop(this.#rootElement)];

    if (this.#readsPageHeight) reads.push(measureDocumentHeightWithoutPinRanges());

    [...this.#layers, ...this.#pinLayers].forEach(({ endTrigger }) => {
      if (!this.#rootElement.contains(endTrigger)) {
        reads.push(documentTop(endTrigger), measurePageHeight(endTrigger));
      }
    });

    return reads.join(',');
  }

  // Wraps any not-yet-built pin layer, for #reservePinSpace to size before #refreshGeometry
  // measures Scene and Cover positions.
  #wrapUnwrappedPins() {
    this.#pinLayers.forEach((layer) => {
      if (layer.outer) return;

      // Captured when the pin first wraps trigger, not back at registration, so a caller that
      // restyles trigger in between still gets those values back on teardown. Nothing has written
      // to trigger's position/top yet.
      layer.savedPosition = captureInlinePosition(layer.trigger);

      const wrapped = wrapPin(layer.trigger);

      layer.outer = wrapped.outer;
      layer.inner = wrapped.inner;
    });
  }

  // Sizes every wrapped pin's outer to the room trigger takes, so registering a pin leaves the
  // page laid out as it was without one. outer can't simply keep its natural height once the
  // refresh is done: inner holds the pin range, which runs far past trigger itself.
  //
  // While inner is cleared, though, a block-flow pin's outer has that natural height already, its
  // margins collapsing with the page's as trigger's would (fitPinBoxes carries the bottom one
  // onto outer). So that pin's measurement clears and reads back instead of adding up trigger's
  // own height and margins, and the browser resolves the box at full precision, through whatever
  // box-sizing, borders, floats or line boxes trigger happens to have.
  //
  // This has to run before #refreshGeometry measures, since the height it writes is part of
  // the flow. Left to #planPinLayers, it would measure every Scene layer against the previous
  // refresh's height whenever a trigger's own height had changed, with no later pass to correct
  // it.
  // Returns each pin's relative offset as fitPinBoxes read it, for #carryPinOffsets to write.
  #reservePinSpace(): Map<PinLayer, PinOffsets | null> {
    const wrapped = this.#pinLayers.flatMap((layer) => {
      const { outer, inner, trigger, savedPosition } = layer;

      return outer && inner
        ? [{
            layer,
            outer,
            inner,
            trigger,
            savedPosition,
            savedStyle: outer.style.cssText,
            range: inner.style.height,
          }]
        : [];
    });

    // Every pin is cleared before any is measured, so a pin nested inside another's trigger
    // doesn't hold that trigger open at the range it's about to replace. inner is cleared too, so
    // outer measures trigger instead of the range; a percentage height that would still resolve
    // against inner is fitPinBoxes' to hold.
    wrapped.forEach(({ outer, inner }) => {
      clearHeightForRead(outer);
      clearRangeForRead(inner);
    });

    let reserved: number[];
    let offsets: FittedPins['offsets'];

    try {
      // An item pin's outer is sized from trigger's own box instead: the line stretches outer's
      // natural height whatever trigger's. A block-flow pin's outer is read in place by
      // fitPinBoxes, which holds it there. A pin with nothing rendered measures as it stands.
      const fitted = fitPinBoxes(wrapped);

      // Read in full before anything is written back, so all the writes share one reflow
      // instead of forcing one per pin.
      reserved = wrapped.map(({ outer }, index) =>
        fitted.reserved[index] ?? measureUsedHeight(outer));
      ({ offsets } = fitted);
    } catch (error) {
      // outer goes back whole, item box and cleared height with it: the last refresh's box is the
      // better guess. trigger keeps whichever box fitPinBoxes left on it.
      wrapped.forEach(({ outer, inner, savedStyle, range }) => {
        commitCssText(outer, savedStyle);
        commitRange(inner, range);
      });

      throw error;
    }

    wrapped.forEach(({ outer }, index) => {
      commitHeight(outer, `${reserved[index]}px`);
    });
    // The ranges go back rather than staying cleared, so #refreshGeometry still snapshots the last
    // successful refresh's values and its rollback has something to restore. outer's held height
    // keeps them out of the flow either way. With a range back, trigger's bottom margin stops
    // inside inner, and the one fitPinBoxes carried onto outer stands in for it, so phase 1
    // measures the same layout with them present.
    wrapped.forEach(({ inner, range }) => commitRange(inner, range));

    return new Map(wrapped.flatMap(({ layer }, index) => {
      const offset = offsets[index];

      return offset === undefined ? [] : [[layer, offset] as const];
    }));
  }

  // #wrapUnwrappedPins's counterpart. Nulling outer keeps it idempotent: destroy() and a kill
  // both run over the same layer, and a second unwrap would put savedPosition back over whatever
  // inline position/top the caller has set on trigger since the first.
  #unwrapPinLayer(layer: PinLayer): boolean {
    if (!layer.outer) return false;

    // First, or a cover that page code kills during the unwrap's move would write sticky back.
    layer.applyRange = null;
    unwrapPin(layer.outer, layer.trigger, layer.savedPosition);
    layer.outer = null;
    layer.inner = null;

    return true;
  }

  // Snapshots and resets this instance's Scene/Cover wrappers' sticky state, returning a function
  // that puts it back. Callers must call that function before they return.
  //
  // A wrapper that's currently stuck (the page is scrolled into its freeze window when this runs)
  // shifts documentTop for everything nested inside it, by however far scroll has advanced past
  // that wrapper's engagement point (see ARCHITECTURE.md's "Two-pass position measurement"). A
  // Scene layer's own dwell is a difference of two documentTop calls sharing the same stuck
  // ancestors, so the shift cancels out there; measuring an arbitrary element (a pin's
  // trigger/endTrigger, or resolveScrollPosition's element) has no such guarantee.
  // The wrappers the DOM holds, as #engagedWindows counts them: a killed layer's stay until its
  // catch-up runs.
  #resetSceneCoverStickyState(): () => void {
    return stripStickyPositions(this.#builtWrappers(), isWebKit());
  }

  // Snapshots and resets every wrapped pin's own sticky state across `instances`, returning a
  // function that puts it back. A stuck pin shifts documentTop for its trigger and everything
  // inside it, as a stuck wrapper does (see #resetSceneCoverStickyState). Only one with an inline
  // sticky can be stuck; skipping the rest keeps a page rule's !important position, and a
  // refresh()'s hold for a start or end function's read. One strip saves every pin before
  // resetting any, so one listed twice (from getScrollTop, say) goes back as it was.
  static #resetPinStickyState(instances: readonly StickyScrollTrigger[]): () => void {
    return stripStickyPositions(instances
      .flatMap((instance) => instance.#wrappedPinTriggers())
      .filter((trigger) => trigger.style.position === 'sticky'), isWebKit());
  }

  // Puts what besides `self`'s wrappers and pins can be stuck around the elements in `from` where
  // GSAP measures it, returning the way back. The page's sticky elements and the pins are the
  // author's, so instead of writing to them the read goes to scroll 0 and back, unless the page is
  // scrolling, which the trip would stop; then only the other instances' wrappers are reset. At 0
  // it all sits there already, but for what dormancy still has past its freeze right after a jump
  // to the top, which goes to its state for 0.
  static #resetStickyAround(
    self: StickyScrollTrigger | null,
    from: readonly Element[],
  ): () => void {
    const withClass = self ?? [...armedInstances].find((instance) => instance.#scrollTriggerClass);
    const cls = (withClass ? withClass.#scrollTriggerClass : null) ?? lastScrollTriggerClass;

    // Inside refresh() or another read: at 0 already, or back there.
    if (scrollZeroReturnTop() !== null) return enterScrollZero(cls);

    const refreshing = isRefreshing(cls);

    // A layer handler's measurement inside GSAP's refresh: at 0, or back there (see
    // gsapScrollToZero).
    if (refreshing && isGsapAtZero()) return gsapScrollToZero(cls);

    const own = () => new Set(self ? self.#ownedStickyElements() : []);

    if (window.scrollY === 0) {
      dormancyAtScrollZero(own());

      return () => {};
    }

    // A kill's catch-up in a layer handler reads at the scroll it keeps, ahead of the measurement.
    const catchingUp = refreshing && inLayerHandler();

    if (!catchingUp && !isPageScrolling(cls)) {
      return mayBeStuckAround(from, own()) ? enterScrollZero(cls) : () => {};
    }

    // Each instance appears once and strips only its own wrappers, so no restores overlap.
    const restores = [...armedInstances]
      .filter((instance) => instance !== self)
      .map((instance) => instance.#resetSceneCoverStickyState());

    return () => restores.forEach((restore) => restore());
  }

  // All three resets above, for a measurement of the elements in `from`, which can be anywhere on
  // the page.
  #resetStickyState(from: readonly Element[]): () => void {
    const restoreSceneCoverStickyState = this.#resetSceneCoverStickyState();
    const restorePinStickyState = StickyScrollTrigger.#resetPinStickyState([this]);
    // Its scroll read sees this instance's own unstuck.
    const restoreOtherStickyState = StickyScrollTrigger.#resetStickyAround(this, from);

    return () => {
      restoreOtherStickyState();
      restorePinStickyState();
      restoreSceneCoverStickyState();
    };
  }

  // Every read refresh() makes of its own layout happens with every wrapper and pin unstuck, since
  // a stuck one shifts documentTop for everything inside it (see #resetSceneCoverStickyState), and
  // with everything else that can be stuck around them where GSAP measures it (see
  // #resetStickyAround).
  // Phase 1 reads what this refresh's padding can't move: every Scene/Cover layer and the
  // scroll-margin targets, all inside the shared container. Phase 2 follows the padding write and
  // reads what it can move: a cover's endTrigger outside the container, the document's height for
  // a cover's 'max', and every pin, since a pin below the container moves with it. Sticky goes back
  // on after the last read, which also spares every read a sticky layout (the cost dormancy.ts
  // avoids).
  #refreshGeometry(
    viewportHeight: number,
    pinOffsets: ReadonlyMap<PinLayer, PinOffsets | null>,
  ) {
    let restoreAround = () => {};

    const resetAround = () => {
      restoreAround = StickyScrollTrigger.#resetStickyAround(this, this.#measuredElements());
    };

    readThenRestore(
      () => restoreAround(),
      () => this.#refreshOwnGeometry(viewportHeight, pinOffsets, resetAround),
    );
  }

  // What refresh() reads the position of. The element read for a cover is a sibling of its trigger,
  // so only that element itself adds to what holds the trigger.
  #measuredElements(): Element[] {
    const read = [...this.#layers, ...this.#pinLayers].flatMap((layer) => [
      layer.trigger,
      layer.endTrigger,
      ...('cover' in layer && layer.cover ? [firstShownFrom(layer.cover)] : []),
    ]);

    return [this.#rootElement, ...read, ...(this.#scrollMarginSync?.targets() ?? [])];
  }

  #refreshOwnGeometry(
    viewportHeight: number,
    pinOffsets: ReadonlyMap<PinLayer, PinOffsets | null>,
    resetAround: () => void,
  ) {
    // Not one that page code registered since the build: nothing is built for it yet.
    const active = this.#layers.filter(({ wrapper, hidden }) => wrapper && !hidden);
    const wrappers = active.flatMap(({ wrapper }) => (wrapper ? [wrapper] : []));
    const savedWrappers = wrappers.map(captureInlinePosition);
    const pins = this.#pinLayers.map((layer) => ({
      layer,
      position: captureInlinePosition(layer.trigger),
      outerPosition: layer.outer ? captureInlinePosition(layer.outer) : null,
      range: layer.inner ? layer.inner.style.height : '',
    }));

    // Every one cleared here is written again below, or rolled back on a throw.
    wrappers.forEach(clearStickyForRead);

    const holds = StickyScrollTrigger.#carryPinOffsets(
      pins.map(({ layer }) => layer),
      pinOffsets,
    );
    let stickyTops: Map<HTMLElement, number>;
    let marginTops: Map<HTMLElement, number>;
    let carries: CoverCarry[];

    try {
      // Its scroll read and its trip to 0 lay out none of them sticky.
      resetAround();

      const measured = this.#layers.length ? this.#measureLayers(viewportHeight, active) : null;

      marginTops = this.#measureScrollMarginTargets(active);

      const coverBoxes = this.#measureCoverCarries(
        active,
        [...marginTops.keys(), ...this.#wrappedPinTriggers()],
      );

      stickyTops = measured
        ? this.#planLayerPositions(viewportHeight, active, measured)
        : new Map<HTMLElement, number>();
      carries = [...coverBoxes].flatMap(([wrapper, { top, room }]) => {
        const stickyTop = stickyTops.get(wrapper);

        return stickyTop === undefined ? [] : [{ wrapper, start: top - stickyTop, room }];
      });
      this.#readsPageHeight = pins.length > 0
        || (measured?.measured.some(({ end }) => end.mode === 'max') ?? false);
    } catch (error) {
      // catch rather than finally: after a success the snapshots hold what the writes below
      // replace, and restoring them would undo the lot.
      wrappers.forEach((wrapper, i) => commitPosition(wrapper, savedWrappers[i]));

      pins.forEach(({ layer, position, outerPosition }) => {
        if (!layer.inner || !layer.outer || !outerPosition) return;

        commitPosition(layer.trigger, position);
        commitOuterPosition(layer.outer, outerPosition);
      });

      throw error;
    }

    let plannedPins: PlannedPin[] = [];

    // A pin throws on a rejected option value (an absolute start, a 'max' end). The bad value
    // doesn't have to be there from the start either: a function-valued option can begin
    // returning one long after setup, on a refresh GSAP itself triggers. Scene/Cover layers keep
    // what they planned, and every pin goes back to the last successful refresh.
    try {
      if (pins.length) {
        // The ranges stay on through phase 1, so a Scene layer measures the layout the page
        // shows. outer, which #reservePinSpace has already sized, keeps them out of the flow.
        pins.forEach(({ layer }) => {
          if (layer.inner) clearRangeForRead(layer.inner);
        });
        plannedPins = this.#planPinLayers(
          viewportHeight,
          measureDocumentHeightWithoutPinRanges(),
          carries,
        );
      }
    } catch (error) {
      stickyTops.forEach((top, wrapper) => commitSticky(wrapper, top));
      pins.forEach(({ layer, position, outerPosition, range }) => {
        if (!layer.inner || !layer.outer || !outerPosition) return;

        commitPosition(layer.trigger, position);
        commitOuterPosition(layer.outer, outerPosition);
        commitRange(layer.inner, range);
      });

      throw error;
    }

    // Read before any write: a trigger a page rule's !important position kept from the static hold
    // (Bootstrap's position-relative, say) can't go sticky either, so it keeps its own position and
    // top, where sticky's top would shift it as an offset. GSAP's pin sits there too until it
    // engages. One with an offset is relative from the hold, not a rule, and is left out.
    const unstickable = new Set(plannedPins.flatMap(({ layer }) => {
      if (!layer.inner || pinOffsets.get(layer)) return [];

      const { position } = getComputedStyle(layer.trigger);

      return position === 'static' || position === 'sticky' ? [] : [layer];
    }));

    stickyTops.forEach((top, wrapper) => commitSticky(wrapper, top));

    plannedPins.forEach(({ layer, range }) => {
      const { inner } = layer;

      // #planPinLayers plans wrapped pins only.
      if (!inner) return;

      const sticks = !unstickable.has(layer);

      // The hold's offsets go back to the author's, then sticky's top where it can apply.
      commitPosition(layer.trigger, holds.get(layer) ?? layer.savedPosition);

      layer.applyRange = () => {
        const { height, topPx } = range();

        if (sticks) commitSticky(layer.trigger, topPx);

        commitRange(inner, `${height}px`);
      };

      layer.applyRange();
    });

    // Last, because these values derive from the freeze windows settled above.
    this.#syncScrollMargins(marginTops, carries);
  }

  // A layer whose trigger is display: none (a section hidden at this width, say) holds nothing, as
  // with GSAP's pin. A Scene's level stays in place, inert (see #makeRemovedInert). A cover's
  // wrapper comes off, and the siblings still shown in it go back to the place the page's own rules
  // give them. What is around the shared container doesn't count: in a hidden tab, each layer keeps
  // its dwell.
  #commitPresence(): void {
    // One the page removes while hidden stays hidden: there is nothing to wrap or measure.
    const isGone = ({ trigger, hidden }: Layer) => (hidden && !trigger.isConnected)
      || isHidden(trigger, this.#rootElement);

    this.#builtLayers.forEach((layer) => {
      // Killed by page code that an earlier cover's move ran (a custom element's callback, say).
      if (!this.#layers.includes(layer)) return;

      if (layer.kind === 'cover' && !layer.wrapper && !isGone(layer)) buildCover(layer);

      // After wrapping too: a rule can hide trigger in there alone (section:last-child, say).
      const hidden = isGone(layer);

      if (hidden !== layer.hidden) structureChanges += 1;

      layer.hidden = hidden;

      if (!hidden) return;

      if (layer.kind === 'cover') {
        unbuildCover(layer);
      } else if (layer.wrapper) {
        commitInert(layer.wrapper, layer.padding);
      }

      // Any scroll goes through this window, so the layer's animation and callbacks still run (see
      // ARCHITECTURE.md's "While `trigger` is hidden").
      layer.freezeStart = 0;
      layer.freezeEnd = 1;
      // Past any scroll, so a kill's catch-up doesn't count the freeze as gone through. (Infinity
      // would make its length NaN.)
      layer.engagedStart = Number.MAX_VALUE;
      layer.engagedEnd = Number.MAX_VALUE;
    });
  }

  // trigger's relative offset, inline or from a page rule, goes onto outer, as GSAP's _swapPinIn
  // moves a pin's onto its spacer, read by fitPinBoxes with trigger in its own containing block.
  // One it couldn't read (no box: a hidden tab's, say) keeps what outer carries. trigger is held
  // static, so the reads see it where it pins, and a relative one relative, unshifted
  // (holdRelativeForRead). Returns trigger's inline position before each hold, for the commit to
  // put back, a left, right or bottom set since the wrap included.
  static #carryPinOffsets(
    layers: readonly PinLayer[],
    offsets: ReadonlyMap<PinLayer, PinOffsets | null>,
  ): Map<PinLayer, InlinePosition> {
    const holds = new Map<PinLayer, InlinePosition>();

    layers.forEach((layer) => {
      const { outer, trigger } = layer;

      if (!outer) return;

      const offset = offsets.get(layer);

      // Only ours is !important: the first refresh(), or one rolled back, hasn't written it yet.
      if (offset !== undefined || outer.style.getPropertyPriority('position') !== 'important') {
        commitPinOffsets(outer, offset && (offset.top || offset.left) ? offset : null);
      }

      // trigger's own position back first, so the hold keeps the author's top, not sticky's.
      commitPosition(trigger, layer.savedPosition);
      holds.set(layer, captureInlinePosition(trigger));

      if (offset) {
        holdRelativeForRead(trigger);
      } else {
        holdPinForRead(trigger);
      }
    });

    return holds;
  }

  // Works out pin layers' sticky top and spacer height. Pinning here is plain position:sticky, so
  // unlike Scene/Cover layers this never hands GSAP an absolute scroll position. The spacer height
  // spans from inner's top (trigger's natural top in block flow) to the release scroll
  // resolvePinReleaseScroll gives, plus the sticky top, trigger's own height and its bottom
  // margin (a sticky element unpins once its margin box catches up to the bottom of its
  // containing block). A pin inside the shared container stands still with it through every
  // freeze, so its range, measured in the container's own coordinates, leaves out the dwell gone
  // by at release, and how far a cover's wrapper holding the pin has carried it by then.
  //
  // Every pin is measured before any is written: a pin inside an earlier pin's trigger would
  // otherwise be read with that pin stuck, off by its stuck offset.
  #planPinLayers(
    viewportHeight: number,
    documentHeight: number,
    carries: readonly CoverCarry[],
  ): PlannedPin[] {
    return this.#pinLayers.flatMap((layer) => {
      if (!layer.inner) return [];

      // start comes first so a spaced '+=' end can take its element token, which is also the order
      // GSAP resolves the two in (ScrollTrigger.js:1392-1399).
      const resolvedStart = resolveMaybeFn(layer.start);
      const resolvedEnd = prefixSpacedRelativeEnd(resolvedStart, resolveMaybeFn(layer.end));
      const classifiedEnd = classifyPosition(resolvedEnd);

      // A pin's range never changes the document height, so 'max' has no self-reference here; it's
      // rejected for now so that accepting it later breaks nothing. Rejecting it here is what lets
      // resolvePinReleaseScroll take an end that excludes 'max'. Its place ahead of the
      // absolute-start check below decides which error a pin with both bad values reports.
      if (classifiedEnd.kind === 'max') {
        throw new Error(
          `StickyScrollTrigger: createStickyPin's end "${resolvedEnd}" uses GSAP's 'max' keyword, `
          + 'which isn\'t supported here. Use a position clause against endTrigger, such as '
          + '\'top top\'.',
        );
      }

      const triggerTop = documentTop(layer.trigger);
      const triggerHeight = measurePageHeight(layer.trigger);
      const triggerMarginBottom = parseFloat(getComputedStyle(layer.trigger).marginBottom) || 0;
      const classifiedStart = classifyPosition(resolvedStart);

      // A bare number keeps GSAP's meaning, an absolute scroll position, which a pin can't act on.
      // A Scene layer honors one because its freeze window is a scroll range to begin with and its
      // sticky top follows from that range (see freezeWindow.ts's planLayers). A pin
      // runs the other way: topPx below is the only value it has, and the scroll position it
      // engages at (triggerTop - topPx) follows from that. Inverting it would mean already knowing
      // triggerTop, and anyone who does would write the px distance directly, which is what `top`
      // is for.
      if (classifiedStart.kind === 'absolute') {
        throw new Error(
          `StickyScrollTrigger: createStickyPin's start "${resolvedStart}" is an absolute scroll `
          + 'position (GSAP reads any bare number this way). A pin can\'t act on one: it '
          + 'engages when position:sticky engages, so start says where trigger sits in the '
          + `viewport while pinned. Use the top option (top: ${resolvedStart}) for a px distance `
          + `from the viewport's top edge, or a position clause such as 'top top'.`,
        );
      }

      // 'max' and a dwell reach resolveAnchorTop here for the reason measure.ts's resolveStartSpec
      // gives.
      const topPx = resolveAnchorTop(classifiedStart.value, triggerHeight, viewportHeight);
      const toScroll = (element: Element, reachedAt: number) =>
        this.#addDwellBeforeReach(element, reachedAt);
      const releaseFrom = resolvePinReleaseScroll(
        layer.endTrigger,
        classifiedEnd,
        viewportHeight,
        toScroll,
      );
      // The range runs from inner's top, which can sit above or below trigger's: a floated or
      // inline-level trigger's top margin doesn't collapse through it, and a line puts its strut
      // above an inline-level one. A trigger with no box (display: none or contents) has no top in
      // inner, so its range runs from its documentTop of 0, and one shown before the next
      // refresh() still pins for a '+=' end.
      const innerTop = documentTop(layer.inner);
      const rangeTop = layer.trigger.getClientRects().length > 0 ? innerTop : triggerTop;
      // Nothing contains inner's overflow, so a range running past the page's end would make the
      // page taller. Such a pin can't release before the scroll runs out anyway, so the range
      // stops at the end, measured from inner. Wrappers carrying the pin down don't matter: all
      // three engines leave sticky offsets out of the scrollable area. jsdom reports no height, so
      // there's no end.
      const room = documentHeight > 0 ? documentHeight - innerTop : Infinity;
      // A pin released before it engages still gets a range down to trigger's bottom margin edge,
      // so a percentage height on trigger doesn't collapse to 0.
      const still = triggerTop - rangeTop + triggerHeight + triggerMarginBottom;
      // A cover holding endTrigger too carries both alike, so a clause leaves its carry out.
      const carriesApart = classifiedEnd.kind === 'clause'
        ? carries.filter(({ wrapper }) => !wrapper.contains(layer.endTrigger))
        : carries;

      // Called again when a kill takes a cover's wrapper off ahead of the next refresh(), so it
      // reads no layout. That wrapper is empty by then and counts for nothing.
      const range = () => {
        const releaseScroll = releaseFrom(toScroll(
          layer.trigger,
          reachThroughCarries(carries, layer.trigger, triggerTop - topPx),
        ));
        const frozenAtRelease = this.#rootElement.contains(layer.trigger)
          ? dwellConsumedAt(releaseScroll, this.#engagedWindows())
          : 0;
        const carriedAtRelease = carriedBy(
          carriesApart,
          layer.trigger,
          releaseScroll,
          frozenAtRelease,
        );
        const toRelease = releaseScroll - frozenAtRelease - carriedAtRelease - rangeTop + topPx
          + triggerHeight + triggerMarginBottom;
        const height = Math.max(0, Math.min(Math.max(toRelease, still), room));

        // Held for less than a pixel (what rounding leaves of none), a pin never engages: Firefox
        // and WebKit can move it down by its top margin (see ARCHITECTURE.md).
        return { height, topPx: height - still < 1 ? null : topPx };
      };

      return [{ layer, range }];
    });
  }

  // Pass 1: every layer's natural position, measured before planLayers writes any padding.
  #measureLayers(viewportHeight: number, active: readonly Layer[]): MeasuredLayers {
    // Scene layers' wrappers line up at the start of the nested container, so every layer's
    // natural position aligns here.
    const structureTop = this.#outermostContainer ? documentTop(this.#outermostContainer) : 0;

    this.#measuredStructure = { top: structureTop, changes: structureChanges };

    // Registered trigger element -> index. If endTrigger is among these, its already-computed
    // natural absolute position can be reused.
    const indexByTrigger = new Map<Element, number>();

    active.forEach((layer, index) => {
      indexByTrigger.set(layer.trigger, index);
    });

    const measured: LayerMeasurement[] = active.map((layer, ownIndex) =>
      measureLayer(this.#rootElement, viewportHeight, layer, ownIndex, indexByTrigger));

    return { structureTop, measured };
  }

  // Pass 2: freezeWindow.ts's planLayers works out every window, and this writes the paddings and
  // collects the sticky tops for #refreshGeometry to write once phase 2 is read. Forward
  // references are resolved inside planLayers rather than by this pass ordering. An endTrigger
  // outside the shared container isn't at the right position until padding is finalized, so pass 2
  // runs a second time in that case alone (cover layers only; measure.ts's resolveEndSpec rejects
  // it for Scene layers).
  #planLayerPositions(
    viewportHeight: number,
    active: readonly Layer[],
    { structureTop, measured }: MeasuredLayers,
  ): Map<HTMLElement, number> {
    // Only re-run pass 2 when some layer references an endTrigger outside the container (it
    // can't be at the right position until every layer's padding has been finalized), or when
    // some cover layer's end is 'max' (the document's true max scroll position is only known
    // once every Scene layer's dwell padding above has actually been written).
    const needsLiveRemeasure = measured.some(
      (measurement) => measurement.end.mode === 'clause' && measurement.end.measureLive,
    );
    const needsMaxRemeasure = measured.some((measurement) => measurement.end.mode === 'max');
    // documentMaxScroll starts at 0, since no Scene layer's padding has been written yet and the
    // true value isn't known. The placeholder is harmless: only cover layers may use 'max', and a
    // cover layer's freezeEnd feeds into no other layer's measurement, so it's corrected below
    // before anything reads it a second time.
    let documentMaxScroll = 0;
    // Likewise, an endTrigger outside the container reads 0 until the padding is written: the
    // second run replaces the window the first gives that cover.
    let measureLive = false;
    const stickyTops = new Map<HTMLElement, number>();
    const applyLayers = () =>
      planLayers(measured, {
        viewportHeight,
        structureTop,
        documentMaxScroll,
        measureLiveEndTriggerTop: (index) => (measureLive
          ? documentTop(active[index].endTrigger)
          : 0),
        onPlanned: (index, plan) => {
          const layer = active[index];

          layer.freezeStart = plan.freezeStart;
          layer.freezeEnd = plan.freezeEnd;
          layer.engagedStart = plan.engagedStart;
          layer.engagedEnd = plan.engagedEnd;

          if (!layer.wrapper) return;

          stickyTops.set(layer.wrapper, plan.stickyTop);

          if (layer.kind === 'scene' && layer.padding && plan.paddingHeight !== null) {
            commitHeight(layer.padding, `${plan.paddingHeight}px`);
          }
        },
      });

    this.#reevaluateLiveEnds(active, measured, () => {
      const heights = active.map(() => 0);

      planLayers(measured, {
        viewportHeight,
        structureTop,
        documentMaxScroll,
        measureLiveEndTriggerTop: () => 0,
        onPlanned: (index, plan) => {
          heights[index] = plan.paddingHeight ?? 0;
        },
      });

      return heights;
    });
    applyLayers();
    this.#carryTrailingMargin();

    // Pin ranges are left out: the pin pass sizes them only later, stopping each at the page's end
    // (room in #planPinLayers), and one still sized for a longer page would stick out past it.
    if (needsMaxRemeasure) {
      documentMaxScroll = Math.max(0, measureDocumentHeightWithoutPinRanges() - viewportHeight);
    }

    measureLive = true;

    if (needsLiveRemeasure || needsMaxRemeasure) {
      applyLayers();
      this.#carryTrailingMargin();
    }

    return stickyTops;
  }

  // Carries the bottom margin ending the shared container past every dwell (see
  // commitCarriedMargin), so what follows sits where it does unwrapped. The margin is read at the
  // innermost level with dwell, between its wrapper and padding. A sticky wrapper travels its
  // container's height less its own, so every level must come out at its dwell. Where one doesn't
  // (a flex or grid parent, a page rule padding a wrapper, or margins of both signs), the sentinel
  // holds the margin in: as unwrapped for the first two, while margins of both signs then add to
  // the next top margin (a documented limit). It also holds when there is no margin to carry, so
  // one added before the next refresh() can't lengthen a freeze.
  #carryTrailingMargin() {
    // Far above what computed heights round away (Chromium's are a few hundredths off); a margin
    // below it lengthens a freeze by less than a quarter pixel.
    const tolerance = 0.25;
    const levels = this.#layers.flatMap((layer) =>
      (layer.kind === 'scene' && layer.container && layer.wrapper && layer.padding
        ? [{ container: layer.container, wrapper: layer.wrapper, padding: layer.padding }]
        : []));
    const sentinel = sceneSentinel(this.#rootElement);

    if (!levels.length) return;

    const clear = () => levels.forEach(({ padding }) => commitCarriedMargin(padding, null));

    const hold = () => {
      clear();

      if (sentinel) commitHeldMargin(sentinel, true);
    };

    clear();

    if (sentinel) commitHeldMargin(sentinel, false);

    // The heights this refresh wrote, so no layout runs per level.
    const dwells = levels.map(({ padding }) => parseFloat(padding.style.height) || 0);
    const extra = (index: number) => measureUsedHeight(levels[index].container)
      - measureUsedHeight(levels[index].wrapper) - dwells[index];
    const fits = () => levels.every((_, index) => Math.abs(extra(index)) < tolerance);

    // Nothing laid out (a hidden ancestor, or jsdom) has no margin to read.
    if (measureUsedHeight(levels[levels.length - 1].container) === 0) {
      hold();

      return;
    }

    const first = dwells.findIndex((dwell) => dwell > 0);

    // With no dwell, every padding is empty and the margin collapses out through them as unwrapped,
    // whatever it becomes before the next refresh().
    if (first < 0) {
      if (!fits()) hold();

      return;
    }

    const margin = extra(first);

    if (Math.abs(margin) < tolerance) {
      hold();

      return;
    }

    levels.forEach(({ padding }, index) => {
      if (dwells[index] > 0) commitCarriedMargin(padding, margin);
    });

    if (!fits()) hold();
  }

  // GSAP calls a pin's end function with the earlier pins' spacers in place and the later ones'
  // gone, while pass 1 read the layout with every padding in place. Each Scene layer's
  // function-valued dwell or absolute end is called again in GSAP's layout, against windows planned
  // in memory: nothing is written until every end settles, so the page sees one padding write and a
  // throw leaves nothing to undo.
  #reevaluateLiveEnds(
    active: readonly Layer[],
    measured: LayerMeasurement[],
    planPaddings: () => number[],
  ): void {
    const live = measured.flatMap(({ liveEnd }, index) => (liveEnd ? [{ index, liveEnd }] : []));

    if (!live.length) return;

    // Taking the padding out can shorten the page, and the browser clamps the scroll to it. The
    // layout is back to this one when the loop ends, so the scroll can go back to this too.
    const scrollBefore = window.scrollY;

    try {
      for (let round = 0; round < LIVE_END_ROUNDS; round += 1) {
        const planned = planPaddings();
        let moved = false;

        live.forEach(({ index, liveEnd }) => {
          const next = this.#evaluateLiveEnd(active, planned, index, liveEnd);
          const current = measured[index].end;

          // A function that changes what kind of value it returns between calls keeps the first.
          if (!next || next.mode !== current.mode) return;

          if (Math.abs(liveEndValue(next) - liveEndValue(current)) <= LIVE_END_TOLERANCE_PX) return;

          measured[index] = { ...measured[index], end: next };
          moved = true;
        });

        if (!moved) break;
      }
    } finally {
      scrollBackTo(scrollBefore);
    }
  }

  // Calls one end function with the Scene padding of this instance and every later one out, and a
  // spacer as tall as each earlier layer's planned padding right after its trigger. null if the
  // function measured through resolveScrollPosition, which already gives GSAP's value: pass 1's
  // stays.
  #evaluateLiveEnd(
    active: readonly Layer[],
    planned: readonly number[],
    index: number,
    liveEnd: () => EndSpec,
  ): EndSpec | null {
    const spacers = active.flatMap((layer, k) => (k < index && layer.kind === 'scene' && planned[k]
      ? [{ after: layer.trigger, height: planned[k] }]
      : []));
    const later = [...armedInstances].filter((other) => other !== this
      && compareDocumentOrder(this.#rootElement, other.#rootElement) < 0);
    const takenDown = [this, ...later];
    const held = takenDown.flatMap((instance) => instance.#layers.flatMap((layer) =>
      (layer.kind === 'scene' && layer.padding ? [layer.padding] : [])));
    const heights = held.map((padding) => padding.style.height);
    // On an empty padding the carried margins would collapse with the margin passing through and
    // cancel it too, so they come off with the dwell.
    const margins = held.map(carriedMarginOf);
    // With the paddings empty, the margin collapses out as unwrapped, so held sentinels let go
    // (held, margins of both signs would add to what follows).
    const sentinels = takenDown.flatMap((instance) => {
      const sentinel = sceneSentinel(instance.#rootElement);

      return sentinel && isMarginHeld(sentinel) ? [sentinel] : [];
    });

    // Returns the function that takes this layout down again.
    const setUp = () => {
      held.forEach((padding) => {
        commitHeight(padding, '0px');
        commitCarriedMargin(padding, null);
      });
      sentinels.forEach((sentinel) => commitHeldMargin(sentinel, false));

      const removeSpacers = insertSpacers(spacers);

      return () => {
        removeSpacers();
        held.forEach((padding, k) => {
          commitHeight(padding, heights[k]);
          commitCarriedMargin(padding, margins[k]);
        });
        sentinels.forEach((sentinel) => commitHeldMargin(sentinel, true));
      };
    };

    return evaluateLive(setUp, liveEnd);
  }

  // Public entry point. Rebuilds the nesting if triggers were added/removed, and recomputes
  // both the Scene/Cover layers and the pin layers.
  refresh(): void {
    // Ignored from a start or end function, as GSAP ignores a ScrollTrigger's refresh() inside its
    // refresh (ScrollTrigger.js:1306).
    if (inStartEndFunction()) return;

    // Page code inside a run (see #runRefresh) leaves the measuring to the run, which goes again
    // once. With nothing to measure (no layer, the last kill's structure waiting, or a DOM move
    // under way: see #runRefresh), no trip either.
    if (this.#depth > 0 || isRefreshing(this.#scrollTriggerClass) || this.#destroyed
      || !this.#armed || pendingDisarms.has(this) || isMovingDom() || window.scrollY === 0
      || this.#measuresInPlace()) {
      this.#refreshFrom(false);

      return;
    }

    // Measured at 0 as GSAP's own ScrollTrigger.refresh() does, then back.
    readThenRestore(enterScrollZero(this.#scrollTriggerClass), () => this.#refreshFrom(false));
  }

  // Mid-scroll, even one that is its own trip's, a trip would stop the scroll. With nothing stuck
  // around what refresh() reads but this instance's wrappers and pins, which it resets, the reads
  // come out the same in place.
  #measuresInPlace(): boolean {
    return isScrollingOrUpdating(this.#scrollTriggerClass)
      && !mayBeStuckAround(this.#measuredElements(), new Set(this.#ownedStickyElements()));
  }

  // A refreshInit inside a run comes from a GSAP refresh started by page code in a DOM move, which
  // #runRefresh puts off. Any other page code inside a run (a custom element reacting to a style
  // write, say) only has the run measure again, after GSAP has measured. A kill or create still
  // owed its rebuild runs regardless: the next GSAP measurement needs it.
  #refreshFrom(refreshInit: boolean): void {
    if (this.#depth > 0 && !this.#dirty && !(refreshInit && isMovingDom())) {
      this.#measureAgain = true;

      return;
    }

    this.#runRefresh();
  }

  // A browser can run page code inside any instance's DOM move: window load, when the moved subtree
  // holds an iframe the document's load still waits for (GSAP's load listener then refreshes), or
  // a custom element's connectedCallback. A refresh then would wrap a layer whose wrappers aren't
  // recorded yet a second time and measure a half-built structure, so it runs in a microtask
  // instead (see #runRefreshesOwed).
  #runRefresh(): void {
    if (isMovingDom()) {
      const cls = isRefreshing(this.#scrollTriggerClass) ? this.#scrollTriggerClass : null;

      this.#refreshOwed = true;

      if (refreshedDuringMove.size === 0) queueMicrotask(StickyScrollTrigger.#runRefreshesOwed);

      refreshedDuringMove.set(this, refreshedDuringMove.get(this) ?? cls);

      return;
    }

    if (this.#depth > 0) this.#measureAgain = true;

    // A last kill's structure waits for the scroll to stop, not for a rebuild with no layers.
    if (this.#destroyed || !this.#armed || pendingDisarms.has(this)) return;

    let failure: { error: unknown } | null = null;
    // Only a kill's catch-up keeps the content in place; a resize or a registration keeps GSAP's
    // scroll number.
    const position = this.#keepContentPending ? this.#naturalScrollTop(this.#builtLayers) : null;

    this.#keepContentPending = false;

    let restoreScroll: (() => void) | null = null;

    this.#depth += 1;

    try {
      // While the page loads, the browser takes it to its #hash or, on a reload, to where it was,
      // and a scroll from script would stop that.
      if (position === null && this.#needsRebuild() && !isPageLoading()) {
        // Before the scroll is read: after a teardown in the same task, that read would lay out the
        // page without its dwell, and Firefox moved the scroll then.
        if (!this.#built) this.#build();

        restoreScroll = this.#holdScroll();
      }

      this.#refreshLayout();

      // The first pass read part of the layout before page code inside the run changed it.
      if (this.#depth === 1 && this.#measureAgain && !this.#destroyed && this.#armed
        && !pendingDisarms.has(this)) this.#refreshLayout();
    } catch (error) {
      failure = { error };
    } finally {
      this.#depth -= 1;

      if (this.#depth === 0) {
        this.#measureAgain = false;
        // This run measured after the move.
        this.#refreshOwed = false;
      }
    }

    // After every sticky value is written, and on a throw too: the restores there put back
    // whatever the table expects, and the table has to follow what this refresh did manage.
    try {
      rebuildDormancy(this.#scrollTriggerClass);
    } catch (error) {
      // Every demoted element goes back to sticky. The table's error goes out off the stack, so
      // #scheduleCatchUp still reaches GSAP's refresh; the refresh's own error is the one thrown.
      clearDormancy();
      queueMicrotask(() => {
        throw error;
      });
    }

    // Reading the scroll forces a layout, so both reads wait until the table has demoted the far
    // layers: with every wrapper sticky, that layout is the cost dormancy avoids. A failed rebuild
    // leaves part of the layout unpadded, and the next refresh puts it back.
    if (position === null) restoreScroll?.();
    else if (!failure) this.#keepContent(position);

    // For the scroll the page ends up at, the one keepContent kept included.
    this.#scrollMarginSync?.applyRamps(
      realScroll() ?? scrollRecord(this.#scrollTriggerClass)?.read(),
    );

    if (failure) throw failure.error;
  }

  // A refresh skipped in a GSAP refresh runs as GSAP's refresh again, since GSAP measured its own
  // triggers in the half-built structure too. Any other runs as refresh(), unless a run of the same
  // instance has measured since.
  static #runRefreshesOwed(): void {
    const owed = [...refreshedDuringMove];

    refreshedDuringMove.clear();

    const classes = new Set(owed.flatMap(([, cls]) => (cls ? [cls] : [])));
    const direct = owed.flatMap(([instance, cls]) => (
      !cls && instance.#refreshOwed ? [instance] : []));

    runEach(
      ...[...classes].map((cls) => () => refreshAll(cls)),
      ...direct.map((instance) => () => instance.refresh()),
    );
  }

  // Where the content at the viewport's top edge sits in the unpadded layout, given the layers
  // the DOM holds, and how far into each Scene layer's freeze the scroll is. The scroll is read in
  // the layout the windows were measured in: another instance's catch-up earlier in the task may
  // have rebuilt above this container and scrolled.
  #naturalScrollTop(layers: readonly Layer[]): ContentPosition {
    const measured = this.#measuredStructure;
    const container = this.#outermostContainer;
    // Read at 0, as #measureLayers read it, a layer handler's catch-up included, whose other reads
    // stay at the scroll it keeps.
    const containerTop = (el: HTMLElement) => readThenRestore(
      isRefreshing(this.#scrollTriggerClass) && inLayerHandler()
        ? gsapScrollToZero(this.#scrollTriggerClass)
        : StickyScrollTrigger.#resetStickyAround(this, [el]),
      () => documentTop(el),
    );
    const moved = measured && container && measured.changes !== structureChanges
      ? containerTop(container) - measured.top
      : 0;
    const scroll = (scrollRecord(this.#scrollTriggerClass)?.read() ?? scrollZeroReturnTop()
      ?? window.scrollY) - moved;
    const consumed: ContentPosition['consumed'] = new Map();

    layers.forEach((layer) => {
      if (layer.kind !== 'scene') return;

      consumed.set(layer.trigger, {
        px: dwellConsumedAt(scroll, this.#engagedWindows([layer])),
        past: scroll > layer.engagedEnd,
      });
    });

    return {
      natural: scroll - dwellConsumedAt(scroll, this.#engagedWindows(layers)) + moved,
      consumed,
    };
  }

  // Scrolls so that content is at the viewport's top edge again, under the windows the DOM now
  // holds. Inside GSAP's refresh it moves the record GSAP scrolls back to instead. An absolute
  // target, so it doesn't add to whatever the browser's scroll anchoring has already done.
  #keepContent(
    position: ContentPosition,
    cls: ScrollTriggerClass | null = this.#scrollTriggerClass,
  ): void {
    // A container off the page or hidden leaves no content to keep: the scroll stays where the
    // app or the browser put it, as with GSAP's pins.
    if (!isShown(this.#rootElement)) return;

    const target = this.#keptScrollTop(position);
    const record = scrollRecord(this.#scrollTriggerClass);

    if (record) {
      record.write(target);

      return;
    }

    // A measurement at 0 goes back there once it is done, by the same half-pixel rule as below.
    const zeroReturn = scrollZeroReturnTop();

    if (zeroReturn !== null) {
      if (Math.abs(zeroReturn - target) >= 0.5) moveScrollZeroReturn(Math.round(target));

      return;
    }

    // With no record to move (rec 0 at the top), GSAP still sets the scroll once it has measured.
    if (isRefreshing(cls)) return;

    // Whole pixels: GSAP's scroll function below rounds what it is given and scrolls there too.
    if (Math.abs(window.scrollY - target) >= 0.5) {
      window.scrollTo({ top: Math.round(target), behavior: 'instant' });
    }

    syncScrollCache(cls);
  }

  // Each Scene layer still built keeps the dwell the scroll had gone through, capped at its new
  // length, so its scrub and anything outside the container stay put. A freeze the scroll is past
  // counts its new length in full. Where two freezes tie at one natural start (an inner trigger
  // at its outer's top), the earlier one counts in full. A layer registered again on its trigger
  // since counts as the killed one did, as a GSAP pin reverted and created again keeps its
  // progress; any other new layer counts as dwellBeforeReach would. A dwell that goes or comes back
  // with a hidden trigger leaves the scroll as it is, as in GSAP, or a page that goes back and
  // forth over a breakpoint would drift.
  #keptScrollTop({ natural, consumed }: ContentPosition): number {
    let earlierDwell = 0;
    let target = natural;

    this.#builtLayers
      .flatMap((layer) => (layer.kind === 'scene' ? [layer] : []))
      .sort((a, b) => a.engagedStart - b.engagedStart)
      .forEach((layer) => {
        const dwell = layer.engagedEnd - layer.engagedStart;
        const before = consumed.get(layer.trigger);

        if (before) {
          const through = before.past ? dwell : Math.min(before.px, dwell);

          target += layer.hidden ? before.px : through;
        } else if (layer.engagedStart < natural + earlierDwell - TIE_TOLERANCE_PX) {
          target += dwell;
        }

        earlierDwell += dwell;
      });

    return target;
  }

  // Returns the way back to the current scroll after a build. The page has no dwell for a moment,
  // so Firefox and WebKit may cut the scroll or anchor it to content that comes into view, and any
  // engine may anchor it to content below the container and follow the dwell of a layer still ahead
  // into its freeze. A scroll that moved by the dwell added or taken away before the content at the
  // viewport's top (within a pixel), or by part of what was added, stays: anchoring kept that
  // content in place.
  #holdScroll(): () => void {
    const top = window.scrollY;
    const natural = top - dwellConsumedAt(top, this.#engagedWindows());
    const dwellBefore = () => dwellBeforeReach(natural, this.#engagedWindows());
    const before = dwellBefore();

    return () => {
      const moved = window.scrollY - top;
      const added = dwellBefore() - before;

      if (Math.abs(moved - added) < 1 || (moved >= 0 && moved < added)) return;

      scrollBackTo(top);
      // The table is for the scroll just left, and the scroll event comes after this task.
      dormancyAfterScrollZero(window.scrollY);
    };
  }

  // Checks DOM-order changes as well as dirty (layer count changes),
  // since a reorder with no additions/removals never sets dirty.
  #needsRebuild(): boolean {
    return !this.#built || isDomOrderStale(this.#layers) || (this.#dirty && !this.#onlyRemoved());
  }

  #refreshLayout(): void {
    if (this.#needsRebuild()) {
      this.#unbuild();
      this.#build();
    } else if (this.#dirty) {
      this.#makeRemovedInert();
    }

    // The lift comes off before the pin wrapping below captures a pin trigger's own inline
    // position, so a value the lift wrote there is never mistaken for the caller's.
    this.#restoreCoverLifts();

    let pinOffsets: Map<PinLayer, PinOffsets | null>;

    try {
      // All must happen before #refreshGeometry measures Scene/Cover positions (see each
      // one's own comment for why). The covers go first: the pins are fitted to what holds them.
      this.#commitPresence();
      this.#wrapUnwrappedPins();
      pinOffsets = this.#reservePinSpace();
    } finally {
      // It goes back on after the build and the pin wrapping, so it walks the sibling chain those
      // leave behind rather than the elements they moved out of it. In a finally because wrapPin
      // throws for a trigger detached since registration, and the covering side would sit behind
      // the sticky wrapper until the next successful refresh() (see #refreshGeometry for the same
      // rollback on the pin side).
      this.#liftCovers();
    }

    // Measured once here so Scene/Cover layers and pin layers share a single reading rather than
    // forcing two layout reflows, and skipped entirely when nothing is registered.
    // window.innerHeight is avoided because it fluctuates with a mobile browser's address bar
    // showing and hiding (see measureViewportHeight).
    const viewportHeight
      = this.#layers.length || this.#pinLayers.length ? measureViewportHeight() : 0;

    this.#refreshGeometry(viewportHeight, pinOffsets);
  }

  #coverLayers(): CoverLayer[] {
    return this.#layers.filter((layer): layer is CoverLayer => layer.kind === 'cover');
  }

  // Takes every cover layer's z-order lift off. Registration alone can't be the last word: a
  // sibling added since has never been raised, and a property the author's own CSS has turned on
  // since is still held down by the value the lift wrote while it was unset.
  //
  // All of them come off before any goes back on. Interleaved, a layer sharing siblings with one
  // already re-lifted would read that write back as an author value and leave them low.
  #restoreCoverLifts(): void {
    this.#coverLayers().forEach((layer) => this.#coverRestoreByLayer.get(layer)?.());
  }

  // #restoreCoverLifts's counterpart, and the only thing that raises a sibling the page has grown
  // since the last refresh.
  //
  // The walk starts from whatever holds cover's own place among the siblings, which is a pin's
  // outer when cover is a pin trigger: cover sits inside the pin's wrappers (see wrapPin) by then,
  // so starting from cover would reach cover alone.
  #liftCovers(): void {
    this.#coverLayers().forEach((layer) => {
      // Nothing to rise over while trigger is hidden.
      if (!layer.wrapper) return;

      this.#coverRestoreByLayer.set(layer, liftAboveStickyWrapper(physicalHolder(layer.cover)));
    });
  }

  // Hands the current Scene layer freeze windows to the scroll-margin bookkeeping, along with the
  // outermost container as the host for the scroll-driven ramps. That container is built by this
  // module and is an ancestor of every target, which is what lets the ramps reach them by
  // inheritance without ever styling an element the caller owns. tops comes from phase 1, and so
  // does each cover wrapper's carry in carries.
  #syncScrollMargins(tops: Map<HTMLElement, number>, carries: readonly CoverCarry[]): void {
    this.#scrollMarginSync?.sync(
      this.#engagedWindows(),
      this.#outermostContainer,
      (targets) => {
        // A pin's start or end function can add a target after phase 1. It's measured the way
        // resolveScrollPosition measures its element.
        const late = targets.filter((target) => !tops.has(target));

        if (late.length) {
          readThenRestore(
            this.#resetStickyState(late),
            () => late.forEach((target) => tops.set(target, documentTop(target))),
          );
        }

        return targets.map((target) => tops.get(target)!);
      },
      carries,
    );
  }

  // Phase 1's read of the targets: every one where a Scene layer can ramp, else those a cover
  // wrapper holds.
  #measureScrollMarginTargets(active: readonly Layer[]): Map<HTMLElement, number> {
    const wrappers = active.flatMap((layer) => (layer.kind === 'cover' && layer.wrapper
      ? [layer.wrapper]
      : []));
    const within = active.some(({ kind }) => kind === 'scene') ? undefined : wrappers;
    const targets = this.#scrollMarginSync && active.length
      ? this.#scrollMarginSync.targets(within)
      : [];

    return new Map(targets.map((target) => [target, documentTop(target)]));
  }

  // Each cover wrapper's natural top and how far its containing block lets it carry what it holds
  // (its content box's bottom less the wrapper's margin box), read with no wrapper stuck. A
  // display: contents or inline parent isn't supported (see the README). Only a wrapper holding
  // one of held (the scroll-margin targets and the pins) gets a carry, so the others aren't read.
  #measureCoverCarries(
    active: readonly Layer[],
    held: readonly Element[],
  ): Map<HTMLElement, { top: number; room: number }> {
    const boxes = new Map<HTMLElement, { top: number; room: number }>();

    active.forEach((layer) => {
      const wrapper = layer.kind === 'cover' ? layer.wrapper : null;

      if (!wrapper || !held.some((element) => wrapper.contains(element))) return;

      const parent = wrapper.parentElement;

      if (!parent || parent.getClientRects().length === 0) return;

      const own = wrapper.getBoundingClientRect();
      const box = parent.getBoundingClientRect();
      const ownStyle = getComputedStyle(wrapper);
      const parentStyle = getComputedStyle(parent);
      const contentBottom = box.bottom - parseFloat(parentStyle.borderBottomWidth)
        - parseFloat(parentStyle.paddingBottom);
      const marginBottom = own.bottom + (parseFloat(ownStyle.marginBottom) || 0);

      boxes.set(wrapper, {
        top: documentTop(wrapper),
        room: Math.max(0, contentBottom - marginBottom),
      });
    });

    return boxes;
  }

  // PassThroughVars (types.ts) excludes these only at the TypeScript level; a plain JS/JSON
  // caller can still hand them through in `rest`. Rejected here too, so GSAP never silently
  // receives them (see vars.ts for why each one is excluded).
  #assertNoExcludedVars(rest: object, context: string): void {
    const found = EXCLUDED_VAR_KEYS.filter((key) => key in rest);

    if (found.length === 0) return;

    throw new Error(
      `${context}: ${found.join(', ')} ${found.length > 1 ? 'are' : 'is'} not supported here; `
      + 'this module handles pinning and the scroll axis itself.',
    );
  }

  // Rejects a trigger a layer or pin of this instance already uses. Two layers on one element would
  // make an endTrigger naming it ambiguous; two pins, or a layer and a pin, would wrap it twice
  // with conflicting sticky behavior.
  #assertTriggerFree(trigger: Element, asPin: boolean): void {
    const name = describeElement(trigger);
    const uses = (list: readonly { trigger: Element }[]) =>
      list.some((existing) => existing.trigger === trigger);

    if (asPin) {
      if (uses(this.#pinLayers)) {
        throw new Error(`StickyScrollTrigger: ${name} is already registered as a pin trigger.`);
      }

      if (uses(this.#layers)) {
        throw new Error(
          `StickyScrollTrigger: ${name} is already registered as a trigger for another layer `
          + '(createStickyTrigger/createOverlapScroll). Using the same element as both a '
          + 'Scene/Cover trigger and a pin trigger wraps it twice and produces conflicting '
          + 'position:sticky behavior.',
        );
      }

      return;
    }

    if (uses(this.#layers)) {
      throw new Error(
        `StickyScrollTrigger: ${name} is already registered as a trigger for another layer. Each `
        + 'element can be used once per controller instance, across createStickyTrigger and '
        + 'createOverlapScroll: reusing one makes endTrigger resolution ambiguous.',
      );
    }

    if (uses(this.#pinLayers)) {
      throw new Error(
        `StickyScrollTrigger: ${name} is already registered as a pin trigger (createStickyPin). `
        + 'Using the same element as both a Scene/Cover trigger and a pin trigger wraps it twice '
        + 'and produces conflicting position:sticky behavior.',
      );
    }
  }

  // A cover layer moves and styles trigger's siblings, and a Scene layer measures trigger against
  // the container it wraps, so both need trigger inside it. createStickyPin wraps trigger alone
  // and stays exempt; see #assertTriggerNotEnclosingRoot for its one restriction.
  #assertTriggerInsideRoot(trigger: Element, context: string): void {
    // contains() reports true for the container itself, so that case needs its own branch.
    if (trigger === this.#rootElement) {
      throw new Error(
        `${context}: trigger ${describeElement(trigger)} is the shared container itself. Point `
        + 'trigger at an element inside the container.',
      );
    }

    if (!this.#rootElement.contains(trigger)) {
      throw new Error(
        `${context}: trigger ${describeElement(trigger)} is outside the shared container. Point `
        + 'trigger at an element inside it, or use createStickyPin, which works on either side.',
      );
    }
  }

  // A pin trigger may sit on either side of the container, since wrapPin only wraps trigger itself.
  // The exception is one that encloses it; contains() covers the container itself and any of its
  // ancestors.
  #assertTriggerNotEnclosingRoot(trigger: HTMLElement, context: string): void {
    if (!trigger.contains(this.#rootElement)) return;

    const relation = trigger === this.#rootElement
      ? 'is the shared container itself'
      : 'is an ancestor of the shared container';

    throw new Error(
      `${context}: trigger ${describeElement(trigger)} ${relation}. A pin makes trigger itself `
      + 'position:sticky inside a box holding the pin range, so the container and every layer\'s '
      + 'dwell padding would be pinned along with it. Pin an element that doesn\'t contain the '
      + 'container.',
    );
  }

  // Registers a layer and builds the ScrollTrigger start/end that track the freeze window.
  // This doesn't call refresh() itself (calling it on every registration would be O(n^2));
  // call refresh() once after registering.
  #registerLayer(
    layer: Layer,
    onKill: ScrollTrigger.Vars['onKill'],
    rest: ScrollTrigger.Vars,
  ): ScrollTrigger.Vars {
    if (this.#destroyed) {
      throw new Error(
        'StickyScrollTrigger: cannot register a new layer after destroy() has been called.',
      );
    }

    this.#assertTriggerFree(layer.trigger, false);
    this.#arm();
    this.#layers.push(layer);
    this.#dirty = true;

    // Registered inside a run: GSAP doesn't call onRefreshInit for a trigger created during its
    // refresh, so the outermost run builds it before GSAP measures.
    if (this.#depth > 0) this.#measureAgain = true;

    return {
      ...rest,
      trigger: layer.trigger,
      // Pinning is handled by sticky, so GSAP never pins. start/end return the freeze
      // window's absolute scroll position (px).
      start: () => layer.freezeStart,
      // GSAP swaps a falsy end for "100% 0" and refreshes synchronously inside its constructor,
      // so a freezeEnd still 0 from registration is nudged to a tiny non-zero value rather than
      // letting the trigger be born with a bogus window before refresh() ever runs.
      end: () => layer.freezeEnd || 0.001,
      // Every refresh rewrites padding height and sticky top, so this defaults to true and
      // function-valued tween props get re-measured too. An explicit value is respected.
      invalidateOnRefresh: rest.invalidateOnRefresh ?? true,
      // Removes the layer when GSAP kills it (a matchMedia switch, say). It leaves `#layers`
      // immediately; a Scene layer's wrappers stay until the refresh() #scheduleCatchUp defers,
      // or, for the last layer or pin, until the scroll stops (see #disarmIfEmpty).
      onKill: (self) => this.#afterStartEndFunction(() => this.#layers.includes(layer), () => {
        this.#captureScrollTriggerClass(self);

        // Already off: a repeated kill() (GSAP calls onKill on each, ScrollTrigger.js:1935) or a
        // kill after destroy().
        if (!this.#layers.includes(layer)) {
          onKill?.(self);

          return;
        }

        removeItem(this.#layers, layer);
        this.#dirty = true;
        this.#scheduleCatchUp();
        this.#disarmIfEmpty();
        onKill?.(self);
      }),
      onRefreshInit: this.#createAutoRefreshHandler(rest.onRefreshInit),
    };
  }

  // Builds the ScrollTrigger config for an effect that sticky-pins a Scene. Registration order
  // doesn't matter, since refresh() builds in DOM order.
  // start/end default to GSAP's own defaults for a pinned trigger:
  // - start (ScrollTrigger.js:1347, `vars.start || (... pin ? "0 0" : "0 100%")`): trigger's own
  //   top reaching the viewport's top.
  // - end (ScrollTrigger.js:1409, `parsedEnd || (parsedEndTrigger ? "100% 0" : max)`): endTrigger's
  //   own bottom edge reaching the viewport's top edge, so dwell for endTrigger's own height plus
  //   the dwell of the Scene layers nested inside it, rather than a fixed distance.
  //   parsedEndTrigger defaults to trigger itself and so is always truthy, which makes "100% 0"
  //   GSAP's real default whether or not pinning is used.
  createStickyTrigger({
    trigger: triggerInput,
    start,
    end,
    endTrigger: endTriggerInput,
    onKill,
    ...rest
  }: CreateStickyTriggerOptions): ScrollTrigger.Vars {
    assertOutsideStartEndFunction('createStickyTrigger()');
    this.#assertNoExcludedVars(rest, 'createStickyTrigger');

    // Ahead of the flush, so a call that registers nothing changes nothing.
    const { body, documentElement } = this.#rootElement.ownerDocument;

    // After destroy(), #registerLayer's error is the one that names the cause.
    if (!this.#destroyed && (this.#rootElement === body || this.#rootElement === documentElement)) {
      throw new Error(
        `createStickyTrigger: the shared container ${describeElement(this.#rootElement)} can't `
        + 'hold a Scene layer, which would wrap it (around <body>, document.body turns null, and '
        + '<html> can\'t be wrapped). Use an element inside <body> as the shared container.',
      );
    }

    this.#flushOverlappingDisarms();

    const trigger = resolveElement(triggerInput, 'createStickyTrigger');

    this.#assertTriggerInsideRoot(trigger, 'createStickyTrigger');

    const endTrigger = resolveEndTrigger(trigger, endTriggerInput, 'createStickyTrigger');

    return this.#registerLayer(
      {
        kind: 'scene',
        trigger,
        endTrigger,
        container: null,
        wrapper: null,
        padding: null,
        start: asStartEndFunction(orDefault(start, '0 0')),
        end: asStartEndFunction(endOrDefault(end, '100% 0')),
        freezeStart: 0,
        freezeEnd: 0,
        engagedStart: 0,
        engagedEnd: 0,
        hidden: false,
      },
      onKill,
      rest,
    );
  }

  // Registers an overlap-scroll effect: the elements from right after trigger onward cover
  // trigger. Creates no tween and no dwell padding, and the returned Vars only describes the
  // freeze window, which the caller passes to ScrollTrigger.create().
  createOverlapScroll({
    trigger: triggerInput,
    cover,
    start,
    end,
    endTrigger: endTriggerInput,
    onKill,
    ...rest
  }: CreateOverlapScrollOptions): ScrollTrigger.Vars {
    assertOutsideStartEndFunction('createOverlapScroll()');
    this.#assertNoExcludedVars(rest, 'createOverlapScroll');
    this.#flushOverlappingDisarms();

    const trigger = resolveElement(triggerInput, 'createOverlapScroll');

    // Ahead of the cover checks below, so an outside trigger is reported as such rather than as a
    // cover problem.
    this.#assertTriggerInsideRoot(trigger, 'createOverlapScroll');

    const endTrigger = resolveEndTrigger(trigger, endTriggerInput, 'createOverlapScroll');
    // Read through wrappers a kill or rebuild can take away: next to a pin, the default would
    // otherwise be the pin's outer, which the pin's kill detaches.
    const ownWrappers = new Set(
      this.#coverLayers().flatMap(({ wrapper }) => (wrapper ? [wrapper] : [])),
    );
    const coverElement = cover === undefined || cover === null
      ? logicalNextSibling(trigger, ownWrappers)
      : resolveElement(cover, 'createOverlapScroll');

    if (!(coverElement instanceof HTMLElement)) {
      throw new Error(
        `createOverlapScroll: cover element (trigger's next sibling) not found for trigger `
        + `${describeElement(trigger)}`,
      );
    }

    if (logicalParent(coverElement, ownWrappers) !== logicalParent(trigger, ownWrappers)) {
      throw new Error(
        `createOverlapScroll: cover ${describeElement(coverElement)} must be a sibling of trigger `
        + describeElement(trigger),
      );
    }

    const layer: CoverLayer = {
      kind: 'cover',
      trigger,
      endTrigger,
      cover: coverElement,
      wrapper: null,
      start: asStartEndFunction(orDefault(start, 'bottom bottom')),
      end: asStartEndFunction(endOrDefault(end, null)),
      freezeStart: 0,
      freezeEnd: 0,
      engagedStart: 0,
      engagedEnd: 0,
      hidden: false,
    };
    // liftAboveStickyWrapper runs only after #registerLayer succeeds: a layer rejected as a
    // duplicate never reaches `#layers`, so neither onKill nor destroy() could find it to restore.
    const vars = this.#registerLayer(
      layer,
      (self) => {
        // Read out of the map rather than closed over: #liftCovers replaces the restore on every
        // refresh, and the one made here stops matching the elements actually lifted.
        this.#coverRestoreByLayer.get(layer)?.();
        // The wrapper holds trigger's siblings, which matchMedia's next setup reads in the same
        // task (the default cover is trigger's next sibling). It moves only what the deferred
        // teardown would, so it can come off now.
        unbuildCover(layer);
        // The pins it carried need that much range back until the refresh(), which waits for a
        // scroll to stop. A cover left inside this one can carry them further than planned, so
        // until then they can hold past their end.
        this.#pinLayers.forEach(({ applyRange }) => applyRange?.());
        onKill?.(self);
      },
      rest,
    );

    // Usage that skips ScrollTrigger.create() never fires GSAP's onKill, so destroy() needs its
    // own handle on the restore.
    this.#coverRestoreByLayer.set(layer, liftAboveStickyWrapper(physicalHolder(coverElement)));

    return vars;
  }

  // Pins a small element with plain position:sticky. It starts once trigger naturally arrives at
  // that position and releases once endTrigger's end clause reaches the viewport. Unlike
  // Scene/Cover layers, this wraps trigger alone (see wrapPin), so it's free of nested-sticky lag
  // on either side of the shared container, whatever the registration or DOM order.
  //
  // The returned Vars does nothing on the ScrollTrigger side and keeps start/end at their
  // defaults. It exists so the caller can pass it to ScrollTrigger.create() and get the hooks:
  // onKill cleans up after an individual kill (it drops the layer from pinLayers and undoes
  // outer), and onRefreshInit binds refresh() to the refreshInit GSAP fires on resize/load, so
  // the caller doesn't write ScrollTrigger.addEventListener('refreshInit', refresh) by hand, and
  // queues the refresh GSAP's own pin gets after creation.
  //
  // endTrigger and end default to GSAP's own, as createStickyTrigger's do:
  // endTrigger falls back to trigger (ScrollTrigger.js:1346, `vars.endTrigger || trigger`) and end
  // to 'bottom top' (ScrollTrigger.js:1409, `parsedEnd || (parsedEndTrigger ? "100% 0" : max)`,
  // where parsedEndTrigger is always truthy). Omitting both holds the pin for trigger's own
  // height, matching GSAP's pin: true.
  // 'top top' can't be the end default: resolved against trigger itself it names the pin's own
  // engagement point, so the pin would release the moment it engages.
  createStickyPin({
    trigger: triggerInput,
    start,
    top,
    endTrigger: endTriggerInput,
    end,
    onKill,
    ...rest
  }: CreateStickyPinOptions): ScrollTrigger.Vars {
    assertOutsideStartEndFunction('createStickyPin()');
    this.#assertNoExcludedVars(rest, 'createStickyPin');
    this.#flushOverlappingDisarms();

    if (this.#destroyed) {
      throw new Error(
        'StickyScrollTrigger: cannot register a new pin after destroy() has been called.',
      );
    }

    const pinTop = top ?? undefined;

    // Both name the pinned position, so accepting both would mean silently picking a winner.
    if (!isOmitted(start) && pinTop !== undefined) {
      throw new Error(
        'StickyScrollTrigger: createStickyPin accepts either start or top, not both '
        + '(top: 20 is start: \'top 20px\'). Use top for a plain px distance from the viewport\'s '
        + 'top edge, start for anything else.',
      );
    }

    const trigger = resolveElement(triggerInput, 'createStickyPin');
    const endTrigger = resolveEndTrigger(trigger, endTriggerInput, 'createStickyPin');

    this.#assertTriggerNotEnclosingRoot(trigger, 'createStickyPin');
    this.#assertTriggerFree(trigger, true);

    const layer: PinLayer = {
      trigger,
      // Only initializes the field: #wrapUnwrappedPins overwrites it before anything reads it.
      savedPosition: captureInlinePosition(trigger),
      outer: null,
      inner: null,
      applyRange: null,
      start: asStartEndFunction(
        pinTop === undefined ? orDefault(start, 'top top') : topToStartClause(pinTop),
      ),
      endTrigger,
      end: asStartEndFunction(endOrDefault(end, 'bottom top')),
    };

    this.#arm();
    this.#pinLayers.push(layer);

    // See #registerLayer.
    if (this.#depth > 0) this.#measureAgain = true;

    return {
      ...rest,
      trigger,
      onKill: (self) => this.#afterStartEndFunction(() => this.#pinLayers.includes(layer), () => {
        this.#captureScrollTriggerClass(self);

        removeItem(this.#pinLayers, layer);

        // outer reserves the room trigger took at the last refresh(), margins included. The
        // unwrap still moves what's below by what has changed since (trigger's content, say) or
        // by what the wrapped layout couldn't match (a page rule matching outer in trigger's
        // place), leaving every later Scene layer's freeze window behind. A pin that was never
        // wrapped moved nothing.
        if (this.#unwrapPinLayer(layer)) this.#scheduleCatchUp();

        this.#disarmIfEmpty();
        onKill?.(self);
      }),
      onRefreshInit: this.#createAutoRefreshHandler(rest.onRefreshInit),
    };
  }

  // GSAP refreshes every trigger after creating a pin (ScrollTrigger.js:1961,
  // `pin && _queueRefreshAll()`), and a Scene or Cover layer would be one in GSAP. Ours pass no
  // pin, so until the next GSAP refresh a pin created mid-page keeps the window measured at that
  // scroll, and a Scene layer created after load leaves its dwell out of the triggers below it
  // created earlier. GSAP's refresh is forced and stops a fling; this one waits for the scroll to
  // end. A GSAP refresh before then cancels it.
  #queueRefreshAllOnCreate(
    handler: (self: ScrollTrigger) => unknown,
  ): ScrollTrigger.Vars['onRefreshInit'] {
    let created = false;
    let queued = false;

    return (self: ScrollTrigger) => {
      const cls = classOf(self);

      if (!created && !isRefreshing(cls) && !inStartEndFunction()) {
        queued = true;

        // Any GSAP refresh cancels it, a kill's catch-up included, which skips a killed or
        // disabled trigger.
        const onGsapRefresh = () => {
          queued = false;
        };

        const run = () => {
          // Off the stack: GSAP's dispatch maps over its live listener array.
          removeGsapListener(cls, 'refreshInit', onGsapRefresh);

          if (queued && !this.#destroyed) {
            queued = false;
            refreshAll(cls);
          }
        };

        addGsapListener(cls, 'refreshInit', onGsapRefresh);
        requestAnimationFrame(() => {
          if (queued) {
            // If the page opened at a #hash, the refresh's first layout can make Chromium scroll
            // to it again (see scrollMargin.ts). The target can be in any instance. The scroll is
            // read once, since a read after a write would force that layout early.
            const scroll = window.scrollY;

            armedInstances.forEach((one) => one.#scrollMarginSync?.applyRamps(scroll));
            this.#runWhenAtRest(cls, run);
          } else {
            run();
          }
        });
      }

      created = true;

      return handler(self);
    };
  }

  // Returns the absolute scroll position (px) a GSAP-standard position clause points to, for any
  // element inside the shared container, registered as a layer or not. Nested sticky delays an
  // inner element's on-screen movement by the dwell of every Scene layer that freezes before it
  // gets there, which plain GSAP ScrollTrigger knows nothing about, so this adds that dwell (see
  // freezeWindow.ts's dwellBeforeReach) back onto the static documentTop. Cover layers are
  // excluded, never having changed the document height. Call this only after refresh() has run.
  resolveScrollPosition(
    elementInput: string | Element,
    position: PositionInput,
  ): number {
    // Called from an end function being evaluated again (see #evaluateLiveEnd), it measures the
    // page refresh() left, which its dwell correction is for.
    return resolveOutsideEvaluation(() => this.#resolveScrollPosition(elementInput, position));
  }

  #resolveScrollPosition(
    elementInput: string | Element,
    position: PositionInput,
  ): number {
    const element = resolveElement(elementInput, 'resolveScrollPosition');
    const resolved = resolveMaybeFn(position);
    const viewportHeight = measureViewportHeight();
    const classified = classifyPosition(resolved);

    switch (classified.kind) {
      // 'max' isn't relative to element at all: it's GSAP's scrollerMax, optionally offset. This
      // function registers no layer and adds no document height, so unlike Scene/Cover layers and
      // createStickyPin it can measure directly, with no circularity. Per this function's
      // contract, refresh() has already finalized every Scene layer's dwell padding by now. It
      // counts pin ranges as they stand, as GSAP's 'max' does.
      case 'max':
        return measureDocumentMaxScroll(viewportHeight)
          + resolveMaxOffset(classified.value, viewportHeight);

      // A fixed scroll position, independent of `element` entirely (see measure.ts's
      // resolveStartSpec).
      case 'absolute':
        return classified.value;

      // This takes one position at a time, with no start for a dwell to count from, so '+=500'
      // resolves as the clause it looks like. createResolvedTrigger's end applies the real dwell
      // meaning itself before delegating here.
      case 'dwell':
      case 'clause':
        return this.#resolveClauseScrollPosition(element, classified.value, viewportHeight);
    }
  }

  // resolveScrollPosition ends here for a clause, and for a dwell too (see the switch there for
  // why a dwell lands in the clause arithmetic).
  // element can sit anywhere in the shared container and isn't guaranteed to share stuck
  // ancestors with anything, so (like createStickyPin's trigger/endTrigger) its documentTop
  // needs its own reset rather than the cancellation a Scene layer's own dwell relies on. A
  // stuck ancestor here is a real possibility: once refresh() has applied a wrapper's
  // position:sticky, the browser engages and disengages it natively as scroll changes, including
  // during the documented function-valued start/end pattern GSAP re-evaluates on its own refresh.
  #resolveClauseScrollPosition(
    element: Element,
    clause: string,
    viewportHeight: number,
  ): number {
    const anchorOffset = resolveAnchorTop(clause, measurePageHeight(element), viewportHeight);
    const reachedAt = readThenRestore(
      this.#resetStickyState([element]),
      () => documentTop(element),
    ) - anchorOffset;

    return this.#addDwellBeforeReach(element, reachedAt);
  }

  // The scroll that really brings element to reachedAt, its natural reach point. Only elements
  // inside the shared container lag behind the nesting. One after it already has every layer's
  // dwell padding in its documentTop, so adding the dwell would count it twice.
  #addDwellBeforeReach(element: Element, reachedAt: number): number {
    if (!this.#rootElement.contains(element)) return reachedAt;

    return reachedAt + dwellBeforeReach(reachedAt, this.#engagedWindows());
  }

  // Where the page stands still for each Scene layer, in the shape freezeWindow.ts's and
  // scrollMargin.ts's helpers take. By default the layers the DOM holds: a killed layer's padding
  // stays until its catch-up runs, which can wait for the end of a scroll.
  #engagedWindows(
    layers: readonly Layer[] = this.#builtLayers,
  ): { freezeStart: number; freezeEnd: number }[] {
    return layers.flatMap((layer) => (layer.kind === 'scene'
      ? [{ freezeStart: layer.engagedStart, freezeEnd: layer.engagedEnd }]
      : []));
  }

  // Returns the absolute scroll position (px) at which element's own top edge reaches the
  // viewport's top edge ('top top'), for an element that might belong to any one of several
  // StickyScrollTrigger instances on the page. A same-page anchor link is the usual case: the
  // caller doesn't know in advance which shared container the target lives in, and applying the
  // wrong instance's dwell to a target it never delayed corrupts the result. So this finds the
  // instance whose container actually contains element and delegates to its resolveScrollPosition.
  // Reading #rootElement off any instance passed in, not just its own, works because private
  // fields are scoped to the class body rather than to `this`. An element outside every given
  // instance's container is measured directly, with no dwell to correct for.
  static getScrollTop(
    elementInput: string | Element,
    instances: readonly StickyScrollTrigger[],
  ): number {
    const element = resolveElement(elementInput, 'StickyScrollTrigger.getScrollTop');
    const containing = instances.filter((instance) => instance.#rootElement.contains(element));
    // A destroyed or unbuilt instance left on the root by a remount adds no dwell, resets no pin.
    const owner = containing.find((instance) => (
      instance.#builtLayers.length || instance.#wrappedPinTriggers().length
    )) ?? containing[0];

    if (owner) return owner.resolveScrollPosition(element, 'top top');

    // A pin can sit outside its own container, and element may be one or sit inside one, or sit
    // inside a sticky element of the page's own.
    const restorePinStickyState = StickyScrollTrigger.#resetPinStickyState(instances);

    try {
      return readThenRestore(
        StickyScrollTrigger.#resetStickyAround(null, [element]),
        () => documentTop(element),
      );
    } finally {
      restorePinStickyState();
    }
  }

  // A thin wrapper that calls resolveScrollPosition for trigger/start and endTrigger/end together,
  // building Vars for plain GSAP ScrollTrigger. Registers no layer: it has no freeze window and
  // sits outside refresh()'s scope.
  // start/end take GSAP's defaults for a trigger that doesn't pin, the only ones that can apply
  // here: pin is excluded from PassThroughVars, so these Vars never pin. GSAP spells them "0 100%"
  // (ScrollTrigger.js:1347) and "100% 0" (1409, see createStickyTrigger above); the keyword form
  // below says the same thing.
  createResolvedTrigger({
    trigger: triggerInput,
    start: startInput,
    end: endInput,
    endTrigger: endTriggerInput,
    ...rest
  }: CreateResolvedTriggerOptions): ScrollTrigger.Vars {
    const start = orDefault(startInput, 'top bottom');
    const end = endOrDefault(endInput, 'bottom top');

    assertOutsideStartEndFunction('createResolvedTrigger()');
    this.#assertNoExcludedVars(rest, 'createResolvedTrigger');
    this.#flushOverlappingDisarms();

    const trigger = resolveElement(triggerInput, 'createResolvedTrigger');
    const endTrigger = resolveEndTrigger(trigger, endTriggerInput, 'createResolvedTrigger');

    return {
      ...rest,
      trigger,
      start: () => this.resolveScrollPosition(trigger, start),
      end: () => {
        const resolvedEnd = resolveMaybeFn(end);
        const classifiedEnd = classifyPosition(resolvedEnd);
        let value: number;

        // A dwell counts its distance from the resolved start with endTrigger ignored, the way
        // GSAP and every other end path here read it (resolvePinReleaseScroll, measure.ts's
        // resolveEndSpec).
        // resolveScrollPosition has no dwell branch, so without this a '+=' end resolves against
        // endTrigger, and a '%' one scales against its height rather than the viewport.
        if (classifiedEnd.kind === 'dwell') {
          value = this.resolveScrollPosition(trigger, start)
            + resolveDwell(classifiedEnd.value, measureViewportHeight());
        } else {
          // Both branches read start: the dwell above for its base, the spaced '+=' form here to
          // prefix its element token, which resolveScrollPosition can't do since it takes one
          // position at a time and never sees a start clause (Vars hand GSAP resolved numbers, so
          // GSAP's own prefixing never runs). GSAP shares no scope between the two callbacks, so a
          // function-valued start runs again here; caching would mean guessing where one refresh
          // ends, so this leans on what GSAP already assumes of start: a pure function of layout.
          value = this.resolveScrollPosition(
            endTrigger,
            prefixSpacedRelativeEnd(start, resolvedEnd),
          );
        }

        // GSAP clamps end to start itself, so a negative dwell stays negative, but it reads a 0
        // from this function as no end and swaps in its default (`parsedEnd ||` at
        // ScrollTrigger.js:1409). 0.001 passes that check and rounds back to 0 (813), as
        // #registerLayer's end does for a 0. A written `end: 0` is scroll 0 too, as on every other
        // method here.
        return value === 0 ? 0.001 : value;
      },
    };
  }

  // Tears the whole system down: unwinds the nested DOM and restores cover layers' z-order,
  // including layers that never went through GSAP's kill(). Destroying ScrollTrigger itself is
  // the caller's responsibility. Afterwards registration throws and refresh() does nothing.
  destroy(): void {
    if (this.#destroyed) return;

    assertOutsideStartEndFunction('destroy()');

    // As the held last kill would have; the rest still runs if that throws.
    runEach(() => this.#flushPendingDisarmForRevert(), () => this.#tearDown());
  }

  #tearDown(): void {
    if (this.#restTimer !== null) clearTimeout(this.#restTimer);

    this.#restTimer = null;
    this.#destroyed = true;

    const run = this.#deferredRun;

    // Only drops the batch's refreshInit listener now. Off the stack inside a GSAP refresh: its
    // dispatch maps over the live listener array (a destroy() from a refreshInit callback, say).
    this.#deferredRun = null;

    if (run && isRefreshing(this.#scrollTriggerClass)) queueMicrotask(run);
    else run?.();

    // Already done by a last kill.
    if (this.#armed) this.#disarm();

    this.#layers.length = 0;
    this.#pinLayers.forEach((layer) => this.#unwrapPinLayer(layer));
    this.#pinLayers.length = 0;
    this.#scrollTriggerClass = null;
  }
}
