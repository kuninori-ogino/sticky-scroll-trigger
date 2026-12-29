// @vitest-environment jsdom
import gsap from 'gsap';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureInline,
  captureInlinePosition,
  compareDocumentOrder,
  describeElement,
  documentTop,
  fitPinBoxes,
  insertSpacers,
  isMovingDom,
  isLifted,
  isHidden,
  isShown,
  liftAboveStickyWrapper,
  measureDocumentHeightWithoutPinRanges,
  measureDocumentMaxScroll,
  measureUsedHeight,
  measureViewportHeight,
  moveInto,
  resolveElement,
  resolveEndTrigger,
  resolveRoot,
  restoreIfWritten,
  restoreInlinePosition,
  sceneSentinel,
  setRangeHeight,
  stripStickyPositions,
  unwrapCover,
  unwrapPin,
  wrapCover,
  wrapPin,
  wrapScene,
  writeInline,
} from './dom';

// jsdom has no layout engine, so offsetTop/offsetParent/clientTop/offsetHeight are always 0/null,
// meaning `documentTop`'s and measureViewportHeight's "actually measure a 100vh div" path can't
// be verified here (running it would just pass through without catching any real measurement bug).
// That needs real layout, so it's e2e's job. See e2e/StickyScrollTrigger.spec.ts's "documentTop"
// and "measureViewportHeight" tests.
// Everything else here is just DOM structure and inline style manipulation, which jsdom can verify
// fully (measureViewportHeight's fallback path, specifically, is naturally exercised here too since
// offsetHeight is always 0 in jsdom).

const ids = (parent: Element) => Array.from(parent.children).map((el) => el.id);

describe('resolveRoot', () => {
  it('looks up the shared container from a selector string', () => {
    document.body.innerHTML = '<div class="Main__inner"></div>';
    expect(resolveRoot('.Main__inner')).toBe(document.querySelector('.Main__inner'));
  });

  it('returns an HTMLElement as-is', () => {
    const el = document.createElement('div');

    expect(resolveRoot(el)).toBe(el);
  });

  it('throws for a selector that matches nothing', () => {
    document.body.innerHTML = '';
    expect(() => resolveRoot('.Missing')).toThrow(/root "\.Missing" not found/);
  });

  // TypeScript's types never let this branch be reached when an HTMLElement is passed,
  // but for the README's "using it from JavaScript" audience, this confirms that
  // even without type checking, passing null etc. doesn't produce an unreadable message
  // like "[object HTMLDivElement]".
  it('produces a readable stringified message even for a non-element value', () => {
    document.body.innerHTML = '';
    expect(() => resolveRoot(null as unknown as HTMLElement)).toThrow(
      'StickyScrollTrigger: root null not found',
    );
  });

  it('takes the first of a list, and throws for a ref object', () => {
    document.body.innerHTML = '<div id="first"></div><div></div>';
    expect(resolveRoot(document.querySelectorAll('div') as unknown as HTMLElement).id).toBe('first');
    expect(() => resolveRoot({ current: document.body } as unknown as HTMLElement)).toThrow(
      'StickyScrollTrigger: root [object Object] is not a DOM element or a selector string',
    );
  });
});

describe('resolveElement', () => {
  it('looks up an element from a selector string', () => {
    document.body.innerHTML = '<div class="target"></div>';
    expect(resolveElement('.target', 'createStickyTrigger')).toBe(document.querySelector('.target'));
  });

  // document.querySelector returns the first match in document order, same as
  // gsap.utils.toArray(selector)[0] (what GSAP ScrollTrigger itself uses to resolve selectors).
  it('resolves to the first match in document order when a selector matches multiple elements', () => {
    document.body.innerHTML = '<div class="target" id="first"></div><div class="target" id="second"></div>';
    expect(resolveElement('.target', 'createStickyTrigger')).toBe(document.querySelector('#first'));
  });

  it('returns an HTMLElement as-is', () => {
    const el = document.createElement('div');

    expect(resolveElement(el, 'createStickyTrigger')).toBe(el);
  });

  it('throws naming the context and selector when nothing matches', () => {
    document.body.innerHTML = '';
    expect(() => resolveElement('.Missing', 'createStickyTrigger')).toThrow(
      /createStickyTrigger: element "\.Missing" not found/,
    );
  });

  // The types reject all of these; plain JavaScript passes them.
  it('takes the first entry of a list, as GSAP does', () => {
    document.body.innerHTML = '<div id="first"></div><div id="second"></div>';

    const all = document.querySelectorAll('div');

    for (const list of [all, Array.from(all), { 0: all[0], length: 1 }, ['#first', '#second']]) {
      const el = resolveElement(list as unknown as Element, 'createStickyTrigger');

      expect(el.id).toBe('first');
      expect(gsap.utils.toArray(list as never)[0]).toBe(el);
    }
  });

  it('returns a <form> or a <select> itself, though both have a length', () => {
    document.body.innerHTML = '<form><input></form><select><option></option></select>';

    for (const el of document.querySelectorAll('form, select')) {
      expect(resolveElement(el, 'createStickyTrigger')).toBe(el);
    }
  });

  it('throws for an empty list, and for a ref object in place of the element it holds', () => {
    const resolve = (value: unknown) => () =>
      resolveElement(value as Element, 'createStickyTrigger');

    expect(resolve([])).toThrow('createStickyTrigger: element undefined not found');
    expect(resolve({ current: document.body })).toThrow(
      'createStickyTrigger: element [object Object] is not a DOM element or a selector string (for a ref, pass the element it holds)',
    );
  });
});

describe('resolveEndTrigger', () => {
  it('defaults to trigger when endTriggerInput is omitted', () => {
    const trigger = document.createElement('div');

    expect(resolveEndTrigger(trigger, undefined, 'createStickyTrigger')).toBe(trigger);
  });

  it('resolves endTriggerInput when given', () => {
    document.body.innerHTML = '<div class="trigger"></div><div class="end"></div>';

    const trigger = document.querySelector<HTMLElement>('.trigger')!;

    expect(resolveEndTrigger(trigger, '.end', 'createStickyTrigger'))
      .toBe(document.querySelector('.end'));
  });
});

describe('describeElement', () => {
  it('produces a readable format including the tag name, id, and class', () => {
    const el = document.createElement('section');

    el.id = 'hero';
    el.className = 'Scene Scene--1';
    expect(describeElement(el)).toBe('<section#hero.Scene.Scene--1>');
  });

  it('falls back to just the tag name when there is no id or class', () => {
    expect(describeElement(document.createElement('div'))).toBe('<div>');
  });
});

describe('isShown', () => {
  it('is true for an element on the page, display: contents included', () => {
    document.body.innerHTML = '<div class="outer"><div class="inner" style="display: contents"></div></div>';
    expect(isShown(document.querySelector('.outer')!)).toBe(true);
    expect(isShown(document.querySelector('.inner')!)).toBe(true);
  });

  it('is false once the element is taken off the page', () => {
    document.body.innerHTML = '<div class="outer"></div>';

    const el = document.querySelector('.outer')!;

    el.remove();
    expect(isShown(el)).toBe(false);
  });

  it('is false under a display: none of its own or an ancestor\'s', () => {
    document.body.innerHTML = '<div class="outer"><div class="inner"></div></div>';

    const outer = document.querySelector<HTMLElement>('.outer')!;
    const inner = document.querySelector<HTMLElement>('.inner')!;

    inner.style.display = 'none';
    expect(isShown(inner)).toBe(false);
    inner.style.display = '';
    outer.style.display = 'none';
    expect(isShown(inner)).toBe(false);
  });
});

describe('isHidden', () => {
  it('leaves out what is around a given element', () => {
    document.body.innerHTML = '<div class="tab"><div class="outer"><div class="inner"></div></div></div>';

    const [tab, outer, inner] = ['.tab', '.outer', '.inner']
      .map((selector) => document.querySelector<HTMLElement>(selector)!);

    tab.style.display = 'none';
    expect(isHidden(inner)).toBe(true);
    expect(isHidden(inner, outer)).toBe(false);
    outer.style.display = 'none';
    expect(isHidden(inner, outer)).toBe(true);
  });
});

// See createStructureElement.
const transitionOff = (el: HTMLElement) => [
  el.style.getPropertyValue('transition'),
  el.style.getPropertyPriority('transition'),
];
const declared = (el: HTMLElement, property: string) =>
  `${el.style.getPropertyValue(property)} ${el.style.getPropertyPriority(property)}`.trim();

describe('wrapScene', () => {
  it('wraps inner in container{wrapper[inner], padding} and inserts it at the original position', () => {
    document.body.innerHTML
      = '<div id="host"><i id="before"></i><div id="inner"></div><i id="after"></i></div>';

    const host = document.getElementById('host')!;
    const inner = document.getElementById('inner')!;
    const { container, wrapper, padding } = wrapScene(inner, false);

    // container takes inner's original slot
    expect(Array.from(host.children)).toEqual([
      document.getElementById('before'),
      container,
      document.getElementById('after'),
    ]);
    // padding must always sit after wrapper (i.e. after the content). If this order breaks,
    // padding gets mixed into documentTop's measurement, double-counting precedingGaps.
    expect(Array.from(container.children)).toEqual([wrapper, padding]);
    expect(wrapper.firstElementChild).toBe(inner);
  });

  it('puts nothing after inner inside the wrapper without a sentinel', () => {
    document.body.innerHTML = '<div><div id="inner"></div></div>';

    const inner = document.getElementById('inner')!;
    const { wrapper } = wrapScene(inner, false);

    expect(Array.from(wrapper.children)).toEqual([inner]);
    expect(sceneSentinel(inner)).toBeNull();
  });

  it('with a sentinel, follows inner with an empty div that lays out nothing yet', () => {
    document.body.innerHTML = '<div><div id="inner"></div></div>';

    const inner = document.getElementById('inner')!;
    const { wrapper } = wrapScene(inner, true);
    const sentinel = sceneSentinel(inner)!;

    expect(Array.from(wrapper.children)).toEqual([inner, sentinel]);
    expect(sentinel.style.display).toBe('none');
    expect(sentinel.childNodes).toHaveLength(0);
  });

  it('finds no sentinel in an element of the page after inner', () => {
    document.body.innerHTML = '<div><div id="inner"></div><div id="next"></div></div>';

    expect(sceneSentinel(document.getElementById('inner')!)).toBeNull();
  });

  it('excludes padding from assistive tech, hit testing and scroll anchoring', () => {
    document.body.innerHTML = '<div><div id="inner"></div></div>';

    const { padding } = wrapScene(document.getElementById('inner')!, false);

    expect(padding.getAttribute('aria-hidden')).toBe('true');
    expect(padding.style.pointerEvents).toBe('none');
    expect(padding.style.overflowAnchor).toBe('none');
  });

  it('turns transitions off on everything it adds', () => {
    document.body.innerHTML = '<div><div id="inner"></div></div>';

    const inner = document.getElementById('inner')!;
    const { container, wrapper, padding } = wrapScene(inner, true);

    [container, wrapper, padding, sceneSentinel(inner)!].forEach((el) => {
      expect(transitionOff(el)).toEqual(['none', 'important']);
    });
  });

  it('throws for an inner not attached to the document', () => {
    expect(() => wrapScene(document.createElement('div'), false)).toThrow(/not attached to the document/);
  });
});

// jsdom has no moveBefore(), so a stub on the prototype stands in for the browser's. The
// prototype's own one, should jsdom gain it, comes back after each test.
describe('moveInto', () => {
  type WithMoveBefore = { moveBefore?: (node: Node, child: Node | null) => void };

  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'moveBefore');

  const stubMoveBefore = (impl: (this: Node, node: Node, child: Node | null) => void) => {
    const calls: Node[] = [];

    (Element.prototype as WithMoveBefore).moveBefore = function (this: Node, node, child) {
      calls.push(node);
      impl.call(this, node, child);
    };

    return calls;
  };

  afterEach(() => {
    if (original) {
      Object.defineProperty(Element.prototype, 'moveBefore', original);
    } else {
      delete (Element.prototype as WithMoveBefore).moveBefore;
    }
  });

  const setup = () => {
    document.body.innerHTML = '<div id="from"><i id="node"></i></div><div id="to"><i id="ref"></i></div>';

    return {
      node: document.getElementById('node')!,
      to: document.getElementById('to')!,
      ref: document.getElementById('ref')!,
    };
  };

  it('moves with moveBefore() when both ends are in the document', () => {
    const { node, to, ref } = setup();
    const calls = stubMoveBefore(function (this: Node, moved, child) {
      this.insertBefore(moved, child);
    });

    moveInto(to, node, ref);

    expect(calls).toEqual([node]);
    expect(ids(to)).toEqual(['node', 'ref']);
  });

  it('inserts instead when either end is outside the document', () => {
    const { node, to } = setup();
    const calls = stubMoveBefore(() => {});
    const loose = document.createElement('i');
    const detached = document.createElement('div');

    loose.id = 'loose';
    moveInto(to, loose);
    moveInto(detached, node);

    expect(calls).toEqual([]);
    expect(ids(to)).toEqual(['ref', 'loose']);
    expect(ids(detached)).toEqual(['node']);
  });

  it('inserts instead when moveBefore() refuses the move', () => {
    const { node, to } = setup();

    stubMoveBefore(() => {
      throw new DOMException('refused', 'HierarchyRequestError');
    });
    moveInto(to, node);

    expect(ids(to)).toEqual(['ref', 'node']);
  });

  // The page code a browser runs inside a move, here a custom element's connectedCallback.
  it('counts as moving only while the move runs, a failed one included', () => {
    const seen: boolean[] = [];

    if (!customElements.get('x-move-probe')) {
      customElements.define('x-move-probe', class extends HTMLElement {
        connectedCallback() {
          seen.push(isMovingDom());
        }
      });
    }

    const { to } = setup();
    const probe = document.createElement('x-move-probe');

    document.body.appendChild(probe);
    moveInto(to, probe);

    expect(seen).toEqual([false, true]);
    expect(isMovingDom()).toBe(false);
    expect(() => moveInto(probe, to)).toThrow();
    expect(isMovingDom()).toBe(false);
  });
});

describe('wrapPin', () => {
  it('wraps trigger in outer{ inner{ clickable{ trigger } } } and inserts it at the original position', () => {
    document.body.innerHTML
      = '<div id="host"><i id="before"></i><div id="trigger"></div><i id="after"></i></div>';

    const host = document.getElementById('host')!;
    const trigger = document.getElementById('trigger')!;
    const { outer, inner } = wrapPin(trigger);

    expect(Array.from(host.children)).toEqual([
      document.getElementById('before'),
      outer,
      document.getElementById('after'),
    ]);
    expect(outer.firstElementChild).toBe(inner);
    expect(inner.children).toHaveLength(1);
    expect(inner.firstElementChild!.firstElementChild).toBe(trigger);
  });

  it('turns transitions off on the wrappers, not on trigger', () => {
    document.body.innerHTML = '<div><div id="trigger"></div></div>';

    const trigger = document.getElementById('trigger')!;
    const { outer, inner } = wrapPin(trigger);

    expect(transitionOff(outer)).toEqual(['none', 'important']);
    expect(transitionOff(inner)).toEqual(['none', 'important']);
    expect(transitionOff(trigger.parentElement!)).toEqual(['none', 'important']);
    expect(trigger.getAttribute('style')).toBeNull();
  });

  // The range runs past trigger over the content after it, which it covers wherever an ancestor
  // paints it above that content.
  it('leaves trigger\'s pointer-events to its own rules under a range that takes none', () => {
    document.body.innerHTML = '<style>.off { pointer-events: none }</style>'
      + '<div><div id="trigger"></div></div>';

    const trigger = document.getElementById('trigger')!;

    wrapPin(trigger);

    const clickable = trigger.parentElement!;

    expect(declared(clickable, 'display')).toBe('contents important');
    expect(declared(clickable, 'pointer-events')).toBe('auto important');
    // A rule's relative font-size on every div compounds no further than on outer and inner.
    expect(declared(clickable, 'font-size')).toBe('inherit important');
    expect(getComputedStyle(trigger).pointerEvents).toBe('auto');

    trigger.classList.add('off');

    expect(getComputedStyle(trigger).pointerEvents).toBe('none');
  });

  it('throws for a trigger not attached to the document', () => {
    expect(() => wrapPin(document.createElement('div'))).toThrow(/not attached to the document/);
  });

  it('writes overflow and columns on outer and inner, clip-path and mask on outer, pointer-events on inner, and nothing else of a rule\'s', () => {
    document.body.innerHTML = '<div><div id="trigger"></div></div>';

    const { outer, inner } = wrapPin(document.getElementById('trigger')!);
    const written = (el: HTMLElement) => ['overflow', 'columns', 'clip-path', 'mask', 'pointer-events', 'padding']
      .map((property) => declared(el, property));

    expect(written(outer))
      .toEqual(['visible important', 'auto important', 'none important', 'none important', '', '']);
    expect(written(inner))
      .toEqual(['visible important', 'auto important', '', '', 'none important', '']);
  });

  it('unwrapPin restores the original position', () => {
    document.body.innerHTML
      = '<div id="host"><i id="before"></i><div id="trigger"></div><i id="after"></i></div>';

    const host = document.getElementById('host')!;
    const trigger = document.getElementById('trigger')!;
    const { outer } = wrapPin(trigger);

    unwrapPin(outer, trigger, captureInlinePosition(trigger));

    expect(Array.from(host.children).map((el) => el.id)).toEqual(['before', 'trigger', 'after']);
    expect(outer.parentElement).toBeNull();
  });

  it('unwrapPin puts back the inline position/top it was given', () => {
    document.body.innerHTML = '<div id="host"><div id="trigger"></div></div>';

    const trigger = document.getElementById('trigger')!;
    const { outer } = wrapPin(trigger);

    trigger.style.position = 'sticky';
    trigger.style.top = '39px';
    unwrapPin(outer, trigger, {
      position: { value: 'relative', priority: '' },
      top: { value: '8px', priority: '' },
      bottom: { value: '', priority: '' },
      left: { value: '', priority: '' },
      right: { value: '', priority: '' },
    });

    expect(trigger.style.position).toBe('relative');
    expect(trigger.style.top).toBe('8px');
  });

  it('unwrapPin puts an !important inline top back as one', () => {
    document.body.innerHTML = '<div id="host"><div id="trigger" style="top: 8px !important"></div></div>';

    const trigger = document.getElementById('trigger')!;
    const saved = captureInlinePosition(trigger);
    const { outer } = wrapPin(trigger);

    trigger.style.position = 'sticky';
    trigger.style.top = '39px';
    unwrapPin(outer, trigger, saved);

    expect(trigger.style.cssText).toBe('top: 8px !important;');
  });
});

// jsdom lays nothing out, so every size here is 0 and no element has a box: each trigger gets one
// client rect to count as rendered. What's checked is which styles go where, and that a read taking
// outer and inner out of the layout always puts them back. The sizes themselves are e2e's (the
// "a pinned ... keeps its own box and its siblings in place" tests).
describe('fitPinBoxes', () => {
  const NO_POSITION = captureInlinePosition(document.createElement('div'));

  const rendered = (trigger: HTMLElement) => {
    trigger.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
  };

  // An element's inline declarations with their priorities, sorted.
  const declarations = (el: HTMLElement) => [...el.style].map((property) =>
    `${property}: ${el.style.getPropertyValue(property)} ${el.style.getPropertyPriority(property)}`).sort();

  const wrapIn = (parentStyle: string, triggerStyle = '') => {
    document.body.innerHTML
      = `<div id="host" style="${parentStyle}"><div id="trigger" style="${triggerStyle}"></div></div>`;

    const trigger = document.getElementById('trigger')!;

    rendered(trigger);

    return { trigger, savedPosition: captureInlinePosition(trigger), ...wrapPin(trigger) };
  };

  // Runs fn with a stylesheet rule on the page, removed after.
  const withRule = (css: string, fn: () => void) => {
    const rule = document.createElement('style');

    rule.textContent = css;
    document.head.append(rule);

    try {
      fn();
    } finally {
      rule.remove();
    }
  };

  it('gives outer trigger\'s place among a flex item\'s siblings', () => {
    const pin = wrapIn('display: flex', 'order: 2; flex: 1 0 30px; align-self: end; clear: both');

    fitPinBoxes([pin]);

    expect(pin.outer.style.order).toBe('2');
    expect(pin.outer.style.alignSelf).toBe('end');
    expect(pin.outer.style.clear).toBe('both');
  });

  it('gives outer a rule\'s value where trigger\'s own is the initial one', () => {
    const pin = wrapIn('display: flex', 'align-self: end');
    // trigger's order while its width is read.
    let read = '';

    Object.defineProperty(pin.trigger, 'offsetWidth', {
      get: () => {
        read = pin.trigger.style.getPropertyValue('order');

        return 0;
      },
    });

    withRule('#host > * { order: 3; align-self: start }', () => {
      fitPinBoxes([pin]);

      expect(read).toBe('3');
      expect(pin.outer.style.order).toBe('3');
      expect(pin.outer.style.alignSelf).toBe('end');
      expect(declarations(pin.trigger).some((declaration) => declaration.startsWith('order'))).toBe(false);
    });
  });

  // jsdom doesn't expand grid-column, so its longhands stand for it.
  it('takes a shorthand\'s longhands from trigger together, initial ones included', () => {
    const pin = wrapIn('display: grid', 'grid-column-start: 2; grid-column-end: auto');

    withRule('#host > * { grid-column-end: span 2; grid-row-start: 2 }', () => {
      fitPinBoxes([pin]);

      expect(pin.outer.style.gridColumnStart).toBe('2');
      expect(pin.outer.style.gridColumnEnd).toBe('auto');
      expect(pin.outer.style.gridRowStart).toBe('2');
    });
  });

  it('keeps trigger\'s inline initial values over a rule in its place, one written through var() too', () => {
    const pin = wrapIn('display: flex', 'order: 0; --f: 0 1 auto; flex: var(--f)');

    withRule('#host > * { order: 3; flex: 1 }', () => {
      fitPinBoxes([pin]);

      expect(pin.outer.style.order).toBe('0');
      expect(declarations(pin.trigger).filter((declaration) => declaration.startsWith('order')))
        .toEqual(['order: 0 ']);
      expect(pin.outer.style.flexGrow).toBe('0');
      expect(pin.trigger.style.getPropertyValue('flex')).toBe('var(--f)');
    });
  });

  it('copies only clear in block flow, and unsets what an item copied before', () => {
    const pin = wrapIn('display: flex', 'order: 2; clear: both');

    fitPinBoxes([pin]);
    document.getElementById('host')!.style.display = 'block';

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.order).toBe('');
    expect(pin.outer.style.clear).toBe('both');
    expect(pin.outer.style.width).toBe('');
  });

  it('copies a flex item\'s place but holds no box for a trigger that has none', () => {
    const pin = wrapIn('display: flex', 'flex: 1 0 30px');

    pin.trigger.getClientRects = () => [] as unknown as DOMRectList;

    expect(fitPinBoxes([pin]).reserved).toEqual([undefined]);
    expect(pin.outer.style.flexGrow).toBe('1');
    expect(pin.outer.style.flexBasis).toBe('30px');
    expect(pin.outer.style.width).toBe('');
    expect(pin.outer.style.display).toBe('flow-root');
  });

  it('holds a flex item\'s box on outer in px, and leaves inner alone', () => {
    const pin = wrapIn('display: flex', 'flex: 0 0 200px');
    const inner = declarations(pin.inner);

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.display).toBe('flow-root');
    expect(pin.outer.style.flex).toBe('0 0 auto');
    expect(pin.outer.style.width).toBe('0px');
    expect(declarations(pin.inner)).toEqual(inner);
  });

  it('floats outer with trigger and sizes it in px', () => {
    const pin = wrapIn('', 'float: left');

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.float).toBe('left');
    expect(pin.outer.style.width).toBe('0px');
  });

  it('leaves a grid item\'s width to its cell', () => {
    const pin = wrapIn('display: grid', 'grid-column-start: 2');

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.width).toBe('');
    expect(pin.outer.style.gridColumnStart).toBe('2');
  });

  it('treats trigger as an item of the container past a display: contents parent', () => {
    document.body.innerHTML
      = '<div style="display: flex"><div style="display: contents"><div id="trigger"></div></div></div>';

    const trigger = document.getElementById('trigger')!;

    rendered(trigger);

    const pin = { trigger, savedPosition: captureInlinePosition(trigger), ...wrapPin(trigger) };

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.flex).toBe('0 0 auto');
  });

  it('copies nothing from a trigger with no box of its own', () => {
    const pin = wrapIn('display: flex', 'display: none; flex: 0 0 200px; clear: both');

    pin.trigger.getClientRects = () => [] as unknown as DOMRectList;

    expect(fitPinBoxes([pin]).reserved).toEqual([undefined]);
    expect(pin.outer.style.flexBasis).toBe('');
    expect(pin.outer.style.clear).toBe('');
  });

  it('keeps outer in the line an inline-level trigger sat in, sized in px', () => {
    const pin = wrapIn('', 'display: inline-block; vertical-align: top');

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.display).toBe('inline-block');
    expect(pin.outer.style.verticalAlign).toBe('top');
    expect(pin.outer.style.width).toBe('0px');

    pin.trigger.style.display = 'block';
    fitPinBoxes([pin]);

    expect(pin.outer.style.display).toBe('block');
  });

  // jsdom resolves no percentages or stretching, so a stylesheet's px values stand in for the box
  // the container gives trigger: what's checked is that it lands inline, and leaves again.
  const BOX = 'width: 30px; height: 20px; padding: 1px 2px; margin: 3px 4px';

  const wrapWithBox = (triggerStyle: string) => {
    const pin = wrapIn('display: flex', triggerStyle);

    document.head.insertAdjacentHTML('beforeend', `<style id="box">#trigger { ${BOX} }</style>`);

    return pin;
  };

  const BLOCK_HELD = 'height: 20px !important; max-height: 20px !important; min-height: 20px !important;';

  // Puts trigger in block flow, with a height that follows inner's once inner has one, as a
  // percentage height does in a browser.
  const followInner = () => {
    document.getElementById('host')!.style.display = 'block';
    document.head.insertAdjacentHTML(
      'beforeend',
      '<style id="follows">div[style*=" height:"]:not([style*=" height: auto"]) > div > #trigger { height: 99px }</style>',
    );
  };

  afterEach(() => {
    document.getElementById('box')?.remove();
    document.getElementById('follows')?.remove();
  });

  // !important, so a stylesheet's !important doesn't beat it.
  it('holds trigger\'s own box on it in px, max-width at its width, max- and min-height at its height', () => {
    const pin = wrapWithBox('');

    fitPinBoxes([pin]);

    expect(declarations(pin.trigger)).toEqual([
      'height: 20px important',
      'margin-bottom: 3px important',
      'margin-left: 4px important',
      'margin-right: 4px important',
      'margin-top: 3px important',
      'max-height: 20px important',
      'max-width: 30px important',
      'min-height: 20px important',
      'padding-bottom: 1px important',
      'padding-left: 2px important',
      'padding-right: 2px important',
      'padding-top: 1px important',
      'width: 30px important',
    ]);
  });

  it('holds only a block-flow trigger\'s height, leaving its width, padding and margins to its rules', () => {
    const pin = wrapWithBox('');

    followInner();

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.trigger.style.cssText).toBe(BLOCK_HELD);
    expect(pin.outer.style.display).toBe('block');
    expect(pin.inner.style.display).toBe('block');
  });

  it('leaves a block-flow trigger\'s height to its rules where it doesn\'t follow inner\'s', () => {
    const pin = wrapWithBox('');

    document.getElementById('host')!.style.display = 'block';
    pin.inner.style.height = '7px';

    const { reserved: [reserved] } = fitPinBoxes([pin]);

    expect(pin.trigger.style.cssText).toBe('');
    expect(pin.inner.style.height).toBe('7px');
    expect(pin.outer.style.height).toBe(`${reserved}px`);
  });

  // A percentage max-height is tried with inner at trigger's own height; the second stylesheet
  // makes it clamp there.
  it('holds a block-flow trigger\'s percentage max-height only where it clamps', () => {
    const pin = wrapWithBox('max-height: 50%');

    document.getElementById('host')!.style.display = 'block';
    fitPinBoxes([pin]);

    expect(pin.trigger.style.cssText).toBe('max-height: 50%;');

    document.head.insertAdjacentHTML(
      'beforeend',
      '<style id="follows">div[style*="height: 20px"] > div > #trigger { height: 10px }</style>',
    );
    fitPinBoxes([pin]);

    expect(pin.trigger.style.cssText).toBe(
      'max-height: 20px !important; height: 20px !important; min-height: 20px !important;',
    );
  });

  it('holds no height on a block-flow trigger with no box, or one not in px', () => {
    const pin = wrapWithBox('');

    document.getElementById('host')!.style.display = 'block';
    pin.trigger.getClientRects = () => [] as unknown as DOMRectList;
    fitPinBoxes([pin]);

    expect(pin.trigger.style.cssText).toBe('');

    rendered(pin.trigger);
    document.getElementById('box')!.remove();
    fitPinBoxes([pin]);

    expect(pin.trigger.style.cssText).toBe('');
  });

  it('puts trigger\'s own inline values back before the next read, and on unwrap', () => {
    const pin = wrapWithBox('max-width: 50%');

    fitPinBoxes([pin]);
    followInner();
    fitPinBoxes([pin]);

    // The item's box gives way to the block's.
    expect(pin.trigger.style.cssText).toBe(`max-width: 50%; ${BLOCK_HELD}`);

    document.getElementById('host')!.style.display = 'flex';
    fitPinBoxes([pin]);
    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('max-width: 50%;');
  });

  it('puts a block-flow trigger\'s !important min-height back as one', () => {
    const pin = wrapWithBox('min-height: 100% !important');

    followInner();
    fitPinBoxes([pin]);

    expect(pin.trigger.style.minHeight).toBe('20px');

    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('min-height: 100% !important;');
  });

  it('puts an !important inline value back as one', () => {
    const pin = wrapWithBox('max-width: 50% !important');

    fitPinBoxes([pin]);

    expect(pin.trigger.style.maxWidth).toBe('30px');

    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('max-width: 50% !important;');
  });

  // Read twice: the second read takes the stylesheet's box if the first release lost the shorthand.
  it('puts a padding or margin written through var() back whole, before the next read and on unwrap', () => {
    const pin = wrapWithBox('--p: 5px; padding: var(--p); margin: var(--p) 0');

    fitPinBoxes([pin]);
    fitPinBoxes([pin]);

    expect([pin.trigger.style.paddingLeft, pin.trigger.style.marginLeft]).toEqual(['5px', '0px']);

    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('--p: 5px; padding: var(--p); margin: var(--p) 0;');
  });

  it('keeps a longhand set since over a shorthand written through var()', () => {
    const pin = wrapWithBox('--p: 5px; padding: var(--p)');

    fitPinBoxes([pin]);
    pin.trigger.style.paddingTop = '7px';
    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.paddingTop).toBe('7px');
  });

  it('keeps a value set on trigger since the last read', () => {
    const pin = wrapWithBox('');

    fitPinBoxes([pin]);
    pin.trigger.style.height = '7px';
    // The value written, made plain since.
    pin.trigger.style.width = '30px';
    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('width: 30px; height: 7px;');
  });

  it('holds trigger\'s last box again when a read throws', () => {
    const pin = wrapWithBox('--p: 5px; padding: var(--p)');

    fitPinBoxes([pin]);

    pin.trigger.getClientRects = () => {
      throw new Error('read failed');
    };

    expect(() => fitPinBoxes([pin])).toThrow('read failed');
    expect(pin.trigger.style.width).toBe('30px');

    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('--p: 5px; padding: var(--p);');
  });

  it('holds a block-flow trigger\'s last height again when a read throws', () => {
    const pin = wrapWithBox('width: 50%');

    followInner();
    fitPinBoxes([pin]);

    pin.trigger.getClientRects = () => {
      throw new Error('read failed');
    };

    expect(() => fitPinBoxes([pin])).toThrow('read failed');
    expect(pin.trigger.style.cssText).toBe(`width: 50%; ${BLOCK_HELD}`);

    unwrapPin(pin.outer, pin.trigger, NO_POSITION);

    expect(pin.trigger.style.cssText).toBe('width: 50%;');
  });

  // jsdom leaves an auto margin unresolved, as a browser does for an element it doesn't lay out.
  it('leaves a box that doesn\'t come out in px to outer\'s own height', () => {
    const pin = wrapIn('display: flex', 'margin-left: auto');

    expect(fitPinBoxes([pin]).reserved).toEqual([undefined]);
    expect(pin.outer.style.width).toBe('');
    expect(pin.trigger.style.width).toBe('');
  });

  // The rest of outer is the caller's to restore (index.test.ts).
  it('puts outer and inner back in the layout when the read throws', () => {
    const pin = wrapIn('display: flex', 'flex: 1 0 30px');

    Object.defineProperty(pin.trigger, 'offsetWidth', {
      get: () => {
        throw new Error('read failed');
      },
    });

    expect(() => fitPinBoxes([pin])).toThrow('read failed');
    expect(pin.outer.style.display).toBe('flow-root');
    expect(pin.inner.style.display).toBe('block');
  });

  // #a is a flex item pinned in #host, holding #b, a flex item pinned in #a's own row.
  const wrapNested = () => {
    document.body.innerHTML = '<div id="host" style="display: flex"><div id="a">'
      + '<div id="row" style="display: flex"><div id="b"></div></div></div></div>';

    const [a, b] = ['a', 'b'].map((id) => {
      const trigger = document.getElementById(id)!;

      rendered(trigger);

      return { trigger, savedPosition: captureInlinePosition(trigger), ...wrapPin(trigger) };
    });

    return { a, b };
  };

  // offsetWidth is the read measureUsedWidth makes of an item.
  const onRead = (trigger: HTMLElement, read: () => number) => {
    Object.defineProperty(trigger, 'offsetWidth', { configurable: true, get: read });
  };

  it('reads a pin inside another\'s trigger first, with both in their own places', () => {
    const { a, b } = wrapNested();
    const reads: string[][] = [];

    onRead(b.trigger, () => {
      reads.push(['b', a.outer.style.display, a.inner.style.display, b.outer.style.display]);

      return 0;
    });
    onRead(a.trigger, () => {
      reads.push(['a', a.outer.style.display, b.outer.style.display]);

      return 0;
    });
    fitPinBoxes([a, b]);

    // #b is in its wrappers by the time #a is read around it.
    expect(reads).toEqual([['b', 'contents', 'contents', 'contents'], ['a', 'contents', 'flow-root']]);
    expect(a.outer.style.display).toBe('flow-root');
    expect(a.inner.style.display).toBe('block');
  });

  // An enclosing pin with no box isn't read itself: its inner keeps the block the nested pin's
  // read put back, still !important.
  it('puts an enclosing pin\'s inner back as it was around a nested pin\'s read', () => {
    const { a, b } = wrapNested();

    a.trigger.getClientRects = () => [] as unknown as DOMRectList;
    fitPinBoxes([a, b]);

    expect(a.inner.style.display).toBe('block');
    expect(a.inner.style.getPropertyPriority('display')).toBe('important');
  });

  it('holds a nested pin\'s last box again when the enclosing pin\'s read throws', () => {
    const { a, b } = wrapNested();

    document.head.insertAdjacentHTML('beforeend', `<style id="box">#b { ${BOX} }</style>`);
    fitPinBoxes([a, b]);

    const heldBefore = b.trigger.style.cssText;

    onRead(a.trigger, () => {
      throw new Error('read failed');
    });

    expect(() => fitPinBoxes([a, b])).toThrow('read failed');
    expect(b.trigger.style.cssText).toBe(heldBefore);

    unwrapPin(b.outer, b.trigger, NO_POSITION);

    expect(b.trigger.style.cssText).toBe('');
  });

  // Read with trigger's own inline position given back, and the current one restored after.
  describe('offsets', () => {
    const shifted = (pin: { trigger: HTMLElement }, top: number, left: number) => {
      pin.trigger.getBoundingClientRect = () => {
        const moved = getComputedStyle(pin.trigger).position === 'relative';

        return { top: moved ? top : 0, left: moved ? left : 0 } as DOMRect;
      };
    };

    it('reads a relative trigger\'s offset with its own position, and puts the current one back', () => {
      const pin = wrapIn('', 'position: relative; top: 40px; left: 30px');

      shifted(pin, 40, 30);
      pin.trigger.style.cssText = 'position: sticky; top: 0px';

      expect(fitPinBoxes([pin]).offsets).toEqual([{ top: 40, left: 30 }]);
      expect(pin.trigger.style.cssText).toBe('position: sticky; top: 0px;');
    });

    it('reads none for a trigger that isn\'t relative, or has no box of its own', () => {
      const pin = wrapIn('', 'position: absolute; top: 40px');

      shifted(pin, 40, 0);

      expect(fitPinBoxes([pin]).offsets).toEqual([null]);

      // No client rects, as a browser gives a display: contents box.
      pin.trigger.style.cssText = 'position: relative; top: 40px; display: contents';
      pin.trigger.getClientRects = () => [] as unknown as DOMRectList;
      pin.savedPosition = captureInlinePosition(pin.trigger);

      expect(fitPinBoxes([pin]).offsets).toEqual([null]);
    });

    it('reads none for a trigger a rule\'s !important keeps relative', () => {
      const pin = wrapIn('', 'top: 40px');
      const sheet = document.createElement('style');

      sheet.textContent = '#trigger { position: relative !important }';
      document.head.append(sheet);
      shifted(pin, 40, 0);

      const { offsets } = fitPinBoxes([pin]);

      sheet.remove();

      expect(offsets).toEqual([null]);
    });

    it('reads nothing for a trigger that isn\'t rendered', () => {
      const pin = wrapIn('', 'position: relative; top: 40px');

      pin.trigger.getClientRects = () => [] as unknown as DOMRectList;

      expect(fitPinBoxes([pin]).offsets).toEqual([undefined]);
    });
  });

  it('leaves a plain inline trigger in block flow, without its clear', () => {
    const pin = wrapIn('', 'display: inline; clear: both');

    expect(fitPinBoxes([pin]).reserved).toEqual([0]);
    expect(pin.outer.style.display).toBe('block');
    expect(pin.outer.style.clear).toBe('');
  });

  // The transparent border the margin read puts on inner.
  const holdingMargins = (inner: HTMLElement) => inner.style.borderBottomStyle === 'solid';

  // jsdom lays nothing out: inner's offsetHeight stands in for its height, taller by the margin
  // and the border with the border on.
  const escaping = (pin: { inner: HTMLElement }, margin: number) => {
    Object.defineProperty(pin.inner, 'offsetHeight', {
      configurable: true,
      get: () => (holdingMargins(pin.inner) ? 10 + margin + 1 : 10),
    });
  };

  it('carries the margin escaping a block-flow trigger onto outer, and leaves inner as it was', () => {
    const pin = wrapIn('');

    escaping(pin, 30);

    const inner = declarations(pin.inner);
    const { reserved: [reserved] } = fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('30px');
    expect(pin.outer.style.height).toBe(`${reserved}px`);
    expect(declarations(pin.inner)).toEqual(inner);
  });

  // A rule matching outer in trigger's place gives it the margin trigger had; collapsed with the
  // escaping one, the larger stays.
  it('collapses the escaping margin with one a page rule gives outer', () => {
    const pin = wrapIn('');

    document.head.insertAdjacentHTML('beforeend', '<style id="box">#host > * { margin-bottom: 24px }</style>');
    escaping(pin, 0);
    fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('24px');

    escaping(pin, 30);
    fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('30px');
  });

  // !important, so a page rule's !important doesn't win over it.
  it('carries the margin over a page rule\'s !important one', () => {
    const pin = wrapIn('');

    document.head.insertAdjacentHTML('beforeend', '<style id="box">#host > * { margin-bottom: 0 !important }</style>');
    escaping(pin, 24);
    fitPinBoxes([pin]);

    expect(pin.outer.style.getPropertyValue('margin-bottom')).toBe('24px');
    expect(pin.outer.style.getPropertyPriority('margin-bottom')).toBe('important');
  });

  // A bottom edge of outer's own apart from inner's (a rule's min-height, say) holds the margin
  // inside it or leaves it out, as it would trigger's; so does an inner with no height, whose
  // margins all leave through outer's top. outer keeps its own.
  it('carries no margin past an outer with its own bottom edge, or around an empty inner', () => {
    const pin = wrapIn('');

    escaping(pin, 30);
    pin.outer.getBoundingClientRect = () => ({ bottom: 200 }) as DOMRect;
    pin.inner.getBoundingClientRect = () => ({ bottom: 10 }) as DOMRect;
    fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('0px');

    pin.outer.getBoundingClientRect = () => ({ bottom: 0 }) as DOMRect;
    pin.inner.getBoundingClientRect = () => ({ bottom: 0 }) as DOMRect;
    Object.defineProperty(pin.inner, 'offsetHeight', {
      configurable: true,
      get: () => (holdingMargins(pin.inner) ? 21 : 0),
    });
    fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('0px');
  });

  it('drops the margin it carried once the pin is an item or has no box', () => {
    const pin = wrapIn('');

    escaping(pin, 30);
    fitPinBoxes([pin]);
    document.getElementById('host')!.style.display = 'flex';
    fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('');

    document.getElementById('host')!.style.display = 'block';
    fitPinBoxes([pin]);
    pin.trigger.getClientRects = () => [] as unknown as DOMRectList;
    fitPinBoxes([pin]);

    expect(pin.outer.style.marginBottom).toBe('');
  });

  // outer is the caller's to restore (fitPinBoxes).
  it('takes the border off inner when the margin read throws', () => {
    const pin = wrapIn('');

    Object.defineProperty(pin.inner, 'offsetHeight', {
      configurable: true,
      get: () => {
        if (holdingMargins(pin.inner)) throw new Error('read failed');

        return 10;
      },
    });

    expect(() => fitPinBoxes([pin])).toThrow('read failed');
    expect(pin.inner.style.borderBottom).toBe('');
  });

  // The enclosing pin's margin is read with the nested one's already on its outer.
  it('carries a nested block-flow pin\'s margin before reading the pin around it', () => {
    document.body.innerHTML = '<div id="a"><div id="b"></div></div>';

    const [a, b] = ['a', 'b'].map((id) => {
      const trigger = document.getElementById(id)!;

      rendered(trigger);

      return { trigger, savedPosition: captureInlinePosition(trigger), ...wrapPin(trigger) };
    });
    let seen = '';

    escaping(b, 20);
    Object.defineProperty(a.inner, 'offsetHeight', {
      configurable: true,
      get: () => {
        if (holdingMargins(a.inner)) seen = b.outer.style.marginBottom;

        return 10;
      },
    });
    fitPinBoxes([a, b]);

    expect(seen).toBe('20px');
  });
});

describe('restoreIfWritten', () => {
  // A browser keeps a value in its own form, so the comparison uses writeInline's read-back.
  it('recognizes its own write in the form the browser keeps it', () => {
    const el = document.createElement('div');

    el.style.marginTop = '5px';

    const saved = captureInline(el, 'margin-top');
    const written = writeInline(el, 'margin-top', '0');

    expect(written).toBe('0px');
    expect(restoreIfWritten(el, 'margin-top', saved, written)).toBe(true);
    expect(el.style.marginTop).toBe('5px');
  });

  it('recognizes its own write only under the priority it was made with', () => {
    const el = document.createElement('div');
    const saved = captureInline(el, 'margin-top');
    const written = writeInline(el, 'margin-top', '0', 'important');

    expect(el.style.getPropertyPriority('margin-top')).toBe('important');
    expect(restoreIfWritten(el, 'margin-top', saved, written)).toBe(false);
    expect(restoreIfWritten(el, 'margin-top', saved, written, 'important')).toBe(true);
    expect(el.style.marginTop).toBe('');
  });

  it('leaves a value whose priority was changed since', () => {
    const el = document.createElement('div');
    const saved = captureInline(el, 'margin-top');
    const written = writeInline(el, 'margin-top', '0', 'important');

    el.style.setProperty('margin-top', written);

    expect(restoreIfWritten(el, 'margin-top', saved, written, 'important')).toBe(false);
    expect(el.style.marginTop).toBe('0px');
  });
});

// jsdom has no layout, so the page's height is stubbed to report whether the range is still set.
describe('measureDocumentHeightWithoutPinRanges', () => {
  it('measures with every pin range cleared, and puts each one back afterwards', () => {
    document.body.innerHTML = '<div id="trigger"></div>';

    const { inner } = wrapPin(document.getElementById('trigger')!);
    const root = document.documentElement;

    inner.style.setProperty('height', '500px', 'important');
    Object.defineProperty(root, 'scrollHeight', {
      configurable: true,
      get: () => (inner.style.height === 'auto' ? 100 : 900),
    });

    try {
      expect(measureDocumentHeightWithoutPinRanges()).toBe(100);
      expect(inner.style.height).toBe('500px');
      expect(inner.style.getPropertyPriority('height')).toBe('important');
    } finally {
      delete (root as { scrollHeight?: number }).scrollHeight;
    }
  });
});

describe('setRangeHeight', () => {
  // A range saved before its pin was wrapped is '', which goes back as auto, still !important.
  it('writes an empty range as auto, !important', () => {
    document.body.innerHTML = '<div id="trigger"></div>';

    const { inner } = wrapPin(document.getElementById('trigger')!);

    setRangeHeight(inner, '500px');
    setRangeHeight(inner, '');

    expect(inner.style.height).toBe('auto');
    expect(inner.style.getPropertyPriority('height')).toBe('important');
  });
});

describe('wrapCover', () => {
  const setup = () => {
    document.body.innerHTML
      = '<div id="host"><div id="a"></div><div id="b"></div><div id="base"></div><div id="cover"></div><div id="tail"></div></div>';

    return {
      host: document.getElementById('host')!,
      base: document.getElementById('base')!,
    };
  };

  it('moves only the start through base into wrapper, leaving cover onward outside', () => {
    const { host, base } = setup();
    const wrapper = wrapCover(base);

    expect(ids(wrapper)).toEqual(['a', 'b', 'base']);
    expect(host.children[0]).toBe(wrapper);
    expect(ids(host).slice(1)).toEqual(['cover', 'tail']);
  });

  it('turns transitions off on the wrapper', () => {
    const { base } = setup();

    expect(transitionOff(wrapCover(base))).toEqual(['none', 'important']);
  });

  it('throws for a base not attached to the document', () => {
    expect(() => wrapCover(document.createElement('div'))).toThrow(/not attached to the document/);
  });

  it('takes in a pinned base with its pin wrappers', () => {
    const { host, base } = setup();
    const { outer } = wrapPin(base);
    const wrapper = wrapCover(base);

    expect(Array.from(wrapper.children, (el) => el.id || 'outer')).toEqual(['a', 'b', 'outer']);
    expect(wrapper.lastElementChild).toBe(outer);
    expect(ids(host).slice(1)).toEqual(['cover', 'tail']);
  });

  it('unwrapCover restores the original position and order', () => {
    const { host, base } = setup();
    const wrapper = wrapCover(base);

    unwrapCover(wrapper);

    expect(ids(host)).toEqual(['a', 'b', 'base', 'cover', 'tail']);
    expect(wrapper.parentElement).toBeNull();
  });

  it('unwrapping a parentless wrapper does nothing', () => {
    const orphan = document.createElement('div');

    orphan.appendChild(document.createElement('span'));

    expect(() => unwrapCover(orphan)).not.toThrow();
    expect(orphan.children).toHaveLength(1);
  });
});

describe('liftAboveStickyWrapper', () => {
  const byId = (id: string) => document.getElementById(id)!;
  const lifted = (id: string) => `${byId(id).style.position || '-'}/${byId(id).style.zIndex || '-'}`;

  it('gives only the siblings from cover onward a position and z-index', () => {
    document.body.innerHTML
      = '<div id="host"><div id="base"></div><div id="cover"></div><div id="tail"></div></div>';

    liftAboveStickyWrapper(byId('cover'));

    expect(lifted('cover')).toBe('relative/1');
    expect(lifted('tail')).toBe('relative/1');
    // base is on the wrapper side, so it's left untouched
    expect(lifted('base')).toBe('-/-');
  });

  it('respects values the author specified explicitly', () => {
    document.body.innerHTML
      = '<div id="host"><div id="cover" style="position:absolute;z-index:5"></div></div>';

    liftAboveStickyWrapper(byId('cover'));

    expect(lifted('cover')).toBe('absolute/5');
  });

  // A pin's outer is static !important: a lift with no priority would let a page rule's !important
  // position take it.
  it('writes at the priority of the inline value it replaces, and restores it', () => {
    document.body.innerHTML
      = '<div id="host"><div id="cover" style="position: static !important"></div></div>';

    const restore = liftAboveStickyWrapper(byId('cover'));

    expect(byId('cover').style.getPropertyPriority('position')).toBe('important');
    expect(byId('cover').style.position).toBe('relative');

    restore();

    expect(byId('cover').style.cssText).toBe('position: static !important;');
  });

  it('marks what it raised as lifted until the last restore', () => {
    document.body.innerHTML = '<div id="host"><div id="base"></div><div id="cover"></div></div>';

    const restore = liftAboveStickyWrapper(byId('cover'));

    expect([isLifted(byId('base')), isLifted(byId('cover'))]).toEqual([false, true]);

    restore();

    expect(isLifted(byId('cover'))).toBe(false);
  });

  it('fills in only the missing half when just one is specified explicitly', () => {
    document.body.innerHTML
      = '<div id="host"><div id="cover" style="position:relative"></div></div>';

    liftAboveStickyWrapper(byId('cover'));

    expect(lifted('cover')).toBe('relative/1');
  });

  // With multiple cover layers, the lifted ranges overlap
  // (an earlier cover's following siblings include a later base/cover). Without reference counting,
  // killing the earlier one would strip the z-order from the still-alive later one too.
  describe('when there are multiple cover layers (overlapping ranges)', () => {
    const setupTwoCovers = () => {
      document.body.innerHTML
        = '<div id="root"><div id="b1"></div><div id="c1"></div><div id="b2"></div><div id="c2"></div></div>';

      return {
        restore1: liftAboveStickyWrapper(byId('c1')),
        restore2: liftAboveStickyWrapper(byId('c2')),
      };
    };

    it('killing the earlier cover keeps the still-alive later cover\'s z-order intact', () => {
      const { restore1 } = setupTwoCovers();

      restore1();

      // c2 is cover #2's cover, so it must stay raised until cover #2 itself is killed
      expect(lifted('c2')).toBe('relative/1');
      // b2, meanwhile, is cover #2's base (the wrapper's contents).
      // It only needed lifting to sit above cover #1's wrapper, so it's correct for it to revert
      // as soon as cover #1 is killed
      expect(lifted('b2')).toBe('-/-');
    });

    it('killing only the later cover keeps it lifted until the earlier one is killed', () => {
      const { restore2 } = setupTwoCovers();

      restore2();

      expect(lifted('c2')).toBe('relative/1');
    });

    it('only reverts once both are killed (no leftover styles)', () => {
      const { restore1, restore2 } = setupTwoCovers();

      restore1();
      restore2();

      expect(lifted('c1')).toBe('-/-');
      expect(lifted('b2')).toBe('-/-');
      expect(lifted('c2')).toBe('-/-');
    });

    it('calling the restore function twice does not over-decrement the count', () => {
      const { restore1, restore2 } = setupTwoCovers();

      restore1();
      restore1();

      expect(lifted('c2')).toBe('relative/1');

      restore2();
      expect(lifted('c2')).toBe('-/-');
    });
  });

  it('the restore function clears only what it filled in', () => {
    document.body.innerHTML
      = '<div id="host"><div id="cover" style="position:relative"></div><div id="tail"></div></div>';

    liftAboveStickyWrapper(byId('cover'))();

    // The position the author wrote stays; only the z-index this function added is cleared
    expect(lifted('cover')).toBe('relative/-');
    expect(lifted('tail')).toBe('-/-');
  });

  it('puts back the inline static or auto it wrote over, !important included', () => {
    document.body.innerHTML
      = '<div id="host"><div id="cover" style="position: static !important; z-index: auto"></div></div>';

    const restore = liftAboveStickyWrapper(byId('cover'));

    expect(lifted('cover')).toBe('relative/1');

    restore();

    expect(byId('cover').style.cssText).toBe('position: static !important; z-index: auto;');
  });

  // A caller may restyle the covering side after registration (gsap.set, say), and the restore has
  // no business taking that value back.
  it('leaves a value written since the lift alone', () => {
    document.body.innerHTML = '<div id="host"><div id="cover"></div></div>';

    const restore = liftAboveStickyWrapper(byId('cover'));

    byId('cover').style.zIndex = '7';
    restore();

    expect(lifted('cover')).toBe('-/7');
  });

  // Same case one step further on: the caller's value is what the next lift measures, so the
  // property is the author's from then on.
  it('does not fill a property back in once the caller has claimed it', () => {
    document.body.innerHTML = '<div id="host"><div id="cover"></div></div>';

    const restore = liftAboveStickyWrapper(byId('cover'));

    byId('cover').style.zIndex = '7';
    restore();
    liftAboveStickyWrapper(byId('cover'));

    expect(lifted('cover')).toBe('relative/7');
  });
});

describe('compareDocumentOrder', () => {
  it('is negative when earlier in DOM order, positive when later, 0 when identical', () => {
    document.body.innerHTML = '<div id="a"></div><div id="b"></div>';

    const a = document.getElementById('a')!;
    const b = document.getElementById('b')!;

    expect(compareDocumentOrder(a, b)).toBe(-1);
    expect(compareDocumentOrder(b, a)).toBe(1);
    expect(compareDocumentOrder(a, a)).toBe(0);
  });

  it('places an ancestor before its descendant', () => {
    document.body.innerHTML = '<div id="outer"><div id="inner"></div></div>';

    const outer = document.getElementById('outer')!;
    const inner = document.getElementById('inner')!;

    expect(compareDocumentOrder(outer, inner)).toBe(-1);
    expect(compareDocumentOrder(inner, outer)).toBe(1);
  });
});

describe('stripStickyPositions', () => {
  const element = (style: string) => {
    document.body.innerHTML = `<div id="el" style="${style}"></div>`;

    return document.getElementById('el') as HTMLElement;
  };

  it('takes each element\'s vertical offsets off, !important, and keeps its position', () => {
    const el = element('position: sticky; top: 10px');

    stripStickyPositions([el]);

    expect(el.style.cssText)
      .toBe('position: sticky; top: auto !important; bottom: auto !important;');
  });

  it('makes an element with no position relative, to hold its absolute content', () => {
    const el = element('');

    stripStickyPositions([el]);

    expect(el.style.position).toBe('relative');
  });

  it('puts an element with no inline values back to none', () => {
    const el = element('color: red');
    const restore = stripStickyPositions([el]);

    restore();

    expect(el.style.cssText).toBe('color: red;');
  });

  it('puts position, top and bottom back with their priority', () => {
    const sticky = element('position: sticky; top: 10px; bottom: 5px !important');
    const important = document.createElement('div');

    important.style.cssText = 'position: sticky !important; top: 3px !important';
    document.body.append(important);

    const restore = stripStickyPositions([sticky, important]);

    restore();

    expect(sticky.style.cssText).toBe('position: sticky; top: 10px; bottom: 5px !important;');
    expect(important.style.cssText).toBe('position: sticky !important; top: 3px !important;');
  });
});

describe('restoreInlinePosition', () => {
  it('takes off the bottom a reset wrote, for unwrapPin on a pin killed mid-read', () => {
    document.body.innerHTML = '<div id="outer"><div id="el" style="position: sticky; top: 4px"></div></div>';

    const el = document.getElementById('el') as HTMLElement;
    const saved = captureInlinePosition(el);

    stripStickyPositions([el]);
    unwrapPin(document.getElementById('outer') as HTMLDivElement, el, saved);

    expect(el.style.cssText).toBe('position: sticky; top: 4px;');
  });

  it('leaves a bottom set since the capture alone', () => {
    document.body.innerHTML = '<div id="el"></div>';

    const el = document.getElementById('el') as HTMLElement;
    const saved = captureInlinePosition(el);

    el.style.bottom = '9px';
    restoreInlinePosition(el, saved);

    expect(el.style.bottom).toBe('9px');
  });

  it('takes off the left and right a reset wrote, and leaves ones set since alone', () => {
    document.body.innerHTML = '<div id="el" style="position: sticky; left: 4px"></div>';

    const el = document.getElementById('el') as HTMLElement;
    const saved = captureInlinePosition(el);
    const hold = () => ['left', 'right'].forEach((property) => {
      el.style.setProperty(property, 'auto', 'important');
    });

    hold();
    restoreInlinePosition(el, saved);

    expect([el.style.left, el.style.right]).toEqual(['4px', '']);

    hold();
    el.style.left = '9px';
    restoreInlinePosition(el, saved);

    expect([el.style.left, el.style.right]).toEqual(['9px', '']);
  });
});

describe('insertSpacers', () => {
  it('puts a block of each height right after its element and takes them all out again', () => {
    document.body.innerHTML = '<div id="parent"><div id="a"></div><div id="b"></div></div>';

    const parent = document.getElementById('parent')!;
    const remove = insertSpacers([
      { after: document.getElementById('a')!, height: 300 },
      { after: document.getElementById('b')!, height: 50 },
    ]);
    const spacers = Array.from(parent.children as HTMLCollectionOf<HTMLElement>)
      .filter((el) => !el.id);

    expect(Array.from(parent.children, (el) => el.id || (el as HTMLElement).style.height))
      .toEqual(['a', '300px', 'b', '50px']);
    expect(spacers.map(({ style }) => [style.margin, style.padding, style.borderWidth]))
      .toEqual([['0px', '0px', '0px'], ['0px', '0px', '0px']]);

    remove();

    expect(ids(parent)).toEqual(['a', 'b']);
  });

  it('puts the block for an element inside an <svg> after the outermost one', () => {
    document.body.innerHTML = '<svg id="outer"><svg><g id="inside"></g></svg></svg><p id="next"></p>';

    insertSpacers([{ after: document.getElementById('inside')!, height: 300 }]);

    expect(Array.from(document.body.children, (el) => el.id || (el as HTMLElement).style.height))
      .toEqual(['outer', '300px', 'next']);
  });
});

describe('measureViewportHeight', () => {
  it('falls back to window.innerHeight since jsdom\'s offsetHeight is always 0', () => {
    document.body.innerHTML = '';

    expect(measureViewportHeight()).toBe(window.innerHeight);
  });
});

describe('documentTop', () => {
  // Firefox does this at some scroll positions. Rounded down, the <svg> would no longer tie with
  // the HTML elements level with it.
  it('rounds an <svg> painted a hair short of a half up, as offsetTop does', () => {
    document.body.innerHTML = '<svg style="transform: none"></svg>';

    const svg = document.querySelector('svg') as SVGSVGElement;
    const box = { top: 500.49998, height: 10, width: 10 } as DOMRect;

    svg.getClientRects = () => [box] as unknown as DOMRectList;
    svg.getBoundingClientRect = () => box;

    expect(documentTop(svg)).toBe(501);
  });

  it('reads an HTML element made in an iframe\'s document like any other', () => {
    document.body.innerHTML = '<iframe></iframe>';

    const foreign = document.querySelector('iframe')!.contentDocument!.createElement('span');

    document.body.append(foreign);
    Object.defineProperties(foreign, { offsetTop: { value: 120 }, offsetHeight: { value: 46 } });

    expect(foreign).not.toBeInstanceOf(HTMLElement);
    expect(documentTop(foreign)).toBe(120);
    expect(measureUsedHeight(foreign)).toBe(46);
  });

  // jsdom's numbers are all 0, so a child of body, body and html get the ones a browser gives.
  describe('under what html and body put above the page', () => {
    const { body, documentElement: html } = document;

    const childOfBody = () => {
      body.innerHTML = '<div></div>';

      const child = body.firstElementChild as HTMLElement;

      Object.defineProperties(child, { offsetTop: { value: 120 }, offsetParent: { value: body } });

      return child;
    };

    afterEach(() => {
      vi.restoreAllMocks();
      html.removeAttribute('style');
      body.removeAttribute('style');
    });

    it('counts only the margin of a body a scroll lock has fixed at minus the scroll', () => {
      body.style.position = 'fixed';
      vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({ top: -400 } as DOMRect);

      expect(documentTop(childOfBody())).toBe(120);

      body.style.marginTop = '60px';

      expect(documentTop(childOfBody())).toBe(180);

      // Some locks hold the page by the margin instead.
      body.style.marginTop = '-400px';

      expect(documentTop(childOfBody())).toBe(120);
    });

    // Fixed at the top of the page, body covers html's margin.
    it('counts html\'s margin under a scroll lock at the top of the page', () => {
      html.style.marginTop = '32px';
      body.style.position = 'fixed';
      vi.spyOn(html, 'getBoundingClientRect').mockReturnValue({ top: 32 } as DOMRect);

      expect(documentTop(childOfBody())).toBe(152);
    });

    it('counts only the margin of a body a scroll lock has moved above the page', () => {
      body.style.position = 'absolute';
      body.style.marginTop = '60px';
      html.style.marginTop = '32px';

      const rect = vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({ top: -340 } as DOMRect);

      expect(documentTop(childOfBody())).toBe(212);

      // Not locked: what's painted counts.
      rect.mockReturnValue({ top: -10 } as DOMRect);

      expect(documentTop(childOfBody())).toBe(142);
    });

    it('measures body where the computed transform is empty, as in an older jsdom', () => {
      vi.spyOn(window, 'getComputedStyle').mockReturnValue({ transform: '' } as CSSStyleDeclaration);

      expect(documentTop(body)).toBe(0);
    });

    it('adds the border Firefox takes off a child\'s offset and shows in body\'s own', () => {
      vi.spyOn(body, 'offsetTop', 'get').mockReturnValue(-12);

      expect(documentTop(childOfBody())).toBe(132);

      // Once body scrolls the page itself, its child's offset has the border.
      body.style.overflowY = 'auto';

      expect(documentTop(childOfBody())).toBe(132);

      html.style.overflowY = 'auto';

      expect(documentTop(childOfBody())).toBe(120);

      html.style.overflowY = 'clip';

      expect(documentTop(childOfBody())).toBe(120);

      body.style.overflowY = 'visible';

      expect(documentTop(childOfBody())).toBe(132);
    });

    it('rounds as offsetTop does, so what is level on the page ties', () => {
      html.style.marginTop = '32.5px';

      expect(documentTop(childOfBody())).toBe(153);
    });
  });
});

// jsdom resolves declared values through getComputedStyle, which is where measureUsedHeight gets
// every number it uses, so the box-sizing arithmetic is verifiable here. Only offsetHeight (always
// 0 without layout) needs e2e.
describe('measureUsedHeight', () => {
  const measure = (css: string) => {
    document.body.innerHTML = `<div id="el" style="${css}"></div>`;

    return measureUsedHeight(document.getElementById('el') as HTMLElement);
  };

  // Whole-pixel borders, since jsdom and browsers snap fractional ones.
  it('adds a content-box element\'s padding and borders back, keeping the fractions', () => {
    expect(measure(
      'height:100.25px;padding:5.5px 0;border-top:1px solid red;border-bottom:2px solid red',
    )).toBe(114.25);
  });

  it('adds nothing to a border-box element, whose computed height is the border box', () => {
    expect(measure('box-sizing:border-box;height:100.25px;padding:5.5px 0')).toBe(100.25);
  });

  it('counts no border on a side whose border-style leaves it undrawn', () => {
    expect(measure('height:30.5px;border-top-width:4px')).toBe(30.5);
  });

  it('falls back to offsetHeight where there is no used height to read', () => {
    expect(measure('padding:5px 0')).toBe(0);
    expect(measureUsedHeight(document.createElement('div'))).toBe(0);
  });

  // Stubbing offsetHeight is the only way to stage the disagreement here. The case that produces
  // it in a browser, WebKit's space-taking scrollbar, is e2e's "a scrollbar that takes space".
  it('hands back to offsetHeight when the two disagree by a pixel or more', () => {
    document.body.innerHTML = '<div id="el" style="height:100.25px"></div>';

    const el = document.getElementById('el') as HTMLElement;
    const reportOffsetHeight = (value: number) =>
      Object.defineProperty(el, 'offsetHeight', { value, configurable: true });

    // 15px short, the size of the scrollbar WebKit leaves out of the height it reports.
    reportOffsetHeight(115);
    expect(measureUsedHeight(el)).toBe(115);

    // A quarter of a pixel apart is the rounding it should be, so the precise number stands.
    reportOffsetHeight(100);
    expect(measureUsedHeight(el)).toBe(100.25);
  });
});

describe('measureDocumentMaxScroll', () => {
  // jsdom reports scrollHeight as always 0 (no layout engine), so only the floor-at-0 behavior
  // can be verified here. The real "document height minus viewport height" arithmetic needs
  // real layout; that's e2e's job.
  it('floors at 0 when the viewport height exceeds the (jsdom-reported-0) document height', () => {
    expect(measureDocumentMaxScroll(800)).toBe(0);
  });
});
