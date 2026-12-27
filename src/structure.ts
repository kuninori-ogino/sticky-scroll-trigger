/**
 * Structural operations that wrap/unwrap the shared container in nested sticky layers.
 * These don't depend on layout; they only rearrange the DOM and assign layer references.
 */

import {
  compareDocumentOrder,
  moveInto,
  unwrapCover,
  wrapCover,
  wrapScene,
} from './dom';
import type { CoverLayer, Layer } from './types';

// Returns whether layers is out of DOM order. buildStructure always sorts before building, so
// anything out of order means the trigger elements moved since the last build. register and kill
// can't detect a reorder with no additions or removals, so refresh() checks this to decide
// whether to rebuild.
export const isDomOrderStale = (layers: readonly Layer[]): boolean => {
  for (let i = 1; i < layers.length; i += 1) {
    if (compareDocumentOrder(layers[i - 1].trigger, layers[i].trigger) > 0) return true;
  }

  return false;
};

/**
 * Sorts layers into DOM order (earlier = deeper) and builds the Scene layers' nesting around the
 * shared container. Depth doesn't decide when a Scene layer freezes; freezeWindow.ts's planLayers
 * sets each sticky top for that. Cover layers wrap inside the container, each on its own (see
 * buildCover).
 * @returns The outermost container of the Scene layer nesting (null if there are no Scene layers)
 */
export const buildStructure = (
  rootElement: HTMLElement,
  layers: Layer[],
): HTMLDivElement | null => {
  layers.sort((a, b) => compareDocumentOrder(a.trigger, b.trigger));

  let inner: HTMLElement = rootElement;
  let outermost: HTMLDivElement | null = null;

  for (const layer of layers) {
    if (layer.kind !== 'scene') continue;

    // Only the innermost wrapper gets the sentinel: the margin it holds ends the shared container.
    const wrapped = wrapScene(inner, inner === rootElement);

    layer.container = wrapped.container;
    layer.wrapper = wrapped.wrapper;
    layer.padding = wrapped.padding;
    inner = wrapped.container;
    outermost = wrapped.container;
  }

  return outermost;
};

// Wraps "the start up to trigger", unless it's wrapped already. A later cover's wrapper takes an
// earlier one's in, whichever goes on first.
export const buildCover = (layer: CoverLayer): void => {
  layer.wrapper ??= wrapCover(layer.trigger);
};

// Puts back what a cover layer's wrapper holds. A kill runs this ahead of the deferred rebuild,
// which then finds nothing left to undo for that layer.
export const unbuildCover = (layer: CoverLayer): void => {
  if (!layer.wrapper) return;

  unwrapCover(layer.wrapper);
  layer.wrapper = null;
};

// Tears down the nesting, returning the shared container and everything cover layers wrapped to
// their original positions.
export const unbuildStructure = (
  rootElement: HTMLElement,
  layers: readonly Layer[],
  outermostContainer: HTMLDivElement | null,
): void => {
  if (outermostContainer) {
    const parent = outermostContainer.parentNode;

    // A root the page took out of the nesting (a framework unmounting it before destroy(), say)
    // stays out.
    if (parent && outermostContainer.contains(rootElement)) {
      moveInto(parent, rootElement, outermostContainer);
    }

    outermostContainer.remove();
  }

  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i];

    if (layer.kind === 'cover') {
      unbuildCover(layer);
    } else {
      layer.wrapper = null;
      layer.container = null;
      layer.padding = null;
    }
  }
};
