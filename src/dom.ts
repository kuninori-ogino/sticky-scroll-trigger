/**
 * DOM helpers for building the nested sticky structure and measuring positions.
 */

// The element a caller's value stands for: itself, a CSS selector's first match in the whole
// document or, as in GSAP, a list's first entry. The types leave lists out, but plain JavaScript
// passes them.
const resolveTarget = (value: unknown, subject: string): Element => {
  const isSelector = typeof value === 'string';
  const target = isSelector ? document.querySelector(value) : value;

  if (target === null || target === undefined) {
    throw new Error(`${subject} ${isSelector ? `"${value}"` : String(value)} not found`);
  }

  // Not by instanceof (see hasOffsets), and ahead of the lists: a <form> and a <select> have a
  // length too.
  if ((target as Node).nodeType === Node.ELEMENT_NODE) return target as Element;

  if (typeof target === 'object' && 'length' in target) {
    return resolveTarget((target as ArrayLike<unknown>)[0], subject);
  }

  throw new Error(
    `${subject} ${String(value)} is not a DOM element or a selector string (for a ref, pass the `
    + 'element it holds)',
  );
};

export const resolveRoot = (root: string | HTMLElement): HTMLElement =>
  resolveTarget(root, 'StickyScrollTrigger: root') as HTMLElement;

// Resolves a trigger/endTrigger/cover option or a method's element argument.
export const resolveElement = <T extends Element>(value: string | T, context: string): T =>
  resolveTarget(value, `${context}: element`) as T;

// Resolves endTrigger, defaulting to trigger when it's falsy, as GSAP's
// `vars.endTrigger || trigger` does. Every registration method shares this default.
export const resolveEndTrigger = (
  trigger: Element,
  endTriggerInput: string | Element | null | undefined,
  context: string,
): Element => (endTriggerInput ? resolveElement(endTriggerInput, context) : trigger);

// Formats an element as a human-readable tag+id+class string for error messages.
export const describeElement = (el: Element): string => {
  const id = el.id ? `#${el.id}` : '';
  const cls = el.classList.length > 0 ? `.${Array.from(el.classList).join('.')}` : '';

  return `<${el.tagName.toLowerCase()}${id}${cls}>`;
};

// Whether an element has an offsetTop and an offsetHeight, as every HTML one does. Not by
// instanceof HTMLElement, which fails for one made in an iframe's document.
const hasOffsets = (el: Element): el is HTMLElement => 'offsetTop' in el;

// Whether el or what is around it, up to `within` if given, is display: none. Not from
// getClientRects(): a display: contents element has none and is still shown.
export const isHidden = (el: Element, within?: Element): boolean => {
  const around = within?.parentElement;

  for (let node: Element | null = el; node && node !== around; node = node.parentElement) {
    if (getComputedStyle(node).display === 'none') return true;
  }

  return false;
};

export const isShown = (el: Element): boolean => el.isConnected && !isHidden(el);

// The outermost <svg> around an element, null outside any and for that <svg> itself.
const enclosingSvg = (el: Element): Element | null => {
  const svg = el.parentElement?.closest('svg') ?? null;

  return svg && (enclosingSvg(svg) ?? svg);
};

// How much transforms, its own and those around it, scale what an element paints. A box with no
// height (its children all absolute, say) still has a width to tell by.
const paintedScale = (el: Element): number => {
  const { height, width } = el.getBoundingClientRect();

  return height / measureUsedHeight(el) || width / measureUsedWidth(el) || 1;
};

// How far an element's own transform moves the top edge of what it paints.
const transformShift = (el: Element): number => {
  const { transform, transformOrigin } = getComputedStyle(el);

  // An older jsdom (26, say) reports '', and has no DOMMatrixReadOnly.
  if (!transform || transform === 'none') return 0;

  const { b, d, f } = new DOMMatrixReadOnly(transform);
  const [originX, originY] = transformOrigin.split(' ').map(parseFloat);
  const right = measureUsedWidth(el) - originX;
  const bottom = measureUsedHeight(el) - originY;

  return originY + f + Math.min(-originX * b, right * b) + Math.min(-originY * d, bottom * d);
};

export const isTransformed = (style: CSSStyleDeclaration): boolean =>
  [style.transform, style.translate, style.scale, style.rotate]
    .some((value) => value !== undefined && value !== '' && value !== 'none');

export const scrolls = (style: CSSStyleDeclaration): boolean =>
  ![style.overflowX, style.overflowY].every((v) => v === 'visible' || v === 'clip');

// body scrolls the page itself once html's overflow isn't visible, clip included (body's no longer
// goes to the viewport), and then window.scrollY stays 0 and the window gets no scroll events.
export const bodyScrolls = (): boolean => {
  const { overflowX, overflowY } = getComputedStyle(document.documentElement);

  return [overflowX, overflowY].some((v) => v !== 'visible')
    && scrolls(getComputedStyle(document.body));
};

// Whether an ancestor is one offsetTop would count from, and has a box to read the gap from.
const isOffsetHolder = (el: Element, isFixed: boolean): boolean => {
  const style = getComputedStyle(el);
  const { display, position } = style;

  // For a fixed box, only a transformed one counts.
  if (!isTransformed(style) && (isFixed || position === 'static')) return false;

  // An inline one's box starts at its first line, which can come before a block inside it.
  if (display === 'inline' || display === 'contents') return false;

  // One scaled to 0 (a gsap.from() before it plays) has no gap left to read.
  return el.getBoundingClientRect().height > 0 || measureUsedHeight(el) === 0;
};

// documentTop for what has no offsetTop to read: an SVG element, and HTML in a <foreignObject>,
// whose offsetTop stops there. The gap between two painted boxes stands in for it: from an element
// inside an <svg> to the outermost one, and from that to the ancestor its offsetTop would count
// from, rounded as offsetTop is, so that it ties with the HTML elements level with it. The page's
// scroll, a scale around the <svg> and the `transform` GSAP writes on it are taken back out. What
// else moves the box (see the README's API section) stays in, as in GSAP.
const paintedDocumentTop = (el: Element): number => {
  // Not drawn, so 0, as a hidden HTML element's offsetTop is.
  if (el.getClientRects().length === 0) return 0;

  const { top } = el.getBoundingClientRect();
  const gapFrom = (holder: Element) =>
    (top - holder.getBoundingClientRect().top) / paintedScale(holder);
  const svg = enclosingSvg(el);

  if (svg) return documentTop(svg) + gapFrom(svg);

  let isFixed = getComputedStyle(el).position === 'fixed';
  let holder = el.parentElement;

  while (holder && !isOffsetHolder(holder, isFixed)) {
    isFixed ||= getComputedStyle(holder).position === 'fixed';
    holder = holder.parentElement;
  }

  const painted = holder
    ? documentTop(holder) + gapFrom(holder)
    : top + (isFixed ? 0 : window.scrollY);

  // offsetTop rounds a half up, and a painted box can come a hair short of one.
  return Math.round(painted - transformShift(el) + 0.005);
};

// Where html's or body's top edge is on the page, transforms aside. body's comes from painted
// boxes, the only place a margin collapsed through it shows. While a modal's scroll lock holds it
// (fixed, or above the page's top), it adds only a non-negative margin (see ARCHITECTURE.md's
// "Two-pass position measurement"). Rounded as offsetTop is, so what's level on the page ties.
const pageRootTop = (el: HTMLElement): number => {
  const { body, documentElement } = document;
  let top = parseFloat(getComputedStyle(documentElement).marginTop) || 0;

  if (el === body) {
    const { marginTop, position } = getComputedStyle(body);
    const painted = body.getBoundingClientRect().top - documentElement.getBoundingClientRect().top
      - transformShift(body);

    top += position === 'fixed' || top + painted < 0
      ? Math.max(parseFloat(marginTop) || 0, 0)
      : painted;
  }

  return Math.round(top);
};

// Where on the page the offsetTop of a child of body counts from: body's top edge once it's
// positioned, else html's, except for an absolute child. Firefox leaves body's border out of those
// offsets and shows it, negative, in body's own, unless body scrolls the page itself.
const bodyOffsetOrigin = (child: Element): number => {
  const { body, documentElement } = document;
  const isPositioned = getComputedStyle(body).position !== 'static';

  if (!isPositioned && getComputedStyle(child).position === 'absolute') return 0;

  return pageRootTop(isPositioned ? body : documentElement) - (bodyScrolls() ? 0 : body.offsetTop);
};

// Computes an element's absolute top position in the document via the offsetParent chain
// (unlike getBoundingClientRect, this is unaffected by sticky pinning or transforms).
// offsetTop excludes the offsetParent's top border width, so clientTop is added back at each step
// up to body.
export const documentTop = (el: Element): number => {
  if (!hasOffsets(el) || enclosingSvg(el)) return paintedDocumentTop(el);

  if (el === document.body || el === document.documentElement) return pageRootTop(el);

  let top = 0;
  let node: HTMLElement | null = el;

  while (node) {
    top += node.offsetTop;

    const parent = node.offsetParent as HTMLElement | null;

    if (parent === document.body) return top + bodyOffsetOrigin(node);

    if (parent) top += parent.clientTop;

    node = parent;
  }

  return top;
};

// Measures a viewport height that stays stable as a mobile browser's address bar shows and hides,
// which window.innerHeight doesn't. This appends a temporary height:100vh div and reads its
// offsetHeight instead, the same technique GSAP uses in _refresh100vh. Environments where
// offsetHeight is always 0 (jsdom) fall back to window.innerHeight.
export const measureViewportHeight = (): number => {
  const probe = document.createElement('div');

  probe.style.height = '100vh';
  probe.style.position = 'absolute';
  document.body.appendChild(probe);

  const height = probe.offsetHeight || window.innerHeight;

  probe.remove();

  return height;
};

export const measureDocumentHeight = (): number =>
  document.documentElement.scrollHeight || document.body.scrollHeight;

// Lets GSAP's refresh scroll to 0 at once under scroll-behavior: smooth. Chromium and Firefox go by
// the last computed style, so GSAP's own auto, written just before it scrolls, comes too late. The
// measurement after this one computes it. GSAP puts smooth back (ScrollTrigger.js:554).
export const settleSmoothScroll = (scroller: HTMLElement | null): void => {
  if (scroller) scroller.style.scrollBehavior = 'auto';
};

// Every pin range on the page, whichever instance wrapped it. Module-level because another
// instance's range, sized for a longer page, sticks out past the end until that instance
// refreshes, and would otherwise be measured as page.
const pinRanges = new Set<HTMLElement>();

// Whether a MutationObserver's record is of a pin range itself, as when
// measureDocumentHeightWithoutPinRanges clears one and puts it back.
export const isPinRangeWrite = ({ target }: MutationRecord): boolean =>
  pinRanges.has(target as HTMLElement);

// The page's height with every pin range cleared, so none of them counts toward it. Clearing a
// range moves nothing else: its outer keeps the reserved height.
export const measureDocumentHeightWithoutPinRanges = (): number => {
  // A range taken off the page without an unwrap (its subtree removed, say) adds nothing to the
  // height, and leaving it here would keep it alive.
  pinRanges.forEach((inner) => {
    if (!inner.isConnected) pinRanges.delete(inner);
  });

  const saved = [...pinRanges].map((inner) => ({ inner, height: inner.style.height }));

  saved.forEach(({ inner }) => {
    setRangeHeight(inner, 'auto');
  });

  const height = measureDocumentHeight();

  saved.forEach(({ inner, height: range }) => {
    setRangeHeight(inner, range);
  });

  return height;
};

// Matches GSAP's own scrollerMax for the window scroller (see _maxScroll in GSAP's
// ScrollTrigger source): total document height minus the viewport height, floored at 0.
export const measureDocumentMaxScroll = (viewportHeight: number): number =>
  Math.max(0, measureDocumentHeight() - viewportHeight);

// A side's border width, zero unless that side has a border-style. Browsers already compute it
// that way; jsdom reports the initial 'medium' regardless, which is what the check is here for.
const measureBorderWidth = (borderStyle: string, width: string): number => (
  borderStyle === 'none' || borderStyle === 'hidden' ? 0 : parseFloat(width)
);

// The height (or width) an element is currently using, at full precision, where offsetHeight
// rounds to whole pixels. Reading it off the computed style keeps a transform out of the number,
// unlike getBoundingClientRect: a scaled element still occupies its untransformed height in the
// flow, the layout-not-paint measurement documentTop and offsetHeight both take.
// That computed height follows box-sizing, so a content-box element's padding and borders are
// added back to reach the border box; all of them arrive resolved to px, percentages included. An
// element with no used height at all (an inline box, a display:none subtree, outside the document)
// reports 'auto' or nothing, and the fallback is offsetHeight.
// offsetHeight also takes precedence on any disagreement of a pixel or more, which happens only
// when the arithmetic can't model the box: WebKit takes a space-taking scrollbar out of the height
// it reports (Safari's "always show scrollbars"), leaving the sum a whole scrollbar short. Where
// offsetHeight is 0 the comparison is skipped, since jsdom reports 0 for everything and would
// otherwise reject every measurement here.
// An SVG element has no offsetHeight to compare with.
const measureUsedSize = (el: Element, axis: 'height' | 'width'): number => {
  const rounded = hasOffsets(el)
    ? el[axis === 'height' ? 'offsetHeight' : 'offsetWidth']
    : 0;
  const style = getComputedStyle(el);
  const size = parseFloat(style[axis]);

  if (!Number.isFinite(size)) return rounded;

  const [start, end] = axis === 'height' ? (['Top', 'Bottom'] as const) : (['Left', 'Right'] as const);
  const measured = style.boxSizing === 'border-box'
    ? size
    : size
      + parseFloat(style[`padding${start}`])
      + parseFloat(style[`padding${end}`])
      + measureBorderWidth(style[`border${start}Style`], style[`border${start}Width`])
      + measureBorderWidth(style[`border${end}Style`], style[`border${end}Width`]);

  return rounded > 0 && Math.abs(measured - rounded) >= 1 ? rounded : measured;
};

export const measureUsedHeight = (el: Element): number => measureUsedSize(el, 'height');

// The height an element takes up on the page. Inside an <svg>, HTML's used height is in viewBox
// units and an SVG element has none, so there it's the painted height, less what scales the
// outermost <svg>.
export const measurePageHeight = (el: Element): number => {
  const svg = enclosingSvg(el);

  return svg
    ? el.getBoundingClientRect().height / paintedScale(svg)
    : measureUsedHeight(el);
};

const measureUsedWidth = (el: Element): number => measureUsedSize(el, 'width');
const marginBoxHeight = (el: HTMLElement, style: CSSStyleDeclaration) =>
  measureUsedHeight(el) + parseFloat(style.marginTop) + parseFloat(style.marginBottom);

export const compareDocumentOrder = (a: Element, b: Element): number => {
  const position = a.compareDocumentPosition(b);

  if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;

  if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;

  return 0;
};

// How far a relative position moves trigger, for outer to carry as GSAP's _swapPinIn copies a pin's
// offsets onto its spacer (ScrollTrigger.js:652-657).
export interface PinOffsets {
  top: number;
  left: number;
}

// An element's inline value for one property, with its priority so an !important one goes back as
// one.
export interface InlineValue {
  value: string;
  priority: string;
}

export const captureInline = (el: HTMLElement, property: string): InlineValue => ({
  value: el.style.getPropertyValue(property),
  priority: el.style.getPropertyPriority(property),
});

export const restoreInline = (el: HTMLElement, property: string, saved: InlineValue): void => {
  el.style.setProperty(property, saved.value, saved.priority);
};

// An element's inline position and offsets, captured to put back after a clear or overwrite.
export interface InlinePosition {
  position: InlineValue;
  top: InlineValue;
  bottom: InlineValue;
  left: InlineValue;
  right: InlineValue;
}

export const captureInlinePosition = (el: HTMLElement): InlinePosition => ({
  position: captureInline(el, 'position'),
  top: captureInline(el, 'top'),
  bottom: captureInline(el, 'bottom'),
  left: captureInline(el, 'left'),
  right: captureInline(el, 'right'),
});

// bottom, left and right go back only while they hold a reset's value, so one set since
// (gsap.set, say) stays.
export const restoreInlinePosition = (el: HTMLElement, saved: InlinePosition): void => {
  restoreInline(el, 'position', saved.position);
  restoreInline(el, 'top', saved.top);
  (['bottom', 'left', 'right'] as const).forEach((property) => {
    restoreIfWritten(el, property, saved[property], 'auto', 'important');
  });
};

// Returns the value as the browser keeps it, for restoreIfWritten to compare.
export const writeInline = (
  el: HTMLElement,
  property: string,
  value: string,
  priority = '',
): string => {
  el.style.setProperty(property, value, priority);

  return el.style.getPropertyValue(property);
};

// Puts saved back while property still holds the writeInline result made with `priority`, and says
// whether it did. A value or priority set since (gsap.set, say) is the author's and stays.
export const restoreIfWritten = (
  el: HTMLElement,
  property: string,
  saved: InlineValue,
  written: string,
  priority = '',
): boolean => {
  const { style } = el;

  if (style.getPropertyValue(property) !== written
    || style.getPropertyPriority(property) !== priority) {
    return false;
  }

  restoreInline(el, property, saved);

  return true;
};

// Takes every element's vertical offsets off, so none of them sticks, and returns a function that
// restores them. The position stays, since switching it has Chromium restyle everything inside once
// per read. Only two go relative: every element with asRelative, for WebKit, slow to lay out nested
// sticky levels, stuck or not, and one with no position (a wrapper refresh() has cleared), to hold
// its absolute content as it does once sticky. !important so no stylesheet rule shifts it, by its
// bottom either. The reads are vertical, so a horizontal shift is left alone.
export const stripStickyPositions = (
  elements: readonly HTMLElement[],
  asRelative = false,
): (() => void) => {
  const saved = elements.map(captureInlinePosition);

  elements.forEach(({ style }) => {
    if (asRelative || !style.position) style.setProperty('position', 'relative', 'important');

    style.setProperty('top', 'auto', 'important');
    style.setProperty('bottom', 'auto', 'important');
  });

  return () => elements.forEach((el, i) => restoreInlinePosition(el, saved[i]));
};

// Reads, then restores what was set up for the read (a reset's return), on a throw too.
export const readThenRestore = <T>(restore: () => void, read: () => T): T => {
  try {
    return read();
  } finally {
    restore();
  }
};

// An element the structure adds, with transition: none !important so a broad page rule (* or
// .section div, !important or not) can't animate what the library writes: a wrapper's top would
// slide on each demotion instead of landing where the table computed it.
const createStructureElement = (): HTMLDivElement => {
  const el = document.createElement('div');

  el.style.setProperty('transition', 'none', 'important');

  return el;
};

export const setImportant = (el: HTMLElement, styles: Record<string, string>): void => {
  Object.entries(styles).forEach(([property, value]) => el.style.setProperty(property, value, 'important'));
};

// An empty block of the given height whatever a page rule sets on divs (.section div
// { display: flex }, say): every property that sizes or places an empty box or stops margins
// collapsing through it is set. A list, since all: initial made refresh() about three times slower
// in WebKit.
const createEmptyBlock = (height: string): HTMLDivElement => {
  const el = createStructureElement();

  setImportant(el, {
    'display': 'block',
    'writing-mode': 'inherit',
    'float': 'none',
    'clear': 'none',
    'position': 'static',
    'order': '0',
    'grid-area': 'auto',
    'flex': 'none',
    'overflow': 'visible',
    'contain': 'none',
    'content-visibility': 'visible',
    'container-type': 'normal',
    'columns': 'auto',
    'transform': 'none',
    'translate': 'none',
    'scale': 'none',
    'rotate': 'none',
    'zoom': '1',
    'animation': 'none',
    'box-sizing': 'content-box',
    height,
    'min-height': '0',
    'max-height': 'none',
    'padding': '0',
    'border': '0',
    'margin': '0',
  });

  return el;
};

// Puts a block of each height right after its element, or after the outermost <svg> around it,
// inside which one takes no room, and returns a function that takes them out.
export const insertSpacers = (
  spacers: readonly { after: Element; height: number }[],
): (() => void) => {
  const inserted = spacers.map(({ after, height }) => {
    const spacer = createEmptyBlock(`${height}px`);

    (enclosingSvg(after) ?? after).after(spacer);

    return spacer;
  });

  return () => inserted.forEach((spacer) => spacer.remove());
};

// inner's height, the range or auto for a read, !important over a page rule's !important. ''
// (a range saved before the pin was wrapped) is auto, which removing the value wouldn't be.
export const setRangeHeight = (inner: HTMLElement, height: string): void => {
  writeInline(inner, 'height', height || 'auto', 'important');
};

// inner's display, contents through the reads and block otherwise, !important as its height is.
const setRangeDisplay = (inner: HTMLElement, display: 'contents' | 'block') => {
  writeInline(inner, 'display', display, 'important');
};

type MoveTarget = Node & { moveBefore?: (node: Node, child: Node | null) => void };

let movesUnderWay = 0;

// Whether a move below is under way. The browser can run page code inside one (see #runRefresh in
// index.ts).
export const isMovingDom = (): boolean => movesUnderWay > 0;

// moveBefore(), where the browser has it, keeps an iframe inside loaded and focus in place. It
// needs both ends in the document; anything else it refuses goes to insertBefore(), which moves
// the node or throws.
export const moveInto = (parent: Node, node: Node, before: Node | null = null): void => {
  const target = parent as MoveTarget;

  movesUnderWay += 1;

  try {
    if (target.moveBefore && parent.isConnected && node.isConnected) {
      try {
        target.moveBefore(node, before);

        return;
      } catch {
        // Falls through to the plain insert.
      }
    }

    parent.insertBefore(node, before);
  } finally {
    movesUnderWay -= 1;
  }
};

// Every instance's pin and Scene nodes, which registration reads through so that registration
// order doesn't change a cover. An instance passes its own cover wrappers in `own`: to the others,
// a cover wrapper is part of the page until its owner takes it down.
const transparentNodes = new WeakSet<Element>();
const isTransparent = (el: Element, own: ReadonlySet<Element>): boolean =>
  transparentNodes.has(el) || own.has(el);

export const logicalParent = (el: Element, own: ReadonlySet<Element>): Element | null => {
  let parent = el.parentElement;

  while (parent && isTransparent(parent, own)) parent = parent.parentElement;

  return parent;
};

const firstLogicalAt = (el: Element, own: ReadonlySet<Element>): Element | null => {
  if (!isTransparent(el, own)) return el;

  for (const child of Array.from(el.children)) {
    const found = firstLogicalAt(child, own);

    if (found) return found;
  }

  return null;
};

export const logicalNextSibling = (el: Element, own: ReadonlySet<Element>): Element | null => {
  for (let node = el; ;) {
    for (let sibling = node.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
      const found = firstLogicalAt(sibling, own);

      if (found) return found;
    }

    const parent = node.parentElement;

    if (!parent || !isTransparent(parent, own)) return null;

    node = parent;
  }
};

// The outermost pin or Scene node around el, which holds el's place among its physical siblings.
export const physicalHolder = (el: HTMLElement): HTMLElement => {
  let node = el;

  while (node.parentElement && transparentNodes.has(node.parentElement)) node = node.parentElement;

  return node;
};

// Every Scene sentinel, which sceneSentinel finds from the shared container it follows.
const sentinels = new WeakSet<Element>();

export const sceneSentinel = (root: HTMLElement): HTMLElement | null => {
  const next = root.nextElementSibling;

  return next instanceof HTMLElement && sentinels.has(next) ? next : null;
};

// Scene layer: wraps inner in one level of stickyContainer{ stickyWrapper, stickyPadding }
// and moves it inside the wrapper. A bottom margin ending inner, its own or its content's,
// collapses out of the wrapper; refresh() carries it past the dwell (commitCarriedMargin), or,
// where it can't get out, holds it in with the sentinel the innermost wrapper gets after inner
// (commitHeldMargin), which lays out nothing until then.
export const wrapScene = (inner: HTMLElement, withSentinel: boolean) => {
  if (!inner.parentNode) {
    throw new Error(`StickyScrollTrigger: ${describeElement(inner)} is not attached to the document`);
  }

  const container = createStructureElement();
  const wrapper = createStructureElement();
  const padding = createStructureElement();

  [container, wrapper, padding].forEach((node) => transparentNodes.add(node));
  padding.setAttribute('aria-hidden', 'true');
  padding.style.pointerEvents = 'none';
  // Scroll anchoring skips the sticky wrapper and would hold on to this padding: content growing
  // below the viewport pushes it down, and the page would scroll after it.
  padding.style.overflowAnchor = 'none';
  inner.parentNode.insertBefore(container, inner);
  container.appendChild(wrapper);
  moveInto(wrapper, inner);
  container.appendChild(padding);

  if (withSentinel) {
    const sentinel = createStructureElement();

    sentinel.style.display = 'none';
    transparentNodes.add(sentinel);
    sentinels.add(sentinel);
    wrapper.appendChild(sentinel);
  }

  return { container, wrapper, padding };
};

// Cover layer: moves everything from the start through trigger into a sticky wrapper. Another
// instance's pin or Scene wrappers around trigger go in whole, as if built after this one.
export const wrapCover = (trigger: HTMLElement): HTMLDivElement => {
  const holder = physicalHolder(trigger);
  const parent = holder.parentNode;

  if (!parent) {
    throw new Error(
      `createOverlapScroll: trigger ${describeElement(trigger)} is not attached to the document`,
    );
  }

  const wrapper = createStructureElement();

  parent.insertBefore(wrapper, parent.firstChild);

  while (wrapper.nextSibling) {
    const node = wrapper.nextSibling;

    moveInto(wrapper, node);

    if (node === holder) break;
  }

  return wrapper;
};

export const unwrapCover = (wrapper: HTMLDivElement) => {
  const parent = wrapper.parentNode;

  if (!parent) return;

  while (wrapper.firstChild) moveInto(parent, wrapper.firstChild, wrapper);

  wrapper.remove();
};

const pinClickables = new WeakSet<Element>();

// The element whose box el is laid out in: its parent, or for a pin's trigger, inner past the
// clickable wrapper, which has no box. Unlike layoutContainer, it stops at a display: contents
// parent of the page's own, which measureStatic leaves unmodeled.
export const boxParent = (el: Element): HTMLElement | null => {
  const parent = el.parentElement;

  return parent && pinClickables.has(parent) ? parent.parentElement : parent;
};

// Pin layer: wraps trigger in three levels, outer{ inner{ clickable{ trigger } } }. inner holds the
// pin range, which runs far past trigger's own height; outer's own height is left to
// #reservePinSpace, which rewrites it on every refresh. In block flow outer is a plain block, so
// trigger's margins and floats meet the page's as they would unwrapped (fitPinBoxes carries the
// bottom margin past the height outer holds). Its display is written all the same, so a page rule
// that matches it in trigger's place (.col > div, say) can't make it a flex container.
//
// inner takes no pointer events: an ancestor that's positioned, transformed or a flex or grid item
// paints the range above the content after it, where it would take the clicks. clickable has no
// box, so trigger still sticks in inner; it hands trigger pointer-events: auto by inheritance,
// which trigger's own rules can still override. Its font-size is inner's, so a rule's relative one
// on every div (0.9em) doesn't shrink trigger once more.
export const wrapPin = (trigger: HTMLElement) => {
  if (!trigger.parentNode) {
    throw new Error(
      `createStickyPin: trigger ${describeElement(trigger)} is not attached to the document`,
    );
  }

  const outer = createStructureElement();
  const inner = createStructureElement();
  const clickable = createStructureElement();

  // A page rule reaches all three (see ARCHITECTURE.md), but for what would stop or cut off the
  // pin: an overflow or columns on outer or inner made it the box trigger sticks in, and a clip or
  // mask on outer cut trigger off where it sticks past outer. inner holds the whole range, so one
  // there can't.
  setImportant(outer, { 'overflow': 'visible', 'columns': 'auto', 'clip-path': 'none', 'mask': 'none' });
  setImportant(inner, { 'overflow': 'visible', 'columns': 'auto', 'pointer-events': 'none' });
  setImportant(clickable, { 'display': 'contents', 'pointer-events': 'auto', 'font-size': 'inherit' });
  setRangeDisplay(inner, 'block');
  setOuterLayout(outer, null);
  [outer, inner, clickable].forEach((node) => transparentNodes.add(node));
  pinClickables.add(clickable);
  trigger.parentNode.insertBefore(outer, trigger);
  outer.appendChild(inner);
  inner.appendChild(clickable);
  moveInto(clickable, trigger);
  pinRanges.add(inner);

  return { outer, inner };
};

// Where trigger sits among its siblings, which outer takes over with trigger's place. GSAP's
// pin-spacer copies most of these (_propNamesToCopy, where placeSelf and gridArea stand for the
// longhands) but not flexGrow or clear, without which a grown flex item or a cleared float moves.
// The margins and z-index it also copies stay on trigger, and its offsets go onto outer measured
// (commitPinOffsets), not copied. The flex longhands are what outer goes by until a refresh() can
// measure trigger (one in a hidden tab, say), flex: 0 0 auto after. Wrapped, trigger no longer
// matches a rule that steps from the parent (.row > * { flex: 1 }), and outer in its place does,
// so trigger's values count only for a group where one isn't initial: a shorthand
// (grid-column: 2) sets the whole group.
const PIN_ITEM_GROUPS = [
  { 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto' },
  { 'align-self': 'auto' },
  { 'justify-self': 'auto' },
  { order: '0' },
  { 'grid-column-start': 'auto', 'grid-column-end': 'auto' },
  { 'grid-row-start': 'auto', 'grid-row-end': 'auto' },
  { float: 'none' },
  { clear: 'none' },
  { 'vertical-align': 'baseline' },
].map((group) => Object.entries(group));
const PIN_ITEM_PROPERTIES = PIN_ITEM_GROUPS.flat().map(([property]) => property);

// The box outer is laid out in: its parent, or past a display: contents parent, the nearest
// ancestor that has a box.
const layoutContainer = (outer: HTMLElement): HTMLElement | null => {
  let parent = outer.parentElement;

  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;

  return parent;
};

const FLOATS = ['left', 'right', 'inline-start', 'inline-end'];

type ItemLayout = 'flex' | 'grid' | 'float' | 'inline';

const hasOwnBox = (style: CSSStyleDeclaration) =>
  style.display !== 'none' && style.display !== 'contents';
const isBlockLevel = (style: CSSStyleDeclaration) =>
  hasOwnBox(style) && !style.display.startsWith('inline');

// How trigger is laid out where outer stands: as a flex or grid item, a float, an inline-level box
// in a line (inline-block, say), or (null) in block flow, or with no box of its own at all.
const itemLayout = (outer: HTMLElement, style: CSSStyleDeclaration): ItemLayout | null => {
  if (!hasOwnBox(style)) return null;

  const container = layoutContainer(outer);
  const display = container ? getComputedStyle(container).display : '';

  if (display.includes('flex')) return 'flex';

  if (display.includes('grid')) return 'grid';

  if (FLOATS.includes(style.cssFloat)) return 'float';

  // An atomic box only (inline-block, inline-flex...): a plain inline one is a run of text that can
  // wrap over lines, with no box of its own to hold.
  return style.display.startsWith('inline-') ? 'inline' : null;
};

// outer's own display: a box in a line where trigger was one, a formatting context holding
// trigger's margin box where it's an item, a plain block in block flow.
const outerDisplay = (layout: ItemLayout | null) =>
  (layout === 'inline' ? 'inline-block' : layout ? 'flow-root' : 'block');

// outer's display, with box-sizing: border-box in block flow, where the height it holds is the
// border box measured, a page rule's padding included. An item's outer keeps the page's
// box-sizing, so under content-box it holds trigger's margin box with such padding around it.
const setOuterLayout = (outer: HTMLElement, layout: ItemLayout | null) => {
  outer.style.display = outerDisplay(layout);
  outer.style.boxSizing = layout ? '' : 'border-box';
};

interface WrappedPin {
  outer: HTMLDivElement;
  inner: HTMLDivElement;
  trigger: HTMLElement;
  // trigger's own inline position, put back to read its relative offset with (see readPinOffsets).
  savedPosition: InlinePosition;
}

// offsets: each trigger's relative offset; undefined with nothing rendered to read it on, null with
// none, or with one static can't take off (a page rule's position: relative !important).
export interface FittedPins {
  reserved: (number | undefined)[];
  offsets: (PinOffsets | null | undefined)[];
}

// trigger's own box as the item, held on it in px as GSAP's _swapPinIn holds a pin's (max-width at
// the width, max-height and min-height at the height), so its percentages, a stretched height or a
// flexed width don't resolve again inside outer.
const TRIGGER_BOX = [
  'width',
  'max-width',
  'height',
  'max-height',
  'min-height',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
] as const;
// What a block-flow trigger holds: inside outer only its height resolves against something new
// (inner, which holds the pin range); width, padding and margins resolve as before.
const BLOCK_BOX = ['height', 'max-height', 'min-height'] as const;
// An inner height no pin range reaches, to see whether trigger's height follows inner's.
const PROBE_HEIGHT = '123456px';

type HeldProperties = typeof TRIGGER_BOX | typeof BLOCK_BOX;

// Each property's value in style, max-* and min-* taken at the size itself.
const readHeldBox = (style: CSSStyleDeclaration, properties: HeldProperties) =>
  properties.map((property) => style.getPropertyValue(property.replace(/^m(ax|in)-/, '')));
// Written !important: a page stylesheet's !important beats a plain inline value, but not an
// inline !important one.
const HELD_PRIORITY = 'important';
// A shorthand set inline through var() (padding: var(--p)) leaves its longhands reading '', so
// trigger's padding and margin are captured whole too, as GSAP's _getState does.
const SHORTHANDS = ['padding', 'margin'];
const isLonghandOf = (property: string, shorthand: string) => property.startsWith(`${shorthand}-`);

interface HeldBox {
  properties: HeldProperties;
  authored: InlineValue[];
  written: string[];
  shorthands: [string, InlineValue][];
}

const heldBoxes = new WeakMap<HTMLElement, HeldBox>();

const holdTriggerBox = (
  trigger: HTMLElement,
  properties: HeldProperties,
  values: readonly string[],
) => {
  const authored = properties.map((property) => captureInline(trigger, property));
  const shorthands = SHORTHANDS.flatMap((shorthand): HeldBox['shorthands'] => {
    const saved = captureInline(trigger, shorthand);

    return saved.value && properties.some((property, i) =>
      isLonghandOf(property, shorthand) && !authored[i].value)
      ? [[shorthand, saved]]
      : [];
  });

  heldBoxes.set(trigger, {
    properties,
    authored,
    written: properties.map((property, i) =>
      writeInline(trigger, property, values[i], HELD_PRIORITY)),
    shorthands,
  });
};

// Puts trigger's own inline values back, each only while it still holds the value written: one set
// since (gsap.set, say) stays, and a shorthand goes back only where all its longhands did. Returns
// what was held, if anything.
const releaseTriggerBox = (trigger: HTMLElement): HeldBox | undefined => {
  const held = heldBoxes.get(trigger);

  if (!held) return undefined;

  const restored = held.properties.map((property, i) =>
    restoreIfWritten(trigger, property, held.authored[i], held.written[i], HELD_PRIORITY));

  held.shorthands.forEach(([shorthand, saved]) => {
    if (held.properties.every((property, i) => restored[i] || !isLonghandOf(property, shorthand))) {
      restoreInline(trigger, shorthand, saved);
    }
  });
  heldBoxes.delete(trigger);

  return held;
};

// Makes each pin's outer take trigger's place as the flex or grid item, float or inline-level box
// trigger was, or the block it was in block flow, and returns the height to reserve for each
// (undefined for a pin with nothing rendered, whose outer measures as it stands). Expects outer's
// and inner's heights cleared; if a read throws, outer is the caller's to restore.
//
// Sized by its content, outer would shrink a flex item, float or inline-block to trigger's text,
// reserve only a stretched item's content and break an inline-level trigger's line. So trigger's
// margin box is read as the item, with outer and inner set to display: contents (moving trigger
// out instead would reload an iframe inside it and drop focus without moveBefore()), and held on
// outer in px, as GSAP's pin-spacer holds it; a grid item's outer takes its width from its cell.
// trigger's own box is held on it too (TRIGGER_BOX).
//
// A block-flow pin is read in its own place the same way, for its height alone, and holds it only
// where it would resolve against inner (heightsFollowingInner): a pin sized by its content or the
// viewport keeps following them between refreshes. Its outer reserves its block height, and the
// bottom margin escaping trigger goes on outer (fitEscapingMargins).
//
// Nested pins are read and fitted first, innermost depth first, with their enclosing pins'
// wrappers out of the layout too. An enclosing pin is then read around them, with their margins
// already in place.
//
// At each depth all reads come before the writes, so a refresh costs a fixed number of style and
// layout passes per nesting depth.
export const fitPinBoxes = (pins: readonly WrappedPin[]): FittedPins => {
  // Released first, so trigger's box is read as its own rules make it.
  const held = pins.map(({ trigger }) => releaseTriggerBox(trigger));
  const enclosing = pins.map(({ trigger }) =>
    pins.filter((other) => other.trigger !== trigger && other.trigger.contains(trigger)));
  const reserved: FittedPins['reserved'] = pins.map(() => undefined);
  const offsets: FittedPins['offsets'] = pins.map(() => undefined);

  try {
    for (let depth = Math.max(0, ...enclosing.map(({ length }) => length)); depth >= 0; depth--) {
      const indexes = pins.flatMap((_, i) => (enclosing[i].length === depth ? [i] : []));
      const around = new Set(indexes.flatMap((i) => enclosing[i]));
      const fitted = fitReleasedPins(indexes.map((i) => pins[i]), [...around]);

      indexes.forEach((index, j) => {
        reserved[index] = fitted.reserved[j];
        offsets[index] = fitted.offsets[j];
      });
    }

    return { reserved, offsets };
  } catch (error) {
    // Held again as before, to match the outer the caller puts back.
    pins.forEach(({ trigger }, i) => {
      const box = held[i];

      releaseTriggerBox(trigger);

      if (box) holdTriggerBox(trigger, box.properties, box.written);
    });

    throw error;
  }
};

// A rendered pin with its index among the pins fitted and its layout where outer stands.
type MeasuredPin = WrappedPin & { index: number; layout: ItemLayout | null };

interface MeasuredBox {
  // An item's margin box, its width undefined where a grid cell gives outer one.
  item?: { width: number | undefined; height: number };
  box: string[];
  // A block-flow outer's own bottom margin, from a page rule (see takeCarriedMargins).
  ownMargin?: string;
}

// around: the pins enclosing these, taken out of the layout with them while they're read.
const fitReleasedPins = (
  pins: readonly WrappedPin[],
  around: readonly WrappedPin[],
): FittedPins => {
  // Taken off before anything is read, so a rule in trigger's place shows on outer.
  pins.forEach(({ outer }) => {
    outer.style.width = '';
    PIN_ITEM_PROPERTIES.forEach((property) => outer.style.removeProperty(property));
  });

  // Live, so the reads below see the layout as it stands by then.
  const styles = pins.map(({ trigger }) => getComputedStyle(trigger));
  const layouts = pins.map(({ outer }, i) => itemLayout(outer, styles[i]));
  // A trigger with no box under a hidden ancestor (a hidden tab's), or off the document, has none
  // to hold yet, so outer goes by the properties alone until a refresh() can measure one.
  const rendered = pins.map(({ trigger }) => trigger.getClientRects().length > 0);
  const owned = styles.map((style) => PIN_ITEM_GROUPS.map((group) =>
    group.map(([property]) => style.getPropertyValue(property))));
  // An inline value on trigger is its own even at the initial one (style="order: 0") or where it
  // reads '' (flex: var(--f) declares its longhands without values).
  const inline = pins.map(({ trigger }) => new Set(trigger.style));
  const placed = pins.map(({ outer }, i) => PIN_ITEM_GROUPS.flatMap((group, g) =>
    (group.every(([property, initial], k) =>
      owned[i][g][k] === initial && !inline[i].has(property))
      ? group.map(([property]) => outerStyle(outer).getPropertyValue(property))
      : owned[i][g])));
  // In block flow only a block-level trigger's clear moves outer (an inline one's, or one with no
  // box, applies to nothing); the rest go back to unset.
  const copied = styles.map((style, i) => PIN_ITEM_PROPERTIES.map((property, j) =>
    (layouts[i] || (property === 'clear' && isBlockLevel(style)) ? placed[i][j] : '')));
  const measured = pins.flatMap((pin, index) =>
    (rendered[index] ? [{ ...pin, index, layout: layouts[index] }] : []));
  const aroundDisplays = around.map(({ outer, inner }) =>
    [outer.style.display, captureInline(inner, 'display')] as const);
  const restoreAround = () => around.forEach(({ outer, inner }, i) => {
    const [display, innerDisplay] = aroundDisplays[i];

    outer.style.display = display;
    restoreInline(inner, 'display', innerDisplay);
  });

  pins.forEach(({ outer }, i) => {
    PIN_ITEM_PROPERTIES.forEach((property, j) => outer.style.setProperty(property, copied[i][j]));

    if (rendered[i]) outer.style.display = 'contents';
    else setOuterLayout(outer, layouts[i]);
  });
  [...measured, ...around].forEach(({ outer, inner }) => {
    outer.style.display = 'contents';
    setRangeDisplay(inner, 'contents');
  });

  // A trigger read as the item takes what a rule in its place gave outer, so it lays out as it
  // would there. Returns a function that puts trigger's inline values back.
  const lend = () => {
    const restores = measured.filter(({ layout }) => layout).flatMap(({ trigger, index }) => {
      const own = owned[index].flat();

      return PIN_ITEM_PROPERTIES.flatMap((property, j) => {
        const value = placed[index][j];

        if (value === own[j]) return [];

        const inline = captureInline(trigger, property);

        trigger.style.setProperty(property, value, 'important');

        return [() => restoreInline(trigger, property, inline)];
      });
    });

    return () => restores.forEach((restore) => restore());
  };

  try {
    return fitInsideAround(measured, styles, pins, lend);
  } finally {
    restoreAround();
  }
};

// The enclosing pins stay out of the layout through the reads, the probes and the margin read, so
// these pins are laid out at the width their enclosing triggers give them, not the one last
// refresh held on those outers.
const fitInsideAround = (
  measured: readonly MeasuredPin[],
  styles: readonly CSSStyleDeclaration[],
  pins: readonly WrappedPin[],
  lend: () => () => void,
): FittedPins => {
  let boxes: MeasuredBox[];
  // A display: contents trigger has no box, but no offset either.
  const offsets: FittedPins['offsets'] = pins.map((_, i) =>
    (styles[i].display === 'contents' ? null : undefined));
  // Taken off for the reads below, so outer's own margin reads as the page's rules give it, in the
  // layout those reads flush anyway.
  const restoreCarried = takeCarriedMargins(measured.map(({ outer }) => outer));
  // The lent values go back once trigger is read, before anything is measured inside outer.
  let restoreLent = () => {};

  try {
    restoreLent = lend();
    boxes = measured.map(({ outer, trigger, index, layout }) => {
      const style = styles[index];

      if (!layout) {
        const ownMargin = outerStyle(outer).marginBottom;

        return { box: readHeldBox(style, BLOCK_BOX), ownMargin };
      }

      return {
        item: {
          width: layout === 'grid'
            ? undefined
            : measureUsedWidth(trigger)
              + parseFloat(style.marginLeft)
              + parseFloat(style.marginRight),
          height: marginBoxHeight(trigger, style),
        },
        box: readHeldBox(style, TRIGGER_BOX),
      };
    });
    readPinOffsets(measured).forEach((offset, j) => {
      offsets[measured[j].index] = offset;
    });
  } finally {
    restoreLent();
    restoreCarried();
    measured.forEach(({ outer, inner, layout }) => {
      setOuterLayout(outer, layout);
      setRangeDisplay(inner, 'block');
    });
  }

  return { reserved: fitBlocksAndItems(measured, boxes, styles, pins), offsets };
};

// Each trigger's relative offset: how far it moves from its own inline position to static, read
// with outer and inner out of the layout, as GSAP's refresh reads a pin out of its spacer, so a
// percentage resolves as unwrapped and the containing block's writing mode picks the side. The
// current inline position goes back after. Only a relative trigger is measured, so a page with none
// costs a style pass, but no layout.
const readPinOffsets = (measured: readonly MeasuredPin[]): (PinOffsets | null)[] => {
  const current = measured.map(({ trigger }) => captureInlinePosition(trigger));
  const restore = () => measured.forEach(({ trigger }, i) => {
    restoreInlinePosition(trigger, current[i]);
  });

  try {
    measured.forEach(({ trigger, savedPosition }) => restoreInlinePosition(trigger, savedPosition));

    const relative = measured.map(({ trigger }) => getComputedStyle(trigger).position === 'relative');

    if (!relative.includes(true)) return measured.map(() => null);

    // Back as they were, so one positioned otherwise (absolute, say) doesn't leave the flow.
    measured.forEach(({ trigger }, i) => {
      if (!relative[i]) restoreInlinePosition(trigger, current[i]);
    });

    const before = measured.map(({ trigger }, i) =>
      (relative[i] ? trigger.getBoundingClientRect() : null));

    measured.forEach(({ trigger }, i) => {
      if (relative[i]) trigger.style.position = 'static';
    });

    return measured.map(({ trigger }, i) => {
      const from = before[i];

      if (!from || getComputedStyle(trigger).position === 'relative') return null;

      const to = trigger.getBoundingClientRect();

      return { top: from.top - to.top, left: from.left - to.left };
    });
  } finally {
    restore();
  }
};

const fitBlocksAndItems = (
  measured: readonly MeasuredPin[],
  boxes: readonly MeasuredBox[],
  styles: readonly CSSStyleDeclaration[],
  pins: readonly WrappedPin[],
): (number | undefined)[] => {
  const inPx = boxes.map(({ box }) => box.every((value) => value.endsWith('px')));
  const reserved: (number | undefined)[] = pins.map(() => undefined);
  // The block-flow pins, those with no item box. A display: contents trigger lays its content out
  // in outer's block, so its outer goes with them too, read as it stands.
  const measuredIndexes = new Set(measured.map(({ index }) => index));
  const blocks = [
    ...measured.flatMap((pin, i) =>
      (boxes[i].item ? [] : [{ ...pin, ownMargin: boxes[i].ownMargin ?? '' }])),
    ...pins.flatMap((pin, index) => (!measuredIndexes.has(index)
      && pin.outer.getClientRects().length > 0
      ? [{ ...pin, index, ownMargin: '' }]
      : [])),
  ];
  const inBlockFlow = new Set(blocks.map(({ index }) => index));
  // Each block-flow outer goes to the height it reserves before anything inside it changes, and
  // stays there: nothing after it moves under the probes and the margin read (a page resized under
  // a read had WebKit move its scroll, or stopped a smooth scroll), and an enclosing pin is read
  // around this one as the refresh leaves it.
  const heights = blocks.map(({ outer }) => measureUsedHeight(outer));
  // outer's bottom edge less inner's, read before outer is held: the height written back from its
  // computed style is rounded, which moves the edge.
  const gaps = blocks.map(({ outer, inner }) => bottomGap(outer, inner));

  blocks.forEach(({ outer }, j) => {
    outer.style.height = `${heights[j]}px`;
  });

  const dependent = heightsFollowingInner(measured, boxes, inPx, styles);

  // A box that didn't come out in px is left to outer's own measurement, and trigger to its own
  // rules.
  measured.forEach(({ outer, trigger, index, layout }, i) => {
    const { item, box } = boxes[i];

    if (!item) {
      if (inPx[i] && dependent.has(i)) holdTriggerBox(trigger, BLOCK_BOX, box);

      return;
    }

    const { width, height } = item;

    if (!Number.isFinite(height) || (width !== undefined && !Number.isFinite(width))) return;

    if (layout === 'flex') outer.style.flex = '0 0 auto';

    if (width !== undefined) outer.style.width = `${width}px`;

    reserved[index] = height;

    if (inPx[i]) holdTriggerBox(trigger, TRIGGER_BOX, box);
  });

  // A trigger held at a height that followed inner's was read at its auto one above: its outer is
  // measured again with it held, all cleared before any is read.
  const held = new Set([...dependent].map((i) => measured[i].index));
  const regrown = blocks.flatMap(({ index }, j) => (held.has(index) ? [j] : []));

  regrown.forEach((j) => {
    blocks[j].outer.style.height = '';
  });
  regrown.forEach((j) => {
    heights[j] = measureUsedHeight(blocks[j].outer);
    gaps[j] = bottomGap(blocks[j].outer, blocks[j].inner);
  });
  regrown.forEach((j) => {
    blocks[j].outer.style.height = `${heights[j]}px`;
  });
  // A pin that's an item or has nothing rendered holds none of trigger's margins outside outer: one
  // a block-flow refresh carried goes.
  pins.forEach(({ outer }, i) => {
    if (!inBlockFlow.has(i) && outer.style.marginBottom) {
      outer.style.removeProperty('margin-bottom');
    }
  });
  fitEscapingMargins(blocks, gaps);
  blocks.forEach(({ index }, j) => {
    reserved[index] = heights[j];
  });

  return reserved;
};

// Each outer's computed style, kept for its lifetime: in Firefox a fresh getComputedStyle() of a
// display: contents element on every refresh made each refresh slower than the last.
const outerStyles = new WeakMap<HTMLElement, CSSStyleDeclaration>();

const outerStyle = (outer: HTMLElement): CSSStyleDeclaration => {
  let style = outerStyles.get(outer);

  if (!style) {
    style = getComputedStyle(outer);
    outerStyles.set(outer, style);
  }

  return style;
};

// Takes the bottom margin carried onto each outer off, returning the way back: with it off, outer's
// computed margin is the one the page's rules give it, and a rule matching outer in trigger's place
// (.stack > *, say) gives it trigger's margin. Only while outer is display: contents, where the
// margin lays nothing out. A percentage or calc() reads as written.
const takeCarriedMargins = (outers: readonly HTMLElement[]): (() => void) => {
  const carried = outers.map((outer) => captureInline(outer, 'margin-bottom'));

  outers.forEach((outer) => outer.style.removeProperty('margin-bottom'));

  return () => outers.forEach((outer, j) => restoreInline(outer, 'margin-bottom', carried[j]));
};

// The escaping margin collapsed with outer's own: the larger positive one plus the more negative
// one. One the page writes in px is collapsed here; a percentage or calc() is left to the browser,
// which resolves it against outer's containing block.
const carriedMargin = (escaping: number, own: string): string => {
  if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?px$|^0$/.test(own)) {
    const px = parseFloat(own);

    return `${Math.max(escaping, px, 0) + Math.min(escaping, px, 0)}px`;
  }

  if (own === 'auto' || own === '') return `${escaping}px`;

  return `calc(max(${escaping}px, ${own}, 0px) + min(${escaping}px, ${own}, 0px))`;
};

// The bottom border measureUsedHeight counts.
const bottomBorder = (el: HTMLElement) => {
  const style = getComputedStyle(el);

  return measureBorderWidth(style.borderBottomStyle, style.borderBottomWidth);
};

// Whether outer keeps its content's bottom margin inside its natural height (or cuts it off), as a
// page rule matching it in trigger's place can make it, so none escapes. Most such rules move
// outer's bottom edge away from inner's (gap): a bottom padding or border, a height, min-height,
// max-height, size containment, or a formatting context such as a float, an absolute position,
// an overflow or an align-content where the engine makes it one (iOS 16 doesn't). The gap misses
// the rest: a display other than the block written (only a page rule's !important sets one), a
// writing mode other than its parent's, and columns.
const holdsBottomMargin = (style: CSSStyleDeclaration, gap: number, parent: Element | null) =>
  Math.abs(gap) > 0.01
  || !['block', 'list-item'].includes(style.display)
  || (parent !== null && style.writingMode !== getComputedStyle(parent).writingMode)
  || ![undefined, '', 'auto'].includes(style.columnCount)
  || ![undefined, '', 'auto'].includes(style.columnWidth);
const bottomGap = (outer: HTMLElement, inner: HTMLElement) =>
  outer.getBoundingClientRect().bottom - inner.getBoundingClientRect().bottom;
// A transparent border, which keeps the margins of a box's content inside it but no float.
const HOLD_MARGINS = '1px solid transparent';

// Carries the bottom margin escaping each block-flow pin's trigger (trigger's own, collapsed with
// its content's) onto outer, collapsed with outer's own. outer holds a height, which stops that
// margin collapsing through its bottom while the top one still does. The margin is how much taller
// inner gets with HOLD_MARGINS at its bottom, which leaves out a float overflowing trigger, as
// unwrapped. outer keeps the last refresh's margin until the new one is written, so the page keeps
// its height.
const fitEscapingMargins = (
  pins: readonly (WrappedPin & { ownMargin: string })[],
  gaps: readonly number[],
) => {
  const plain = pins.map(({ inner }) => measureUsedHeight(inner));
  // Bottom edges, not heights: a page rule's top padding or border on outer keeps trigger's top
  // margin inside it too. An inner with no height has every margin inside it collapsing through:
  // they leave through outer's top, so none is left for its bottom.
  const holding = pins.map(({ outer }, j) => plain[j] < 0.01
    || holdsBottomMargin(getComputedStyle(outer), gaps[j], outer.parentElement));

  // !important, so a page rule's !important border doesn't win over it.
  pins.forEach(({ inner }) => {
    inner.style.setProperty('border-bottom', HOLD_MARGINS, 'important');
  });

  let margins: number[];

  try {
    // Less the border as measureUsedHeight counts it, which can snap below 1px under a zoom.
    margins = pins.map(({ inner }, j) => (holding[j]
      ? 0
      : measureUsedHeight(inner) - bottomBorder(inner) - plain[j]));
  } finally {
    pins.forEach(({ inner }) => {
      inner.style.removeProperty('border-bottom');
    });
  }

  // !important, as trigger's held box is, so a page rule's !important doesn't win over it.
  pins.forEach(({ outer, ownMargin }, j) => {
    outer.style.setProperty('margin-bottom', carriedMargin(margins[j], ownMargin), HELD_PRIORITY);
  });
};

// The block-flow pins in measured (by index) whose height resolves against inner's and so needs
// holding. A percentage height or min-height follows inner up to PROBE_HEIGHT. A percentage
// max-height can only clamp an inner shorter than trigger, and a pin range is at least trigger's
// height (#planPinLayers), so it's tried with inner at trigger's height. Other heights (auto, px,
// vh) keep following their content and the viewport.
const heightsFollowingInner = (
  measured: readonly (WrappedPin & { index: number })[],
  boxes: readonly MeasuredBox[],
  inPx: readonly boolean[],
  styles: readonly CSSStyleDeclaration[],
): Set<number> => {
  const blocks = measured.flatMap((pin, i) => (!boxes[i].item && inPx[i] ? [{ ...pin, i }] : []));
  const dependent = new Set(probeInner(blocks, () => PROBE_HEIGHT, boxes));
  const capped = blocks.filter(({ index, i }) =>
    !dependent.has(i) && styles[index].maxHeight.includes('%'));

  probeInner(capped, ({ i }) => boxes[i].box[0], boxes).forEach((i) => dependent.add(i));

  return dependent;
};

// The blocks whose trigger changes height with inner at height(block), their outer held at its
// height meanwhile (fitBlocksAndItems).
const probeInner = <T extends WrappedPin & { i: number }>(
  blocks: readonly T[],
  height: (block: T) => string,
  boxes: readonly MeasuredBox[],
): number[] => {
  const saved = blocks.map(({ inner }) => inner.style.height);

  blocks.forEach((block) => {
    setRangeHeight(block.inner, height(block));
  });

  try {
    return blocks.flatMap(({ trigger, i }) =>
      (getComputedStyle(trigger).height !== boxes[i].box[0] ? [i] : []));
  } finally {
    blocks.forEach(({ inner }, j) => {
      setRangeHeight(inner, saved[j]);
    });
  }
};

export const unwrapPin = (
  outer: HTMLDivElement,
  trigger: HTMLElement,
  saved: InlinePosition,
) => {
  const parent = outer.parentNode;

  restoreInlinePosition(trigger, saved);
  releaseTriggerBox(trigger);

  if (parent) moveInto(parent, trigger, outer);

  if (outer.firstElementChild instanceof HTMLElement) pinRanges.delete(outer.firstElementChild);

  outer.remove();
};

type LiftProperty = 'position' | 'z-index';

const LIFT_VALUES: Record<LiftProperty, string> = { 'position': 'relative', 'z-index': '1' };

interface LiftedProperty {
  property: LiftProperty;
  authored: InlineValue;
  written: string;
  priority: string;
}

// State for an already-lifted element, reference-counted because several cover layers can lift
// the same one. `applied` is the properties actually written, which can be none: an element the
// author has already spoken for on both is tracked all the same, so the count stays right.
interface LiftState {
  count: number;
  applied: LiftedProperty[];
}

const liftStates = new WeakMap<HTMLElement, LiftState>();

// Raised by a cover's lift (a pin's outer after the cover, say).
export const isLifted = (el: HTMLElement): boolean => liftStates.has(el);

// Raises the covering side above the sticky wrapper (position:sticky creates a stacking context).
// Only sets a property whose computed value is static/auto, so other values are respected. Both go
// in through CSSOM rather than a stylesheet of the module's own, which is what keeps a strict
// Content Security Policy from needing a style-src exception for them.
// Returns a restore function, which puts back the element's own inline values, a static or auto the
// lift wrote over included, each only while it still holds the lift's value: one restyled since
// (gsap.set, say) stays.
export const liftAboveStickyWrapper = (cover: HTMLElement): (() => void) => {
  const lifted: HTMLElement[] = [];

  for (let node: Element | null = cover; node; node = node.nextElementSibling) {
    if (!(node instanceof HTMLElement)) continue;

    const element = node;
    const existing = liftStates.get(element);

    if (existing) {
      existing.count += 1;
    } else {
      const computed = getComputedStyle(element);
      const properties: LiftProperty[] = [];

      if (computed.position === 'static') properties.push('position');

      if (computed.zIndex === 'auto') properties.push('z-index');

      // At the priority of the inline value it replaces, so an !important one (a pin's outer
      // static, say) doesn't drop to a value a page rule's !important wins over.
      const applied = properties.map((property) => {
        const authored = captureInline(element, property);

        return {
          property,
          authored,
          written: writeInline(element, property, LIFT_VALUES[property], authored.priority),
          priority: authored.priority,
        };
      });

      liftStates.set(element, { count: 1, applied });
    }

    lifted.push(element);
  }

  return () => {
    lifted.forEach((el) => {
      const state = liftStates.get(el);

      if (!state) return;

      state.count -= 1;

      if (state.count > 0) return;

      state.applied.forEach(({ property, authored, written, priority }) => {
        restoreIfWritten(el, property, authored, written, priority);
      });
      liftStates.delete(el);
    });
    lifted.length = 0;
  };
};
