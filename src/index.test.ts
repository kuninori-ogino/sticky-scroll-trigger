// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Vitest runs on top of Node's process, even when using the jsdom environment, so an uncaught
// exception inside a microtask can be observed directly via `process.on('uncaughtException')`
// (see "the abnormal case where self's constructor has no .refresh" below).
// `@types/node` isn't a dependency of this project (this is a browser-facing library,
// so `tsconfig.json`'s `types` is deliberately narrowed), so this declares just enough
// of an ambient type to cover what's used.
declare const process: {
  on(event: 'uncaughtException', listener: (error: unknown) => void): void;
  off(event: 'uncaughtException', listener: (error: unknown) => void): void;
};
import StickyScrollTrigger, { type CreateResolvedTriggerOptions } from './index';

// jsdom has no layout, so the freeze window's "values" can't be verified here
// (everything comes out as 0). What's checked here is not values but the validity of the setup
// and whether building succeeds or fails. Verifying actual positions is freezeWindow.test.ts's job
// (numeric) and e2e's job (a real browser).

// onKill relies on the constructor of self (the killed ScrollTrigger itself, as passed in
// by GSAP) to update GSAP's own cache (see index.ts's scheduleCatchUp).
// With a fake like `{} as ScrollTrigger`, `self.constructor` resolves to the
// built-in Object, and calling `.refresh()` on it fails silently inside the microtask
// (Vitest doesn't catch async exceptions as test failures, so the test appears to pass while
// masking a real bug in production).
// This reproduces the constructor chain via a class so the static refresh can be spied on.
class FakeScrollTrigger {
  static refresh = vi.fn();
}

const makeFakeSelf = () => Object.create(FakeScrollTrigger.prototype) as ScrollTrigger;

// For a pin's or layer's first onRefreshInit outside a GSAP refresh: the refresh it queues lands
// on a class of its own, not on FakeScrollTrigger.refresh in whichever test runs a frame later.
const makeOwnClassSelf = () => {
  class OwnScrollTrigger {
    static refresh = vi.fn();
  }

  return Object.create(OwnScrollTrigger.prototype) as ScrollTrigger;
};

// Every class makeClass hands out. The library keeps the classes it has seen, an earlier test's
// included, and reads their scroll state, so each test starts with them all at rest.
const madeClasses: object[] = [];

// A ScrollTrigger class whose refresh the test runs. getScrollFunc() holds GSAP's scroll record.
const makeClass = (scroller: { rec?: unknown }) => {
  const listeners: (() => unknown)[] = [];
  const refreshListeners: (() => unknown)[] = [];

  class Cls {
    static refresh = vi.fn();

    static isRefreshing = false;

    static scrolling = false;

    static isScrolling = () => Cls.scrolling;

    static isUpdating = false;

    static getScrollFunc = () => scroller;

    static addEventListener = (type: string, callback: () => unknown) => {
      if (type === 'refreshInit') listeners.push(callback);

      if (type === 'refresh') refreshListeners.push(callback);
    };

    static removeEventListener = (type: string, callback: () => unknown) => {
      const list = type === 'refreshInit' ? listeners : type === 'refresh' ? refreshListeners : null;

      if (list?.includes(callback)) list.splice(list.indexOf(callback), 1);
    };
  }

  // GSAP's refreshInit dispatch, with isRefreshing set. GSAP measures right after it, then
  // dispatches 'refresh' (complete); without it the refresh is one that threw before then. live:
  // GSAP's own map over the listener array, which a listener taken off or added during it shifts.
  const gsapRefresh = (complete = false, live = false) => {
    Cls.isRefreshing = true;
    (live ? listeners : [...listeners]).map((callback) => callback());
    Cls.isRefreshing = false;

    if (complete) [...refreshListeners].forEach((callback) => callback());
  };

  madeClasses.push(Cls);

  return { Cls, listeners, gsapRefresh };
};

// How often one refresh() of the instance calls an end function, so a test can count refreshes
// by it. Holds while the function returns the same value throughout the refreshes counted.
const endCallsPerRefresh = (controller: StickyScrollTrigger, end: ReturnType<typeof vi.fn>) => {
  end.mockClear();
  controller.refresh();

  const calls = end.mock.calls.length;

  end.mockClear();
  expect(calls).toBeGreaterThan(0);

  return calls;
};

// Where each scrollTo call went, in order.
const scrollTops = (scrollTo: { mock: { calls: unknown[][] } }) => (
  scrollTo.mock.calls.map(([options]) => (options as ScrollToOptions).top)
);

// Runs the queued microtasks and the ones they queue, so a test checks what is done by the end of
// the task. Work moved to a later task still shows as not done.
const flushMicrotasks = async () => {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
};

// Collects the deliberate uncaught exception each dispatch leaves behind, which Vitest would
// otherwise report against whichever test was running. The finally keeps a failing dispatch
// from leaking the listener into every later test.
const runDispatch = async (dispatch: () => void) => {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);

  process.on('uncaughtException', onUncaught);

  try {
    dispatch();
    await flushMicrotasks();
  } finally {
    process.off('uncaughtException', onUncaught);
  }

  return uncaught;
};

// Each test starts past any page scroll an earlier one's events left counted.
let clock = 1e12;

beforeEach(() => {
  clock += 1e6;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  FakeScrollTrigger.refresh.mockClear();
  madeClasses.forEach((Cls) => {
    Object.assign(Cls, { scrolling: false, isUpdating: false, isRefreshing: false });
  });
  // Cleared alongside the body each setup() swaps out, so a stylesheet one test installs can't
  // reach the next one.
  document.head.innerHTML = '';
});

// A query helper reused across tests. Since document.body.innerHTML is swapped out each time,
// there's no need to redefine this per test.
const query = (sel: string) => document.querySelector<HTMLElement>(sel)!;
// A built pin's wrappers from its trigger: outer{ inner{ clickable{ trigger } } }.
const pinInner = (trigger: HTMLElement) => trigger.parentElement!.parentElement!;
const pinOuter = (trigger: HTMLElement) => pinInner(trigger).parentElement!;
// The Scene paddings still holding a level's place. A kill that only removes layers leaves each
// killed level in the DOM, static with a 0px padding.
const livePaddings = () => Array.from(
  document.querySelectorAll<HTMLElement>('div[aria-hidden="true"]'),
).filter((padding) => padding.style.height !== '0px'
  || (padding.previousElementSibling as HTMLElement | null)?.style.position !== '');

// jsdom puts every element at 0, and resolveScrollPosition only adds a Scene layer's dwell to an
// element that reaches its anchor after that freeze starts, so a test that needs the dwell counted
// moves its element down first. offsetParent stays null, so this is its whole documentTop.
const placeAt = (el: HTMLElement, top: number) => {
  Object.defineProperty(el, 'offsetTop', { configurable: true, value: top });
};

// Whether a browser could have el stuck: a read takes the offsets off, not the position.
const canStick = ({ style }: HTMLElement) => style.position === 'sticky' && style.top !== 'auto';

const mockWebKit = () => {
  vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Apple Computer, Inc.');
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Safari');
};

const setup = () => {
  document.body.innerHTML = `
    <div class="root">
      <section class="scene"></section>
      <section class="inside"></section>
    </div>
    <section class="outside"></section>
  `;

  return { query, controller: new StickyScrollTrigger(query('.root')) };
};

describe('StickyScrollTrigger', () => {
  it('throws for a selector that matches no shared container', () => {
    document.body.innerHTML = '';
    expect(() => new StickyScrollTrigger('.Missing')).toThrow(/root "\.Missing" not found/);
  });
});

// A Scene layer wraps the shared container; a cover or a pin wraps inside it, so those still work
// on <body>.
describe('<body> or <html> as the shared container', () => {
  it('rejects a Scene layer on <body>', () => {
    document.body.innerHTML = '<section class="scene"></section>';

    const controller = new StickyScrollTrigger(document.body);

    expect(() => controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' }))
      .toThrow(/createStickyTrigger: the shared container <body> can't hold a Scene layer/);
  });

  it('rejects a Scene layer on <html>', () => {
    document.body.innerHTML = '<section class="scene"></section>';

    const controller = new StickyScrollTrigger(document.documentElement);

    expect(() => controller.createStickyTrigger({ trigger: document.body, end: '+=100' }))
      .toThrow(/createStickyTrigger: the shared container <html> can't hold a Scene layer/);
  });

  it('names destroy() as the cause after it, not the container', () => {
    document.body.innerHTML = '<section class="scene"></section>';

    const controller = new StickyScrollTrigger(document.body);

    controller.destroy();

    expect(() => controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' }))
      .toThrow(/after destroy\(\) has been called/);
  });

  // An iframe's, say.
  it('rejects a Scene layer on another document\'s <body>', () => {
    const other = document.implementation.createHTMLDocument('');

    other.body.innerHTML = '<section class="scene"></section>';

    const controller = new StickyScrollTrigger(other.body);

    expect(() => controller.createStickyTrigger({
      trigger: other.body.querySelector<HTMLElement>('.scene')!,
      end: '+=100',
    })).toThrow(/createStickyTrigger: the shared container <body> can't hold a Scene layer/);
  });

  it('still takes a cover and a pin on <body>', () => {
    document.body.innerHTML = `
      <section class="covered"></section>
      <section class="cover"></section>
      <section class="pinned"></section>`;

    const controller = new StickyScrollTrigger(document.body);

    // The wrappers and lifts sit on body, which every later test reuses.
    try {
      controller.createOverlapScroll({ trigger: query('.covered') });
      controller.createStickyPin({ trigger: query('.pinned') });
      controller.refresh();

      expect(query('.covered').parentElement).not.toBe(document.body);
      expect(query('.cover').style.zIndex).toBe('1');
      expect(query('.pinned').style.position).toBe('sticky');
    } finally {
      controller.destroy();
    }
  });
});

// isOmitted lists the values GSAP's `||` replaces with a default. position.test.ts owns orDefault
// and endOrDefault; these check that each entry point uses them, and check endTrigger and a null
// cover as well.
describe('a null, undefined, false, NaN or empty option GSAP defaults', () => {
  // A layer's window on a trigger 300px tall at 2000, where each default gives one of its own.
  const windowOf = (
    create: (controller: StickyScrollTrigger, trigger: HTMLElement) => ScrollTrigger.Vars,
  ) => {
    const { query, controller } = setup();
    const trigger = query('.scene');

    placeAt(trigger, 2000);
    trigger.style.height = '300px';

    const vars = create(controller, trigger);

    controller.refresh();

    const range = [vars.start, vars.end].map((value) => (value as () => number)());

    controller.destroy();

    return range;
  };

  // Against the defaults written out, since an omitted option takes the same path.
  it('createStickyTrigger takes its defaults', () => {
    const scene = (options: object) => windowOf((controller, trigger) =>
      controller.createStickyTrigger({ trigger, ...options }));
    const written = scene({ start: '0 0', end: '100% 0' });

    expect(written[1]).toBeGreaterThan(written[0]);
    expect(scene({})).toEqual(written);
    expect(scene({ start: null, end: null, endTrigger: null })).toEqual(written);
    expect(scene({ end: () => null })).toEqual(written);
    expect(scene({ end: () => undefined })).toEqual(written);
    expect(scene({ start: '', end: '', endTrigger: '' })).toEqual(written);
    expect(scene({ end: () => '' })).toEqual(written);
    expect(scene({ start: false, end: false })).toEqual(written);
    expect(scene({ start: NaN, end: () => NaN })).toEqual(written);
  });

  it('createOverlapScroll takes its defaults, an end function returning null or undefined included', () => {
    const cover = (options: object) => windowOf((controller, trigger) =>
      controller.createOverlapScroll({ trigger, ...options }));
    const written = cover({ cover: '.inside', start: 'bottom bottom' });

    expect(cover({})).toEqual(written);
    // As README documents it: the option type takes it with no cast.
    expect(windowOf((controller, trigger) =>
      controller.createOverlapScroll({ trigger, end: () => null }))).toEqual(written);
    expect(cover({ cover: null, start: null, end: () => undefined, endTrigger: null }))
      .toEqual(written);
    expect(cover({ start: '', end: '', endTrigger: '' })).toEqual(written);
    expect(cover({ end: () => '' })).toEqual(written);
    expect(cover({ start: false, end: false })).toEqual(written);
    expect(cover({ start: NaN, end: () => NaN })).toEqual(written);
  });

  // top is this module's own option; a null one is omitted too.
  it('createStickyPin takes its defaults, and a null start or top is no second start', () => {
    const pinOf = (options: object) => {
      const { query, controller } = setup();
      const trigger = query('.inside');

      trigger.style.height = '300px';
      // The end clause's own part: 'bottom top' and 'top top' release it 400px apart.
      query('.scene').style.height = '400px';
      controller.createStickyPin({ trigger, endTrigger: query('.scene'), ...options });
      controller.refresh();

      const pin = [trigger.style.top, pinInner(trigger).style.height];

      controller.destroy();

      return pin;
    };

    const written = pinOf({ start: 'top top', end: 'bottom top' });

    expect(pinOf({})).toEqual(written);
    expect(pinOf({ start: null, end: null })).toEqual(written);
    expect(pinOf({ end: () => null })).toEqual(written);
    expect(pinOf({ start: '', end: '' })).toEqual(written);
    expect(pinOf({ end: () => '' })).toEqual(written);
    expect(pinOf({ start: false, end: false })).toEqual(written);
    expect(pinOf({ start: NaN, end: () => NaN })).toEqual(written);
    expect(pinOf({ start: null, top: 20 })[0]).toBe('20px');
    expect(pinOf({ start: '', top: 20 })[0]).toBe('20px');
    expect(pinOf({ start: false, top: 20 })[0]).toBe('20px');
    expect(pinOf({ start: 'top 30px', top: null })[0]).toBe('30px');
  });

  // Against the defaults written out, as above.
  it('createResolvedTrigger resolves to the same positions as its defaults', () => {
    const resolved = (options: object) => windowOf((controller, trigger) =>
      controller.createResolvedTrigger({ trigger, ...options }));
    const written = resolved({ start: 'top bottom', end: 'bottom top' });

    expect(written[1]).toBeGreaterThan(written[0]);
    expect(resolved({})).toEqual(written);
    expect(resolved({ start: null, end: () => null, endTrigger: null })).toEqual(written);
    expect(resolved({ start: '', end: '', endTrigger: '' })).toEqual(written);
    expect(resolved({ end: () => '' })).toEqual(written);
    expect(resolved({ start: false, end: false })).toEqual(written);
    expect(resolved({ start: NaN, end: () => NaN })).toEqual(written);
  });
});

// trigger/endTrigger/cover also accept a CSS selector string (same as GSAP ScrollTrigger's own
// trigger/endTrigger). dom.test.ts owns how resolveElement resolves one and how it phrases a
// failure; what these check is that each entry point reaches it, and hands it its own name, which
// is the half of the message dom.test.ts can't see from the outside.
describe('selector-string support for trigger/endTrigger/cover', () => {
  it('resolves a selector for createStickyTrigger, createResolvedTrigger and resolveScrollPosition, builds and refreshes cleanly, and names the caller when one matches nothing', () => {
    const { query, controller } = setup();

    expect(controller
      .createStickyTrigger({ trigger: '.scene', end: 'top top', endTrigger: '.inside' }).trigger)
      .toBe(query('.scene'));
    expect(controller.createResolvedTrigger({ trigger: '.inside' }).trigger).toBe(query('.inside'));
    expect(controller.resolveScrollPosition('.inside', 'top top'))
      .toBe(controller.resolveScrollPosition(query('.inside'), 'top top'));
    // Confirms the selector resolved to a real element the build machinery can wrap, not just one
    // resolveElement can return.
    expect(() => controller.refresh()).not.toThrow();
    // Each method hands resolveElement its own name, which is what the message has to carry.
    expect(() => controller.createStickyTrigger({ trigger: '.Missing' }))
      .toThrow(/createStickyTrigger: element "\.Missing" not found/);
  });

  it('createStickyPin accepts trigger/endTrigger as selector strings', () => {
    const { query, controller } = setup();

    controller.createStickyPin({ trigger: '.inside', endTrigger: '.scene' });
    controller.refresh();

    expect(query('.inside').style.position).toBe('sticky');
  });

  // cover is the one option with a resolution call site of its own.
  it('createOverlapScroll accepts trigger/cover/endTrigger as selector strings', () => {
    const { query, controller } = setup();
    const vars = controller.createOverlapScroll({ trigger: '.scene', cover: '.inside' });

    expect(vars.trigger).toBe(query('.scene'));
    expect(query('.inside').style.position).toBe('relative'); // confirms cover was resolved correctly
  });
});

// A Scene/Cover trigger has to live inside the shared container, so the wrapping and styling that
// follow can't reach elements the instance doesn't own. The endTrigger rule below is separate.
describe('trigger containment', () => {
  it('throws when a Scene layer\'s trigger is outside the shared container', () => {
    const { query, controller } = setup();

    expect(() => controller.createStickyTrigger({ trigger: query('.outside') })).toThrow(
      /createStickyTrigger: trigger <section\.outside> is outside the shared container/,
    );
  });

  it('throws when a Cover layer\'s trigger is outside the shared container', () => {
    const { query, controller } = setup();

    expect(() => controller.createOverlapScroll({
      trigger: query('.outside'),
      cover: query('.inside'),
    })).toThrow(/createOverlapScroll: trigger <section\.outside> is outside the shared container/);
  });

  it('throws when trigger is the shared container itself', () => {
    const { query, controller } = setup();

    expect(() => controller.createStickyTrigger({ trigger: query('.root') })).toThrow(
      /trigger <div\.root> is the shared container itself/,
    );
  });

  // A selector string resolves against the whole document; only this check confines it.
  it('throws for a selector string that resolves outside the shared container', () => {
    const { controller } = setup();

    expect(() => controller.createOverlapScroll({ trigger: '.outside' })).toThrow(
      /outside the shared container/,
    );
  });

  // A rejected registration must not wrap, move or style anything.
  it('leaves the rejected trigger and its surroundings untouched', () => {
    const { query, controller } = setup();
    const outside = query('.outside');

    expect(() => controller.createOverlapScroll({ trigger: outside })).toThrow();
    controller.refresh();

    expect(outside.parentElement).toBe(document.body);
    expect(outside.style.position).toBe('');
    expect(outside.style.zIndex).toBe('');
  });

  it('accepts a trigger nested deeper inside the shared container', () => {
    document.body.innerHTML = `
      <div class="root">
        <div class="group">
          <section class="scene"></section>
        </div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    expect(() => controller.createStickyTrigger({ trigger: query('.scene'), end: '+=500' }))
      .not.toThrow();
    expect(() => controller.refresh()).not.toThrow();
  });

  // A pin stays free to sit on either side of the container (see "createStickyPin()" below). The
  // exception: a pin makes trigger itself position:sticky, so a trigger enclosing the container
  // would pin every layer inside it as one block.
  describe('a pin trigger that encloses the shared container', () => {
    it('throws when the pin trigger is the shared container itself', () => {
      const { query, controller } = setup();

      expect(() => controller.createStickyPin({
        trigger: query('.root'),
        endTrigger: query('.inside'),
      })).toThrow(/createStickyPin: trigger <div\.root> is the shared container itself/);
    });

    it('throws when the pin trigger is an ancestor of the shared container', () => {
      document.body.innerHTML = `
        <div class="outerWrap">
          <div class="root">
            <section class="scene"></section>
            <section class="inside"></section>
          </div>
        </div>
      `;

      const controller = new StickyScrollTrigger(query('.root'));

      expect(() => controller.createStickyPin({
        trigger: query('.outerWrap'),
        endTrigger: query('.inside'),
      })).toThrow(/createStickyPin: trigger <div\.outerWrap> is an ancestor of the shared container/);
    });

    // Without the check, the refresh below would wrap the container and make it sticky, carrying
    // the layer and its 500px of dwell padding along with it.
    it('leaves the container unpinned after the rejected pin', () => {
      const { query, controller } = setup();

      controller.createStickyTrigger({ trigger: query('.scene'), end: '+=500' });
      expect(() => controller.createStickyPin({
        trigger: query('.root'),
        endTrigger: query('.inside'),
      })).toThrow();
      controller.refresh();

      expect(query('.root').style.position).not.toBe('sticky');

      // The wrapping too, not just the sticky: outer is several levels up from a wrapped trigger,
      // so this walks the chain rather than naming a level.
      for (let node = query('.root').parentElement; node; node = node.parentElement) {
        expect(node.style.contain).toBe('');
      }
    });
  });
});

// measure.ts raises the rejections below, and measure.test.ts asserts their messages in full.
// What these add is that refresh() still reaches each one from the public API, so they match only
// enough of the message to tell the rejections apart. Same split at 'max' end keyword and
// absolute start further down.
describe('endTrigger validity', () => {
  // An endTrigger outside the shared container has no solution, since a Scene layer's own
  // dwell keeps pushing it further away. Silently approximating it would make padding grow
  // without bound on every refresh(), so this fails explicitly instead.
  it('throws when a Scene layer\'s position-clause end points at an endTrigger outside the shared container', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: 'top top',
      endTrigger: query('.outside'),
    });

    expect(() => controller.refresh()).toThrow(/endTrigger .*outside the shared container/);
  });

  // The plain "this endTrigger is accepted" cases live in measure.test.ts, which asserts the
  // EndSpec each resolves to rather than only that nothing threw. This one stays because refresh()
  // does more with it: an endTrigger outside the container is the sole case that makes
  // #planLayerPositions run pass 2 a second time, to re-measure after padding.
  it('passes even outside the container for a cover layer, since it never creates padding or self-references', () => {
    const { query, controller } = setup();

    controller.createOverlapScroll({
      trigger: query('.scene'),
      cover: query('.inside'),
      end: 'top top',
      endTrigger: query('.outside'),
    });

    expect(() => controller.refresh()).not.toThrow();
  });

  // A registered endTrigger positioned after itself in DOM order (a forward reference) splits
  // into two cases: a Scene layer's is rejected outright (see measure.ts's resolveEndSpec), a
  // cover layer's resolves (see freezeWindow.test.ts's "a Cover layer's forward reference
  // resolves..." for the numeric verification).
  describe('forward references (endTrigger points at a layer positioned after itself in DOM order)', () => {
    const setupThreeInOrder = () => {
      document.body.innerHTML = `
        <div class="root">
          <section class="s1"></section>
          <section class="s2"></section>
          <section class="s3"></section>
        </div>`;

      return { query, controller: new StickyScrollTrigger(query('.root')) };
    };

    it('throws when a Scene layer points at a later layer', () => {
      const { query, controller } = setupThreeInOrder();

      controller.createStickyTrigger({ trigger: query('.s1'), end: 'top top', endTrigger: query('.s2') });
      controller.createStickyTrigger({ trigger: query('.s2'), end: '+=100' });

      expect(() => controller.refresh()).toThrow(/positioned later in DOM order/);
    });

    it('resolves (does not throw) when a cover layer points at a later layer, since a cover layer creates no padding', () => {
      const { query, controller } = setupThreeInOrder();

      controller.createOverlapScroll({
        trigger: query('.s1'),
        cover: query('.s2'),
        end: 'top top',
        endTrigger: query('.s3'),
      });
      controller.createStickyTrigger({ trigger: query('.s3'), end: '+=100' });

      expect(() => controller.refresh()).not.toThrow();
    });
  });
});

describe('refresh()\'s rebuild decision', () => {
  // Rebuilding recreates the wrapper elements, so this can be detected by whether
  // root's parent node stays the same object.
  const setupTwoScenes = (end: string | (() => string) = '+=100') => {
    document.body.innerHTML = `
      <div class="root">
        <section class="s1"></section>
        <section class="s2"></section>
        <section class="s3"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = controller.createStickyTrigger({ trigger: query('.s1'), end });

    controller.createStickyTrigger({ trigger: query('.s2'), end: '+=100' });
    controller.refresh();

    return { query, controller, vars };
  };

  it('does not rebuild when nothing has changed', () => {
    const { query, controller } = setupTwoScenes();
    const wrapperBefore = query('.root').parentElement;

    controller.refresh();

    expect(query('.root').parentElement).toBe(wrapperBefore);
  });

  // With no layers added or removed, dirty never gets set. Without also checking
  // DOM-order changes, the nesting order would stay stale.
  it('rebuilds once trigger elements have been reordered', () => {
    const { query, controller } = setupTwoScenes();
    const wrapperBefore = query('.root').parentElement;

    query('.root').insertBefore(query('.s2'), query('.s1'));
    controller.refresh();

    expect(query('.root').parentElement).not.toBe(wrapperBefore);
  });

  describe('the scroll after a rebuild', () => {
    let y = 500;

    beforeEach(() => {
      y = 500;
      vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => y);
      vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
        y = (options as ScrollToOptions).top ?? y;
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    // While GSAP updates, refresh() measures in place, with no trip to 0 to come back from. The
    // end function stands in for the browser moving the scroll during the rebuild. It starts at
    // 500, below every section. Returns where refresh() leaves it.
    const refreshInUpdate = (
      change: 'add' | 'reorder' | 'reorder, shorter' | 'none',
      movedTo: number,
    ) => {
      let moves = false;

      const end = () => {
        if (moves) y = movedTo;

        return moves && change === 'reorder, shorter' ? '+=40' : '+=100';
      };

      const { Cls } = makeClass({});
      const { controller, vars } = setupTwoScenes(end);

      vars.onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);

      if (change === 'add') controller.createStickyTrigger({ trigger: query('.s3'), end: '+=100' });
      else if (change !== 'none') query('.root').prepend(query('.s2'));

      Cls.isUpdating = true;
      moves = true;
      controller.refresh();

      return y;
    };

    it.each([
      ['goes back when adding a layer cut it', 'add', 200, 500],
      ['goes back when a reorder cut it', 'reorder', 200, 500],
      ['goes back when it moved down by more than the dwell added', 'add', 700, 500],
      ['goes back when it moved up by more than the dwell taken away', 'reorder, shorter', 200, 500],
      ['stays when it moved by the dwell added before it', 'add', 600, 600],
      ['stays when it moved by part of the dwell added', 'add', 540, 540],
      ['stays when it moved by the dwell taken away before it', 'reorder, shorter', 440, 440],
      ['is left alone with nothing to rebuild', 'none', 200, 200],
    ] as const)('%s', (_, change, movedTo, left) => {
      expect(refreshInUpdate(change, movedTo)).toBe(left);
    });

    it('goes back when it followed the dwell of the first layer, still ahead', () => {
      vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(1000);

      const { Cls } = makeClass({});

      document.body.innerHTML = '<div class="root"><section class="s1"></section></div>';

      // GSAP calls onRefreshInit as it creates the trigger, with no refresh() before it.
      new StickyScrollTrigger(query('.root')).createStickyTrigger({
        trigger: query('.s1'),
        end: () => {
          y = 600;

          return '+=100';
        },
      }).onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);

      expect(y).toBe(500);
    });

    it('is left to the browser while the page loads', () => {
      vi.stubGlobal('performance', {
        now: () => 0,
        getEntriesByType: () => [{ loadEventEnd: 0 }],
      });

      expect(refreshInUpdate('add', 200)).toBe(200);
    });
  });
});

// jsdom lays out nothing, as under a hidden ancestor: with no margin to read, refresh() leaves the
// margin ending the shared container held in, so one that shows up later can't lengthen a freeze.
describe('the trailing margin with nothing laid out', () => {
  it('stays held in by the sentinel after refresh()', () => {
    document.body.innerHTML = '<div class="root"><section class="s1"></section></div>';

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
    controller.refresh();

    expect((query('.root').nextElementSibling as HTMLElement).style.display).toBe('flow-root');
  });
});

describe('a layer whose trigger is display: none', () => {
  it('drops a Scene\'s dwell until its trigger shows, and leaves a window any scroll goes through', () => {
    const { query, controller } = setup();
    const trigger = query('.scene');

    placeAt(trigger, 300);
    placeAt(query('.inside'), 900);

    const { start, end } = controller.createStickyTrigger({ trigger, end: '+=500' });

    const read = () => {
      controller.refresh();

      const wrapper = query('.root').parentElement!;

      return {
        window: [(start as () => number)(), (end as () => number)()],
        position: wrapper.style.position,
        dwell: (wrapper.nextElementSibling as HTMLElement).style.height,
        after: controller.resolveScrollPosition('.inside', 'top top'),
      };
    };

    const hidden = { window: [0, 1], position: '', dwell: '0px', after: 900 };

    // Not the window it had, which the shorter page can end before, nor an empty one, which no
    // scroll goes through.
    trigger.style.display = 'none';
    expect(read()).toEqual(hidden);
    trigger.style.display = '';
    expect(read()).toEqual({ window: [300, 800], position: 'sticky', dwell: '500px', after: 1400 });
    trigger.style.display = 'none';
    expect(read()).toEqual(hidden);
  });

  // Made relative for the read, as a shown one is in WebKit, it would hold absolute content the
  // page places against something outside the shared container.
  it('leaves a hidden trigger\'s level static in a read', () => {
    const { query, controller } = setup();
    const positions: string[] = [];

    controller.createStickyTrigger({ trigger: '.scene', end: '+=500' });

    const read = () => {
      controller.refresh();
      positions.length = 0;
      controller.resolveScrollPosition('.inside', 'top top');

      return positions;
    };

    Object.defineProperty(query('.inside'), 'offsetTop', {
      get: () => {
        positions.push(query('.root').parentElement!.style.position);

        return 900;
      },
    });
    expect(read()).toEqual(['sticky']);

    mockWebKit();
    expect(read()).toEqual(['relative']);
    query('.scene').style.display = 'none';
    expect(read()).toEqual(['']);
    vi.restoreAllMocks();
  });

  // refresh() has the wrapper static then; the absolute content it holds once sticky would be read
  // against something outside the shared container.
  it('makes a shown trigger\'s level relative in a start function\'s read', () => {
    const { query, controller } = setup();
    const positions: string[] = [];

    Object.defineProperty(query('.inside'), 'offsetTop', {
      get: () => {
        positions.push(query('.root').parentElement!.style.position);

        return 900;
      },
    });
    controller.createStickyTrigger({
      trigger: '.scene',
      start: () => {
        controller.resolveScrollPosition('.inside', 'top top');

        return 'top top';
      },
      end: '+=500',
    });
    controller.refresh();

    expect(positions).toEqual(['relative']);
  });

  // Left on, .second's wrapper would hold .first's at its own bottom edge, and keep the rules the
  // page gives its children from .first and .between.
  it('takes a cover\'s wrapper and lift off until its trigger shows', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="first"></section>
        <section class="between"></section>
        <section class="second"></section>
        <section class="third"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const second = query('.second');

    controller.createOverlapScroll({ trigger: query('.first') });
    controller.createOverlapScroll({ trigger: second });

    const read = () => {
      controller.refresh();

      return ['.first', '.between', '.second', '.third'].map((selector) => {
        const element = query(selector);
        let depth = 0;

        for (let node = element.parentElement!; node !== query('.root'); node = node.parentElement!) {
          depth += 1;
        }

        return `${depth}${element.style.zIndex && ' lifted'}`;
      });
    };

    const shown = ['2', '1 lifted', '1 lifted', '0 lifted'];

    expect(read()).toEqual(shown);
    second.style.display = 'none';
    // .first's own lift now reaches .third.
    expect(read()).toEqual(['1', '0 lifted', '0 lifted', '0 lifted']);
    query('.first').style.display = 'none';
    expect(read()).toEqual(['0', '0', '0', '0']);
    second.style.display = '';
    query('.first').style.display = '';
    expect(read()).toEqual(shown);
  });

  // .pin sits alone in its pin's wrappers, which .second's wrapper holds while .second shows.
  it('ends the cover before it where the next section shown arrives', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="first"></section>
        <section class="pin" style="display: none"></section>
        <section class="second"></section>
        <section class="third"></section>
      </div>`;
    placeAt(query('.second'), 700);
    placeAt(query('.third'), 900);

    const controller = new StickyScrollTrigger(query('.root'));
    const { end } = controller.createOverlapScroll({ trigger: '.first' });

    controller.createOverlapScroll({ trigger: '.second' });
    controller.createStickyPin({ trigger: '.pin' });
    controller.refresh();
    expect((end as () => number)()).toBe(700);

    query('.second').style.display = 'none';
    controller.refresh();
    expect((end as () => number)()).toBe(900);
  });

  // Each move reloads an iframe in there.
  it('moves nothing in a refresh that finds a cover\'s trigger hidden', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="first" style="display: none"></section>
        <section class="second"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const moves = new MutationObserver(() => {});

    controller.createOverlapScroll({ trigger: '.first' });
    moves.observe(query('.root'), { childList: true, subtree: true });
    controller.refresh();
    expect(moves.takeRecords()).toEqual([]);
  });

  it('leaves a cover\'s wrapper off when a rule hides its trigger only while wrapped', () => {
    document.head.innerHTML = '<style>section:last-child { display: none }</style>';
    document.body.innerHTML = `
      <div class="root">
        <section class="first"></section>
        <section class="second"></section>
        <div class="third"></div>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createOverlapScroll({ trigger: '.first' });
    controller.createOverlapScroll({ trigger: '.second' });
    controller.refresh();
    expect(Array.from(query('.root').children, ({ className }) => className))
      .toEqual(['first', 'second', 'third']);
  });

  // Read as shown, the cover's wrapper would throw for the detached trigger in every refresh, and
  // the Scene would freeze the page from the top, where its trigger measures.
  it('keeps holding nothing once the page removes the hidden trigger', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="scene"></section>
        <section class="card"></section>
        <section class="next"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const triggers = [query('.scene'), query('.card')];

    controller.createStickyTrigger({ trigger: triggers[0], end: '+=500' });
    controller.createOverlapScroll({ trigger: triggers[1] });
    triggers.forEach(({ style }) => {
      style.display = 'none';
    });
    controller.refresh();
    triggers.forEach((trigger) => trigger.remove());
    controller.refresh();
    expect(livePaddings()).toEqual([]);
    expect(Array.from(query('.root').children, ({ className }) => className)).toEqual(['next']);
  });

  it('drops the dwell and the wrapper while the shared container is hidden, but not while the page around it is', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="scene"></section>
        <section class="card"></section>
        <section class="next"></section>
      </div>`;

    const root = query('.root');
    const controller = new StickyScrollTrigger(root);

    const heldWithout = (hidden: HTMLElement) => {
      hidden.style.display = 'none';
      controller.refresh();
      hidden.style.display = '';

      return {
        dwell: livePaddings().map((padding) => padding.style.height),
        wrapped: query('.card').parentElement !== root,
      };
    };

    controller.createStickyTrigger({ trigger: '.scene', end: '+=500' });
    controller.createOverlapScroll({ trigger: '.card' });
    expect(heldWithout(root)).toEqual({ dwell: [], wrapped: false });
    expect(heldWithout(document.body)).toEqual({ dwell: ['500px'], wrapped: true });
  });
});

describe('Vars passed to GSAP', () => {
  // GSAP swaps a falsy end for "100% 0", so returning 0 as-is would make the trigger born
  // with a bogus window meaning "until trigger's bottom edge reaches the viewport's top edge."
  it('never returns 0 when freezeEnd is 0 (since GSAP\'s falsy check would swallow it)', () => {
    const { query, controller } = setup();
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=500' });

    // Before refresh(), both freezeStart and freezeEnd are 0
    expect(vars.start).toBeTypeOf('function');
    expect((vars.start as () => number)()).toBe(0);
    expect((vars.end as () => number)()).not.toBe(0);
  });

  it('ends a negative dwell where the freeze starts', () => {
    const { query, controller } = setup();
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=-28' });

    placeAt(query('.scene'), 300);
    controller.refresh();

    expect((vars.start as () => number)()).toBe(300);
    expect((vars.end as () => number)()).toBe(300);
  });

  // Every refresh() rewrites padding height and sticky top, i.e. changes layout, so by default
  // this wants function-valued tween props re-measured too (see the comment on
  // registerLayer's definition). An explicit value from the caller still wins.
  it('defaults invalidateOnRefresh to true, and respects an explicit value', () => {
    const { query, controller } = setup();

    expect(controller.createStickyTrigger({ trigger: query('.scene') }).invalidateOnRefresh)
      .toBe(true);
    expect(controller.createStickyTrigger({
      trigger: query('.inside'),
      invalidateOnRefresh: false,
    }).invalidateOnRefresh).toBe(false);
  });

  // The PassThroughVars (types.ts) contract: any GSAP Vars this module doesn't control
  // pass through untouched. Since the object is built as `{ ...rest, trigger, start, end,
  // invalidateOnRefresh, onKill }`, this checks both pass-through and internally-decided fields
  // together, so a regression where the spread order gets swapped and trigger/onKill etc.
  // get silently overwritten would be caught.
  it('passes through rest values (e.g. scrub) as-is, without overwriting the internally-decided fields', () => {
    const { query, controller } = setup();
    const userOnKill = vi.fn();
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      scrub: true,
      markers: true,
      onKill: userOnKill,
    });

    expect(vars.scrub).toBe(true);
    expect(vars.markers).toBe(true);
    expect(vars.trigger).toBe(query('.scene'));
    expect(vars.start).toBeTypeOf('function');
    expect(vars.end).toBeTypeOf('function');
    expect(vars.onKill).not.toBe(userOnKill); // replaced by this module's wrapping function
  });

  // `@ts-expect-error` guards the type level: if horizontal/scroller/pin were ever loosened to
  // be accepted, the comment would fail to suppress an error that no longer exists, which only
  // `npm run typecheck` (tsc --noEmit), not `npm test`, would catch. The `toThrow` calls guard
  // runtime too (#assertNoExcludedVars), since a plain JS/JSON caller bypasses the type check
  // entirely.
  it('rejects options that would break things, at both the type level and runtime', () => {
    const { query, controller } = setup();
    // Using the same element as the trigger of multiple layers is a separate error (see
    // "rejecting duplicate registration" below), so this uses a different element
    // for each of the 3 checks. The third is appended rather than taken from setup()'s markup,
    // since a trigger has to be inside the shared container (see "trigger containment").
    const third = query('.root').appendChild(document.createElement('section'));

    expect(() => controller.createStickyTrigger({
      trigger: query('.scene'),
      // @ts-expect-error horizontal isn't supported (start/end are px on the vertical axis)
      horizontal: true,
    })).toThrow('createStickyTrigger: horizontal is not supported here');

    expect(() => controller.createStickyTrigger({
      trigger: query('.inside'),
      // @ts-expect-error scroller isn't supported (documentTop/innerHeight assume window)
      scroller: document.body,
    })).toThrow('createStickyTrigger: scroller is not supported here');

    expect(() => controller.createStickyTrigger({
      trigger: third,
      // @ts-expect-error pin isn't allowed since sticky handles pinning
      pin: true,
    })).toThrow('createStickyTrigger: pin is not supported here');
  });

  // The rest of GSAP's pin family, plus containerAnimation, share #assertNoExcludedVars with
  // pin/horizontal/scroller above; one registration method is enough to prove it rejects each of
  // these too, since the check itself doesn't vary by call site. A computed key bypasses excess-
  // property checking entirely, unlike the literal keys above (each needing its own suppression
  // comment), so this one is runtime coverage only. trigger/start/end/endTrigger are in
  // EXCLUDED_VAR_KEYS as well, but never reach this check: every registration method consumes them
  // by name in the destructuring before `...rest`, for a plain JS/JSON caller the same as for one
  // honoring the types, so the destructuring alone already rules them out.
  it('rejects every other GSAP pin option, and containerAnimation, the same way', () => {
    const { query, controller } = setup();
    const excluded = [
      ['pinSpacing', true],
      ['anticipatePin', 1],
      ['pinnedContainer', document.body],
      ['pinReparent', true],
      ['pinSpacer', document.body],
      ['pinType', 'transform'],
      ['containerAnimation', {}],
    ] as const;

    excluded.forEach(([key, value]) => {
      const trigger = query('.root').appendChild(document.createElement('section'));

      expect(() => controller.createStickyTrigger({ trigger, [key]: value }))
        .toThrow(`createStickyTrigger: ${key} is not supported here`);
    });
  });

  // found.join(', ') pluralizes to 'are' once more than one excluded key is passed together,
  // untested by the single-key rejections above. TypeScript's excess-property check reports once
  // per object literal rather than once per excess key, so only the first needs its own directive.
  it('pluralizes the message when more than one excluded option is passed at once', () => {
    const { query, controller } = setup();

    expect(() => controller.createStickyTrigger({
      trigger: query('.scene'),
      // @ts-expect-error both horizontal and scroller below are excluded
      horizontal: true,
      scroller: document.body,
    })).toThrow('createStickyTrigger: horizontal, scroller are not supported here');
  });
});

// The onRefreshInit registerLayer returns binds refresh() to the refreshInit GSAP itself fires
// (resize/load, etc.), letting callers skip manually binding
// ScrollTrigger.addEventListener('refreshInit', refresh). This test bypasses GSAP and
// simulates it by directly calling the same Vars.onRefreshInit GSAP would call.
describe('registerLayer\'s onRefreshInit', () => {
  const fakeSelf = makeFakeSelf();

  // The fake stands in for an animation: GSAP only reverts a returned value that has render().
  it('hands the user callback\'s return value back to GSAP', () => {
    const { query, controller } = setup();
    const animation = { render: () => {} };
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: '+=100',
      onRefreshInit: () => animation,
    });

    expect(vars.onRefreshInit?.(fakeSelf)).toBe(animation);
  });

  it('runs the user callback before refresh()', () => {
    const { query, controller } = setup();
    const order: string[] = [];
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: '+=100',
      onRefreshInit: () => {
        // refresh() builds the nesting, so its absence means this call came first.
        order.push(document.querySelector('div[aria-hidden="true"]') ? 'after' : 'before');
      },
    });

    vars.onRefreshInit?.(fakeSelf);

    expect(order).toEqual(['before']);
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(1);
  });

  // The user's callback runs outside the guard, so its error still reaches GSAP's dispatch.
  it('lets an error from the user callback through', () => {
    const { query, controller } = setup();
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: '+=100',
      onRefreshInit: () => {
        throw new Error('from the user callback');
      },
    });

    expect(() => vars.onRefreshInit?.(fakeSelf)).toThrow('from the user callback');
  });

  // jsdom measures everything as 0, so a callback can't check the DOM to see whether its own
  // layer was measured yet. It records how many refreshes ran before it instead. Each layer
  // should see only the refreshes of the layers dispatched earlier, hence [0, 1, 2]. If one
  // layer took over the refresh for all of them, the last two would both see 1.
  it('every layer\'s callback precedes a refresh() of its own', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="s1"></section>
        <section class="s2"></section>
        <section class="s3"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    // A refresh evaluates every layer's start once, so s1's start counts the refreshes.
    const refreshes = vi.fn(() => '0 0');
    const refreshesBefore: number[] = [];

    const track = () => () => {
      refreshesBefore.push(refreshes.mock.calls.length);
    };

    const vars = ['.s1', '.s2', '.s3'].map((selector, index) => controller.createStickyTrigger({
      trigger: query(selector),
      ...(index === 0 ? { start: refreshes } : {}),
      end: '+=100',
      onRefreshInit: track(),
    }));

    vars.forEach(({ onRefreshInit }) => onRefreshInit?.(fakeSelf));

    expect(refreshesBefore).toEqual([0, 1, 2]);
    expect(refreshes).toHaveBeenCalledTimes(3);
  });

  describe('inside GSAP\'s refresh', () => {
    class RefreshingScrollTrigger {
      static refresh = vi.fn();

      static isRefreshing = true;
    }

    const refreshingSelf = Object.create(RefreshingScrollTrigger.prototype) as ScrollTrigger;

    const setupThree = (callbacks: ((() => void) | undefined)[] = []) => {
      document.body.innerHTML = `
        <div class="root">
          <section class="s1"></section>
          <section class="s2"></section>
          <section class="s3"></section>
        </div>`;

      const controller = new StickyScrollTrigger(query('.root'));
      // A refresh evaluates every layer's start once, so s1's start counts the refreshes.
      const refreshes = vi.fn(() => '0 0');
      const vars = ['.s1', '.s2', '.s3'].map((selector, index) => controller.createStickyTrigger({
        trigger: query(selector),
        ...(index === 0 ? { start: refreshes } : {}),
        end: '+=100',
        onRefreshInit: callbacks[index],
      }));

      return { controller, vars, refreshes };
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('refreshes once when nothing changes between the layers\' calls', () => {
      const { vars, refreshes } = setupThree();

      vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));

      expect(refreshes).toHaveBeenCalledTimes(1);
    });

    it('refreshes again once the DOM has changed since', () => {
      const { vars, refreshes } = setupThree();

      vars[0].onRefreshInit?.(refreshingSelf);
      query('.s2').style.height = '500px';
      vars[1].onRefreshInit?.(refreshingSelf);
      vars[2].onRefreshInit?.(refreshingSelf);

      expect(refreshes).toHaveBeenCalledTimes(2);
    });

    // Each refresh reads the page's height for the pins, which clears every pin range and puts it
    // back.
    it('refreshes again only once the DOM has changed since, with pins on the page', () => {
      const { controller, vars, refreshes } = setupThree();

      document.body.insertAdjacentHTML(
        'beforeend',
        '<div class="other"></div><p class="p1"></p><p class="p2"></p>',
      );

      const other = new StickyScrollTrigger(query('.other'));
      const pins = [
        other.createStickyPin({ trigger: query('.p1') }),
        controller.createStickyPin({ trigger: query('.p2') }),
      ];

      pins.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));
      query('.s2').style.height = '500px';
      vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));

      expect(refreshes).toHaveBeenCalledTimes(2);
    });

    // A registration changes no DOM until the rebuild, and a layer created during GSAP's dispatch
    // gets no call of its own in it.
    it('refreshes again once a layer has been registered since', () => {
      const { controller, vars, refreshes } = setupThree();
      const added = document.createElement('section');

      query('.root').append(added);
      vars[0].onRefreshInit?.(refreshingSelf);
      controller.createStickyTrigger({ trigger: added, end: '+=100' });
      vars[1].onRefreshInit?.(refreshingSelf);

      expect(refreshes).toHaveBeenCalledTimes(2);
      expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(4);
    });

    // A kill from a start function, say: its rebuild waits for the batch, which GSAP would only
    // run after every layer's call.
    it('refreshes again once a layer has been killed since', () => {
      const { vars, refreshes } = setupThree();

      vars[0].onRefreshInit?.(refreshingSelf);
      vars[2].onKill?.(refreshingSelf);
      vars[1].onRefreshInit?.(refreshingSelf);

      expect(refreshes).toHaveBeenCalledTimes(2);
      expect(livePaddings()).toHaveLength(2);
    });

    // A callback can change what refresh() reads without touching the DOM: a variable a
    // function-valued end reads, say.
    it('refreshes after every layer\'s own callback', () => {
      let dwell = 100;
      const { vars, refreshes } = setupThree([undefined, () => {
        dwell = 300;
      }]);

      vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));

      expect(dwell).toBe(300);
      expect(refreshes).toHaveBeenCalledTimes(2);
    });

    it('refreshes again in the next GSAP refresh', async () => {
      const { vars, refreshes } = setupThree();

      vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));
      await flushMicrotasks();
      vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));

      expect(refreshes).toHaveBeenCalledTimes(2);
    });

    // ScrollTrigger.refresh() twice in one task, a variable an end reads changed in between.
    it('refreshes again in a second GSAP refresh in the same task', () => {
      const refreshListeners: (() => void)[] = [];

      Object.assign(RefreshingScrollTrigger, {
        addEventListener: (type: string, callback: () => void) => {
          if (type === 'refresh') refreshListeners.push(callback);
        },
        removeEventListener: vi.fn(),
      });

      try {
        const { vars, refreshes } = setupThree();

        vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));
        [...refreshListeners].forEach((callback) => callback());
        vars.forEach(({ onRefreshInit }) => onRefreshInit?.(refreshingSelf));

        expect(refreshes).toHaveBeenCalledTimes(2);
      } finally {
        Object.assign(RefreshingScrollTrigger, {
          addEventListener: undefined,
          removeEventListener: undefined,
        });
      }
    });
  });
});

// The guard in #createAutoRefreshHandler keeps a throw out of GSAP's unguarded refreshInit
// dispatch. The end here only turns bad after setup, which pre-validation can't catch.
describe('a refresh() that throws from GSAP\'s refreshInit dispatch', () => {
  const setupBreakingPin = () => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <section class="pin"></section>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    let broken = false;
    const vars = controller.createStickyPin({
      trigger: query('.pin'),
      endTrigger: query('.scene'),
      end: () => (broken ? 'max' : '+=100'),
    });

    controller.refresh();
    broken = true;

    return vars;
  };

  it('lets the listeners dispatched after it still run', async () => {
    const vars = setupBreakingPin();
    let laterListenerRan = false;

    // Stands in for another controller's listener, or a plain ScrollTrigger's.
    const laterListener = () => {
      laterListenerRan = true;
    };

    await runDispatch(() => {
      [() => vars.onRefreshInit?.(makeOwnClassSelf()), laterListener].map((f) => f());
    });

    expect(laterListenerRan).toBe(true);
  });

  it('rethrows the error off the stack, so a broken setup still reports itself', async () => {
    const vars = setupBreakingPin();
    const uncaught = await runDispatch(() => {
      vars.onRefreshInit?.(makeOwnClassSelf());
    });

    expect(uncaught).toHaveLength(1);
    expect((uncaught[0] as Error).message).toMatch(/uses GSAP's 'max' keyword/);
  });

  // The public method is the caller's own call, where a synchronous throw is the whole point.
  it('leaves an explicit refresh() call throwing synchronously', () => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <section class="pin"></section>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyPin({
      trigger: query('.pin'),
      endTrigger: query('.scene'),
      end: 'max',
    });

    expect(() => controller.refresh()).toThrow(/uses GSAP's 'max' keyword/);
  });
});

describe('batching kill()', () => {
  // What GSAP actually calls when it kills something is Vars's onKill itself, so tests
  // simulate it by calling it directly (no need to run real GSAP inside jsdom).
  const fakeSelf = makeFakeSelf();

  const setupThreeScenes = () => {
    document.body.innerHTML = `
      <div class="host">
        <div class="root">
          <section class="s1"></section>
          <section class="s2"></section>
          <section class="s3"></section>
        </div>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = [
      controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100' }),
      controller.createStickyTrigger({ trigger: query('.s2'), end: '+=100' }),
      controller.createStickyTrigger({ trigger: query('.s3'), end: '+=100' }),
    ];

    controller.refresh();

    return { query, controller, vars };
  };

  // The main case. A move of the subtree containing rootElement reloads iframes and drops focus
  // inside it.
  it('synchronous kills merge into one pass at the end of the task, and only-removing ones leave root in place', async () => {
    const { query, vars } = setupThreeScenes();
    const wrapperBefore = query('.root').parentElement;

    vars[0].onKill?.(fakeSelf);
    vars[1].onKill?.(fakeSelf);
    // still synchronous: waiting on the batch
    expect(livePaddings()).toHaveLength(3);

    await flushMicrotasks();
    expect(query('.root').parentElement).toBe(wrapperBefore);
    expect(livePaddings()).toHaveLength(1);
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(3);
  });

  // A registration in the same task needs the full rebuild, still deferred to the batch.
  it('a kill and a registration in one task rebuild once, at the end of the task', async () => {
    const { query, controller, vars } = setupThreeScenes();
    const wrapperBefore = query('.root').parentElement;

    vars[0].onKill?.(fakeSelf);
    controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
    expect(query('.root').parentElement).toBe(wrapperBefore);

    await flushMicrotasks();
    expect(query('.root').parentElement).not.toBe(wrapperBefore);
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(3);
    expect(livePaddings()).toHaveLength(3);
  });

  // With no Scene layer left, taking the structure down would still move root's subtree.
  it.each(['cover', 'pin', 'pin outside root'])('killing every Scene layer while a %s stays leaves root in place', async (left) => {
    document.body.innerHTML = `
      <div class="host">
        <div class="root">
          <section class="s1"></section><section class="s2"></section>
          <section class="s3"></section><section class="s4"></section>
        </div>
        <div class="pin"></div>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = ['.s1', '.s2'].map((sel) =>
      controller.createStickyTrigger({ trigger: query(sel), end: '+=100' }));

    if (left === 'cover') {
      controller.createOverlapScroll({ trigger: query('.s3') });
    } else {
      controller.createStickyPin({ trigger: query(left === 'pin' ? '.s3' : '.pin'), end: '+=100' });
    }

    controller.refresh();

    const wrapper = query('.root').parentElement;

    vars.forEach((entry) => entry.onKill?.(fakeSelf));
    await flushMicrotasks();

    expect(query('.root').parentElement).toBe(wrapper);
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(2);
    expect(livePaddings()).toHaveLength(0);
  });

  // Nothing is left to rebuild, so the one move back to host happens in the kill's own task.
  it('killing every layer puts root back at once, and the batch still refreshes GSAP', async () => {
    const { query, vars } = setupThreeScenes();

    vars.forEach((entry) => {
      entry.onKill?.(fakeSelf);
    });
    expect(query('.root').parentElement).toBe(document.querySelector('.host'));
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(0);

    await flushMicrotasks();
    expect(FakeScrollTrigger.refresh).toHaveBeenCalledTimes(1);
  });

  // The caller's onKill runs after the instance has handed the page back, as GSAP's own onKill
  // runs after its cleanup.
  it('the last kill hands the page back before the caller\'s onKill runs', () => {
    document.body.innerHTML = '<div class="host"><div class="root"><section class="s1"></section></div></div>';

    const controller = new StickyScrollTrigger(query('.root'));
    let parentInOnKill: Element | null = null;
    const vars = controller.createStickyTrigger({
      trigger: query('.s1'),
      end: '+=100',
      onKill: () => {
        parentInOnKill = query('.root').parentElement;
      },
    });

    controller.refresh();
    vars.onKill?.(fakeSelf);

    expect(parentInOnKill).toBe(query('.host'));
  });

  it('layers that survive a partial kill are still correctly recomputed after the batch', async () => {
    const { vars } = setupThreeScenes();
    const survivorStartBefore = (vars[2].start as () => number)();

    vars[0].onKill?.(fakeSelf);
    vars[1].onKill?.(fakeSelf);
    await flushMicrotasks();

    // precedingGaps changes now that s1 and s2 are gone, so s3's (the survivor's)
    // freezeStart should be recomputed and move.
    expect((vars[2].start as () => number)()).not.toBe(survivorStartBefore);
    // only one padding still holds a place, for the surviving s3 (s1's and s2's levels are inert).
    expect(livePaddings()).toHaveLength(1);
  });

  // gsap.matchMedia reverts the old setup and runs the next one in the same task, so a cover
  // wrapper left for the batch would hide trigger's siblings from that setup.
  it('a killed cover layer\'s wrapper comes off at once, without waiting for the batch', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="cover"></section>
        <section class="tail"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = controller.createOverlapScroll({ trigger: query('.base') });

    controller.refresh();
    expect(query('.base').nextElementSibling).toBeNull();

    vars.onKill?.(fakeSelf);

    expect(query('.base').parentElement).toBe(query('.root'));
    expect(query('.base').nextElementSibling).toBe(query('.cover'));
    expect(query('.root').children).toHaveLength(3);
  });

  // Inside a Scene layer's container the kill unwraps the cover in place, leaving the batch's
  // teardown nothing to undo for it.
  it('a cover killed inside a Scene layer\'s container comes off at once and the Scene is rebuilt', async () => {
    document.body.innerHTML = `
      <div class="host">
        <div class="root">
          <section class="scene"></section>
          <section class="base"></section>
          <section class="cover"></section>
        </div>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    const vars = controller.createOverlapScroll({ trigger: query('.base') });

    controller.refresh();
    vars.onKill?.(fakeSelf);

    const children = () => Array.from(query('.root').children, (el) => el.className);

    expect(children()).toEqual(['scene', 'base', 'cover']);
    expect(query('.root').parentElement).not.toBe(query('.host'));

    await flushMicrotasks();

    expect(children()).toEqual(['scene', 'base', 'cover']);
    expect(query('.root').parentElement).not.toBe(query('.host'));
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(1);
  });

  // #builtLayers still lists the killed layer until the batch, its wrapper already off: destroy()'s
  // teardown has to pass over it.
  it('destroy() right after a cover\'s kill restores the DOM', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="cover"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = controller.createOverlapScroll({ trigger: query('.base') });

    controller.refresh();
    vars.onKill?.(fakeSelf);
    controller.destroy();

    expect(Array.from(query('.root').children, (el) => el.className)).toEqual(['base', 'cover']);
    expect(query('.cover').style.cssText).toBe('');
  });

  // The default cover is trigger.nextElementSibling, and an explicit one has to be trigger's
  // sibling: both threw while the wrapper stayed.
  it.each([
    ['the default cover', false],
    ['an explicit cover', true],
  ])('re-registering the same cover trigger with %s in the kill\'s task builds it again after the batch', async (_, explicit) => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="cover"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const options = { trigger: query('.base'), ...(explicit ? { cover: query('.cover') } : {}) };
    const killed = controller.createOverlapScroll(options);

    controller.refresh();
    killed.onKill?.(fakeSelf);
    controller.createOverlapScroll(options);
    controller.refresh();
    await flushMicrotasks();

    expect(query('.base').parentElement).not.toBe(query('.root'));
    expect(query('.base').parentElement!.parentElement).toBe(query('.root'));
    expect(query('.root').lastElementChild).toBe(query('.cover'));
    // The re-created layer lifts cover again.
    expect(query('.cover').style.cssText).toBe('position: relative; z-index: 1;');
  });

  // Two covers in one parent nest: the later trigger's wrapper holds the earlier one's. Killing
  // either leaves the other's wrapper holding exactly what it held.
  describe.each([
    ['the outer (later) one', 1, '.b', '.a'],
    ['the inner (earlier) one', 0, '.a', '.b'],
  ])('killing %s of two covers in one parent', (_, killedIndex, killedSelector, survivorSelector) => {
    const setup = () => {
      document.body.innerHTML = `
        <div class="root">
          <section class="a"></section>
          <section class="a-cover"></section>
          <section class="b"></section>
          <section class="b-cover"></section>
        </div>`;

      const controller = new StickyScrollTrigger(query('.root'));
      const vars = [
        controller.createOverlapScroll({ trigger: query('.a') }),
        controller.createOverlapScroll({ trigger: query('.b') }),
      ];

      controller.refresh();

      return vars;
    };

    const order = () => Array.from(query('.root').querySelectorAll('section'), (el) => el.className);

    it('keeps the document order and the survivor wrapped, before and after the batch', async () => {
      const vars = setup();

      vars[killedIndex].onKill?.(fakeSelf);

      expect(order()).toEqual(['a', 'a-cover', 'b', 'b-cover']);
      expect(query(killedSelector).nextElementSibling).toBe(query(`${killedSelector}-cover`));
      expect(query(survivorSelector).nextElementSibling).toBeNull();

      await flushMicrotasks();

      expect(order()).toEqual(['a', 'a-cover', 'b', 'b-cover']);
      expect(query(survivorSelector).nextElementSibling).toBeNull();
      expect(query(survivorSelector).parentElement!.parentElement).toBe(query('.root'));
    });
  });

  // From here: the binding that keeps GSAP's own start/end cache current after a kill.
  // See the comment on index.ts's scheduleCatchUp definition. Calls GSAP's static refresh
  // via self's constructor (a way to obtain a reference to the ScrollTrigger class
  // without importing gsap).
  describe('updating GSAP\'s own cache', () => {
    it('calls GSAP\'s static refresh once, after the batch rather than per kill', async () => {
      const { vars } = setupThreeScenes();

      vars.forEach((entry) => {
        entry.onKill?.(fakeSelf);
      });

      expect(FakeScrollTrigger.refresh).not.toHaveBeenCalled(); // still waiting on the batch
      await flushMicrotasks();
      expect(FakeScrollTrigger.refresh).toHaveBeenCalledTimes(1);
    });

    // GSAP calls onKill on every kill().
    it.each(['scene', 'cover'])('a repeated kill of a %s layer only calls the caller\'s onKill', async (kind) => {
      document.body.innerHTML = `
        <div class="root">
          <section class="s1"></section><section class="s2"></section><section class="s3"></section>
        </div>`;

      const controller = new StickyScrollTrigger(query('.root'));
      const onKill = vi.fn();
      const vars = kind === 'scene'
        ? controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100', onKill })
        : controller.createOverlapScroll({ trigger: query('.s1'), onKill });

      controller.createStickyTrigger({ trigger: query('.s3'), end: '+=100' });
      controller.refresh();
      vars.onKill?.(fakeSelf);
      await flushMicrotasks();
      FakeScrollTrigger.refresh.mockClear();
      vars.onKill?.(fakeSelf);
      await flushMicrotasks();

      expect(onKill).toHaveBeenCalledTimes(2);
      expect(FakeScrollTrigger.refresh).not.toHaveBeenCalled();
      controller.destroy();
    });

    it('has recomputed freezeStart/End by the time GSAP measures', async () => {
      const { vars } = setupThreeScenes();
      const { Cls, gsapRefresh } = makeClass({ rec: 0 });
      const self = Object.create(Cls.prototype) as ScrollTrigger;
      const survivorStartBefore = (vars[2].start as () => number)();
      let survivorStartWhenMeasured: number | undefined;

      Cls.refresh.mockImplementationOnce(() => {
        gsapRefresh();
        survivorStartWhenMeasured = (vars[2].start as () => number)();
      });

      vars[0].onKill?.(self);
      vars[1].onKill?.(self);
      await flushMicrotasks();

      // GSAP measuring before the batch's refresh() would read s3's stale freezeStart.
      expect(survivorStartWhenMeasured).not.toBe(survivorStartBefore);
    });

    it('never notifies GSAP for an ordinary refresh() call (no kill involved)', () => {
      const { controller } = setupThreeScenes();

      controller.refresh(); // a call where nothing changed
      controller.refresh();

      expect(FakeScrollTrigger.refresh).not.toHaveBeenCalled();
    });

    it('never throws even in the abnormal case where self\'s constructor has no .refresh', async () => {
      document.body.innerHTML = '<div class="root"><section class="s1"></section></div>';

      const controller = new StickyScrollTrigger(query('.root'));
      const vars = controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });

      controller.refresh();

      // has a constructor but no .refresh (simulating GSAP changing its implementation someday).
      // An exception inside a microtask isn't visible as a Promise rejection (it becomes
      // an uncaughtException instead), so this listens for that event directly to verify it.
      const weirdSelf = Object.create({}) as ScrollTrigger;
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => uncaught.push(error);

      process.on('uncaughtException', onUncaught);

      vars.onKill?.(weirdSelf);
      await flushMicrotasks();

      process.off('uncaughtException', onUncaught);
      expect(uncaught).toEqual([]);
    });
  });
});

describe('destroy()', () => {
  const fakeSelf = makeFakeSelf();

  it('tears down the nested DOM and returns root to its original position', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    controller.refresh();

    controller.destroy();

    expect(query('.root').parentElement).toBe(document.body);
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(0);
  });

  // On the README-recommended cover-only path, Vars is built but never passed to
  // ScrollTrigger.create(), so GSAP's onKill never fires, and refresh() may never have run either.
  // destroy() is the only entry point left that can restore that z-order.
  it('restores a cover layer\'s z-order with no ScrollTrigger.create() and no refresh()', () => {
    const { query, controller } = setup();

    controller.createOverlapScroll({ trigger: query('.scene'), cover: query('.inside') });

    expect(query('.inside').style.position).toBe('relative');
    expect(() => controller.destroy()).not.toThrow();
    expect(query('.inside').style.position).toBe('');
  });

  it('throws when registering after destroy()', () => {
    const { query, controller } = setup();

    controller.destroy();

    expect(() => controller.createStickyTrigger({ trigger: query('.scene') })).toThrow(
      /after destroy\(\) has been called/,
    );
    expect(() => controller.createOverlapScroll({ trigger: query('.scene'), cover: query('.inside') })).toThrow(
      /after destroy\(\) has been called/,
    );
  });

  it('leaves a later refresh() and a second destroy() as harmless no-ops', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    controller.refresh();
    controller.destroy();

    const parentAfterDestroy = query('.root').parentElement;

    expect(() => controller.refresh()).not.toThrow();
    expect(() => controller.destroy()).not.toThrow();
    expect(query('.root').parentElement).toBe(parentAfterDestroy);
  });

  it('never rebuilds after destroy(), even with a pending kill batch', async () => {
    const { query, controller } = setup();
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    controller.refresh();

    vars.onKill?.(fakeSelf); // schedules the batch (not yet run)
    controller.destroy();

    const parentAfterDestroy = query('.root').parentElement;

    await flushMicrotasks(); // let the scheduled batch run

    expect(query('.root').parentElement).toBe(parentAfterDestroy); // nothing changed
  });
});

// jsdom has no layout and offsetTop/offsetHeight are always 0, so the corrected px values can't be
// verified here (that's e2e's job). What's left is what survives without layout: that a
// function-valued position is called, that a malformed clause reaches position.ts's rejection, that
// an absolute value passes through untouched, and that cover layers stay out of the gap total,
// which a dwell distance makes exact even at 0.
// gsap.matchMedia runs each setup's cleanup by killing its triggers, so an instance created per
// setup and never destroyed stays around with nothing registered.
describe('an instance with no layer or pin', () => {
  const fakeSelf = makeFakeSelf();
  const scrollListeners = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([type]) => type === 'scroll').map(([, listener]) => listener);

  const setupAnchors = () => {
    document.body.innerHTML = `
      <div class="host">
        <div class="root">
          <section class="scene"></section>
          <div id="anchor"></div>
        </div>
      </div>`;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // jsdom takes the scroll-margin ramp's JS form, the one with a window listener.
  it('attaches nothing to the page until its first registration', () => {
    setupAnchors();

    const add = vi.spyOn(window, 'addEventListener');
    const controller = new StickyScrollTrigger(query('.root'));

    expect(scrollListeners(add)).toHaveLength(0);

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    expect(scrollListeners(add).length).toBeGreaterThan(0);
    controller.destroy();
  });

  it('hands everything back when its last layer is killed', () => {
    setupAnchors();

    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const controller = new StickyScrollTrigger(query('.root'), { nestedStickyOptimization: 'always' });
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    vars.onRefreshInit?.(fakeSelf);
    expect(query('#anchor').style.scrollMarginTop).not.toBe('');

    vars.onKill?.(fakeSelf);

    expect(query('.root').parentElement).toBe(query('.host'));
    expect(query('#anchor').style.scrollMarginTop).toBe('');
    // The dormancy table's own listener goes off the stack (see dormancy.ts).
    expect(scrollListeners(remove)).toContain(scrollListeners(add)[0]);

    // Nothing to build: refresh() leaves the page alone.
    controller.refresh();
    expect(query('.root').parentElement).toBe(query('.host'));
    controller.destroy();
  });

  it('hands everything back when its last pin is killed', () => {
    document.body.innerHTML = '<div class="root"><div id="anchor"></div></div><div class="pin"></div>';

    const remove = vi.spyOn(window, 'removeEventListener');
    const controller = new StickyScrollTrigger(query('.root'));
    const vars = controller.createStickyPin({ trigger: query('.pin') });

    controller.refresh();
    vars.onKill?.(fakeSelf);

    expect(query('.pin').style.cssText).toBe('');
    expect(scrollListeners(remove).length).toBeGreaterThan(0);
    controller.destroy();
  });

  it('acts on the page again from its next registration', () => {
    setupAnchors();

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' }).onKill?.(fakeSelf);
    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    controller.refresh();

    expect(query('.root').parentElement).not.toBe(query('.host'));
    expect(query('#anchor').style.scrollMarginTop).not.toBe('');
    controller.destroy();
    expect(query('.root').parentElement).toBe(query('.host'));
  });

  // The matchMedia shape: the next setup builds a new instance on the same root in the same task.
  // The first one's deferred teardown used to take that instance's wrappers out with its own.
  it('leaves a new instance on the same root alone after its last kill', async () => {
    setupAnchors();

    const first = new StickyScrollTrigger(query('.root'));
    const firstVars = first.createStickyTrigger({ trigger: query('.scene'), end: '+=200' });

    first.refresh();
    firstVars.onKill?.(fakeSelf);

    const second = new StickyScrollTrigger(query('.root'));

    second.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    second.refresh();
    await flushMicrotasks();

    expect(query('.root').parentElement).not.toBe(query('.host'));
    expect(query('.host').contains(query('.root'))).toBe(true);
    expect(document.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(1);
    second.destroy();
  });
});

describe('resolveScrollPosition()', () => {
  it('when passed a function returning a position clause, uses the result of calling it', () => {
    const { query, controller } = setup();
    const positionFn = vi.fn(() => 'center center');

    controller.resolveScrollPosition(query('.inside'), positionFn);

    expect(positionFn).toHaveBeenCalledTimes(1);
  });

  it('throws for an invalid position clause', () => {
    const { query, controller } = setup();

    expect(() => controller.resolveScrollPosition(query('.inside'), 'nonsense')).toThrow(
      /unsupported position clause/,
    );
  });

  // The 'absolute' branch returns classified.value directly, without touching element or any
  // layout, so it needs no real browser to verify (unlike every other branch here, which does).
  it('returns an absolute value (string or number) as-is, regardless of element', () => {
    const { query, controller } = setup();
    const el = query('.inside');

    expect(controller.resolveScrollPosition(el, '1234')).toBe(1234);
    expect(controller.resolveScrollPosition(el, 1234)).toBe(1234);
  });

  // Cover layers never add document height (unlike Scene layers), so they must be excluded
  // from the gap total entirely, not just filtered by DOM order like Scene layers are.
  // A dwell distance ('+=500') is layout-independent and reliably makes freezeEnd-freezeStart
  // exactly 500 (see "never returns 0 when freezeEnd is 0" above), so if this cover layer were
  // mistakenly summed into the gap like a Scene layer, `after` would be 500 higher than `before`.
  it('excludes cover layers from the gap total, even when the cover layer\'s trigger sits before the target in DOM order', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="cover-trigger"></section>
        <section class="cover"></section>
        <section class="target"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const target = query('.target');
    const before = controller.resolveScrollPosition(target, 'top top');

    controller.createOverlapScroll({ trigger: query('.cover-trigger'), cover: query('.cover'), end: '+=500' });
    controller.refresh();

    const after = controller.resolveScrollPosition(target, 'top top');

    expect(after).toBe(before);
  });

  // The freeze starts at 200, but the target reaches the top at 100, while the container still
  // scrolls freely, so none of the dwell applies to it.
  it('adds no dwell for a Scene layer whose freeze starts after the element reaches its anchor', () => {
    const { query, controller } = setup();
    const target = query('.inside');

    placeAt(target, 100);
    controller.createStickyTrigger({ trigger: query('.scene'), start: 200, end: '+=500' });
    controller.refresh();

    expect(controller.resolveScrollPosition(target, 'top top')).toBe(100);
  });

  it('adds no dwell for an element outside the shared container', () => {
    const { query, controller } = setup();
    const outside = query('.outside');

    placeAt(outside, 100);

    const before = controller.resolveScrollPosition(outside, 'top top');

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=500' });
    controller.refresh();

    expect(controller.resolveScrollPosition(outside, 'top top')).toBe(before);
  });
});

describe('static getScrollTop()', () => {
  it('accepts element as a selector string', () => {
    const { query, controller } = setup();

    expect(StickyScrollTrigger.getScrollTop('.inside', [controller])).toBe(
      StickyScrollTrigger.getScrollTop(query('.inside'), [controller]),
    );
  });

  // A dwell distance ('+=500') is layout-independent (see the '\'excludes cover layers...\'' test
  // above), so mismatched instances give reliably different totals if the wrong one is used.
  it(
    'uses the instance whose container actually contains the target, not another instance passed '
    + 'alongside it',
    () => {
      document.body.innerHTML = `
        <div class="root-a">
          <section class="scene-a"></section>
          <section class="target-a"></section>
        </div>
        <div class="root-b">
          <section class="scene-b"></section>
        </div>
      `;

      const controllerA = new StickyScrollTrigger(query('.root-a'));
      const controllerB = new StickyScrollTrigger(query('.root-b'));
      const target = query('.target-a');

      placeAt(target, 100);
      controllerA.createStickyTrigger({ trigger: query('.scene-a'), end: '+=500' });
      controllerA.refresh();
      controllerB.createStickyTrigger({ trigger: query('.scene-b'), end: '+=700' });
      controllerB.refresh();

      const viaOwner = controllerA.resolveScrollPosition(target, 'top top');
      // controllerB, the wrong instance, is listed first: registration order must not matter,
      // only actual containment.
      const viaStatic = StickyScrollTrigger.getScrollTop(target, [controllerB, controllerA]);

      expect(viaStatic).toBe(viaOwner);
    },
  );

  it.each(['destroyed', 'has no layers'])(
    'uses the instance re-created on the same root when the old one %s, in either order',
    (oldState) => {
      document.body.innerHTML = `
        <div class="root">
          <section class="scene"></section>
          <section class="target"></section>
        </div>
      `;

      const target = query('.target');
      const old = new StickyScrollTrigger(query('.root'));

      placeAt(target, 100);

      if (oldState === 'destroyed') {
        old.createStickyTrigger({ trigger: query('.scene'), end: '+=300' });
        old.refresh();
        old.destroy();
      }

      const current = new StickyScrollTrigger(query('.root'));

      current.createStickyTrigger({ trigger: query('.scene'), end: '+=500' });
      current.refresh();

      const viaOwner = current.resolveScrollPosition(target, 'top top');

      expect(StickyScrollTrigger.getScrollTop(target, [old, current])).toBe(viaOwner);
      expect(StickyScrollTrigger.getScrollTop(target, [current, old])).toBe(viaOwner);
    },
  );

  it(
    'measures an element outside every given instance\'s container directly, applying none of '
    + 'their dwell',
    () => {
      document.body.innerHTML = `
        <div class="root-a">
          <section class="scene-a"></section>
        </div>
        <section class="outside"></section>
      `;

      const controllerA = new StickyScrollTrigger(query('.root-a'));
      const outside = query('.outside');
      const before = StickyScrollTrigger.getScrollTop(outside, [controllerA]);

      controllerA.createStickyTrigger({ trigger: query('.scene-a'), end: '+=500' });
      controllerA.refresh();

      const after = StickyScrollTrigger.getScrollTop(outside, [controllerA]);

      expect(after).toBe(before);
    },
  );

  it('leaves a pin\'s inline position, top and bottom as they were when an instance is listed twice', () => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <section class="pinned"></section>
      <section class="outside"></section>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const pinned = query('.pinned');

    pinned.style.bottom = '7px';
    controller.createStickyPin({ trigger: pinned, endTrigger: query('.outside') });
    controller.refresh();

    const before = pinned.style.cssText;

    StickyScrollTrigger.getScrollTop(query('.outside'), [controller, controller]);

    expect(pinned.style.cssText).toBe(before);
    expect(before).toContain('position: sticky');
    expect(before).toContain('bottom: 7px');
  });
});

// jsdom never sticks anything, so el reports a top 400px off whenever pin carries
// position:sticky with a top, standing in for the shift a stuck pin causes. A measurement that
// lands on the natural value reset the pin first.
describe('measuring while a pin is stuck', () => {
  const shiftWhileSticky = (el: HTMLElement, pin: HTMLElement, natural: number) => {
    Object.defineProperty(el, 'offsetTop', {
      configurable: true,
      get: () => (canStick(pin) ? natural + 400 : natural),
    });
  };

  const setupPinned = () => {
    document.body.innerHTML = `
      <div class="outsidePin"></div>
      <div class="root">
        <section class="scene"></section>
        <div class="pin"><div id="child"></div></div>
      </div>
    `;

    return new StickyScrollTrigger(query('.root'));
  };

  it('resolveScrollPosition resets the pin it measures', () => {
    const controller = setupPinned();
    const pin = query('.pin');

    controller.createStickyPin({ trigger: pin });
    controller.refresh();
    shiftWhileSticky(pin, pin, 100);

    expect(controller.resolveScrollPosition(pin, 'top top')).toBe(100);
    expect(pin.style.position).toBe('sticky');
  });

  it('getScrollTop resets a pin outside every container', () => {
    const controller = setupPinned();
    const pin = query('.outsidePin');

    controller.createStickyPin({ trigger: pin });
    controller.refresh();
    shiftWhileSticky(pin, pin, 100);

    expect(StickyScrollTrigger.getScrollTop(pin, [controller])).toBe(100);
    expect(pin.style.position).toBe('sticky');
  });

  it('getScrollTop resets the pin of a pin-only instance re-created on the same root', () => {
    const old = setupPinned();

    old.createStickyPin({ trigger: query('.pin') });
    old.refresh();
    old.destroy();

    const current = new StickyScrollTrigger(query('.root'));
    const pin = query('.pin');

    current.createStickyPin({ trigger: pin });
    current.refresh();
    shiftWhileSticky(pin, pin, 100);

    expect(StickyScrollTrigger.getScrollTop(pin, [old, current])).toBe(100);
    expect(StickyScrollTrigger.getScrollTop(pin, [current, old])).toBe(100);
    expect(pin.style.position).toBe('sticky');
  });

  it('getScrollTop prefers built layers over a pin no refresh() has wrapped yet', () => {
    const unwrapped = setupPinned();
    const built = new StickyScrollTrigger(query('.root'));
    const child = query('#child');

    placeAt(child, 100);
    built.createStickyTrigger({ trigger: query('.scene'), end: '+=500' });
    built.refresh();
    unwrapped.createStickyPin({ trigger: query('.pin') });

    const viaOwner = built.resolveScrollPosition(child, 'top top');

    expect(StickyScrollTrigger.getScrollTop(child, [unwrapped, built])).toBe(viaOwner);
    expect(StickyScrollTrigger.getScrollTop(child, [built, unwrapped])).toBe(viaOwner);
  });

  // Until refresh() wraps it, a pin's trigger is still only the author's element, so a measurement
  // leaves its inline sticky in place.
  it('getScrollTop leaves a pin that isn\'t wrapped yet as its author styled it', () => {
    const controller = setupPinned();
    const pin = query('.outsidePin');

    pin.style.position = 'sticky';
    controller.createStickyPin({ trigger: pin });
    shiftWhileSticky(pin, pin, 100);

    expect(StickyScrollTrigger.getScrollTop(pin, [controller])).toBe(500);
  });

  // The first refresh() makes the pin sticky, so the second is the one that measures around it.
  it('refresh() resets a pin holding a Scene layer\'s endTrigger', () => {
    const controller = setupPinned();
    const pin = query('.pin');
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      endTrigger: query('#child'),
      end: 'top top',
    });

    controller.createStickyPin({ trigger: pin });
    controller.refresh();
    shiftWhileSticky(query('#child'), pin, 300);
    controller.refresh();

    expect((vars.end as () => number)()).toBe(300);
    expect(pin.style.position).toBe('sticky');
  });

  // 300 less the 0.05px tie tolerance, with no author margin, earlier dwell or freezeStart.
  it('the scroll-margin sync resets a pin holding a target', () => {
    const controller = setupPinned();
    const pin = query('.pin');

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=800' });
    controller.createStickyPin({ trigger: pin });
    controller.refresh();
    shiftWhileSticky(query('#child'), pin, 300);
    controller.refresh();

    expect(query('#child').style.scrollMarginTop).toContain('(299.95px - var(');
    expect(pin.style.position).toBe('sticky');
  });

  // The outer pin is registered first, so it's written first.
  const setupNestedPins = () => {
    document.body.innerHTML = `
      <div class="root">
        <div class="pin"><div id="child"></div></div>
        <div class="other"></div>
      </div>
      <div class="end"></div>
    `;
    placeAt(query('.end'), 2000);

    return new StickyScrollTrigger(query('.root'));
  };

  const range = (trigger: HTMLElement) => pinInner(trigger).style.height;

  it('refresh() measures a pin inside an earlier pin\'s trigger with that pin reset', () => {
    const controller = setupNestedPins();
    const end = { endTrigger: query('.end'), end: 'top top' };

    shiftWhileSticky(query('#child'), query('.pin'), 300);
    controller.createStickyPin({ trigger: query('.pin'), ...end });
    controller.createStickyPin({ trigger: query('#child'), ...end });
    controller.refresh();

    expect(range(query('#child'))).toBe('1700px');
    expect(range(query('.pin'))).toBe('2000px');
    expect(query('.pin').style.position).toBe('sticky');
  });

  it('refresh() measures an endTrigger inside an earlier pin\'s trigger with that pin reset', () => {
    const controller = setupNestedPins();

    placeAt(query('.other'), 100);
    shiftWhileSticky(query('#child'), query('.pin'), 1000);
    controller.createStickyPin({ trigger: query('.pin'), endTrigger: query('.end'), end: 'top top' });
    controller.createStickyPin({ trigger: query('.other'), endTrigger: query('#child'), end: 'top top' });
    controller.refresh();

    expect(range(query('.other'))).toBe('900px');
  });
});

// createResolvedTrigger is a thin wrapper that calls resolveScrollPosition once for trigger/start
// and once for endTrigger/end, registering no layer, so it sits outside refresh()'s scope. The
// pass-through shape is checked here alongside the parts that are its own rather than
// resolveScrollPosition's: the excluded-vars rejection, the start/end defaults, resolving end
// against endTrigger, and a dwell end counted from the resolved start.
// GSAP measures at 0, where an element the library doesn't place itself sits as it would unstuck.
// Each read goes there and back within the task, or doesn't scroll at all. jsdom has no layout, so
// an element held by something stuck gets a place that depends on the scroll.
describe('measuring at scroll 0', () => {
  let scroll = 0;
  let scrolls: number[] = [];

  // A frame on, an earlier test's own scroll event no longer waits to be skipped.
  beforeEach(async () => {
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
    scroll = 1200;
    scrolls = [];
    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => scroll);
    vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
      scroll = (options as ScrollToOptions).top ?? scroll;
      scrolls.push(scroll);
    });
  });

  afterEach(() => vi.restoreAllMocks());

  const carried = (el: HTMLElement, natural: number) => {
    Object.defineProperty(el, 'offsetTop', {
      configurable: true,
      get: () => natural + (scroll > 0 ? 300 : 0),
    });
  };

  const setupPinnedLink = () => {
    document.body.innerHTML = `
      <div class="root"></div>
      <div class="pin"><a class="link"></a></div>
      <div class="end"></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyPin({ trigger: query('.pin'), endTrigger: query('.end') });
    controller.refresh();
    scrolls = [];

    return controller;
  };

  const setupInPageSticky = () => {
    document.body.innerHTML = `
      <div class="auth" style="position: sticky; top: 0px">
        <div class="root"><section class="scene"></section><section class="inside"></section></div>
        <section class="outside"></section>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    return controller;
  };

  // The same, with GSAP's class taken (a refresh, at 0 and back), and past GSAP's count of that
  // trip.
  const setupInPageStickyWithGsap = () => {
    const controller = setupInPageSticky();
    const { Cls } = makeClass({ rec: 0 });
    const vars = controller.createStickyTrigger({ trigger: query('.inside'), end: '+=100' });

    vars.onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    clock += 1000;
    scrolls = [];

    return { controller, Cls, vars };
  };

  it('resolveScrollPosition measures inside the page\'s own sticky element at 0, writing nothing to it', () => {
    const controller = setupInPageSticky();

    carried(query('.inside'), 100);

    expect(controller.resolveScrollPosition(query('.inside'), 'top top')).toBe(100);
    expect(scrolls).toEqual([0, 1200]);
    // As the author wrote it: never written to.
    expect(query('.auth').getAttribute('style')).toBe('position: sticky; top: 0px');
  });

  // The read forces a layout, which the element's own read then shares.
  it('reads the scroll with the instance\'s own wrappers unstuck', () => {
    const controller = setupInPageSticky();
    const stickyAtRead: number[] = [];

    controller.refresh();
    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => {
      stickyAtRead.push(Array.from(document.querySelectorAll<HTMLElement>('.auth *'))
        .filter(canStick).length);

      return scroll;
    });
    controller.resolveScrollPosition(query('.inside'), 'top top');

    expect(stickyAtRead.length).toBeGreaterThan(0);
    expect(stickyAtRead.every((count) => count === 0)).toBe(true);
  });

  // The pin keeps position:sticky for the read, but with no offset it can't be stuck.
  it('getScrollTop measures inside a pin it has reset without scrolling', () => {
    const controller = setupPinnedLink();

    StickyScrollTrigger.getScrollTop(query('.link'), [controller]);

    expect(scrolls).toEqual([]);
  });

  // The page's own sticky rule applies again there, and the read takes no offset off it.
  it('getScrollTop measures at 0 inside a pin whose refresh() threw', () => {
    document.body.innerHTML = `
      <style>.pin { position: sticky; top: 0px; }</style>
      <div class="root"></div>
      <div class="pin"><a class="link"></a></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyPin({ trigger: query('.pin'), end: () => 'max' });
    expect(() => controller.refresh()).toThrow();
    carried(query('.link'), 100);

    expect(StickyScrollTrigger.getScrollTop(query('.link'), [controller])).toBe(100);
  });

  // WebKit is slow to lay out a sticky pin inside another instance's nested levels.
  it('getScrollTop makes a pin relative for its read in WebKit only', () => {
    const controller = setupPinnedLink();
    const positions: string[] = [];

    Object.defineProperty(query('.link'), 'offsetTop', {
      get: () => {
        positions.push(query('.pin').style.position);

        return 0;
      },
    });

    StickyScrollTrigger.getScrollTop(query('.link'), [controller]);
    mockWebKit();
    StickyScrollTrigger.getScrollTop(query('.link'), [controller]);

    expect(positions).toEqual(['sticky', 'relative']);
    expect(query('.pin').style.position).toBe('sticky');
  });

  it('getScrollTop measures inside the page\'s own sticky element at 0', () => {
    const controller = setupInPageSticky();

    carried(query('.outside'), 100);

    expect(StickyScrollTrigger.getScrollTop(query('.outside'), [controller])).toBe(100);
    expect(scrolls).toEqual([0, 1200]);
  });

  it('doesn\'t scroll with nothing but the instance\'s own wrappers around what it measures', () => {
    const { controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    controller.resolveScrollPosition(query('.inside'), 'top top');

    expect(scrolls).toEqual([]);
  });

  it('doesn\'t scroll at 0', () => {
    const controller = setupInPageSticky();

    scroll = 0;
    controller.resolveScrollPosition(query('.inside'), 'top top');

    expect(scrolls).toEqual([]);
  });

  // GSAP counts the scroll event the trip to 0 and back fires as the page scrolling.
  it('scrolls to 0 again while GSAP counts its own trip', () => {
    const { controller, Cls } = setupInPageStickyWithGsap();

    controller.resolveScrollPosition(query('.inside'), 'top top');
    Cls.scrolling = true;
    controller.resolveScrollPosition(query('.inside'), 'top top');

    expect(scrolls).toEqual([0, 1200, 0, 1200]);
  });

  // A trigger callback on the first scroll after a pause runs before GSAP marks the scroll.
  it('doesn\'t scroll from inside GSAP\'s update', () => {
    const { controller, Cls } = setupInPageStickyWithGsap();

    Cls.isUpdating = true;
    controller.resolveScrollPosition(query('.inside'), 'top top');

    expect(scrolls).toEqual([]);
  });

  it('refresh() measures in place from inside GSAP\'s update with nothing else stuck around', () => {
    const { controller } = setup();
    const { Cls } = makeClass({ rec: 0 });

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' })
      .onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    scrolls = [];
    Cls.isUpdating = true;
    controller.refresh();

    expect(scrolls).toEqual([]);
  });

  // A trip to 0 would stop the user's scroll, so only the other instance's wrappers, the library's
  // own, are reset; a pin is the author's element and stays as it is. At 0 nothing is: GSAP
  // measures a wrapper stuck there as stuck too.
  it('doesn\'t scroll while the page scrolls, and resets only another instance\'s wrappers away from 0', async () => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <div class="otherRoot">
        <section class="otherScene"></section>
        <div class="pin"><section class="inPin"></section></div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const other = new StickyScrollTrigger(query('.otherRoot'));
    const { Cls } = makeClass({ rec: 0 });

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' })
      .onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' });
    other.createStickyPin({ trigger: query('.pin') });
    other.refresh();
    // The refresh's own scroll event is behind it.
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
    scrolls = [];

    const wrapper = query('.otherScene').parentElement!.parentElement!;
    const pinStyles: string[] = [];

    Object.defineProperty(query('.inPin'), 'offsetTop', {
      configurable: true,
      get: () => {
        pinStyles.push(query('.pin').style.position);

        return canStick(wrapper) ? 400 : 100;
      },
    });
    clock += 1000;
    Cls.scrolling = true;

    expect(controller.resolveScrollPosition(query('.inPin'), 'top top')).toBe(100);
    expect(scrolls).toEqual([]);
    expect(pinStyles).toEqual(['sticky']);
    expect(wrapper.style.position).toBe('sticky');

    scroll = 0;

    expect(controller.resolveScrollPosition(query('.inPin'), 'top top')).toBe(400);

    Cls.scrolling = false;

    expect(controller.resolveScrollPosition(query('.inPin'), 'top top')).toBe(400);
    expect(scrolls).toEqual([]);
    expect(pinStyles).toEqual(['sticky', 'sticky', 'sticky']);
  });

  it('refresh() measures at 0 and scrolls back', () => {
    const { controller } = setup();
    const seen: number[] = [];

    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        seen.push(window.scrollY);

        return '+=100';
      },
    });
    controller.refresh();

    expect(new Set(seen)).toEqual(new Set([0]));
    expect(scrolls[0]).toBe(0);
    expect(scrolls.at(-1)).toBe(1200);
  });

  // A trip to 0 would stop the scroll, and the instance resets its own wrappers itself.
  it('refresh() measures where the page is mid-scroll with nothing else stuck around', () => {
    const { controller } = setup();
    const { Cls } = makeClass({ rec: 0 });
    const seen: number[] = [];
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        seen.push(window.scrollY);

        return '+=100';
      },
    });

    vars.onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    scrolls = [];
    seen.length = 0;
    Cls.scrolling = true;
    controller.refresh();

    expect(new Set(seen)).toEqual(new Set([1200]));
    expect(scrolls).toEqual([]);
  });

  // The auto end reads .bar in the hidden cover's place.
  it('refresh() measures a stuck sibling after a hidden cover at 0, mid-scroll too', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section style="display: none"></section>
        <div class="bar" style="position: sticky; top: 0px"></div>
      </div>
    `;
    carried(query('.bar'), 700);

    const controller = new StickyScrollTrigger(query('.root'));
    const { Cls } = makeClass({ rec: 0 });
    const vars = controller.createOverlapScroll({ trigger: query('.base') });

    vars.onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    Cls.scrolling = true;
    controller.refresh();

    expect((vars.end as () => number)()).toBe(700);
  });

  // In place reads the same, so GSAP's count of the library's own trip needs no trip either.
  it('refresh() measures in place while GSAP counts the trip just made', () => {
    const { controller, Cls } = setupInPageStickyWithGsap();

    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="otherRoot"><section class="otherScene"></section></div>',
    );

    const other = new StickyScrollTrigger(query('.otherRoot'));

    other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' })
      .onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    controller.resolveScrollPosition(query('.inside'), 'top top');
    scrolls = [];
    Cls.scrolling = true;
    other.refresh();

    expect(scrolls).toEqual([]);
  });

  // The page it comes back to is still scrolling: a kill right after waits for the scroll to end.
  it('holds a kill right after refresh() went to 0 mid-scroll', async () => {
    const { controller, Cls, vars } = setupInPageStickyWithGsap();

    Cls.scrolling = true;
    controller.refresh();
    expect(scrolls).toEqual([0, 1200]);
    scrolls = [];
    vars.onKill?.(Object.create(Cls.prototype) as ScrollTrigger);
    await flushMicrotasks();

    expect(livePaddings()).toHaveLength(2);
    expect(scrolls).toEqual([]);
    controller.destroy();
  });

  // jsdom always runs the scroll-margin ramp in its JS form, which a scrollIntoView right after
  // refresh() reads before any scroll event.
  it('writes the JS ramp for the scroll refresh() goes back to', () => {
    document.body.innerHTML = `
      <div class="auth" style="position: sticky; top: 0px">
        <div class="root"><section class="scene"></section><section id="target"></section></div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    controller.refresh();

    const host = Array.from(document.querySelectorAll<HTMLElement>('*'))
      .find((el) => el.getAttributeNames().some((name) => name.startsWith('data-sst')))!;
    const id = host.getAttributeNames().find((name) => name.startsWith('data-sst'))!.slice(5);

    expect(scrolls).toEqual([0, 1200]);
    // The scene's whole dwell is behind a scroll of 1200.
    expect(host.style.getPropertyValue(`--${id}-c0`)).toBe('100px');
  });

  // A kill's catch-up keeps the content: the page goes back short of where refresh() started.
  it('writes the JS ramp for the scroll a kill\'s catch-up keeps', () => {
    document.body.innerHTML = `
      <div class="root"><section class="s0"></section><section class="s1"></section><section id="target"></section></div>
    `;
    Object.defineProperty(query('.s1'), 'offsetTop', { configurable: true, get: () => 1150 });

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = ['.s0', '.s1'].map((trigger) => controller.createStickyTrigger({ trigger, end: '+=100' }));

    controller.refresh();
    vars[0].onKill?.(makeFakeSelf());
    scrolls = [];
    controller.refresh();

    const host = Array.from(document.querySelectorAll<HTMLElement>('*'))
      .find((el) => el.getAttributeNames().some((name) => name.startsWith('data-sst')))!;
    const id = host.getAttributeNames().find((name) => name.startsWith('data-sst'))!.slice(5);

    expect(scrolls).toEqual([0, 1100]);
    expect(host.style.getPropertyValue(`--${id}-c0`)).toBe('0px');
  });

  // As outside a trip: the browser's anchoring may have kept the content already.
  it('goes back to the scroll it started from when the kept one is within half a pixel', () => {
    document.body.innerHTML = `
      <div class="root"><section class="s0"></section><section class="s1"></section></div>
    `;
    Object.defineProperty(query('.s1'), 'offsetTop', { configurable: true, get: () => 1150 });

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = ['.s0', '.s1'].map((trigger) => controller.createStickyTrigger({ trigger, end: '+=100' }));

    scroll = 1200.4;
    controller.refresh();
    vars[1].onKill?.(makeFakeSelf());
    scrolls = [];
    controller.refresh();

    expect(scrolls).toEqual([0, 1200.4]);
  });

  it('doesn\'t scroll for a refresh() with nothing to measure', () => {
    const controller = setupInPageSticky();
    const empty = new StickyScrollTrigger(query('.inside'));

    controller.refresh();
    scrolls = [];
    empty.refresh();

    expect(scrolls).toEqual([]);
  });

  // A GSAP refresh goes back to its record once it has measured, in the middle of refresh()'s.
  it('reads at 0 again after a function that scrolled', () => {
    const { controller } = setup();
    const seen: number[] = [];

    controller.createStickyTrigger({
      trigger: query('.scene'),
      start: () => {
        window.scrollTo({ top: 1200, behavior: 'instant' });

        return 'top top';
      },
      end: () => {
        seen.push(window.scrollY);

        return '+=100';
      },
    });
    controller.refresh();

    expect(new Set(seen)).toEqual(new Set([0]));
  });

  it('reads at 0 again after an end function that scrolled', () => {
    const { controller } = setup();
    const seen: number[] = [];

    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        window.scrollTo({ top: 1200, behavior: 'instant' });

        return '+=100';
      },
    });
    controller.createStickyTrigger({
      trigger: query('.inside'),
      end: () => {
        seen.push(window.scrollY);

        return '+=100';
      },
    });
    controller.refresh();

    expect(new Set(seen)).toEqual(new Set([0]));
  });

  for (const site of ['cover start', 'cover end', 'pin start', 'pin end']) {
    it(`reads at 0 again after a ${site} function that scrolled`, () => {
      document.body.innerHTML = `
        <div class="root">
          <section class="scene"></section>
          <section class="under"></section>
          <section class="cover"></section>
        </div>
        <section class="pin"></section>
        <section class="lastPin"></section>
      `;

      const controller = new StickyScrollTrigger(query('.root'));
      const seen: number[] = [];

      const scrolling = <T>(value: T) => () => {
        window.scrollTo({ top: 1200, behavior: 'instant' });

        return value;
      };

      controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
      controller.createOverlapScroll({
        trigger: query('.under'),
        cover: query('.cover'),
        ...(site === 'cover start' ? { start: scrolling('bottom bottom') } : {}),
        ...(site === 'cover end' ? { end: scrolling('+=100') } : {}),
      });
      controller.createStickyPin({
        trigger: query('.pin'),
        ...(site === 'pin start' ? { start: scrolling('top top') } : {}),
        ...(site === 'pin end' ? { end: scrolling('bottom top') } : {}),
      });
      controller.createStickyPin({
        trigger: query('.lastPin'),
        end: () => {
          seen.push(window.scrollY);

          return 'bottom top';
        },
      });
      controller.refresh();

      expect(new Set(seen)).toEqual(new Set([0]));
    });
  }

  // GSAP scrolls to 0 only after its whole refreshInit dispatch, so the listeners after the layer
  // handler see its record.
  it('measures at 0 inside GSAP\'s refresh and goes back to GSAP\'s record', () => {
    const { controller } = setup();
    const { Cls, gsapRefresh } = makeClass({ rec: 1200 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const seen: number[] = [];
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        seen.push(window.scrollY);

        return '+=100';
      },
    });

    Cls.addEventListener('refreshInit', () => vars.onRefreshInit?.(self));
    gsapRefresh(true);

    expect(new Set(seen)).toEqual(new Set([0]));
    expect(scrolls).toEqual([0, 1200]);
  });

  // GSAP goes back to its record, then runs every trigger's onRefresh before its 'refresh' event.
  it('measures at 0 again once GSAP\'s refresh has gone back to its record', () => {
    document.body.innerHTML = `
      <div class="auth" style="position: sticky; top: 0px">
        <div class="root"><section class="scene"></section><section class="inside"></section></div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const { Cls } = makeClass({ rec: 1200 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    carried(query('.inside'), 100);
    Cls.isRefreshing = true;
    vars.onRefreshInit?.(self);
    window.scrollTo({ top: 1200, behavior: 'instant' });

    const position = controller.resolveScrollPosition(query('.inside'), 'top top');

    Cls.isRefreshing = false;

    // 100 at 0, plus the Scene's dwell; 300 more as it sits.
    expect(position).toBe(200);
  });

  // The catch-up keeps the content at the scroll it is at; only the measurement after it reads at
  // 0.
  it('runs a kill\'s catch-up inside GSAP\'s refresh where the scroll is', () => {
    document.body.innerHTML = `
      <div class="auth" style="position: sticky; top: 0px">
        <div class="root"><section class="s1"></section><section class="s2"></section></div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const { Cls } = makeClass({ rec: 1200 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const vars = ['.s1', '.s2'].map((trigger) => controller.createStickyTrigger({ trigger, end: '+=100' }));

    vars[0].onRefreshInit?.(self);
    scrolls = [];
    vars[1].onKill?.(self);
    Cls.isRefreshing = true;
    vars[0].onRefreshInit?.(self);
    Cls.isRefreshing = false;

    // Back to the record the catch-up moved up by the dwell taken out.
    expect(scrolls).toEqual([0, 1100]);
  });

  it('writes the JS ramp for GSAP\'s record a kill\'s catch-up moved inside GSAP\'s refresh', () => {
    document.body.innerHTML = `
      <div class="auth" style="position: sticky; top: 0px">
        <div class="root"><section class="s0"></section><section class="s1"></section><section id="target"></section></div>
      </div>
    `;
    Object.defineProperty(query('.s1'), 'offsetTop', { configurable: true, get: () => 1150 });

    const controller = new StickyScrollTrigger(query('.root'));
    const { Cls } = makeClass({ rec: 1200 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const vars = ['.s0', '.s1'].map((trigger) => controller.createStickyTrigger({ trigger, end: '+=100' }));

    vars[1].onRefreshInit?.(self);
    vars[0].onKill?.(self);
    Cls.isRefreshing = true;
    vars[1].onRefreshInit?.(self);
    Cls.isRefreshing = false;

    const host = Array.from(document.querySelectorAll<HTMLElement>('*'))
      .find((el) => el.getAttributeNames().some((name) => name.startsWith('data-sst')))!;
    const id = host.getAttributeNames().find((name) => name.startsWith('data-sst'))!.slice(5);

    expect(scroll).toBe(1100);
    expect(host.style.getPropertyValue(`--${id}-c0`)).toBe('0px');
  });

  // From an onRefresh, after GSAP has measured and gone back to its record: nothing would scroll
  // back from 0 again.
  it('leaves the scroll where GSAP went back to for a function run after GSAP has measured', () => {
    const { controller } = setup();
    const { Cls, gsapRefresh } = makeClass({ rec: 1200 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    let nest = false;
    const vars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        if (nest) {
          nest = false;
          gsapRefresh(true);
          Cls.isRefreshing = true;
        }

        return '+=100';
      },
    });

    Cls.isRefreshing = true;
    vars.onRefreshInit?.(self);
    window.scrollTo({ top: 1200, behavior: 'instant' });
    nest = true;
    controller.refresh();
    Cls.isRefreshing = false;

    expect(scroll).toBe(1200);
  });

  // The measurement's way back stays the page's, wherever the function scrolled to.
  it('reads at 0 after a function that scrolled while another instance is armed', () => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <div class="otherRoot"><section class="otherScene"></section></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const other = new StickyScrollTrigger(query('.otherRoot'));
    const seen: number[] = [];
    let armed = false;

    controller.createStickyTrigger({
      trigger: query('.scene'),
      start: () => {
        if (armed) {
          armed = false;
          window.scrollTo({ top: 1200, behavior: 'instant' });
        }

        return 'top top';
      },
      end: () => {
        seen.push(window.scrollY);

        return '+=100';
      },
    });
    other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' });
    armed = true;
    controller.refresh();

    expect(new Set(seen)).toEqual(new Set([0]));
    expect(scroll).toBe(1200);
  });

  it('reads at 0 in a function after it scrolled', () => {
    document.body.innerHTML = `
      <div class="auth" style="position: sticky; top: 0px">
        <div class="root"><section class="scene"></section><section class="inside"></section></div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const read: number[] = [];
    let armed = false;

    carried(query('.inside'), 100);
    controller.createStickyTrigger({
      trigger: query('.scene'),
      start: () => {
        if (armed) {
          armed = false;
          window.scrollTo({ top: 1200, behavior: 'instant' });
          read.push(StickyScrollTrigger.getScrollTop(query('.inside'), [controller]));
        }

        return 'top top';
      },
      end: '+=100',
    });
    armed = true;
    controller.refresh();

    expect(read).toEqual([100]);
    expect(scroll).toBe(1200);
  });

  it('doesn\'t scroll inside GSAP\'s refresh from the top', () => {
    const { controller } = setup();
    const { Cls, gsapRefresh } = makeClass({ rec: 0 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    scroll = 0;
    Cls.addEventListener('refreshInit', () => vars.onRefreshInit?.(self));
    gsapRefresh(true);

    expect(scrolls).toEqual([]);
  });
});

describe('createResolvedTrigger()', () => {
  it('returns Vars that includes pass-through options like trigger/scrub as-is', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const vars = controller.createResolvedTrigger({
      trigger,
      start: 'top 80%',
      end: 'top 30%',
      scrub: true,
    });

    expect(vars.trigger).toBe(trigger);
    expect(vars.scrub).toBe(true);
  });

  it('rejects pin/scroller/horizontal at runtime, not just the type level', () => {
    const { query, controller } = setup();

    expect(() => controller.createResolvedTrigger({
      trigger: query('.inside'),
      start: 'top 80%',
      end: 'top 30%',
      // @ts-expect-error scroller isn't supported (documentTop/innerHeight assume window)
      scroller: document.body,
    })).toThrow('createResolvedTrigger: scroller is not supported here');
  });

  // GSAP's own defaults for a trigger that doesn't pin, which is every trigger here.
  it('defaults start to \'top bottom\' and end to \'bottom top\'', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    // Off 0: an end at exactly 0 comes back as 0.001.
    placeAt(trigger, 300);

    const vars = controller.createResolvedTrigger({ trigger });

    expect((vars.start as () => number)()).toBe(controller.resolveScrollPosition(trigger, 'top bottom'));
    expect((vars.end as () => number)()).toBe(controller.resolveScrollPosition(trigger, 'bottom top'));
  });

  // A Scene layer freezing at 0 for '+=500' holds back endTrigger, placed below it, but not
  // trigger, which reaches the top as that freeze starts. So end picks up the dwell only if it
  // resolves against endTrigger.
  it('when endTrigger is given, end is resolved relative to endTrigger, not trigger', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="trigger"></section>
        <section class="between"></section>
        <section class="endTrigger"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const trigger = query('.trigger');
    const endTrigger = query('.endTrigger');

    placeAt(endTrigger, 100);
    controller.createStickyTrigger({ trigger: query('.between'), end: '+=500' });
    controller.refresh();

    const vars = controller.createResolvedTrigger({
      trigger,
      start: 'top top',
      end: 'top top',
      endTrigger,
    });
    const startValue = (vars.start as () => number)();
    const endValue = (vars.end as () => number)();

    expect(endValue - startValue).toBe(600);
  });

  // The default end belongs to endTrigger too, so it picks up the same dwell the test above
  // measures.
  it('resolves the default end relative to endTrigger', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="trigger"></section>
        <section class="between"></section>
        <section class="endTrigger"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const trigger = query('.trigger');
    const endTrigger = query('.endTrigger');

    placeAt(endTrigger, 100);
    controller.createStickyTrigger({ trigger: query('.between'), end: '+=500' });
    controller.refresh();

    const vars = controller.createResolvedTrigger({ trigger, endTrigger });

    expect((vars.end as () => number)()).toBe(600);
    expect(controller.resolveScrollPosition(trigger, 'bottom top')).toBe(0);
  });

  // A dwell end counts from the resolved start and ignores endTrigger, matching GSAP and the
  // pin path. resolveScrollPosition has no dwell branch, so this used to resolve against
  // endTrigger, landing at its top edge plus the offset.
  it('resolves a dwell end as that distance past start, ignoring endTrigger', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="trigger"></section>
        <section class="between"></section>
        <section class="endTrigger"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const trigger = query('.trigger');
    const endTrigger = query('.endTrigger');

    // A dwelling Scene layer between trigger and endTrigger moves a position-clause end
    // resolved against endTrigger by 500 (see the tests above); a dwell end must not shift.
    controller.createStickyTrigger({ trigger: query('.between'), end: '+=500' });
    controller.refresh();

    const vars = controller.createResolvedTrigger({
      trigger,
      start: 'top top',
      end: '+=300',
      endTrigger,
    });

    expect((vars.end as () => number)() - (vars.start as () => number)()).toBe(300);
  });

  // A '%' dwell scales against the viewport, not endTrigger's own height, which jsdom reports as
  // 0. resolveScrollPosition's position-clause path would have used that height instead.
  it('scales a percent dwell end against the viewport', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const vars = controller.createResolvedTrigger({ trigger, start: 'top top', end: '+=100%' });

    expect((vars.end as () => number)() - (vars.start as () => number)()).toBe(window.innerHeight);
  });

  // A negative one is left for GSAP to clamp.
  it('reads a dwell end written with an exponent or a sign', () => {
    const { query, controller } = setup();

    const span = (end: string) => {
      const vars = controller.createResolvedTrigger({ trigger: query('.inside'), start: 'top top', end });

      return (vars.end as () => number)() - (vars.start as () => number)();
    };

    expect(span('+=1e2')).toBe(100);
    expect(span('+=-28')).toBe(-28);
  });

  it('hands GSAP 0.001 for an end at exactly 0, written or resolved', () => {
    const { query, controller } = setup();
    const end = (options: CreateResolvedTriggerOptions) => (
      controller.createResolvedTrigger(options).end as () => number
    )();

    expect(end({ trigger: '.inside', end: 'top top' })).toBe(0.001);
    expect(end({ trigger: '.inside', start: 'top top', end: '+=0' })).toBe(0.001);

    // Placed off 0, so an end function that swaps a written 0 for trigger's 'bottom top' (300
    // here) can't pass.
    placeAt(query('.scene'), 300);

    expect(end({ trigger: '.scene', end: 0 })).toBe(0.001);
    expect(end({ trigger: '.scene', end: () => 0 })).toBe(0.001);
  });

  it('resolves start: \'max\' to the max scroll, as resolveScrollPosition does', () => {
    const { query, controller } = setup();
    const vars = controller.createResolvedTrigger({
      trigger: query('.inside'),
      start: 'max',
      end: '+=100',
    });

    controller.refresh();
    vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockReturnValue(3000);

    try {
      expect((vars.start as () => number)()).toBe(3000 - window.innerHeight);
      expect((vars.end as () => number)()).toBe(3000 - window.innerHeight + 100);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// createStickyPin is a mechanism completely independent of Scene/Cover layers (the layers array,
// GSAP start/end computation): it never involves GSAP at all and is implemented with plain
// position:sticky alone. jsdom has no layout, so the actual top/height numbers (px)
// can't be verified here (that's e2e's job). This only checks DOM building/teardown
// and exceptions around registration.
describe('createStickyPin()', () => {
  it('rejects pin/scroller/horizontal at runtime, not just the type level', () => {
    const { query, controller } = setup();

    expect(() => controller.createStickyPin({
      trigger: query('.inside'),
      endTrigger: query('.scene'),
      // @ts-expect-error pin isn't allowed since sticky handles pinning
      pin: true,
    })).toThrow('createStickyPin: pin is not supported here');
  });

  // The reserved height is outer's own natural height, which jsdom has no layout to produce. A
  // stylesheet rule on outer stands in for one, leaving the plumbing as what this can check: that
  // the measured height reaches outer's inline style intact, fractional part and all, and that it's
  // taken again on each refresh().
  const styleOuter = (height: string) => {
    // The pin's outer is the only div directly inside .root: .scene and .inside are sections, and
    // .inside has moved inside the wrappers by the time this matters.
    document.head.innerHTML = `<style>.root > div { height: ${height} }</style>`;
  };

  it('writes the height it measures on outer, keeping the fraction, and re-measures each refresh()', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    styleOuter('112.5px');
    controller.createStickyPin({ trigger, endTrigger: query('.scene') });
    controller.refresh();

    const outer = pinOuter(trigger);

    expect(outer.style.height).toBe('112.5px');

    styleOuter('60px');
    controller.refresh();

    expect(outer.style.height).toBe('60px');
  });

  // Throwing inside fitPinBoxes, and after it has written a box that's no longer an item's.
  it.each([
    ['reading the item\'s box', (trigger: HTMLElement) => {
      trigger.getClientRects = () => {
        throw new Error('read failed');
      };
    }],
    ['reading outer\'s height', (trigger: HTMLElement) => {
      trigger.getClientRects = () => [] as unknown as DOMRectList;
      Object.defineProperty(pinOuter(trigger), 'offsetHeight', {
        get: () => {
          throw new Error('read failed');
        },
      });
    }],
  ])('puts outer back whole, and inner\'s height, when %s throws', (_, sabotage) => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    styleOuter('112.5px');
    query('.root').style.display = 'flex';
    trigger.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
    controller.createStickyPin({ trigger, endTrigger: query('.scene') });
    controller.refresh();

    const inner = pinInner(trigger);
    const outer = inner.parentElement!;
    const before = [outer.getAttribute('style'), inner.style.height];

    expect(outer.style.width).toBe('0px');

    trigger.style.order = '3';
    sabotage(trigger);

    expect(() => controller.refresh()).toThrow('read failed');
    expect([outer.getAttribute('style'), inner.style.height]).toEqual(before);
  });

  // A dwell end is the one pin arithmetic jsdom can check in full: the distance comes from the
  // value and the viewport, never from an element's height or position, all of which it reports
  // as 0. The spacer is that distance plus trigger's own height (0 here).
  describe('a dwell end', () => {
    it('resolves \'+=100%\' against the viewport, not the endTrigger', () => {
      const { query, controller } = setup();
      const trigger = query('.inside');

      controller.createStickyPin({ trigger, endTrigger: query('.scene'), end: '+=100%' });
      controller.refresh();

      // Read as a position clause instead, the '%' would resolve against the endTrigger's own
      // height, which is 0 here, collapsing the spacer.
      expect(pinInner(trigger).style.height).toBe(`${window.innerHeight}px`);
    });

    // The distance counts from where the pin engages, which the top option moves, so it stays a
    // hold of exactly 400px rather than 400 plus the offset.
    it('counts the distance from where the pin engages, not from trigger\'s own top', () => {
      const { query, controller } = setup();
      const trigger = query('.inside');

      controller.createStickyPin({ trigger, endTrigger: query('.scene'), top: 30, end: '+=400' });
      controller.refresh();

      expect(trigger.style.top).toBe('30px');
      expect(pinInner(trigger).style.height).toBe('400px');
    });

    it('extends the range by trigger\'s bottom margin', () => {
      const { query, controller } = setup();
      const trigger = query('.inside');

      trigger.style.marginBottom = '50px';
      controller.createStickyPin({ trigger, endTrigger: query('.scene'), end: '+=400' });
      controller.refresh();

      expect(pinInner(trigger).style.height).toBe('450px');
    });

    // With a top of 30, '+=1e2' gives 100px as a dwell and 130px as a clause. #planPinLayers
    // keeps the range at 0 or more on its own, so the negative one only shows that it parses.
    it('reads a dwell end written with an exponent or a sign', () => {
      const { query, controller } = setup();

      controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene'), top: 30, end: '+=1e2' });
      controller.createStickyPin({ trigger: query('.scene'), end: '+=-28' });
      controller.refresh();

      expect(pinInner(query('.inside')).style.height).toBe('100px');
      expect(pinInner(query('.scene')).style.height).toBe('0px');
    });
  });

  // Released before it engages, the pin still gets trigger's own height as its range, so a
  // percentage on trigger doesn't collapse to 0.
  it('keeps the range at trigger\'s own height when the pin releases before it engages', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    trigger.style.cssText = 'height: 120px; margin-bottom: 10px';
    Object.defineProperty(trigger, 'offsetHeight', { configurable: true, get: () => 120 });
    controller.createStickyPin({ trigger, end: 'top bottom' });
    controller.refresh();

    expect(pinInner(trigger).style.height).toBe('130px');
    expect(trigger.style.top).toBe('auto');
  });

  // How long a pin against itself holds depends on layout, so the duration is e2e's job.
  it('accepts a pin with neither endTrigger nor end', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    expect(() => controller.createStickyPin({ trigger })).not.toThrow();
    expect(() => controller.refresh()).not.toThrow();
    expect(trigger.style.position).toBe('sticky');
  });

  // Unlike the pin's natural top/height (which depends on layout, unavailable in jsdom),
  // the `top` option is a plain passthrough to commitSticky via resolveMaybeFn,
  // so the exact CSS value it writes can be verified here without layout. A negative one pins
  // above the viewport's top edge. The dwell gives the pin something to hold for.
  it('writes the top option as trigger.style.top once refresh() runs', () => {
    const { query, controller } = setup();

    controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene'), top: 39 });
    controller.createStickyPin({ trigger: query('.outside'), end: '+=100', top: -30 });
    controller.refresh();

    expect(query('.inside').style.top).toBe('39px');
    expect(query('.outside').style.top).toBe('-30px');
  });

  it('writes top: auto while the pin has less than a pixel to hold for', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    let end = '+=0.9';

    controller.createStickyPin({ trigger, end: () => end });
    controller.refresh();

    expect(trigger.style.position).toBe('sticky');
    expect(trigger.style.top).toBe('auto');

    end = '+=1';
    controller.refresh();

    expect(trigger.style.top).toBe('0px');
  });

  // The top goes into a clause as written ('top 5.551115123125783e-17px'), so a computed one that
  // prints in exponent form has to parse.
  it('takes a computed top that prints in exponent form', () => {
    const { query, controller } = setup();

    controller.createStickyPin({ trigger: query('.inside'), end: '+=100', top: 0.1 + 0.2 - 0.3 });
    controller.refresh();

    expect(parseFloat(query('.inside').style.top)).toBeCloseTo(0);
  });

  // A start clause resolves to a plain CSS top too, so it's verifiable here for the same reason.
  // With every element height 0, only the viewport side of the clause remains (window.innerHeight,
  // via measureViewportHeight's fallback).
  it('resolves a start clause into trigger.style.top', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    controller.createStickyPin({ trigger, endTrigger: query('.scene'), start: 'top 20%' });
    controller.refresh();

    expect(parseFloat(trigger.style.top)).toBeCloseTo(window.innerHeight * 0.2);
  });

  it('re-evaluates a function-valued start on every refresh()', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    let offset = 10;

    controller.createStickyPin({
      trigger,
      endTrigger: query('.scene'),
      start: () => `top ${offset}px`,
    });
    controller.refresh();

    expect(trigger.style.top).toBe('10px');

    offset = 25;
    controller.refresh();

    expect(trigger.style.top).toBe('25px');
  });

  it('throws when both start and top are given', () => {
    const { query, controller } = setup();

    expect(() =>
      controller.createStickyPin({
        trigger: query('.inside'),
        endTrigger: query('.scene'),
        start: 'top top',
        top: 20,
      })).toThrow(/accepts either start or top, not both/);
  });

  // Reserving the bare-number slot for GSAP's meaning is what leaves a pin no way to spell a px
  // distance in `start`, so the error points at the option that covers it. A fresh controller per
  // spelling, since the first pin keeps throwing on every later refresh().
  it('throws on an absolute start, in both spellings GSAP reads as absolute, pointing at top', () => {
    const fromNumber = setup();

    fromNumber.controller.createStickyPin({
      trigger: fromNumber.query('.inside'),
      endTrigger: fromNumber.query('.scene'),
      start: 20,
    });

    expect(() => fromNumber.controller.refresh())
      .toThrow(/start "20" is an absolute scroll position[\s\S]*top: 20/);

    const fromString = setup();

    fromString.controller.createStickyPin({
      trigger: fromString.query('.inside'),
      endTrigger: fromString.query('.scene'),
      start: '20',
    });

    expect(() => fromString.controller.refresh())
      .toThrow(/start "20" is an absolute scroll position[\s\S]*top: 20/);
  });

  // Only a value that is nothing but a number is absolute; every clause spelling resolves exactly
  // as GSAP resolves it, including the one-token forms that name the element's own side. Locking
  // the boundary down here keeps a later change from moving a spelling across it unnoticed.
  it('resolves every clause spelling the way GSAP does', () => {
    const { query, controller } = setup();
    const tops: Record<string, string> = {};

    ([['a', 'top 20'], ['b', 'top 20px'], ['c', '20px'], ['d', '20 top']] as const)
      .forEach(([key, start]) => {
        document.body.insertAdjacentHTML('beforeend', `<div class="pin-${key}"></div>`);

        const trigger = query(`.pin-${key}`);

        controller.createStickyPin({ trigger, end: '+=100', start });
        controller.refresh();

        tops[key] = trigger.style.top;
      });

    expect(tops).toEqual({
      a: '20px', // viewport side, px suffix omitted
      b: '20px', // viewport side, explicit (and ignored) px suffix
      c: '-20px', // one token with a unit: the element's own side, viewport side defaulting to top
      d: '-20px', // two tokens: element side 20, viewport side top
    });
  });

  // A plain value is rejected at registration, where a function-valued one can only be caught once
  // refresh() calls it. The rejected registration never reaches #pinLayers, so the same trigger is
  // free for the second half.
  it('throws on a non-finite top, whether given plainly or returned by a function', () => {
    const { query, controller } = setup();

    expect(() =>
      controller.createStickyPin({
        trigger: query('.inside'),
        endTrigger: query('.scene'),
        top: Number.NaN,
      })).toThrow(/top must be a finite number/);

    controller.createStickyPin({
      trigger: query('.inside'),
      endTrigger: query('.scene'),
      top: () => Number.POSITIVE_INFINITY,
    });

    expect(() => controller.refresh()).toThrow(/top must be a finite number/);
  });

  it('never restructures the DOM before refresh() (registration alone does nothing)', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const originalParent = trigger.parentElement;

    controller.createStickyPin({ trigger, endTrigger: query('.scene') });

    expect(trigger.parentElement).toBe(originalParent);
    expect(trigger.style.position).not.toBe('sticky');
  });

  it('throws when the same trigger is registered twice', () => {
    const { query, controller } = setup();

    controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene') });

    expect(() =>
      controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene') })).toThrow(/<section\.inside> is already registered as a pin trigger/);
  });

  it('throws when registering after destroy()', () => {
    const { query, controller } = setup();

    controller.destroy();

    expect(() =>
      controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene') })).toThrow(/cannot register a new pin after destroy\(\)/);
  });

  it('destroy() tears down outer/inner and returns trigger to its original position', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const originalParent = trigger.parentElement;

    controller.createStickyPin({ trigger, endTrigger: query('.scene') });
    controller.refresh();

    controller.destroy();

    expect(trigger.parentElement).toBe(originalParent);
    expect(trigger.style.position).toBe('');
    expect(trigger.style.top).toBe('');
  });

  // A pin's trigger belongs to the caller and may already carry inline position/top of its own.
  // The value is captured when the pin first wraps trigger, not back at registration, so a change
  // made in between is what comes back.
  it('destroy() puts the caller\'s own inline position and top back', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    trigger.style.position = 'relative';
    trigger.style.top = '8px';

    controller.createStickyPin({ trigger, endTrigger: query('.scene'), top: 39 });

    trigger.style.top = '24px';

    controller.refresh();

    expect(trigger.style.position).toBe('sticky');

    controller.destroy();

    expect(trigger.style.position).toBe('relative');
    expect(trigger.style.top).toBe('24px');
  });

  it('is not wrapped twice even after multiple refresh() calls', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    controller.createStickyPin({ trigger, endTrigger: query('.scene') });

    controller.refresh();
    controller.refresh();

    const inner = pinInner(trigger);
    const outer = inner.parentElement!;

    // If it were wrapped twice, outer's own parent would show the same nesting again,
    // so confirming outer is a direct child of root shows it's only wrapped once.
    expect(outer.parentElement).toBe(query('.root'));
  });
});

// Unlike Scene/Cover layers, createStickyPin's returned Vars uses onKill/onRefreshInit for
// pinLayers-specific cleanup and auto-refresh binding. A pin wraps/unwraps independently without
// going through the shared container, so the DOM teardown is synchronous; only the re-measure it
// forces on the layers below goes through scheduleCatchUp's batch.
describe('createStickyPin\'s onKill/onRefreshInit', () => {
  const fakeSelf = makeFakeSelf();

  it('onKill restores the DOM immediately without waiting for destroy(), and removes it from pinLayers too', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const originalParent = trigger.parentElement;
    const vars = controller.createStickyPin({ trigger, endTrigger: query('.scene') });

    controller.refresh();
    expect(trigger.style.position).toBe('sticky');

    vars.onKill?.(fakeSelf);

    expect(trigger.parentElement).toBe(originalParent);
    expect(trigger.style.position).toBe('');
  });

  it('onKill puts the caller\'s own inline position and top back', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    trigger.style.position = 'relative';
    trigger.style.top = '8px';

    const vars = controller.createStickyPin({ trigger, endTrigger: query('.scene'), top: 39 });

    controller.refresh();
    vars.onKill?.(fakeSelf);

    expect(trigger.style.position).toBe('relative');
    expect(trigger.style.top).toBe('8px');
  });

  it('onKill puts an !important inline top back as one', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    trigger.style.setProperty('top', '8px', 'important');

    const vars = controller.createStickyPin({ trigger, endTrigger: query('.scene'), top: 39 });

    controller.refresh();

    expect(trigger.style.top).toBe('39px');

    vars.onKill?.(fakeSelf);

    expect(trigger.style.cssText).toBe('top: 8px !important;');
  });

  it('a first refresh() that throws leaves an !important inline top as it was', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    trigger.style.setProperty('top', '8px', 'important');
    controller.createStickyPin({ trigger, endTrigger: query('.scene'), end: 'max' });

    expect(() => controller.refresh()).toThrow(/'max'/);
    expect(trigger.style.cssText).toBe('top: 8px !important;');
  });

  it('getScrollTop() keeps an !important top set while the pin holds its trigger', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const outside = document.createElement('div');

    document.body.append(outside);
    controller.createStickyPin({ trigger, endTrigger: query('.scene'), top: 39 });
    controller.refresh();
    trigger.style.setProperty('top', '8px', 'important');
    StickyScrollTrigger.getScrollTop(outside, [controller]);

    expect(trigger.style.top).toBe('8px');
    expect(trigger.style.getPropertyPriority('top')).toBe('important');
  });

  // The ordinary teardown order is destroy(), then killing the ScrollTriggers, so onKill runs on
  // a pin destroy() has already unwrapped.
  it('onKill after destroy() leaves the trigger\'s inline position alone', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const vars = controller.createStickyPin({ trigger, endTrigger: query('.scene'), top: 39 });

    controller.refresh();
    controller.destroy();

    trigger.style.position = 'fixed';
    trigger.style.top = '12px';

    vars.onKill?.(fakeSelf);

    expect(trigger.style.position).toBe('fixed');
    expect(trigger.style.top).toBe('12px');
  });

  it('also calls the user\'s onKill callback', () => {
    const { query, controller } = setup();
    let called = false;
    const vars = controller.createStickyPin({
      trigger: query('.inside'),
      endTrigger: query('.scene'),
      onKill: () => {
        called = true;
      },
    });

    controller.refresh();
    vars.onKill?.(fakeSelf);

    expect(called).toBe(true);
  });

  // jsdom has no layout, so this can't check the moved freeze windows (see the note at the top
  // of this file); e2e's pinKillRemeasure.html covers the numbers.
  it('onKill schedules a re-measure of the layers below', async () => {
    const { query, controller } = setup();
    const vars = controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene') });
    // The layer below evaluates its start once per re-measure.
    const remeasures = vi.fn(() => '0 0');

    controller.createStickyTrigger({
      trigger: query('.root').appendChild(document.createElement('section')),
      start: remeasures,
    });
    controller.refresh();
    remeasures.mockClear();
    vars.onKill?.(fakeSelf);
    await flushMicrotasks();

    expect(remeasures).toHaveBeenCalledTimes(1);
    expect(FakeScrollTrigger.refresh).toHaveBeenCalledTimes(1);
  });

  // The batch refreshes GSAP for the triggers left, as a last Scene layer's kill does.
  it('the last pin\'s kill still refreshes GSAP', async () => {
    const { query, controller } = setup();
    const vars = controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene') });

    controller.refresh();
    vars.onKill?.(fakeSelf);
    await flushMicrotasks();

    expect(FakeScrollTrigger.refresh).toHaveBeenCalledTimes(1);
  });

  // A pin killed before any refresh() never wrapped trigger, so nothing below it moved.
  it('onKill on a pin that was never built schedules nothing', async () => {
    const { query, controller } = setup();
    const vars = controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene') });
    const remeasures = vi.fn(() => '0 0');

    controller.createStickyTrigger({
      trigger: query('.root').appendChild(document.createElement('section')),
      start: remeasures,
    });
    vars.onKill?.(fakeSelf);
    await flushMicrotasks();

    expect(remeasures).not.toHaveBeenCalled();
    expect(FakeScrollTrigger.refresh).not.toHaveBeenCalled();
  });

  it('pins killed in the same task share one re-measure', async () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="p1"></section>
        <section class="p2"></section>
        <section class="scene"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = [
      controller.createStickyPin({ trigger: query('.p1'), endTrigger: query('.scene') }),
      controller.createStickyPin({ trigger: query('.p2'), endTrigger: query('.scene') }),
    ];
    const remeasures = vi.fn(() => '0 0');

    controller.createStickyTrigger({ trigger: query('.scene'), start: remeasures });
    controller.refresh();
    remeasures.mockClear();
    vars.forEach((entry) => {
      entry.onKill?.(fakeSelf);
    });
    await flushMicrotasks();

    expect(remeasures).toHaveBeenCalledTimes(1);
  });

  it('calling onRefreshInit runs refresh() and builds the pin', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');
    const vars = controller.createStickyPin({ trigger, endTrigger: query('.scene') });

    vars.onRefreshInit?.(makeOwnClassSelf());

    expect(trigger.style.position).toBe('sticky');
  });

  // A pin gets its own refresh() like a Scene layer does, so dispatching to the second pin
  // alone still pins it.
  it('a pin other than the first still calls refresh()', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="p1"></section>
        <section class="p2"></section>
        <section class="scene"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const p2 = query('.p2');

    controller.createStickyPin({ trigger: query('.p1'), endTrigger: query('.scene') });

    const vars2 = controller.createStickyPin({ trigger: p2, endTrigger: query('.scene') });

    vars2.onRefreshInit?.(makeOwnClassSelf());

    expect(p2.style.position).toBe('sticky');
  });
});

// See #queueRefreshAllOnCreate.
describe.each([
  ['createStickyPin', (controller: StickyScrollTrigger) => controller.createStickyPin({
    trigger: query('.inside'),
    endTrigger: query('.scene'),
  })],
  ['createStickyTrigger', (controller: StickyScrollTrigger) => controller.createStickyTrigger({
    trigger: query('.scene'),
    end: '+=100',
  })],
  ['createOverlapScroll', (controller: StickyScrollTrigger) => controller.createOverlapScroll({
    trigger: query('.scene'),
  })],
])('%s\'s refresh after creation', (_name, create) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const setupCreated = () => {
    const { query, controller } = setup();
    const { Cls, listeners, gsapRefresh } = makeClass({ rec: 0 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const vars = create(controller);

    return { query, controller, Cls, self, vars, listeners, gsapRefresh };
  };

  it('refreshes GSAP once on the frame after the ScrollTrigger is created', () => {
    const { Cls, self, vars } = setupCreated();

    vars.onRefreshInit?.(self);
    expect(Cls.refresh).not.toHaveBeenCalled();

    vi.advanceTimersToNextFrame();
    expect(Cls.refresh).toHaveBeenCalledTimes(1);
  });

  // GSAP queues it from its constructor only.
  it('queues nothing on a later call outside a GSAP refresh', () => {
    const { Cls, self, vars } = setupCreated();

    vars.onRefreshInit?.(self);
    vars.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();
    vars.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();

    expect(Cls.refresh).toHaveBeenCalledTimes(1);
  });

  // Even one that skips this trigger, as a kill's catch-up skips a killed or disabled one.
  it('a GSAP refresh before the frame cancels it, and it stops listening', () => {
    const { Cls, self, vars, listeners, gsapRefresh } = setupCreated();

    vars.onRefreshInit?.(self);
    gsapRefresh(true, true);
    vi.advanceTimersToNextFrame();

    expect(Cls.refresh).not.toHaveBeenCalled();
    expect(listeners).toHaveLength(0);
  });

  // GSAP's dispatch maps over the live listener array.
  it('keeps GSAP\'s dispatch from skipping the listener after it', () => {
    const { Cls, self, vars, gsapRefresh } = setupCreated();
    const next = vi.fn();

    vars.onRefreshInit?.(self);
    Cls.addEventListener('refreshInit', next);
    gsapRefresh(true, true);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('stops listening for GSAP refreshes once it has refreshed', () => {
    const { Cls, self, vars, listeners } = setupCreated();

    vars.onRefreshInit?.(self);
    expect(listeners).toHaveLength(1);

    vi.advanceTimersToNextFrame();
    expect(Cls.refresh).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(0);
  });

  it('shares one refresh with a pin created in the same task', () => {
    const { query, controller, Cls, self, vars, gsapRefresh } = setupCreated();
    const second = controller.createStickyPin({ trigger: query('.outside') });

    Cls.refresh.mockImplementation(() => gsapRefresh(true, true));

    vars.onRefreshInit?.(self);
    second.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();

    expect(Cls.refresh).toHaveBeenCalledTimes(1);
  });

  it('queues nothing when first called inside a GSAP refresh', () => {
    const { Cls, self, vars } = setupCreated();

    // As GSAP's refresh dispatches it.
    Cls.isRefreshing = true;
    vars.onRefreshInit?.(self);
    Cls.isRefreshing = false;
    vars.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();

    expect(Cls.refresh).not.toHaveBeenCalled();
  });

  it('waits for the end of a scroll GSAP reports', () => {
    const { Cls, self, vars } = setupCreated();

    Cls.scrolling = true;
    vars.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(5000);
    expect(Cls.refresh).not.toHaveBeenCalled();

    Cls.scrolling = false;
    vi.advanceTimersByTime(100);
    expect(Cls.refresh).toHaveBeenCalledTimes(1);
  });

  it('a GSAP refresh during the scroll cancels it', () => {
    const { Cls, self, vars, gsapRefresh } = setupCreated();

    Cls.scrolling = true;
    vars.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();
    gsapRefresh(true, true);
    Cls.scrolling = false;
    vi.advanceTimersByTime(100);

    expect(Cls.refresh).not.toHaveBeenCalled();
  });

  it('refreshes nothing after destroy(), before the frame or during the scroll', () => {
    const before = setupCreated();

    before.vars.onRefreshInit?.(before.self);
    before.controller.destroy();
    vi.advanceTimersToNextFrame();
    expect(before.Cls.refresh).not.toHaveBeenCalled();

    const during = setupCreated();

    during.Cls.scrolling = true;
    during.vars.onRefreshInit?.(during.self);
    vi.advanceTimersToNextFrame();
    during.controller.destroy();
    during.Cls.scrolling = false;
    vi.advanceTimersByTime(100);
    expect(during.Cls.refresh).not.toHaveBeenCalled();
  });

  // destroy() drops the held refresh's listener; GSAP's dispatch maps over the live array.
  it('a destroy() inside a GSAP refresh during the scroll keeps GSAP\'s dispatch from skipping the listener after it', async () => {
    const { controller, Cls, self, vars, listeners, gsapRefresh } = setupCreated();
    const destroy = () => controller.destroy();
    const next = vi.fn();

    Cls.scrolling = true;
    vars.onRefreshInit?.(self);
    vi.advanceTimersToNextFrame();
    Cls.addEventListener('refreshInit', destroy);
    Cls.addEventListener('refreshInit', next);
    gsapRefresh(true, true);
    await flushMicrotasks();

    expect(next).toHaveBeenCalledTimes(1);
    expect(listeners).toEqual([destroy, next]);
  });
});

describe('createOverlapScroll input validation', () => {
  it('rejects pin/scroller/horizontal at runtime, not just the type level', () => {
    const { query, controller } = setup();

    expect(() => controller.createOverlapScroll({
      trigger: query('.scene'),
      // @ts-expect-error horizontal isn't supported (start/end are px on the vertical axis)
      horizontal: true,
    })).toThrow('createOverlapScroll: horizontal is not supported here');
  });

  it('throws naming trigger when cover cannot be found', () => {
    const { query, controller } = setup();

    // .inside is the container's last child, so trigger.nextElementSibling (cover's default)
    // finds nothing.
    expect(() => controller.createOverlapScroll({ trigger: query('.inside') })).toThrow(
      /cover element.*not found for trigger <section\.inside>/,
    );
  });

  it('throws naming both when cover is not a sibling of trigger', () => {
    const { query, controller } = setup();

    expect(() => controller.createOverlapScroll({ trigger: query('.scene'), cover: query('.outside') })).toThrow(
      /cover <section\.outside> must be a sibling of trigger <section\.scene>/,
    );
  });

  // createOverlapScroll raises cover to the front (liftAboveStickyWrapper) at the same
  // time it registers, so if .inside ends up lifted, that confirms trigger.nextElementSibling
  // (=.inside) was used as cover when omitted
  // (see the README's createOverlapScroll table for cover's default).
  it('uses trigger.nextElementSibling as the default cover element when omitted', () => {
    const { query, controller } = setup();

    expect(() => controller.createOverlapScroll({ trigger: query('.scene') })).not.toThrow();

    expect(query('.inside').style.position).toBe('relative');
    expect(query('.inside').style.zIndex).toBe('1');
  });
});

// Every refresh() takes the lift off and puts it back, which is the only thing that can raise a
// sibling the page has grown since registration. dom.test.ts covers liftAboveStickyWrapper itself;
// what's checked here is the re-run and what it leaves alone.
describe('cover z-order lift re-sync', () => {
  const fakeSelf = makeFakeSelf();

  const setupCover = () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="cover"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = controller.createOverlapScroll({ trigger: query('.base'), cover: query('.cover') });

    return { controller, vars };
  };

  // Appends to the covering side: a cover layer's wrapper takes everything up to trigger, so
  // whatever follows cover stays a child of the shared container whether or not it's built.
  const appendSection = (className: string) => {
    const el = document.createElement('section');

    el.className = className;
    query('.root').appendChild(el);

    return el;
  };

  it('lifts a sibling added after registration', () => {
    const { controller } = setupCover();
    const later = appendSection('later');

    expect(later.style.position).toBe('');

    controller.refresh();

    expect(later.style.position).toBe('relative');
    expect(later.style.zIndex).toBe('1');
  });

  // Without the re-run, the value written at registration would mask a position a breakpoint
  // turns on later.
  it('drops its own position once the caller\'s CSS turns one on', () => {
    const { controller } = setupCover();
    const cover = query('.cover');

    expect(cover.style.position).toBe('relative');

    document.body.insertAdjacentHTML('beforeend', '<style>.cover { position: absolute; }</style>');
    controller.refresh();

    expect(cover.style.position).toBe('');
    expect(getComputedStyle(cover).position).toBe('absolute');
    expect(cover.style.zIndex).toBe('1');
  });

  it('keeps lifting a cover whose inline static and auto override the stylesheet', () => {
    document.body.innerHTML = `
      <style>.cover { position: absolute; z-index: 9; }</style>
      <div class="root">
        <section class="base"></section>
        <section class="cover" style="position: static; z-index: auto"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createOverlapScroll({ trigger: query('.base'), cover: query('.cover') });
    controller.refresh();

    expect(getComputedStyle(query('.cover')).position).toBe('relative');

    controller.destroy();

    expect(query('.cover').style.cssText).toBe('position: static; z-index: auto;');
  });

  it('keeps a z-index the caller writes inline after registration', () => {
    const { controller } = setupCover();
    const cover = query('.cover');

    cover.style.zIndex = '5';
    controller.refresh();

    expect(cover.style.zIndex).toBe('5');
    expect(cover.style.position).toBe('relative');
  });

  it('still hands back the caller\'s own values after repeated refreshes', () => {
    const { controller } = setupCover();
    const cover = query('.cover');

    cover.style.zIndex = '5';
    controller.refresh();
    controller.refresh();
    controller.refresh();
    controller.destroy();

    expect(cover.style.zIndex).toBe('5');
    expect(cover.style.position).toBe('');
  });

  // onKill reads the restore out of the controller rather than closing over the one made at
  // registration, which knows nothing about .later.
  it('restores through onKill once a refresh has replaced the restore', () => {
    const { controller, vars } = setupCover();
    const later = appendSection('later');

    controller.refresh();

    expect(later.style.zIndex).toBe('1');

    vars.onKill!(fakeSelf);

    expect(query('.cover').style.position).toBe('');
    expect(later.style.position).toBe('');
    expect(later.style.zIndex).toBe('');
  });

  // .base's cover, still stuck, would paint over what the kills put back beside it until the scroll
  // stops.
  it('lifts what each kill in one scroll puts back beside an earlier cover', async () => {
    const { Cls } = makeClass({ rec: 0 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const { controller } = setupCover();
    const pinned = appendSection('pinned');
    const last = appendSection('last');
    const coverVars = controller.createOverlapScroll({ trigger: '.cover' });
    const pinVars = controller.createStickyPin({ trigger: pinned });

    controller.refresh();
    Cls.scrolling = true;

    coverVars.onKill!(self);
    await flushMicrotasks();
    expect(last.style.zIndex).toBe('1');

    pinVars.onKill!(self);
    await flushMicrotasks();
    expect(pinned.style.zIndex).toBe('1');

    controller.destroy();
    expect(Array.from(query('.root').children, (el) => (el as HTMLElement).style.cssText))
      .toEqual(['', '', '', '']);
  });

  // Building moves the second layer's trigger and everything above it into a wrapper, which cuts
  // the first layer's sibling chain short at that trigger. The elements it loses that way are the
  // second layer's own covering side, so between them the two still reach everything.
  it('keeps every cover raised once building has narrowed what each layer enumerates', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base-a"></section>
        <section class="cover-a"></section>
        <section class="base-b"></section>
        <section class="cover-b"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createOverlapScroll({ trigger: query('.base-a'), cover: query('.cover-a') });
    controller.createOverlapScroll({ trigger: query('.base-b'), cover: query('.cover-b') });
    controller.refresh();

    expect(query('.cover-a').style.zIndex).toBe('1');
    expect(query('.base-b').style.zIndex).toBe('1');
    expect(query('.cover-b').style.zIndex).toBe('1');
  });

  // The lift comes off before #wrapUnwrappedPins captures the pin's inline position, so the pin
  // saves what the caller left there rather than the lift's own 'relative'. It goes back on after
  // the wrapping, so it walks over the wrapper the pin put in trigger's place.
  it('lifts a pin\'s wrapper rather than the pinned element itself', () => {
    const { controller } = setupCover();
    const pinned = appendSection('pinned');

    controller.refresh();

    expect(pinned.style.position).toBe('relative');

    controller.createStickyPin({ trigger: pinned, endTrigger: query('.base') });
    controller.refresh();

    const outer = pinOuter(pinned);

    expect(outer.style.position).toBe('relative');
    expect(outer.style.zIndex).toBe('1');
    expect(pinned.style.zIndex).toBe('');

    controller.destroy();

    expect(pinned.style.position).toBe('');
  });

  // The lift comes off at the top of refresh(), so anything that throws before it goes back on
  // would leave the covering side behind the sticky wrapper until the next successful refresh().
  // wrapPin is the only such throw, and it takes a pin trigger the caller has since removed.
  it('keeps the covering side raised when the pin wrapping throws', () => {
    const { controller } = setupCover();
    const pinned = appendSection('pinned');

    controller.createStickyPin({ trigger: pinned, endTrigger: query('.base') });
    pinned.remove();

    expect(() => controller.refresh()).toThrow(/is not attached to the document/);

    expect(query('.cover').style.position).toBe('relative');
    expect(query('.cover').style.zIndex).toBe('1');
  });

  // Pinning the cover element itself moves it out of the sibling chain it heads, so the walk has
  // to start from the wrapper that took its place; starting from cover would reach cover alone.
  it('walks from the pin\'s wrapper when the cover element is itself pinned', () => {
    const { controller } = setupCover();
    const after = appendSection('after');

    controller.createStickyPin({ trigger: query('.cover'), endTrigger: query('.base') });
    controller.refresh();

    const outer = pinOuter(query('.cover'));

    expect(outer.style.position).toBe('relative');
    expect(outer.style.zIndex).toBe('1');
    expect(after.style.zIndex).toBe('1');
  });
});

// Registration reads the page's own markup, so a cover doesn't depend on what the layers
// registered before it have built.
describe('a cover registered after the structure is built', () => {
  const fakeSelf = makeFakeSelf();

  const setupPin = () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="pinned"></section>
        <section class="after"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const pin = controller.createStickyPin({ trigger: query('.pinned'), endTrigger: query('.after') });

    controller.refresh();

    return { controller, pin };
  };

  // The pin's outer would be the default otherwise, and its kill detaches it.
  it('takes a built pin\'s trigger as the default cover, which keeps its lift after the pin\'s kill', async () => {
    const { controller, pin } = setupPin();

    controller.createOverlapScroll({ trigger: query('.base') });
    controller.refresh();
    pin.onKill?.(fakeSelf);
    controller.refresh();
    await flushMicrotasks();

    expect(query('.pinned').style.zIndex).toBe('1');
    expect(query('.after').style.zIndex).toBe('1');
  });

  it('accepts a built pin\'s trigger as an explicit cover', () => {
    const { controller } = setupPin();

    expect(() => controller.createOverlapScroll({ trigger: query('.base'), cover: query('.pinned') }))
      .not.toThrow();

    const outer = pinOuter(query('.pinned'));

    expect(outer.style.zIndex).toBe('1');
    expect(query('.pinned').style.zIndex).toBe('');
  });

  it.each([
    ['the later trigger first', true],
    ['the earlier trigger first', false],
  ])('builds the same structure for an explicit cover past another cover\'s wrapper with %s', (_, laterFirst) => {
    document.body.innerHTML = `
      <div class="root">
        <section class="t1"></section>
        <section class="t2"></section>
        <section class="c"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const later = () => controller.createOverlapScroll({ trigger: query('.t2') });
    const earlier = () => controller.createOverlapScroll({ trigger: query('.t1'), cover: query('.c') });

    if (laterFirst) {
      later();
      controller.refresh();
      expect(earlier).not.toThrow();
    } else {
      earlier();
      later();
    }

    controller.refresh();

    expect(query('.t1').parentElement!.parentElement).toBe(query('.t2').parentElement);
    expect(query('.t2').parentElement!.parentElement).toBe(query('.root'));
    expect(query('.root').lastElementChild).toBe(query('.c'));
    expect(query('.c').style.zIndex).toBe('1');
  });

  // The walk starts from the pin's outer whichever instance pins cover.
  it('lifts from another instance\'s pin wrapper when cover is that pin\'s trigger', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="pinned"></section>
        <section class="after"></section>
      </div>
      <div class="other"></div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const other = new StickyScrollTrigger(query('.other'));

    controller.createOverlapScroll({ trigger: query('.base') });
    other.createStickyPin({ trigger: query('.pinned'), endTrigger: query('.after') });
    other.refresh();
    controller.refresh();

    expect(pinOuter(query('.pinned')).style.zIndex).toBe('1');
    expect(query('.after').style.zIndex).toBe('1');
  });

  it.each([
    ['before', false],
    ['after', true],
  ])('wraps a trigger another instance pins with that pin\'s wrappers, registered %s the pin is built', (_, coverLast) => {
    document.body.innerHTML = `
      <div class="root">
        <section class="s0"></section>
        <section class="pinned"></section>
        <section class="after"></section>
      </div>
      <div class="other"></div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const other = new StickyScrollTrigger(query('.other'));
    const cover = () => controller.createOverlapScroll({ trigger: query('.pinned') });

    if (!coverLast) cover();

    other.createStickyPin({ trigger: query('.pinned'), endTrigger: query('.after') });
    other.refresh();

    if (coverLast) expect(cover).not.toThrow();

    controller.refresh();

    const outer = pinOuter(query('.pinned'));
    const wrapper = outer.parentElement!;

    expect(wrapper.parentElement).toBe(query('.root'));
    expect(Array.from(wrapper.children)).toEqual([query('.s0'), outer]);
    expect(query('.after').style.zIndex).toBe('1');
  });

  // Another instance's cover wrapper stays: only its owner takes it down.
  it('still rejects a cover outside another instance\'s cover wrapper', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="t1"></section>
        <section class="t2"></section>
        <section class="c"></section>
      </div>`;

    const first = new StickyScrollTrigger(query('.root'));

    first.createOverlapScroll({ trigger: query('.t2') });
    first.refresh();

    const second = new StickyScrollTrigger(query('.root'));

    expect(() => second.createOverlapScroll({ trigger: query('.t1'), cover: query('.c') })).toThrow(
      /cover <section\.c> must be a sibling of trigger <section\.t1>/,
    );
  });

  // The inner instance's Scene nodes come down once its last Scene is killed.
  it('takes another instance\'s built root as the default cover, which keeps its lift after that instance\'s Scene kill', async () => {
    document.body.innerHTML = `
      <div class="outer">
        <section class="a"></section>
        <div class="inner"><section class="scene"></section></div>
        <section class="after"></section>
      </div>`;

    const inner = new StickyScrollTrigger(query('.inner'));
    const scene = inner.createStickyTrigger({ trigger: query('.scene') });

    inner.refresh();

    const outer = new StickyScrollTrigger(query('.outer'));

    outer.createOverlapScroll({ trigger: query('.a') });
    outer.refresh();
    scene.onKill?.(fakeSelf);
    inner.refresh();
    outer.refresh();
    await flushMicrotasks();

    expect(query('.inner').parentElement).toBe(query('.outer'));
    expect(query('.inner').style.zIndex).toBe('1');
    expect(query('.after').style.zIndex).toBe('1');
  });

  // The Scene's sentinel follows the root inside its wrapper.
  it('takes the element after another instance\'s built root as the default cover when that root is trigger', () => {
    document.body.innerHTML = `
      <div class="outer">
        <div class="inner"><section class="scene"></section></div>
        <section class="after"></section>
      </div>`;

    const inner = new StickyScrollTrigger(query('.inner'));

    inner.createStickyTrigger({ trigger: query('.scene') });
    inner.refresh();
    new StickyScrollTrigger(query('.outer')).createOverlapScroll({ trigger: query('.inner') });

    expect(query('.after').style.zIndex).toBe('1');
  });
});

// GSAP's 'max' keyword (the scroller's max scroll position) is accepted where the layer itself
// never contributes to document height: createOverlapScroll (cover layers never add padding) and
// resolveScrollPosition/createResolvedTrigger (they never register into `layers` or add height).
// A Scene layer's own padding is part of the document height 'max' measures and as long as
// its window, so 'max' can't settle the length and createStickyTrigger rejects it.
// createStickyPin rejects 'max' too for now, though a pin's range never changes the document
// height.
// Which offset each spelling resolves to, and that a cover layer accepts them, belongs to
// measure.test.ts: resolveEndSpec is where the keyword is read.
describe('\'max\' end keyword', () => {
  // The Scene layer rejection is measure.ts's, so this covers reachability only. The pin
  // rejection below is index.ts's own, which is why that one keeps its full message here.
  it('createStickyTrigger rejects end: \'max\' (a Scene layer\'s own dwell padding is self-referential)', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene'), end: 'max' });

    expect(() => controller.refresh()).toThrow(/end "max".*Use createOverlapScroll/s);
  });

  it('createStickyPin rejects end: \'max\'', () => {
    const { query, controller } = setup();

    controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene'), end: 'max' });

    expect(() => controller.refresh()).toThrow(
      /createStickyPin's end "max".*'max'.*isn't supported/,
    );
  });

  // An end that both starts with '+=' and holds a space takes the start clause's element token as
  // its base, so a start token carrying an offset of its own can't compose (see
  // prefixSpacedRelativeEnd). Both resolution paths reach it: the layer path through measureLayer,
  // the pin path through #planPinLayers. What the composed value resolves to needs a real
  // layout, since the whole difference is the start clause's fraction of endTrigger's height, and
  // jsdom reports every height as 0, so that half is e2e's job.
  it('createStickyTrigger rejects a spaced \'+=\' end against a start clause carrying an offset', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({
      trigger: query('.scene'),
      start: 'top+=50 bottom',
      end: '+=100 bottom',
    });

    expect(() => controller.refresh()).toThrow(
      /end "\+=100 bottom" can't be resolved against start "top\+=50 bottom".*"top\+=50" carries an offset/,
    );
  });

  it('createStickyPin rejects a spaced \'+=\' end against a start clause carrying an offset', () => {
    const { query, controller } = setup();

    controller.createStickyPin({
      trigger: query('.inside'),
      endTrigger: query('.scene'),
      start: 'top+=50 bottom',
      end: '+=100 bottom',
    });

    expect(() => controller.refresh()).toThrow(
      /end "\+=100 bottom" can't be resolved against start "top\+=50 bottom"/,
    );
  });

  // The third path. createResolvedTrigger hands GSAP resolved numbers, so GSAP's own prefixing
  // never sees this end and the module has to compose it instead.
  it('createResolvedTrigger rejects a spaced \'+=\' end against a start clause carrying an offset', () => {
    const { query, controller } = setup();
    const vars = controller.createResolvedTrigger({
      trigger: query('.scene'),
      start: 'top+=50 bottom',
      end: '+=100 bottom',
    });

    expect(() => (vars.end as () => number)()).toThrow(
      /end "\+=100 bottom" can't be resolved against start "top\+=50 bottom"/,
    );
  });

  // A start callback is GSAP's to invoke, so composing the end must not call it a second time for
  // a plain position clause, which resolves against endTrigger and never reads start.
  it('leaves a function-valued start uncalled for a plain position clause end', () => {
    const { query, controller } = setup();
    let calls = 0;
    const vars = controller.createResolvedTrigger({
      trigger: query('.scene'),
      start: () => {
        calls += 1;

        return 'top bottom';
      },
      end: 'top center',
    });

    (vars.end as () => number)();

    expect(calls).toBe(0);
  });

  // A dwell end counts from the resolved start, so it re-runs a function-valued start, the same
  // tradeoff the spaced '+=' prefix makes.
  it('re-runs a function-valued start for a dwell end', () => {
    const { query, controller } = setup();
    let calls = 0;
    const vars = controller.createResolvedTrigger({
      trigger: query('.scene'),
      start: () => {
        calls += 1;

        return 'top bottom';
      },
      end: '+=500',
    });

    (vars.end as () => number)();

    expect(calls).toBe(1);
  });

  // The composition itself stays off the dwell path: a '+=' end without a space is still a dwell
  // distance, which ignores endTrigger and start alike whatever the start clause says.
  it('leaves a space-free \'+=\' end a dwell distance under a non-top start clause', () => {
    const { query, controller } = setup();
    const trigger = query('.inside');

    controller.createStickyPin({
      trigger,
      endTrigger: query('.scene'),
      start: 'center center',
      end: '+=400',
    });
    controller.refresh();

    expect(pinInner(trigger).style.height).toBe('400px');
  });

  // Pins are measured before any Scene/Cover wrapper goes back on sticky, and a pin's own end
  // rejection (the 'max' case above) throws from there. Writing the planned sticky tops on the way
  // out keeps one bad option value from leaving every layer on the page off sticky.
  it('leaves Scene layer sticky state intact when a pin option throws mid-refresh', () => {
    const { query, controller } = setup();
    const stuckWrappers = () =>
      [...document.querySelectorAll<HTMLElement>('div')]
        .filter((el) => el.style.position === 'sticky').length;

    controller.createStickyTrigger({ trigger: query('.scene'), start: 'top top', end: '+=500' });
    controller.refresh();

    const before = stuckWrappers();

    controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene'), end: 'max' });

    expect(() => controller.refresh()).toThrow(/'max' keyword/);
    expect(before).toBeGreaterThan(0);
    expect(stuckWrappers()).toBe(before);
  });

  // The same window, on the Scene/Cover path. The end has to be function-valued and flip only on
  // the second refresh: registering a layer with a rejected value up front marks the instance
  // dirty, and the rebuild that follows hands pass 1 brand-new wrappers with no sticky state to
  // restore.
  it('leaves Scene layer sticky state intact when a Scene option throws mid-refresh', () => {
    const { query, controller } = setup();
    const stuckWrappers = () =>
      [...document.querySelectorAll<HTMLElement>('div')]
        .filter((el) => el.style.position === 'sticky').length;
    let rejected = false;

    controller.createStickyTrigger({
      trigger: query('.scene'),
      start: 'top top',
      end: () => (rejected ? 'max' : '+=500'),
    });
    controller.refresh();

    const before = stuckWrappers();

    rejected = true;

    expect(() => controller.refresh()).toThrow(/'max'/);
    expect(before).toBeGreaterThan(0);
    expect(stuckWrappers()).toBe(before);
  });

  // Every pin is unstuck for reading by then too.
  it('leaves pins stuck when a Scene option throws mid-refresh', () => {
    const { query, controller } = setup();
    let rejected = false;

    controller.createStickyTrigger({
      trigger: query('.scene'),
      start: 'top top',
      end: () => (rejected ? 'max' : '+=500'),
    });
    controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene'), top: 39 });
    controller.refresh();

    const pin = query('.inside');

    expect(pin.style.position).toBe('sticky');

    rejected = true;

    expect(() => controller.refresh()).toThrow(/'max'/);
    expect(pin.style.position).toBe('sticky');
    expect(pin.style.top).toBe('39px');
  });

  // Stuck again after either rollback, so the reads between refreshes reset it again.
  it.each(['scene', 'pin'])('resets a pin rolled back after a %s option throws for later reads', (kind) => {
    const { query, controller } = setup();
    const pin = query('.inside');
    let rejected = false;
    let seen = '';

    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => (rejected && kind === 'scene' ? 'max' : '+=500'),
    });
    controller.createStickyPin({ trigger: pin, endTrigger: query('.scene'), top: 39 });
    controller.createStickyPin({
      trigger: query('.outside'),
      endTrigger: query('.scene'),
      end: () => (rejected && kind === 'pin' ? 'max' : 'top top'),
    });
    controller.refresh();
    rejected = true;

    expect(() => controller.refresh()).toThrow(/'max'/);

    Object.defineProperty(pin, 'offsetTop', {
      configurable: true,
      get: () => {
        seen = pin.style.top;

        return 0;
      },
    });
    controller.resolveScrollPosition(pin, 'top top');

    expect(seen).toBe('auto');
  });

  // The third case in the same family, and the one the two above leave open: the pins' own state.
  // The throwing pin is registered first here, so pass 2 aborts before it reaches the good one.
  it('leaves the other pins\' sticky state intact when a pin option throws mid-refresh', () => {
    const { query, controller } = setup();
    let rejected = false;

    controller.createStickyPin({
      trigger: query('.outside'),
      endTrigger: query('.scene'),
      end: () => (rejected ? 'max' : 'top top'),
    });
    controller.createStickyPin({ trigger: query('.inside'), endTrigger: query('.scene'), top: 39 });
    controller.refresh();

    const good = query('.inside');
    const spacer = pinInner(good);

    expect(good.style.position).toBe('sticky');
    expect(good.style.top).toBe('39px');
    expect(spacer.style.height).toBe('39px');

    rejected = true;

    expect(() => controller.refresh()).toThrow(/'max' keyword/);
    expect(good.style.position).toBe('sticky');
    expect(good.style.top).toBe('39px');
    expect(spacer.style.height).toBe('39px');
  });

  // The rollback reaches pins pass 2 had already rewritten, not just the ones it never got to.
  // The rewritten pin's top changes on the failing refresh, so a half-written result shows 77px.
  it('rolls an already-rewritten pin back to the last successful refresh', () => {
    const { query, controller } = setup();
    let pinnedTop = 39;
    let rejected = false;

    controller.createStickyPin({
      trigger: query('.inside'),
      endTrigger: query('.scene'),
      top: () => pinnedTop,
    });
    controller.createStickyPin({
      trigger: query('.outside'),
      endTrigger: query('.scene'),
      end: () => (rejected ? 'max' : 'top top'),
    });
    controller.refresh();

    const good = query('.inside');

    expect(good.style.top).toBe('39px');

    pinnedTop = 77;
    rejected = true;

    expect(() => controller.refresh()).toThrow(/'max' keyword/);
    expect(good.style.top).toBe('39px');
  });

  // jsdom lays nothing out: trigger's rect stands in for how far a relative position moves it.
  const offsetBy = (el: HTMLElement, top: number, left = 0) => {
    el.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;

    el.getBoundingClientRect = () => {
      const moved = getComputedStyle(el).position === 'relative';

      return { top: moved ? top : 0, left: moved ? left : 0 } as DOMRect;
    };
  };

  // trigger's relative offset goes onto outer, as GSAP's spacer carries it, stays there through a
  // refresh() that throws, with trigger sticky again and nothing of the read's hold left on it, and
  // comes off once trigger has none.
  it('carries trigger\'s relative offset on outer', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    let rejected = false;

    good.style.cssText = 'position: relative; top: 40px; left: 30px';
    offsetBy(good, 40, 30);
    controller.createStickyPin({
      trigger: good,
      endTrigger: query('.scene'),
      end: () => (rejected ? 'max' : 'top top'),
    });
    controller.refresh();

    const outer = pinOuter(good);
    const offset = () => [outer.style.position, outer.style.top, outer.style.getPropertyPriority('top')];

    expect(offset()).toEqual(['relative', '40px', 'important']);
    expect(good.style.position).toBe('sticky');

    // The failing refresh() carries a new offset before it throws.
    rejected = true;
    offsetBy(good, 70);

    expect(() => controller.refresh()).toThrow(/'max' keyword/);
    expect(offset()).toEqual(['relative', '40px', 'important']);
    expect(['position', 'bottom', 'left', 'right'].map((property) =>
      `${good.style.getPropertyValue(property)} ${good.style.getPropertyPriority(property)}`))
      .toEqual(['sticky ', ' ', '30px ', ' ']);

    rejected = false;
    offsetBy(good, 0);
    controller.refresh();

    // Static with none, so outer contains nothing of trigger's that the page doesn't.
    expect(offset()).toEqual(['static', 'auto', 'important']);

    controller.destroy();

    expect(good.style.cssText).toBe('position: relative; top: 40px; left: 30px;');
  });

  // A Scene layer's read that throws comes before the pins are planned, and rolls back the same.
  it('rolls outer\'s offset back when a Scene layer\'s read throws', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    let rejected = false;

    good.style.cssText = 'position: relative; top: 40px';
    offsetBy(good, 40);
    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        if (rejected) throw new Error('read failed');

        return '+=100';
      },
    });
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();

    const outer = pinOuter(good);

    rejected = true;
    offsetBy(good, 70);

    expect(() => controller.refresh()).toThrow('read failed');
    expect(outer.style.top).toBe('40px');
  });

  // Read with outer and inner out of the layout, where a percentage resolves against trigger's own
  // containing block as unwrapped, as GSAP reads its pin taken out of the spacer.
  it('reads the offset with the wrappers out of the layout, a percentage one included', () => {
    const { query, controller } = setup();
    const good = query('.inside');

    good.style.cssText = 'position: relative; top: 10%; left: 5%';
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    good.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;

    good.getBoundingClientRect = () => {
      const moved = getComputedStyle(good).position === 'relative'
        && pinOuter(good).style.display === 'contents';

      return { top: moved ? 30 : 0, left: moved ? 12 : 0 } as DOMRect;
    };

    controller.refresh();

    const { style } = pinOuter(good);

    expect([style.top, style.left]).toEqual(['30px', '12px']);
  });

  // trigger is sticky after a refresh(), so the next reads it with its own position put back.
  it('reads the offset again on the next refresh(), trigger sticky in between', () => {
    const { query, controller } = setup();
    const good = query('.inside');

    good.style.cssText = 'position: relative; top: 40px';
    offsetBy(good, 40);
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();
    controller.refresh();

    expect([good.style.position, pinOuter(good).style.top])
      .toEqual(['sticky', '40px']);
  });

  // A cover's lift raises what follows it, a pin's outer included, which stays relative for it,
  // its offsets written even where trigger has no box to read (jsdom's) and the lift wrote
  // position first.
  it('keeps an outer a cover lifts relative with no offset, so its z-index applies', () => {
    const { query, controller } = setup();
    const good = query('.inside');

    controller.createOverlapScroll({ trigger: query('.scene') });
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();

    const { style } = pinOuter(good);

    expect([style.position, style.zIndex, style.getPropertyPriority('top')])
      .toEqual(['relative', '1', 'important']);
  });

  // A display: contents trigger has no box but no offset either, so outer's goes.
  it('takes the offset off outer once trigger is display: contents', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    const outer = () => pinOuter(good);

    good.style.cssText = 'position: relative; top: 40px';
    offsetBy(good, 40);
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();

    expect(outer().style.top).toBe('40px');

    good.style.display = 'contents';
    good.getClientRects = () => [] as unknown as DOMRectList;
    controller.refresh();

    expect([outer().style.position, outer().style.top]).toEqual(['static', 'auto']);
  });

  // Static from the first refresh(), even one that can't measure trigger.
  it('makes outer static through a first refresh() with trigger hidden', () => {
    const { query, controller } = setup();
    const good = query('.inside');

    good.getClientRects = () => [] as unknown as DOMRectList;
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();

    const { style } = pinOuter(good);

    expect([style.position, style.getPropertyPriority('position')]).toEqual(['static', 'important']);
  });

  // Unmeasurable with no box (a hidden tab, say), the offset stays for when trigger shows.
  it('keeps the offset outer carries through a refresh() with trigger hidden', () => {
    const { query, controller } = setup();
    const good = query('.inside');

    good.style.cssText = 'position: relative; top: 40px';
    offsetBy(good, 40);
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();
    good.getClientRects = () => [] as unknown as DOMRectList;
    controller.refresh();

    expect(pinOuter(good).style.top).toBe('40px');
  });

  // Still the containing block of its absolute content, unshifted, as GSAP's pin is during a
  // refresh, and sticky again after with nothing of the hold left on it.
  it('reads a relative trigger as relative with no offset, and leaves nothing of it after', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    let seen: string[] = [];

    good.style.cssText = 'position: relative; top: 40px; left: 30px';
    offsetBy(good, 40, 30);
    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        seen = ['position', 'top', 'bottom', 'left', 'right'].map((property) =>
          `${good.style.getPropertyValue(property)} ${good.style.getPropertyPriority(property)}`);

        return '+=100';
      },
    });
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();

    expect(seen).toEqual([
      'relative important',
      'auto important',
      'auto important',
      'auto important',
      'auto important',
    ]);
    expect([good.style.position, good.style.bottom, good.style.left, good.style.right])
      .toEqual(['sticky', '', '30px', '']);
  });

  // The hold's undo keeps an inline value set on trigger since the wrap.
  it('keeps a left set on a relative trigger since it wrapped through the next refresh()', () => {
    const { query, controller } = setup();
    const good = query('.inside');

    good.style.cssText = 'position: relative; top: 40px';
    offsetBy(good, 40);
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();
    good.style.left = '20px';
    controller.refresh();

    expect([good.style.position, good.style.left]).toEqual(['sticky', '20px']);
  });

  // A page rule's position: relative !important keeps trigger relative, with its offset, through
  // the reads and after: it can't go sticky, so no sticky top shifts it, in the next refresh()
  // either.
  it('leaves a trigger kept relative by a page rule\'s !important unheld for the reads', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    const sheet = document.createElement('style');
    const seen: string[] = [];

    sheet.textContent = '.inside { position: relative !important; top: 40px }';
    document.head.append(sheet);
    offsetBy(good, 40);
    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        seen.push(`${good.style.getPropertyValue('top')} ${getComputedStyle(good).position}`);

        return '+=100';
      },
    });
    controller.createStickyPin({ trigger: good, start: 'top 100px', endTrigger: query('.scene') });
    controller.refresh();
    controller.refresh();

    const after = [good.style.position, good.style.top];

    sheet.remove();

    expect([...new Set(seen)]).toEqual([' relative']);
    expect(after).toEqual(['', '']);
  });

  // A rule that arrives after a refresh() made trigger sticky doesn't meet that sticky top in the
  // next one's reads.
  it('reads a trigger a page rule keeps relative since the last refresh() without its sticky top', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    const sheet = document.createElement('style');
    const seen: string[] = [];

    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        seen.push(good.style.top);

        return '+=100';
      },
    });
    controller.createStickyPin({ trigger: good, start: 'top 100px', endTrigger: query('.scene') });
    controller.refresh();
    sheet.textContent = '.inside { position: relative !important; top: 40px }';
    document.head.append(sheet);
    seen.length = 0;
    controller.refresh();
    sheet.remove();

    expect([...new Set(seen)]).toEqual(['']);
  });

  // Nor one kept from it by a fixed or absolute !important.
  it.each(['fixed', 'absolute'])('leaves a trigger a page rule keeps %s with !important its own top', (position) => {
    const { query, controller } = setup();
    const good = query('.inside');
    const sheet = document.createElement('style');

    sheet.textContent = `.inside { position: ${position} !important }`;
    document.head.append(sheet);
    controller.createStickyPin({ trigger: good, start: 'top 100px', endTrigger: query('.scene') });
    controller.refresh();

    const after = [good.style.position, good.style.top];

    sheet.remove();

    expect(after).toEqual(['', '']);
  });

  // A page rule's sticky !important is sticky all the same, so the pin's top goes on.
  it('gives a trigger a page rule keeps sticky with !important the pin\'s top', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    const sheet = document.createElement('style');

    sheet.textContent = '.inside { position: sticky !important }';
    document.head.append(sheet);
    controller.createStickyPin({ trigger: good, start: 'top 100px', endTrigger: query('.scene') });
    controller.refresh();

    const top = good.style.top;

    sheet.remove();

    expect(top).toBe('100px');
  });

  // Not sticky, so not stuck: read between refreshes with the rule's offset, as refresh() reads it.
  it('leaves a trigger kept relative by a page rule\'s !important unreset between refreshes', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    const sheet = document.createElement('style');
    let seen = '';

    sheet.textContent = '.inside { position: relative !important; top: 40px; left: 20px }';
    document.head.append(sheet);
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();
    Object.defineProperty(good, 'offsetTop', {
      configurable: true,
      get: () => {
        seen = `${good.style.top}|${good.style.left}`;

        return 0;
      },
    });
    controller.resolveScrollPosition(good, 'top top');
    sheet.remove();

    expect(seen).toBe('|');
  });

  // A read inside refresh() sees trigger as refresh() holds it, static here, as GSAP's refresh
  // reads a pin taken out of its spacer.
  it('reads a held trigger as held from a function inside refresh()', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    let reading = false;
    let seen = '';

    controller.createStickyTrigger({
      trigger: query('.scene'),
      end: () => {
        if (!reading) return '+=100';

        Object.defineProperty(good, 'offsetTop', {
          configurable: true,
          get: () => {
            // The function's read, not #planPinLayers' after it.
            seen ||= good.style.position;

            return 0;
          },
        });
        controller.resolveScrollPosition(good, 'top top');

        return '+=100';
      },
    });
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.refresh();
    // The second, once trigger is sticky from the first.
    reading = true;
    controller.refresh();

    expect(seen).toBe('static');
  });

  // The reserved space is the one pin value the rollback doesn't restore, and doesn't need to:
  // it's re-measured before pass 2 runs, so a failing refresh leaves it matching what the page
  // renders rather than stripped or half applied. Stripped is the live risk, since the measuring
  // starts by clearing it.
  it('keeps the reserved space current through a pin option that throws mid-refresh', () => {
    const { query, controller } = setup();
    const good = query('.inside');
    let rejected = false;

    document.head.innerHTML = '<style>.root > div { height: 30px }</style>';
    controller.createStickyPin({ trigger: good, endTrigger: query('.scene') });
    controller.createStickyPin({
      trigger: query('.outside'),
      endTrigger: query('.scene'),
      end: () => (rejected ? 'max' : 'top top'),
    });
    controller.refresh();

    const outer = pinOuter(good);

    expect(outer.style.height).toBe('30px');

    document.head.innerHTML = '<style>.root > div { height: 50px }</style>';
    rejected = true;

    expect(() => controller.refresh()).toThrow(/'max' keyword/);
    expect(outer.style.height).toBe('50px');
  });

  it('resolveScrollPosition resolves \'max\' without throwing, ignoring element entirely', () => {
    const { query, controller } = setup();

    expect(() => controller.resolveScrollPosition(query('.inside'), 'max')).not.toThrow();
  });

  it('createResolvedTrigger accepts end: \'max\'', () => {
    const { query, controller } = setup();
    const vars = controller.createResolvedTrigger({
      trigger: query('.inside'),
      start: 'top 80%',
      end: 'max',
    });

    expect(() => (vars.end as () => number)()).not.toThrow();
  });

  // The pin's range, at the page's top, is the only thing that can stretch the page past 3000.
  // 5000px stands in for a range the previous refresh sized for a longer page.
  it('a cover\'s \'max\' leaves out a pin range left over from the previous refresh', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="base"></section>
        <section class="cover"></section>
      </div>
      <div class="pin"></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));
    const vars = controller.createOverlapScroll({ trigger: query('.base'), end: 'max' });

    controller.createStickyPin({ trigger: query('.pin') });
    controller.refresh();

    const range = pinInner(query('.pin'));

    vi.spyOn(document.documentElement, 'scrollHeight', 'get')
      .mockImplementation(() => Math.max(3000, parseFloat(range.style.height) || 0));
    range.style.height = '5000px';

    try {
      controller.refresh();
    } finally {
      vi.restoreAllMocks();
    }

    expect((vars.end as () => number)()).toBe(3000 - window.innerHeight);
  });
});

// GSAP's own _parsePosition treats a bare number (or a numeric-only string) as an absolute
// scroll position, entirely unrelated to any element. A cover layer's stickyTop is computed
// relative to its own wrapper's natural position (see freezeWindow.ts), which has no equivalent
// for an absolute value, so createOverlapScroll rejects it, unlike a Scene layer's stickyTop,
// which is already document-absolute and works with either. The rejection is measure.ts's, so the
// test below covers reachability only, in both spellings a caller can pass.
describe('absolute start (a bare number)', () => {
  // A fresh controller per spelling, since the first layer keeps throwing on every later refresh().
  it('createOverlapScroll rejects one, in both spellings a caller can pass', () => {
    const fromString = setup();

    fromString.controller.createOverlapScroll({
      trigger: fromString.query('.scene'),
      cover: fromString.query('.inside'),
      start: '500',
    });

    expect(() => fromString.controller.refresh()).toThrow(/absolute scroll position/);

    const fromNumber = setup();

    fromNumber.controller.createOverlapScroll({
      trigger: fromNumber.query('.scene'),
      cover: fromNumber.query('.inside'),
      start: 500,
    });

    expect(() => fromNumber.controller.refresh()).toThrow(/absolute scroll position/);
  });

  // freezeStart = start.value directly for an absolute start (see freezeWindow.ts's runPass),
  // unrelated to the trigger's own natural position, so unlike a clause start this doesn't
  // need real layout to verify: it's exact even in jsdom.
  it('resolves freezeStart to exactly the given value, ignoring the trigger\'s own natural position', () => {
    const { query, controller } = setup();
    const vars = controller.createStickyTrigger({ trigger: query('.scene'), start: '500', end: '+=100' });

    controller.refresh();

    expect((vars.start as () => number)()).toBe(500);
  });
});

// Unlike start, end used to treat a bare number as a dwell distance (an intentional, documented
// divergence from GSAP). That exception was withdrawn: end now matches GSAP's own "bare number =
// absolute scroll position" too, the same as start.
// That both spellings are accepted, on either kind of layer (unlike start, end has no cover-layer
// restriction), belongs to measure.test.ts.
describe('absolute end (a bare number)', () => {
  // freezeEnd = end.value directly for an absolute end (clamped to freezeStart, see
  // freezeWindow.ts's runPass), unrelated to freezeStart or any preceding dwell, so unlike a
  // clause end this doesn't need real layout to verify: it's exact even in jsdom.
  it('resolves freezeEnd to exactly the given value, ignoring freezeStart and any preceding dwell', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=500' });

    const vars = controller.createStickyTrigger({ trigger: query('.inside'), end: '5000' });

    controller.refresh();

    expect((vars.end as () => number)()).toBe(5000);
  });
});

// Using the same element as the trigger of two layers used to make it ambiguous which layer
// another layer's endTrigger pointed at, and one of them would silently get ignored
// (since indexByTrigger's implementation only remembered the first registration).
// This now throws immediately at registration time so it's caught right away.
describe('rejecting duplicate registration', () => {
  // Both methods reach the same #assertTriggerFree check through #registerLayer.
  it('throws when an element is already another layer\'s trigger, from either method', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene') });

    expect(() => controller.createStickyTrigger({ trigger: query('.scene') })).toThrow(
      /<section\.scene> is already registered as a trigger for another layer/,
    );
    expect(() => controller.createOverlapScroll({ trigger: query('.scene'), cover: query('.inside') })).toThrow(
      /<section\.scene> is already registered as a trigger for another layer/,
    );
  });

  // Regression test for a bug where the cover's lift ran before registerLayer's duplicate-
  // trigger check, so a rejected call left the cover's position/z-index stuck (see the ordering
  // comment above registerLayer's call in createOverlapScroll).
  it('does not leave the cover\'s lifted position/z-index behind when registration is rejected', () => {
    const { query, controller } = setup();
    const cover = query('.inside');

    controller.createStickyTrigger({ trigger: query('.scene') });

    expect(() => controller.createOverlapScroll({ trigger: query('.scene'), cover })).toThrow();
    expect(cover.style.position).toBe('');
    expect(cover.style.zIndex).toBe('');

    // destroy() also restores every registered cover layer's z-order, confirming the rejected
    // call didn't leave anything behind for it to find either.
    controller.destroy();
    expect(cover.style.position).toBe('');
    expect(cover.style.zIndex).toBe('');
  });

  // A pin layer wraps trigger itself via wrapPin(), so using the same element as a
  // Scene/Cover layer's trigger would make wrapScene/wrapCover and wrapPin wrap it twice,
  // conflicting with each other's sticky behavior.
  it('also throws when createStickyTrigger\'s trigger and createStickyPin\'s trigger are the same element', () => {
    const { query, controller } = setup();

    controller.createStickyTrigger({ trigger: query('.scene') });

    expect(() =>
      controller.createStickyPin({ trigger: query('.scene'), endTrigger: query('.inside') })).toThrow(/<section\.scene> is already registered as a trigger for another layer/);
  });

  it('also throws when createStickyPin\'s trigger and createStickyTrigger\'s trigger are the same element (reversed order)', () => {
    const { query, controller } = setup();

    controller.createStickyPin({ trigger: query('.scene'), endTrigger: query('.inside') });

    expect(() => controller.createStickyTrigger({ trigger: query('.scene') })).toThrow(
      /<section\.scene> is already registered as a pin trigger/,
    );
  });
});

// What reaches scrollMargin.ts through this module: the option, the two calls, and the targets'
// natural tops. Its own bookkeeping (the lag steps, the author's value, handing targets back) is
// scrollMargin.test.ts's, which calls sync() directly with real freeze windows rather than working
// around jsdom's layout-free zeros the way the '+=800' below has to.
describe('scroll-margin-top synchronization', () => {
  // Each controller registers its own custom-property names off a module-level counter, so the
  // exact index depends on how many instances the whole suite has built by now.
  const setupAnchors = (options?: { scrollMarginTargets?: string | null }) => {
    document.body.innerHTML = `
      <div class="root">
        <div id="before"></div>
        <section class="scene"></section>
        <div id="after"></div>
      </div>
      <div id="outside"></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'), options);

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=800' });

    return { query, controller };
  };

  // The one proof that refresh() reaches sync() at all, with the freeze window its passes settled
  // (0 to 800) rather than the raw '+=800', and with each target's own natural top.
  it('writes a correction from the freeze windows refresh() settled', () => {
    const { query, controller } = setupAnchors();
    const after = query('#after');

    placeAt(after, 100);
    controller.refresh();

    // 100 - 0 (author) + 0 (no earlier dwell) - 0 (freezeStart) - 0.05 (tolerance).
    expect(after.style.scrollMarginTop).toMatch(
      /^calc\(0px \+ var\(--sst-scroll-margin-top-offset, 0px\) \+ var\(--sst\d+-c0, 0px\) - \(clamp\(0px, \(99\.95px - var\(--sst-scroll-margin-top-offset, 0px\)\) \* 1000000, 800px\)\)\)$/,
    );
  });

  // Targets are measured before the pins' start functions run, so a target added there is late.
  it('writes a correction for a target added during refresh()', () => {
    const { query, controller } = setupAnchors();
    const late = document.createElement('div');

    late.id = 'late';
    placeAt(late, 100);
    controller.createStickyPin({
      trigger: query('#before'),
      start: () => {
        query('.root').append(late);

        return 'top top';
      },
    });
    controller.refresh();

    expect(late.style.scrollMarginTop).toMatch(/\(99\.95px - var\(/);
  });

  // Stays here rather than moving with the rest: it's the shared container this module hands
  // sync() that keeps the search off the whole document, and scrollMargin.test.ts builds a root of
  // its own, so a sync given document.documentElement would go unnoticed there.
  it('leaves elements outside the shared container alone', () => {
    const { query, controller } = setupAnchors();

    controller.refresh();

    expect(query('#outside').style.scrollMarginTop).toBe('');
  });

  it('hands every target back on destroy', () => {
    const { query, controller } = setupAnchors();

    query('#after').style.scrollMarginTop = '40px';
    controller.refresh();
    controller.destroy();

    expect(query('#before').style.scrollMarginTop).toBe('');
    expect(query('#after').style.scrollMarginTop).toBe('40px');
  });

  it('writes nothing when scrollMarginTargets is null', () => {
    const { query, controller } = setupAnchors({ scrollMarginTargets: null });

    controller.refresh();

    expect(query('#after').style.scrollMarginTop).toBe('');
  });

  // A cover's carry is read off its wrapper and the wrapper's parent, for its targets alone.
  it('reads a cover\'s box only when its wrapper holds a target', () => {
    const reads = (scrollMarginTargets: string | null) => {
      document.body.innerHTML = `
        <div class="root">
          <div class="group"><div id="intro"></div><section class="t"></section><section class="c"></section></div>
        </div>`;

      const controller = new StickyScrollTrigger(query('.root'), { scrollMarginTargets });
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');

      try {
        // jsdom lays out nothing, so the parent is given the box it would have.
        query('.group').getClientRects = () => [new DOMRect()] as unknown as DOMRectList;

        controller.createOverlapScroll({ trigger: query('.t'), cover: query('.c') });
        controller.refresh();

        const wrapper = query('#intro').parentElement;

        return rect.mock.contexts.filter((el) => el === wrapper).length;
      } finally {
        controller.destroy();
        rect.mockRestore();
      }
    };

    expect([reads(null), reads('.c'), reads('[id]')]).toEqual([0, 0, 1]);
  });

  it('honors a custom scrollMarginTargets selector', () => {
    const { query, controller } = setupAnchors({ scrollMarginTargets: '#after' });

    controller.refresh();

    expect(query('#before').style.scrollMarginTop).toBe('');
    expect(query('#after').style.scrollMarginTop).not.toBe('');
  });

  it('rejects an invalid scrollMarginTargets selector at construction', () => {
    expect(() => setupAnchors({ scrollMarginTargets: ':not(' })).toThrow(
      'scrollMarginTargets ":not(" is not a valid CSS selector',
    );
  });
});

// Two properties of refresh()'s pass order that leave no trace in the DOM, which is why the tests
// below trace DOM access instead of reading a result. Comments in index.ts are their only other
// record, so any structural change to refresh() has to keep these passing.
describe('refresh() pass ordering', () => {
  // Measuring an element after the sync's style writes forces a style recalc. Only the offset
  // getters are traced, since the sync's own getComputedStyle and applyRamps' scroll read are
  // intended.
  it('measures no element after writing scroll margins', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="scene"></section>
        <section class="pin"></section>
        <div id="anchor"></div>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=800' });
    controller.createStickyPin({ trigger: query('.pin') });
    // This refresh builds and wraps, so the traced one below runs against a steady state.
    controller.refresh();

    let written = false;
    const readsAfter: string[] = [];
    const anchorStyle = query('#anchor').style;
    const { setProperty } = anchorStyle;

    vi.spyOn(anchorStyle, 'setProperty').mockImplementation((property, ...rest) => {
      if (property === 'scroll-margin-top') written = true;

      setProperty.call(anchorStyle, property, ...rest);
    });
    (['offsetTop', 'offsetHeight', 'offsetParent'] as const).forEach((key) => {
      const { get } = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)!;

      vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(function (this: HTMLElement) {
        if (written) readsAfter.push(key);

        return get!.call(this) as never;
      });
    });

    try {
      controller.refresh();
    } finally {
      vi.restoreAllMocks();
    }

    expect(written).toBe(true);
    expect(readsAfter).toEqual([]);
  });

  // Every read shares one sticky-off state, so a pin or a scroll-margin target adds no strip of its
  // own. Another would leave the same DOM, having stripped and restored every wrapper for nothing.
  it('strips a Scene wrapper once per refresh', () => {
    const countStrips = (register: (controller: StickyScrollTrigger) => void) => {
      document.body.innerHTML = `
        <div class="root">
          <section class="scene"></section>
          <section class="pin"></section>
          <div id="anchor"></div>
        </div>
      `;

      const controller = new StickyScrollTrigger(query('.root'));

      controller.createStickyTrigger({ trigger: query('.scene'), end: '+=800' });
      register(controller);
      controller.refresh();

      let strips = 0;
      // A Scene layer freezes the whole shared container, so its wrapper is around the root, not
      // around trigger. Only a strip takes its position off, so the count is how many passes
      // reached one.
      const { style } = query('.root').parentElement!;
      const removeProperty = style.removeProperty.bind(style);

      vi.spyOn(style, 'removeProperty').mockImplementation((property) => {
        if (property === 'position') strips += 1;

        return removeProperty(property);
      });
      controller.refresh();

      return strips;
    };

    expect(countStrips(() => {})).toBe(1);
    expect(
      countStrips((controller) => controller.createStickyPin({ trigger: query('.pin') })),
    ).toBe(1);
  });

  // The pin is a flex item while the cover's wrapper is off, and its outer then takes its order.
  it('fits a pin inside a cover\'s wrapper in the refresh that hides or shows the cover\'s trigger', () => {
    document.body.innerHTML = `
      <div class="root" style="display: flex">
        <section class="pin" style="order: -1"></section>
        <section class="base"></section>
        <section class="cover"></section>
      </div>
    `;

    const controller = new StickyScrollTrigger(query('.root'));

    const orderWith = (display: string) => {
      query('.base').style.display = display;
      controller.refresh();

      return pinOuter(query('.pin')).style.order;
    };

    controller.createStickyPin({ trigger: query('.pin') });
    controller.createOverlapScroll({ trigger: query('.base') });
    expect(['', 'none', ''].map(orderWith)).toEqual(['', '-1', '']);
  });

  // Why those reads come first: see #refreshGeometry.
  for (const [label, end, readOf, property] of [
    ['\'max\' end', { end: 'max' }, () => document.documentElement, 'scrollHeight'],
    ['outside endTrigger', { end: 'top top', endTrigger: '.out' }, () => query('.out'), 'offsetTop'],
  ] as const) {
    it(`reads what a cover's ${label} needs before writing sticky`, () => {
      document.body.innerHTML = `
        <div class="root">
          <section class="scene"></section>
          <section class="base"></section>
          <section class="cover"></section>
        </div>
        <div class="out"></div>
      `;

      const controller = new StickyScrollTrigger(query('.root'));

      controller.createStickyTrigger({ trigger: query('.scene'), end: '+=800' });
      controller.createOverlapScroll({ trigger: query('.base'), cover: query('.cover'), ...end });
      controller.refresh();

      const stickyAtRead: number[] = [];
      const sticky = () => Array.from(document.querySelectorAll<HTMLElement>('*'))
        .filter((el) => el.style.position === 'sticky').length;

      vi.spyOn(readOf(), property, 'get').mockImplementation(() => {
        stickyAtRead.push(sticky());

        return 0;
      });
      controller.refresh();
      vi.restoreAllMocks();

      expect(stickyAtRead.length).toBeGreaterThan(0);
      expect(stickyAtRead.every((count) => count === 0)).toBe(true);
      expect(sticky()).toBeGreaterThan(0);
    });
  }
});

describe('calls from a start or end function', () => {
  const misuse = (call: string) => `StickyScrollTrigger: ${call} was called from a start or end `
    + 'function while refresh() evaluates it';

  // act runs once, from the second layer's start function, at the next refresh().
  const setupScenes = (cls: object = FakeScrollTrigger) => {
    document.body.innerHTML = `
      <div class="root">
        <section class="s1"></section>
        <section class="s2"><div class="cover"></div></section>
        <section class="pin"></section>
      </div>
      <div class="other"><section class="o1"></section></div>`;

    let act: (() => void) | null = null;
    const start = vi.fn(() => {
      const run = act;

      act = null;
      run?.();

      return 'top top';
    });
    const end = vi.fn(() => '+=100');
    const controller = new StickyScrollTrigger(query('.root'));
    const vars = [
      controller.createStickyTrigger({ trigger: query('.s1'), end }),
      controller.createStickyTrigger({ trigger: query('.s2'), start, end: '+=100' }),
    ];
    const self = Object.create((cls as { prototype: object }).prototype) as ScrollTrigger;

    controller.refresh();

    return {
      controller,
      vars,
      self,
      start,
      end,
      setAct: (next: () => void) => {
        act = next;
      },
    };
  };

  const paddingHeights = () => livePaddings().map((el) => el.style.height);

  it('ignores a refresh() of the instance or another one, as GSAP ignores a ScrollTrigger\'s', () => {
    const { controller, end, setAct } = setupScenes();
    const other = new StickyScrollTrigger(query('.other'));
    const otherEnd = vi.fn(() => '+=100');

    other.createStickyTrigger({ trigger: query('.o1'), end: otherEnd });
    other.refresh();

    const calls = endCallsPerRefresh(controller, end);

    otherEnd.mockClear();
    setAct(() => {
      controller.refresh();
      other.refresh();
    });
    controller.refresh();

    expect(end).toHaveBeenCalledTimes(calls);
    expect(otherEnd).not.toHaveBeenCalled();
    other.destroy();
  });

  it('ignores a refresh() from a pin\'s function or an end function\'s call in GSAP\'s layout', () => {
    const { controller, end } = setupScenes();
    const pinStart = vi.fn(() => {
      controller.refresh();

      return 'top top';
    });

    controller.createStickyPin({ trigger: query('.pin'), start: pinStart, end: '+=100' });

    const calls = endCallsPerRefresh(controller, end);
    const pinCalls = endCallsPerRefresh(controller, pinStart);

    end.mockClear();
    end.mockImplementation(() => {
      controller.refresh();

      return '+=100';
    });
    controller.refresh();

    expect(end).toHaveBeenCalledTimes(calls);
    expect(pinStart).toHaveBeenCalledTimes(pinCalls);
    expect(paddingHeights()).toEqual(['100px', '100px']);
  });

  it('throws once a function that started a GSAP refresh returns, the layer handlers skipped', () => {
    const { controller, vars, self, end, setAct } = setupScenes();
    const userInit = vi.fn();
    const pinVars = controller.createStickyPin({
      trigger: query('.pin'),
      end: '+=100',
      onRefreshInit: userInit,
    });

    controller.refresh();

    const calls = endCallsPerRefresh(controller, end);

    setAct(() => {
      Object.assign(FakeScrollTrigger, { isRefreshing: true });

      try {
        [...vars, pinVars].forEach((layerVars) => layerVars.onRefreshInit?.(self));
      } finally {
        Object.assign(FakeScrollTrigger, { isRefreshing: false });
      }
    });

    expect(() => controller.refresh()).toThrow(misuse('ScrollTrigger.refresh()'));
    // As GSAP runs it, while the instance's part is skipped.
    expect(userInit).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(() => controller.refresh()).not.toThrow();
    expect(paddingHeights()).toEqual(['100px', '100px']);
    expect(end).toHaveBeenCalledTimes(1 + calls);
  });

  // GSAP calls a trigger's onRefreshInit from its own refresh() outside a GSAP refresh.
  it('runs only the caller\'s callback for a ScrollTrigger\'s own refresh() from a function', () => {
    const { controller, self, end, setAct } = setupScenes();
    const userInit = vi.fn();
    const pinVars = controller.createStickyPin({
      trigger: query('.pin'),
      end: '+=100',
      onRefreshInit: userInit,
    });
    const calls = endCallsPerRefresh(controller, end);

    setAct(() => pinVars.onRefreshInit?.(self));

    expect(() => controller.refresh()).not.toThrow();
    expect(end).toHaveBeenCalledTimes(calls);
    expect(userInit).toHaveBeenCalledTimes(1);
  });

  it('lets a function kill a layer killed already', () => {
    const { controller, vars, self, setAct } = setupScenes();

    vars[0].onKill?.(self);
    setAct(() => vars[0].onKill?.(self));

    expect(() => controller.refresh()).not.toThrow();
  });

  it('lets a function destroy() an instance destroyed already', () => {
    const { controller, setAct } = setupScenes();
    const other = new StickyScrollTrigger(query('.other'));

    other.destroy();
    setAct(() => other.destroy());

    expect(() => controller.refresh()).not.toThrow();
  });

  it('leaves a kill\'s catch-up to its microtask in a GSAP refresh started from a function', async () => {
    const { Cls, gsapRefresh } = makeClass({ rec: 0 });
    const { controller, vars, self, end, setAct } = setupScenes(Cls);

    // Takes the class, as GSAP's first refresh would.
    vars[0].onRefreshInit?.(self);
    vars[0].onKill?.(self);
    end.mockClear();
    setAct(() => gsapRefresh());

    // The kill's catch-up in the function's GSAP refresh would measure again and throw.
    expect(() => controller.refresh()).toThrow(misuse('ScrollTrigger.refresh()'));
    expect(end).not.toHaveBeenCalled();

    await flushMicrotasks();

    expect(livePaddings()).toHaveLength(1);
  });

  it('takes a Scene layer or a pin a function kills off once the refresh() has thrown', async () => {
    const { controller, vars, self, setAct } = setupScenes();
    const pinVars = controller.createStickyPin({ trigger: query('.pin'), end: '+=100' });
    const onKill = vi.fn();

    controller.refresh();
    setAct(() => {
      vars[0].onKill?.(self);
      pinVars.onKill?.(self);
      onKill();
    });

    expect(() => controller.refresh()).toThrow(misuse('kill()'));
    expect(onKill).toHaveBeenCalled();
    expect(livePaddings()).toHaveLength(2);
    expect(query('.pin').style.position).toBe('sticky');

    await flushMicrotasks();

    expect(livePaddings()).toHaveLength(1);
    expect(query('.pin').style.position).toBe('');
  });

  it('leaves the function\'s own throw to the refresh(), a kill before it still taken off', async () => {
    const { controller, vars, self, setAct } = setupScenes();

    setAct(() => {
      vars[0].onKill?.(self);
      throw new Error('own');
    });

    expect(() => controller.refresh()).toThrow('own');

    await flushMicrotasks();

    expect(livePaddings()).toHaveLength(1);
    expect(() => controller.refresh()).not.toThrow();
  });

  const calls: [string, (controller: StickyScrollTrigger) => unknown][] = [
    ['destroy()', (controller) => controller.destroy()],
    ['createStickyTrigger()', (controller) => controller.createStickyTrigger({ trigger: '.o1' })],
    ['createOverlapScroll()', (controller) => controller.createOverlapScroll({
      trigger: '.s1',
      cover: '.s2',
    })],
    ['createStickyPin()', (controller) => controller.createStickyPin({ trigger: '.o1' })],
    ['createResolvedTrigger()', (controller) => controller.createResolvedTrigger({
      trigger: '.o1',
    })],
  ];

  calls.forEach(([name, call]) => {
    it(`throws at a ${name} from a function, and again once a function catching it returns`, () => {
      const { controller, setAct } = setupScenes();
      const caught: unknown[] = [];

      setAct(() => {
        try {
          call(controller);
        } catch (error) {
          caught.push(error);
        }
      });

      expect(() => controller.refresh()).toThrow(misuse(name));
      expect(caught).toEqual([new Error(`${misuse(name)}. Call it outside the function, after `
        + 'refresh() returns.')]);
      // Nothing was done: the instance refreshes as before.
      expect(() => controller.refresh()).not.toThrow();
      expect(paddingHeights()).toEqual(['100px', '100px']);
      expect(query('.o1').parentElement).toBe(query('.other'));
    });
  });
});

// jsdom has no layout to read, so what these check is the layout each call sees and what refresh()
// does with the values the function returns; the values a real layout gives are e2e's.
describe('an end function called again in the layout GSAP shows it', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // In page order: an instance above, the one under test, an instance below.
  const setupInstances = (end: () => string | number) => {
    document.body.innerHTML = `
      <div class="above"><section class="a1"></section></div>
      <div class="root">
        <section class="s1"></section>
        <section class="s2"></section>
      </div>
      <div class="below"><section class="b1"></section></div>`;

    const above = new StickyScrollTrigger(query('.above'));
    const below = new StickyScrollTrigger(query('.below'));
    const controller = new StickyScrollTrigger(query('.root'));

    above.createStickyTrigger({ trigger: query('.a1'), end: '+=200' });
    below.createStickyTrigger({ trigger: query('.b1'), end: '+=400' });
    controller.createStickyTrigger({ trigger: query('.s1'), end: '+=300' });

    const vars = controller.createStickyTrigger({ trigger: query('.s2'), end });

    above.refresh();
    below.refresh();

    return { above, below, controller, vars };
  };

  // An instance's padding sits in the structure around its root.
  const paddingElementsIn = (root: string) => {
    let outermost = query(root);

    while (outermost.parentElement !== document.body) outermost = outermost.parentElement!;

    return Array.from(outermost.querySelectorAll<HTMLElement>('div[aria-hidden="true"]'));
  };

  const paddingsIn = (root: string) => paddingElementsIn(root).map((el) => el.style.height);
  const layout = () => ({
    above: paddingsIn('.above'),
    root: paddingsIn('.root'),
    below: paddingsIn('.below'),
    afterS1: (query('.s1').nextElementSibling as HTMLElement | null)?.style.height ?? null,
    divs: document.querySelectorAll('div').length,
  });

  it('takes out this instance\'s padding and the padding below, with a spacer for each earlier layer', () => {
    const seen: ReturnType<typeof layout>[] = [];
    const { controller } = setupInstances(() => {
      seen.push(layout());

      return '+=100';
    });

    controller.refresh();
    seen.length = 0;
    controller.refresh();

    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({
      above: ['200px'],
      root: ['0px', '0px'],
      below: ['0px'],
      afterS1: '300px',
      divs: seen[0].divs + 1,
    });
  });

  // Only the instance below writes its carried margin, so this refresh() has to put it back.
  it('puts every padding back, a carried margin included, and leaves no spacer', () => {
    const { controller } = setupInstances(() => '+=100');

    controller.refresh();

    const [carrying] = paddingElementsIn('.below');

    carrying.style.marginTop = '-16px';
    carrying.style.marginBottom = '16px';

    const before = layout();

    controller.refresh();

    expect(layout()).toEqual(before);
    expect(before.root).toEqual(['300px', '100px']);
    expect(before.below).toEqual(['400px']);
    expect([carrying.style.marginTop, carrying.style.marginBottom]).toEqual(['-16px', '16px']);
  });

  it('plans with the value the function returns in that layout', () => {
    let calls = 0;
    const { controller, vars } = setupInstances(() => {
      calls += 1;

      return calls === 1 ? '+=100' : '+=400';
    });

    controller.refresh();

    expect(calls).toBe(3);
    expect(paddingsIn('.root')).toEqual(['300px', '400px']);
    // s1's dwell comes first.
    expect((vars.end as () => number)()).toBe(700);
  });

  it('calls a function whose value keeps moving at most six more times', () => {
    let calls = 0;
    const { controller } = setupInstances(() => {
      calls += 1;

      return `+=${calls * 100}`;
    });

    calls = 0;

    expect(() => controller.refresh()).not.toThrow();
    expect(calls).toBe(7);
  });

  it('keeps the first value when the function changes what kind of value it returns', () => {
    let calls = 0;
    const { controller } = setupInstances(() => {
      calls += 1;

      return calls === 1 ? '+=100' : 2000;
    });

    controller.refresh();

    expect(paddingsIn('.root')).toEqual(['300px', '100px']);
  });

  it('calls neither a start function nor an end function that gave a position clause again', () => {
    document.body.innerHTML = `
      <div class="root">
        <section class="s1"></section>
        <section class="s2"></section>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const start = vi.fn(() => 'top top');
    const clauseEnd = vi.fn(() => 'bottom top');
    const dwellEnd = vi.fn(() => '+=100');

    controller.createStickyTrigger({ trigger: query('.s1'), end: clauseEnd });
    controller.createStickyTrigger({ trigger: query('.s2'), start, end: dwellEnd });
    controller.refresh();
    start.mockClear();
    clauseEnd.mockClear();
    dwellEnd.mockClear();
    controller.refresh();

    expect(start).toHaveBeenCalledTimes(1);
    expect(clauseEnd).toHaveBeenCalledTimes(1);
    expect(dwellEnd).toHaveBeenCalledTimes(2);
  });

  // The function throws in the first evaluation, or in the second after the first moved a value.
  // Every call returns something new, so a write before the throw would show.
  it.each([2, 3])('leaves the last refresh\'s layout and windows when the function throws on call %i', (throwAt) => {
    let calls = 0;
    let failing = false;
    const { controller, vars } = setupInstances(() => {
      calls += 1;

      if (!failing) return '+=100';

      if (calls === throwAt) throw new Error('end failed');

      return calls === 1 ? '+=250' : '+=400';
    });

    controller.refresh();

    const before = layout();
    const endBefore = (vars.end as () => number)();

    failing = true;
    calls = 0;

    expect(() => controller.refresh()).toThrow('end failed');
    expect(layout()).toEqual(before);
    expect((vars.end as () => number)()).toBe(endBefore);
  });

  it('gives resolveScrollPosition the page refresh() left and keeps the value pass 1 gave', () => {
    // What the page looks like whenever resolveScrollPosition reads its element's position.
    const seenByMeasure: ReturnType<typeof layout>[] = [];
    let calls = 0;
    const { controller, vars } = setupInstances(() => {
      calls += 1;

      return controller.resolveScrollPosition(query('.b1'), 'top top') + 1000 + calls * 100;
    });

    Object.defineProperty(query('.b1'), 'offsetTop', {
      configurable: true,
      get: () => {
        seenByMeasure.push(layout());

        return 0;
      },
    });
    controller.refresh();

    const left = layout();

    seenByMeasure.length = 0;
    calls = 0;
    controller.refresh();

    // In pass 1 and in the evaluation alike.
    expect(seenByMeasure).toEqual([left, left]);
    expect(calls).toBe(2);
    expect((vars.end as () => number)()).toBe(1100);
  });

  it('scrolls back to where it was when taking the padding out moved the scroll', () => {
    let y = 500;
    let calls = 0;

    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => y);

    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
      y = (options as ScrollToOptions).top ?? y;
    });
    const { controller } = setupInstances(() => {
      calls += 1;

      // The browser clamps the scroll to the shorter page.
      if (calls > 1) y = 200;

      return '+=100';
    });

    calls = 0;
    scrollTo.mockClear();
    controller.refresh();

    expect(scrollTops(scrollTo)).toEqual([0, 0, 500]);
    expect(y).toBe(500);
  });
});

// dormancy.test.ts owns the table and its windows. What's checked here is that each instance
// reaches it: the option, its refresh(), a pin's unwrap and destroy(). jsdom puts everything at 0,
// so a scroll far past 0 is past every range.
describe('nestedStickyOptimization', () => {
  const fakeSelf = makeFakeSelf();
  let scroll = 0;
  let userResult: { render: (time: number) => void } | undefined;

  beforeEach(() => {
    scroll = 0;
    userResult = undefined;
    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => scroll);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const setupPinned = (nestedStickyOptimization: 'always' | 'off') => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <div class="pin"></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'), { nestedStickyOptimization });
    const sceneVars = controller.createStickyTrigger({
      trigger: query('.scene'),
      end: '+=100',
      onRefreshInit: () => userResult,
    });
    const pinVars = controller.createStickyPin({ trigger: query('.pin'), end: '+=100' });

    // What ScrollTrigger.create() does first, and how the instance learns GSAP's class.
    sceneVars.onRefreshInit?.(fakeSelf);
    scroll = 5000;
    window.dispatchEvent(new Event('scroll'));

    return { controller, sceneVars, pinVars, wrapper: query('.root').parentElement! };
  };

  // First in this block: the page-level listener is attached once, so a test after another
  // that leaked it would see no attach at all.
  it('stops listening for scroll once the last instance is destroyed', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { controller } = setupPinned('always');
    const added = add.mock.calls.filter(([type]) => type === 'scroll').map(([, listener]) => listener);

    expect(added.length).toBeGreaterThan(0);
    controller.destroy();
    added.forEach((listener) => expect(remove).toHaveBeenCalledWith('scroll', listener));
  });

  // A refresh() that shortens the page lands short of the scroll it went back to.
  it('leaves the table in its state for the scroll refresh() got back to', () => {
    const { controller, wrapper } = setupPinned('always');

    vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
      scroll = Math.min((options as ScrollToOptions).top ?? scroll, 0);
    });
    scroll = 5000;
    controller.refresh();

    const afterRefresh = wrapper.style.cssText;

    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.style.cssText).toBe(afterRefresh);
    controller.destroy();
  });

  // Three Scene levels, all demoted at the top of the page.
  const setupLevels = (end: () => string) => {
    document.body.innerHTML = `
      <div class="root"><section class="s1"></section><section class="s2"></section><section class="s3"></section></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'), { nestedStickyOptimization: 'always' });
    const vars = ['.s1', '.s2', '.s3'].map((selector) => {
      const trigger = query(selector);

      placeAt(trigger, 3000);

      return controller.createStickyTrigger({ trigger, end });
    });

    vars[0].onRefreshInit?.(fakeSelf);

    return { controller, vars };
  };

  // The second level's wrapper has no style of its own left, whatever the scroll.
  const expectSecondInert = () => {
    const [, padding] = document.querySelectorAll('div[aria-hidden="true"]');
    const wrapper = padding.previousElementSibling as HTMLElement;

    for (const at of [5000, 0]) {
      scroll = at;
      window.dispatchEvent(new Event('scroll'));
      expect(wrapper.style.cssText).toBe('transition: none !important;');
    }
  };

  const hideSecond = () => {
    query('.s2').style.display = 'none';
  };

  // The table still holds the level's wrapper as demoted, and would write sticky back onto it.
  it.each([
    ['a kill made inert', ({ onKill }: ScrollTrigger.Vars) => onKill?.(fakeSelf)],
    ['whose trigger is hidden', hideSecond],
  ])('leaves a Scene level %s out of the table', (_, takeOut) => {
    const { controller, vars } = setupLevels(() => '+=100');

    takeOut(vars[1]);
    controller.refresh();
    expectSecondInert();
    controller.destroy();
  });

  // The levels still shown go back to the positions they had. This one's is out of the table.
  it('puts nothing back on the wrapper of a hidden trigger when refresh() throws', () => {
    let end = '+=100';
    const { controller } = setupLevels(() => end);

    hideSecond();
    end = 'max';
    expect(() => controller.refresh()).toThrow(/'max' keyword/);
    expectSecondInert();
    controller.destroy();
  });

  // GSAP measures at scroll 0 between its refreshInit dispatch and the render(-1) it calls on what
  // each listener returned. ScrollTrigger.create() runs onRefreshInit, whose refresh() puts the
  // table's own listener on before GSAP's first refresh; the caller's result goes back untouched.
  it('shows GSAP\'s refresh the layout for scroll 0 and puts the current one back on render(-1)', () => {
    const listeners: Record<string, () => unknown> = {};

    Object.assign(FakeScrollTrigger, {
      addEventListener: (type: string, callback: () => unknown) => {
        listeners[type] = callback;
      },
      removeEventListener: vi.fn(),
    });
    userResult = { render: vi.fn() };

    const { controller, sceneVars, wrapper } = setupPinned('always');

    // From 5000, past every range: the same element, far before its range at 0.
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.style.top).toBe('0px');
    Object.assign(FakeScrollTrigger, { isRefreshing: true });

    try {
      const init = listeners.refreshInit() as { render: (time: number) => void };

      expect(sceneVars.onRefreshInit?.(fakeSelf)).toBe(userResult);
      expect(wrapper.style.position).toBe('relative');
      scroll = 0;
      init.render(-1);
      expect(wrapper.style.position).toBe('sticky');
    } finally {
      Object.assign(FakeScrollTrigger, {
        isRefreshing: false,
        addEventListener: undefined,
        removeEventListener: undefined,
      });
      controller.destroy();
    }
  });

  // jsdom always runs the scroll-margin ramp in its JS form.
  it('reads the scroll for the JS ramp only once the far wrappers are demoted again', () => {
    const listeners: Record<string, () => unknown> = {};

    Object.assign(FakeScrollTrigger, {
      addEventListener: (type: string, callback: () => unknown) => {
        listeners[type] = callback;
      },
      removeEventListener: vi.fn(),
    });

    const { controller, sceneVars } = setupPinned('always');
    const stickyAtRead: number[] = [];
    const pinAtRead: string[] = [];

    window.dispatchEvent(new Event('scroll'));
    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => {
      // The pin trigger is never demoted: sticky, or static while a measurement reads.
      pinAtRead.push(query('.pin').style.position);
      stickyAtRead.push(Array.from(document.querySelectorAll<HTMLElement>('*'))
        .filter((el) => el.style.position === 'sticky' && !el.matches('.pin')).length);

      return scroll;
    });
    Object.assign(FakeScrollTrigger, { isRefreshing: true });

    try {
      listeners.refreshInit();
      sceneVars.onRefreshInit?.(fakeSelf);
    } finally {
      Object.assign(FakeScrollTrigger, {
        isRefreshing: false,
        addEventListener: undefined,
        removeEventListener: undefined,
      });
    }

    // The ramps' host carries the instance's own attribute (see scrollMargin.test.ts).
    const host = Array.from(document.querySelectorAll<HTMLElement>('*'))
      .find((el) => el.getAttributeNames().some((name) => name.startsWith('data-sst')))!;
    const id = host.getAttributeNames().find((name) => name.startsWith('data-sst'))!.slice(5);

    expect(stickyAtRead.length).toBeGreaterThan(0);
    expect(stickyAtRead.every((count) => count === 0)).toBe(true);
    expect(pinAtRead).not.toContain('relative');
    // The scene's whole dwell is behind a scroll of 5000.
    expect(host.style.getPropertyValue(`--${id}-c0`)).toBe('100px');
    controller.destroy();
  });

  // Taken for the first time inside one of GSAP's refreshes, the class's own refreshInit listener
  // missed that dispatch: the instance's result carries the restore, the caller's render included.
  it('hands back the restore through its own result when it first sees GSAP mid-refresh', () => {
    const render = vi.fn();

    class RefreshingScrollTrigger {
      static refresh = vi.fn();

      static isRefreshing = true;
    }

    userResult = { render };

    const { controller, sceneVars, wrapper } = setupPinned('always');

    window.dispatchEvent(new Event('scroll'));

    const returned = sceneVars.onRefreshInit?.(
      Object.create(RefreshingScrollTrigger.prototype) as ScrollTrigger,
    ) as unknown as typeof userResult;

    expect(wrapper.style.position).toBe('relative');
    scroll = 0;
    returned!.render(-1);
    expect(render).toHaveBeenCalledWith(-1);
    expect(wrapper.style.position).toBe('sticky');
    controller.destroy();
  });

  it('reports refresh()\'s own error when rebuilding the table throws too, and gives up the table', async () => {
    document.body.innerHTML = '<div class="root"><section class="scene"></section></div><div class="pin"></div>';

    let end = 'bottom top';
    const controller = new StickyScrollTrigger(query('.root'), { nestedStickyOptimization: 'always' });
    const sceneVars = controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });

    controller.createStickyPin({ trigger: query('.pin'), end: () => end });
    sceneVars.onRefreshInit?.(fakeSelf);
    scroll = 5000;
    window.dispatchEvent(new Event('scroll'));

    const wrapper = query('.root').parentElement!;

    expect(wrapper.style.position).toBe('relative');
    end = 'max';
    // Past the end of the task, so the build scans the document again.
    await flushMicrotasks();

    const scan = document.querySelectorAll.bind(document);

    vi.spyOn(document, 'querySelectorAll').mockImplementation((selector: string) => {
      if (selector === '*') throw new Error('table');

      return scan(selector);
    });

    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);

    process.on('uncaughtException', onUncaught);

    try {
      expect(() => controller.refresh()).toThrow(/'max' keyword/);
      // Not left relative without the z-index/will-change the refresh took back.
      expect(wrapper.style.position).toBe('sticky');
      await flushMicrotasks();
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    // The table's error is reported too, from a microtask.
    expect(uncaught).toEqual([new Error('table')]);
    vi.mocked(document.querySelectorAll).mockRestore();
    controller.destroy();
  });

  // The other instance's wrapper stays relative while this one fails: emptying the table gives it
  // back whole, z-index/will-change included.
  it('gives up the table when only rebuilding it throws, and reports that error off the stack', async () => {
    const { controller, wrapper } = setupPinned('always');

    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="other"><section class="otherScene"></section></div>',
    );

    const other = new StickyScrollTrigger(query('.other'), { nestedStickyOptimization: 'off' });

    other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.style.position).toBe('relative');
    // Past the end of the task, so the build scans the document again.
    await flushMicrotasks();

    const scan = document.querySelectorAll.bind(document);

    vi.spyOn(document, 'querySelectorAll').mockImplementation((selector: string) => {
      if (selector === '*') throw new Error('table');

      return scan(selector);
    });

    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);

    process.on('uncaughtException', onUncaught);

    try {
      // A caller like #scheduleCatchUp carries on to GSAP's refresh: the error comes off the stack.
      expect(() => other.refresh()).not.toThrow();
      expect(wrapper.style.cssText).toBe('transition: none !important; position: sticky; top: 0px;');
      await flushMicrotasks();
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    expect(uncaught).toEqual([new Error('table')]);
    vi.mocked(document.querySelectorAll).mockRestore();
    other.destroy();
    controller.destroy();
  });

  // Right after a jump to the top, before the scroll event, the table still holds the state from
  // below. A read there puts another instance's wrapper in its state for 0, as GSAP measures it,
  // and leaves its own, which it puts back itself.
  it('puts another instance\'s wrapper past its freeze to its state for 0 for a read just after a jump to the top', () => {
    document.body.innerHTML = `
      <div class="root"><section class="scene"></section></div>
      <div class="other"><section class="otherScene"></section></div>
    `;

    const controller = new StickyScrollTrigger(query('.root'), { nestedStickyOptimization: 'always' });
    const other = new StickyScrollTrigger(query('.other'), { nestedStickyOptimization: 'always' });
    const vars = [
      controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' }),
      other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' }),
    ];

    vars.forEach((layer) => layer.onRefreshInit?.(fakeSelf));
    scroll = 5000;
    window.dispatchEvent(new Event('scroll'));

    const wrapper = query('.root').parentElement!;
    const otherWrapper = query('.other').parentElement!;

    expect([wrapper.style.position, otherWrapper.style.position]).toEqual(['relative', 'relative']);

    scroll = 0;
    controller.resolveScrollPosition(query('.otherScene'), 'top top');
    expect([wrapper.style.position, otherWrapper.style.position]).toEqual(['relative', 'sticky']);

    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.style.position).toBe('sticky');
    other.destroy();
    controller.destroy();
  });

  // A pin destroy() unwraps after unregistering must not register the instance again: it would
  // keep the page's table and GSAP listeners alive for an instance that's gone.
  it('stays unregistered once destroy() has unwrapped its pins', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });

    const { controller } = setupPinned('always');
    // A class of its own, so the table can't take it for one it already listens to.
    const { Cls, listeners } = makeClass({ rec: 0 });
    const add = vi.spyOn(Cls, 'addEventListener');

    controller.destroy();
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="other"><section class="otherScene"></section></div>',
    );

    const other = new StickyScrollTrigger(query('.other'), { nestedStickyOptimization: 'off' });
    const vars = other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' });

    vars.onRefreshInit?.(Object.create(Cls.prototype) as ScrollTrigger);
    other.destroy();

    // With no instance using the table left, the only listener is the refresh the layer's creation
    // queued, gone on the next frame.
    expect(add.mock.calls.map(([type]) => type)).toEqual(['refreshInit']);
    vi.advanceTimersToNextFrame();
    expect(listeners).toHaveLength(0);
    expect(Cls.refresh).not.toHaveBeenCalled();
  });

  it('rejects a value other than auto, always or off', () => {
    document.body.innerHTML = '<div class="root"></div>';

    expect(() => new StickyScrollTrigger(query('.root'), {
      nestedStickyOptimization: 'on' as never,
    })).toThrow('nestedStickyOptimization must be \'auto\', \'always\' or \'off\', got on');
  });

  // scrollMarginTargets: null turns that option off; null here mustn't quietly mean 'auto'.
  it('rejects null', () => {
    document.body.innerHTML = '<div class="root"></div>';

    expect(() => new StickyScrollTrigger(query('.root'), {
      nestedStickyOptimization: null as never,
    })).toThrow('nestedStickyOptimization must be \'auto\', \'always\' or \'off\', got null');
  });

  // A pin trigger is the page's own element: see DormancyClient.
  it('demotes this instance\'s wrappers on refresh() with always, never its pin triggers', () => {
    const { controller, wrapper } = setupPinned('always');

    expect(wrapper.style.position).toBe('relative');
    expect(query('.pin').style.cssText).toBe('position: sticky; top: 0px;');
    controller.destroy();
  });

  it('demotes nothing with off', () => {
    const { controller, wrapper } = setupPinned('off');

    expect(wrapper.style.position).toBe('sticky');
    expect(query('.pin').style.position).toBe('sticky');
    controller.destroy();
  });

  it('gives a killed pin\'s trigger back whole with always', () => {
    const { controller, pinVars, wrapper } = setupPinned('always');

    expect(wrapper.style.position).toBe('relative');
    pinVars.onKill?.(fakeSelf);

    expect(query('.pin').style.cssText).toBe('');
    controller.destroy();
  });

  it('gives every element back on destroy()', () => {
    const { controller } = setupPinned('always');

    controller.destroy();

    expect(query('.pin').style.cssText).toBe('');
    expect(query('.root').parentElement).toBe(document.body);
  });
});

describe('a kill followed by a GSAP refresh in the same task', () => {
  let dwell = 100;

  const setupScenes = (
    cls: object,
    end: () => string = () => `+=${dwell}`,
    options: ConstructorParameters<typeof StickyScrollTrigger>[1] = {},
  ) => {
    document.body.innerHTML = `
      <div class="host">
        <div class="root">
          <section class="s1"></section>
          <section class="s2"></section>
          <section class="s3"></section>
        </div>
      </div>`;

    const controller = new StickyScrollTrigger(query('.root'), options);
    const vars = ['.s1', '.s2', '.s3'].map((sel) =>
      controller.createStickyTrigger({ trigger: query(sel), end }));

    controller.refresh();

    const self = Object.create((cls as { prototype: object }).prototype) as ScrollTrigger;

    return { controller, vars, self };
  };

  const paddingTotal = () => livePaddings()
    .reduce((sum, el) => sum + (parseFloat(el.style.height) || 0), 0);

  // The browser's scroll anchoring, with every padding above the viewport: the scroll follows
  // whatever their heights lose or gain.
  const anchorScroll = (from: number) => {
    const total = paddingTotal();

    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => from - (total - paddingTotal()));
  };

  afterEach(() => {
    vi.restoreAllMocks();
    dwell = 100;
  });

  it('refreshes once for a batch a layer\'s refreshInit runs', () => {
    const { Cls, listeners } = makeClass({ rec: 0 });
    const end = vi.fn(() => `+=${dwell}`);
    const { controller, vars, self } = setupScenes(Cls, end);

    vars[0].onKill?.(self);
    end.mockClear();
    Cls.isRefreshing = true;
    vars[1].onRefreshInit?.(self);
    vars[2].onRefreshInit?.(self);
    [...listeners].forEach((callback) => callback());
    Cls.isRefreshing = false;

    const inBatch = end.mock.calls.length;

    // As many reads as one refresh() of the two layers left makes.
    expect(inBatch).toBe(endCallsPerRefresh(controller, end));
  });

  // The instance created first is dispatched first, before the batch's listener.
  it('rebuilds before an instance created earlier measures in that refresh', () => {
    const { Cls, listeners } = makeClass({ rec: 0 });

    document.body.innerHTML = `
      <div class="first"><section class="f1"></section></div>
      <div class="root"><section class="s1"></section><section class="s2"></section></div>`;

    const paddingsSeen: number[] = [];
    const first = new StickyScrollTrigger(query('.first'));
    const firstVars = first.createStickyTrigger({
      trigger: query('.f1'),
      start: () => {
        paddingsSeen.push(livePaddings().length);

        return 'top top';
      },
      end: '+=100',
    });
    const controller = new StickyScrollTrigger(query('.root'));
    const vars = ['.s1', '.s2'].map((sel) =>
      controller.createStickyTrigger({ trigger: query(sel), end: '+=100' }));
    const self = Object.create(Cls.prototype) as ScrollTrigger;

    first.refresh();
    controller.refresh();
    paddingsSeen.length = 0;
    vars[1].onKill?.(self);
    Cls.isRefreshing = true;
    firstVars.onRefreshInit?.(self);
    vars[0].onRefreshInit?.(self);
    [...listeners].forEach((callback) => callback());
    Cls.isRefreshing = false;

    expect(paddingsSeen).toEqual([2]);
  });

  it('rebuilds in that refresh\'s refreshInit, and skips the batch', async () => {
    const { Cls, listeners, gsapRefresh } = makeClass({ rec: 0 });
    const { vars, self } = setupScenes(Cls);

    vars[0].onKill?.(self);
    vars[1].onKill?.(self);
    expect(livePaddings()).toHaveLength(3);

    gsapRefresh();
    expect(livePaddings()).toHaveLength(1);

    await flushMicrotasks();
    expect(Cls.refresh).not.toHaveBeenCalled();
    expect(listeners).toHaveLength(0);
  });

  it('rebuilds in the batch and drops the listener when no GSAP refresh comes', async () => {
    const { Cls, listeners } = makeClass({ rec: 0 });
    const { vars, self } = setupScenes(Cls);

    vars[0].onKill?.(self);
    expect(listeners.length).toBeGreaterThan(0);

    await flushMicrotasks();
    expect(Cls.refresh).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(0);
  });

  // Every padding is above the viewport: the content there sits 200px higher without the two.
  it('moves GSAP\'s scroll record so the content at the viewport\'s top stays put', () => {
    const scroller = { rec: 2500 };
    const { Cls, gsapRefresh } = makeClass(scroller);
    const { vars, self } = setupScenes(Cls);

    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(2500);
    vars[0].onKill?.(self);
    vars[1].onKill?.(self);
    gsapRefresh();

    expect(livePaddings()).toHaveLength(1);
    expect(scroller.rec).toBe(2300);
  });

  // GSAP records the scroll after the browser's anchoring has already followed the kill.
  it('doesn\'t add the browser\'s anchoring to the record it moves', () => {
    const scroller = { rec: 2500 };
    const { Cls, gsapRefresh } = makeClass(scroller);
    const { vars, self } = setupScenes(Cls);

    anchorScroll(2500);
    vars[0].onKill?.(self);
    vars[1].onKill?.(self);
    gsapRefresh();

    expect(scroller.rec).toBe(2300);
  });

  // Once the shrunk dwell is written, no scroll read comes before the table demotes the wrappers
  // again. jsdom puts everything at 0: the table built at 0 leaves every wrapper behind 5000, and
  // the one rebuilt near 5000 leaves them ahead of the 0 GSAP measures at.
  it('reads the scroll for the record only once the far wrappers are demoted again', () => {
    const scroller = { rec: 5000 };
    const { Cls, gsapRefresh } = makeClass(scroller);
    const { vars, self } = setupScenes(Cls, undefined, { nestedStickyOptimization: 'always' });
    const stickyWrappers = () => Array.from(document.querySelectorAll<HTMLElement>('*'))
      .filter((el) => el.style.position === 'sticky');
    const total = paddingTotal();
    const stickyAtReadAfterShrink: number[] = [];
    let from = 0;

    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => {
      if (paddingTotal() < total) stickyAtReadAfterShrink.push(stickyWrappers().length);

      return from - (total - paddingTotal());
    });
    vars[0].onRefreshInit?.(self);
    from = 5000;
    window.dispatchEvent(new Event('scroll'));
    expect(stickyWrappers()).toHaveLength(0);

    vars[0].onKill?.(self);
    vars[1].onKill?.(self);
    gsapRefresh();

    expect(stickyAtReadAfterShrink.length).toBeGreaterThan(0);
    expect(stickyAtReadAfterShrink.every((count) => count === 0)).toBe(true);
    expect(scroller.rec).toBe(4800);
  });

  // A refreshInit listener ahead of this one can move the scroll, and GSAP still scrolls back to
  // its record.
  it('keeps the content at GSAP\'s record, not at the scroll during its refresh', () => {
    const scroller = { rec: 2500 };
    const { Cls, gsapRefresh } = makeClass(scroller);
    const { vars, self } = setupScenes(Cls);

    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(2400);
    vars[0].onKill?.(self);
    vars[1].onKill?.(self);
    gsapRefresh();

    expect(scroller.rec).toBe(2300);
  });

  // GSAP sets the scroll itself once it has measured, record or not.
  it('never scrolls inside GSAP\'s refresh, even with no record to move', () => {
    const { Cls, gsapRefresh } = makeClass({ rec: 0 });
    const { vars, self } = setupScenes(Cls);
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(2500);
    vars[0].onKill?.(self);
    gsapRefresh();

    expect(livePaddings()).toHaveLength(2);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  // A resize changes the dwell above the viewport too, and GSAP scrolls back to its number then.
  it('leaves GSAP\'s scroll record alone in a refresh no kill started', () => {
    const scroller = { rec: 2500 };
    const { Cls } = makeClass(scroller);
    const { controller, vars, self } = setupScenes(Cls);

    vars[0].onRefreshInit?.(self);
    anchorScroll(2500);
    dwell = 50;
    Cls.isRefreshing = true;
    controller.refresh();
    Cls.isRefreshing = false;

    expect(paddingTotal()).toBe(150);
    expect(scroller.rec).toBe(2500);
  });

  const scrollToSpy = () => vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

  // The scroll follows scrollTo here, as a browser's does.
  const followScrollTo = (from: number) => {
    let y = from;

    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => y);

    return vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
      y = (options as ScrollToOptions).top ?? y;
    });
  };

  // GSAP's record outlives its refresh, so a stale one is left in place: only the scroll counts.
  describe('with no GSAP refresh in the task', () => {
    it('scrolls the batch\'s rebuild back to the content at the viewport\'s top', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars[0].onKill?.(self);
      vars[1].onKill?.(self);
      expect(scrollTo).not.toHaveBeenCalled();

      await flushMicrotasks();
      expect(livePaddings()).toHaveLength(1);
      expect(scrollTops(scrollTo)).toEqual([2300]);

      // The batch is done: a refresh after it is a resize's and keeps the scroll.
      dwell = 50;
      controller.refresh();
      expect(scrollTops(scrollTo)).toEqual([2300, 0, 2300]);
    });

    // GSAP's dispatch runs each trigger's onRefreshInit, then the listeners added since.
    it('rebuilds once, in the refreshInit of the GSAP refresh the batch starts', async () => {
      const { Cls, listeners } = makeClass({ rec: 0 });
      const inGsapRefresh: boolean[] = [];
      const end = vi.fn(() => {
        inGsapRefresh.push(Cls.isRefreshing);

        return '+=100';
      });
      const { controller, vars, self } = setupScenes(Cls, end);

      Cls.refresh.mockImplementation(() => {
        Cls.isRefreshing = true;
        vars.slice(1).forEach((layerVars) => layerVars.onRefreshInit?.(self));
        [...listeners].forEach((callback) => callback());
        Cls.isRefreshing = false;
      });
      inGsapRefresh.length = 0;
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(Cls.refresh).toHaveBeenCalledTimes(1);
      // Every evaluation inside GSAP's refresh, as many as one refresh() of the layers left makes.
      expect(inGsapRefresh).not.toContain(false);

      const inBatch = inGsapRefresh.length;

      expect(inBatch).toBe(endCallsPerRefresh(controller, end));
    });

    it('leaves a kill during the batch\'s GSAP refresh to a GSAP refresh of its own', async () => {
      const { Cls, gsapRefresh } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);

      // The second kill comes from onRefresh, once GSAP has measured.
      Cls.refresh.mockImplementationOnce(() => {
        gsapRefresh();
        vars[1].onKill?.(self);
      });
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(Cls.refresh).toHaveBeenCalledTimes(2);
      expect(livePaddings()).toHaveLength(1);
    });

    // GSAP's dispatch has no try/catch: a listener before the batch's stops the rest.
    it('still rebuilds when a refreshInit listener before the batch\'s throws', async () => {
      const { Cls, listeners } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);

      Cls.refresh.mockImplementation(() => {
        throw new Error('listener');
      });

      const uncaught = await runDispatch(() => vars[0].onKill?.(self));

      expect(uncaught.map((error) => (error as Error).message)).toEqual(['listener']);
      expect(livePaddings()).toHaveLength(2);
      expect(listeners).toHaveLength(0);
    });

    it('doesn\'t scroll where the browser\'s anchoring has already kept the content', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = scrollToSpy();

      anchorScroll(2500);
      vars[0].onKill?.(self);
      vars[1].onKill?.(self);
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(1);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('scrolls the last kill\'s teardown back to the content at the viewport\'s top', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = scrollToSpy();

      vi.spyOn(window, 'scrollY', 'get').mockReturnValue(2500);
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      expect(livePaddings()).toHaveLength(0);

      await flushMicrotasks();
      expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
    });

    it('doesn\'t scroll the last kill where the browser\'s anchoring has kept the content', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = scrollToSpy();

      anchorScroll(2500);
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(0);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    // A setup run again in the task puts the dwell back, and the content stays put without a
    // scroll; keeping it would shift it by that dwell.
    it('leaves the scroll alone when a registration follows the last kill in the task', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));
      controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
      controller.refresh();
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(1);
      expect(scrollTops(scrollTo)).toEqual([0, 2500]);
    });

    // Nested instances: the outer one's layers were there all along and put nothing back.
    it('keeps the content beside an instance on a container around it that was armed already', async () => {
      const { Cls } = makeClass({ rec: 2500 });

      document.body.innerHTML = `
        <div class="outer"><section class="o1"></section>
          <div class="host"><div class="root">
            <section class="s1"></section><section class="s2"></section><section class="s3"></section>
          </div></div>
        </div>`;

      const outer = new StickyScrollTrigger(query('.outer'));

      outer.createStickyTrigger({ trigger: query('.o1'), end: '+=100' });

      const controller = new StickyScrollTrigger(query('.root'));
      const vars = ['.s1', '.s2', '.s3'].map((sel) =>
        controller.createStickyTrigger({ trigger: query(sel), end: '+=100' }));
      const self = Object.create(Cls.prototype) as ScrollTrigger;

      controller.refresh();

      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
      outer.destroy();
    });

    // No trigger updates at a scroll in between.
    it('keeps the content with one move around the batch\'s GSAP refresh', async () => {
      const scroller = { rec: 0 };
      const { Cls, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);
      const scrollAfterGsapRefresh: number[] = [];

      // GSAP's refresh records the scroll, dispatches refreshInit, measures, then scrolls back to
      // its record and clears it.
      Cls.refresh.mockImplementation(() => {
        scroller.rec = window.scrollY;
        gsapRefresh();
        window.scrollTo({ top: scroller.rec, behavior: 'instant' });
        scroller.rec = 0;
        scrollAfterGsapRefresh.push(window.scrollY);
      });
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      await flushMicrotasks();

      expect(scrollAfterGsapRefresh).toEqual([2200]);
      expect(new Set(scrollTo.mock.calls.map(([options]) => (options as ScrollToOptions).top)))
        .toEqual(new Set([2200]));
    });

    // GSAP has scrolled back and cleared its record by onRefresh and the update after it.
    it('keeps the content for a last kill after GSAP has scrolled back in its refresh', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      Cls.isRefreshing = true;
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      Cls.isRefreshing = false;
      expect(livePaddings()).toHaveLength(0);
      expect(scrollTo).not.toHaveBeenCalled();

      await flushMicrotasks();
      expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
    });

    it('moves GSAP\'s record for a last kill when GSAP refreshes later in the task', () => {
      const scroller = { rec: 2500 };
      const { Cls, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));
      gsapRefresh();

      expect(scroller.rec).toBe(2200);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    // A layer killed before the first refresh() never padded anything.
    it('leaves the scroll alone for a kill before the first build', async () => {
      const { Cls } = makeClass({ rec: 0 });

      document.body.innerHTML = `
        <div class="host"><div class="root">
          <section class="s1"></section><section class="s2"></section><section class="s3"></section>
        </div></div>`;

      const controller = new StickyScrollTrigger(query('.root'));
      const vars = ['.s1', '.s2', '.s3'].map((sel) =>
        controller.createStickyTrigger({ trigger: query(sel), end: '+=100' }));
      const self = Object.create(Cls.prototype) as ScrollTrigger;
      const scrollTo = followScrollTo(2500);

      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(2);
      expect(scrollTo).not.toHaveBeenCalled();
      controller.destroy();
    });

    // A scroll listener ahead of GSAP's sees the first scroll after a pause as no scroll yet.
    it('drops the last kill\'s keep when a scroll has begun by the time it runs', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));
      Cls.scrolling = true;
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(0);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    // A route change: the page leaves, and the router scrolls, in the task that killed the layers.
    it('leaves the scroll to the app when the container has left the page before the keep', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));
      controller.destroy();
      query('.host').remove();
      window.scrollTo({ top: 0, behavior: 'instant' });
      await flushMicrotasks();

      expect(scrollTops(scrollTo)).toEqual([0]);
    });

    // A Suspense boundary showing its fallback hides its content's top element, the container here.
    it('leaves the scroll to the browser when the container itself is hidden before the keep', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));
      controller.destroy();
      query('.root').style.display = 'none';
      await flushMicrotasks();

      expect(scrollTo).not.toHaveBeenCalled();
    });

    // The next page's setup refreshes GSAP in the same task.
    it('leaves GSAP\'s record alone when the container has left the page before GSAP refreshes', () => {
      const scroller = { rec: 2500 };
      const { Cls, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);

      followScrollTo(2500);
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      query('.host').remove();
      gsapRefresh();

      expect(scroller.rec).toBe(2500);
    });

    // Inside GSAP's refresh, the kill moves the record at once.
    it('leaves GSAP\'s record alone for a kill inside its refresh once the container has left the page', () => {
      const scroller = { rec: 2500 };
      const { Cls } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);

      followScrollTo(2500);
      query('.host').remove();
      Cls.isRefreshing = true;
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      Cls.isRefreshing = false;

      expect(scroller.rec).toBe(2500);
    });

    // Not the last kill: the batch's rebuild keeps the content, through refresh().
    it('leaves the scroll to the app for the batch\'s rebuild once the container has left the page', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars[0].onKill?.(self);
      vars[1].onKill?.(self);
      query('.host').remove();
      await flushMicrotasks();

      expect(scrollTo).not.toHaveBeenCalled();
    });

    // A gsap.context revert and re-run with an instance per run.
    it('leaves the scroll alone when a new instance on the container registers in the task', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));

      const next = new StickyScrollTrigger(query('.host'));

      next.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
      await flushMicrotasks();

      expect(scrollTo).not.toHaveBeenCalled();
      next.destroy();
    });

    it('keeps the content when only an instance elsewhere registers in the task', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);
      const elsewhere = document.createElement('div');

      elsewhere.innerHTML = '<section class="other"></section>';
      document.body.append(elsewhere);
      vars.forEach((layerVars) => layerVars.onKill?.(self));

      const next = new StickyScrollTrigger(elsewhere);

      next.createStickyTrigger({ trigger: query('.other'), end: '+=100' });
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
      next.destroy();
    });

    it('still batches the next kill after the batch\'s rebuild throws', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      let fail = false;
      const { vars, self } = setupScenes(Cls, () => {
        if (fail) throw new Error('boom');

        return '+=100';
      });
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => uncaught.push(error);

      vars[0].onKill?.(self);
      fail = true;
      process.on('uncaughtException', onUncaught);

      try {
        await flushMicrotasks();
      } finally {
        process.off('uncaughtException', onUncaught);
        fail = false;
      }

      expect(uncaught).toHaveLength(1);

      vars[1].onKill?.(self);
      await flushMicrotasks();
      expect(livePaddings()).toHaveLength(1);
    });

    it('keeps the content for a kill after a refresh() that already used up an earlier one', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars[0].onKill?.(self);
      controller.refresh();
      expect(scrollTops(scrollTo)).toEqual([0, 2400]);

      vars[1].onKill?.(self);
      await flushMicrotasks();
      expect(livePaddings()).toHaveLength(1);
      expect(scrollTops(scrollTo)).toEqual([0, 2400, 2300]);
    });

    it('leaves the scroll alone in a refresh no kill started', () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { controller } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      dwell = 50;
      controller.refresh();

      expect(paddingTotal()).toBe(150);
      expect(scrollTops(scrollTo)).toEqual([0, 2500]);
    });
  });

  // The next refresh puts back what a failed one left unpadded.
  it('leaves GSAP\'s scroll record alone when the rebuild throws', async () => {
    const scroller = { rec: 2500 };
    const { Cls, gsapRefresh } = makeClass(scroller);
    let fail = false;
    const { vars, self } = setupScenes(Cls, () => {
      if (fail) throw new Error('boom');

      return '+=100';
    });

    anchorScroll(2500);
    vars[0].onKill?.(self);
    fail = true;

    // The listener's throw goes off the stack, as the onRefreshInit handler's does.
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);

    process.on('uncaughtException', onUncaught);

    try {
      gsapRefresh();
      await flushMicrotasks();
    } finally {
      process.off('uncaughtException', onUncaught);
      fail = false;
    }

    expect(uncaught).toHaveLength(1);
    expect(scroller.rec).toBe(2500);
  });

  // GSAP holds its own refresh for the end of a scroll; a scroll mid-fling would stop the fling.
  describe('while GSAP reports a scroll', () => {
    beforeEach(() => {
      // performance.now stays on the shared clock, past the trips earlier tests made.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('holds the batch until the scroll stops, then keeps the content and refreshes GSAP once', async () => {
      const { Cls, listeners } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      vi.advanceTimersByTime(250);

      expect(livePaddings()).toHaveLength(3);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(Cls.refresh).not.toHaveBeenCalled();

      // No scrollEnd or other event: ScrollTrigger.killAll() drops every GSAP listener.
      listeners.length = 0;
      Cls.scrolling = false;
      vi.advanceTimersByTime(100);

      expect(livePaddings()).toHaveLength(2);
      expect(scrollTo.mock.calls).toEqual([[{ top: 2400, behavior: 'instant' }]]);
      expect(Cls.refresh).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    // destroy() drops the held batch's listener; GSAP's dispatch maps over the live array.
    it('a destroy() inside a GSAP refresh keeps GSAP\'s dispatch from skipping the listener after it', async () => {
      const { Cls, listeners, gsapRefresh } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const destroy = () => controller.destroy();
      const next = vi.fn();

      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      Cls.addEventListener('refreshInit', destroy);
      Cls.addEventListener('refreshInit', next);
      gsapRefresh(true, true);
      await flushMicrotasks();

      expect(next).toHaveBeenCalledTimes(1);
      expect(listeners).toEqual([destroy, next]);
    });

    // GSAP counts the scroll event of the library's own trip to 0 as a scroll, for 200-450 ms.
    const gsapRefreshTrip = (
      Cls: { isRefreshing: boolean },
      vars: ReturnType<typeof setupScenes>['vars'],
      self: ScrollTrigger,
    ) => {
      Cls.isRefreshing = true;
      vars.forEach((layerVars) => layerVars.onRefreshInit?.(self));
      Cls.isRefreshing = false;
    };

    // refresh() on another instance on the page, which trips to 0 at rest.
    const refreshElsewhere = () => {
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div class="otherRoot"><section class="otherScene"></section></div>',
      );

      const other = new StickyScrollTrigger(query('.otherRoot'));

      other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' });
      other.refresh();
    };

    it('runs a kill right after the library\'s own trip at rest at once', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      gsapRefreshTrip(Cls, vars, self);
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
      scrollTo.mockClear();
      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(2);
      expect(scrollTo.mock.calls).toEqual([[{ top: 2400, behavior: 'instant' }]]);
      expect(Cls.refresh).toHaveBeenCalledTimes(1);
    });

    it('runs a held batch once the library\'s own trip is the only scroll left', async () => {
      const { Cls } = makeClass({ rec: 2500 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      // The user's scroll stops; before the poll, another instance's refresh() trip restarts
      // GSAP's count.
      Cls.scrolling = false;
      refreshElsewhere();
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
      Cls.scrolling = true;
      scrollTo.mockClear();
      vi.advanceTimersByTime(100);

      // The other instance's one too.
      expect(livePaddings()).toHaveLength(3);
      expect(scrollTo.mock.calls).toEqual([[{ top: 2400, behavior: 'instant' }]]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('lets a GSAP refresh before the scroll stops run the held batch', async () => {
      const scroller = { rec: 2500 };
      const { Cls, listeners, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);

      vi.spyOn(window, 'scrollY', 'get').mockReturnValue(2500);
      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      gsapRefresh();

      expect(livePaddings()).toHaveLength(2);
      expect(scroller.rec).toBe(2400);

      Cls.scrolling = false;
      vi.advanceTimersByTime(100);
      expect(Cls.refresh).not.toHaveBeenCalled();
      expect(listeners).toHaveLength(0);
    });

    it('drops the held batch on destroy()', async () => {
      const { Cls, listeners } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);

      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      controller.destroy();

      expect(listeners).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      Cls.scrolling = false;
      vi.advanceTimersByTime(100);
      expect(Cls.refresh).not.toHaveBeenCalled();
    });

    it('drops the listener of a held batch a GSAP refresh ran, when a later kill holds another', async () => {
      const { Cls, listeners, gsapRefresh } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);

      followScrollTo(2500);
      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      gsapRefresh();
      vars[1].onKill?.(self);
      await flushMicrotasks();

      Cls.scrolling = false;
      vi.advanceTimersByTime(100);
      expect(livePaddings()).toHaveLength(1);
      expect(Cls.refresh).toHaveBeenCalledTimes(1);
      expect(listeners).toHaveLength(0);
    });

    // As GSAP holds its own refresh: a finger held still keeps isScrolling() true, and so does
    // ScrollTrigger.disable() mid-scroll.
    it('waits as long as GSAP reports a scroll, however long the scroll stands still', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);

      followScrollTo(2500);
      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      vi.advanceTimersByTime(5000);
      expect(livePaddings()).toHaveLength(3);

      Cls.scrolling = false;
      vi.advanceTimersByTime(100);
      expect(livePaddings()).toHaveLength(2);
    });

    // A refresh() the page calls itself is no fling: kd6 skipped its scroll and the content
    // jumped where the browser doesn't anchor.
    it('keeps the content in a refresh() called mid-scroll', () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      Cls.scrolling = true;
      vars[0].onKill?.(self);
      controller.refresh();

      expect(livePaddings()).toHaveLength(2);
      expect(scrollTops(scrollTo)).toEqual([2400]);
      controller.destroy();
    });

    // That function scrolls too, which mid-fling would stop it.
    // GSAP's scroll function: a getter that returns the cached scroll, a setter that scrolls.
    const cachingScroller = (initial: number) => {
      let cached = initial;

      return vi.fn((value?: number) => {
        if (value === undefined) return cached;

        cached = Math.round(value);

        return undefined;
      });
    };

    it('updates GSAP\'s cached scroll after the browser\'s anchoring has moved it', async () => {
      const scroller = cachingScroller(2500);
      const { Cls } = makeClass(scroller as { rec?: unknown });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = scrollToSpy();

      anchorScroll(2500);
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(2);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(scroller).toHaveBeenLastCalledWith(2400);
    });

    // That function scrolls too, which mid-fling would stop it.
    it('leaves GSAP\'s scroll function alone when its cache already holds the scroll', async () => {
      const scroller = cachingScroller(2400);
      const { Cls } = makeClass(scroller as { rec?: unknown });
      const { vars, self } = setupScenes(Cls);

      scrollToSpy();
      anchorScroll(2500);
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(2);
      expect(scroller.mock.calls.every((args) => args.length === 0)).toBe(true);
    });

    it('scrolls to a whole pixel, as GSAP\'s scroll function sets the cache', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls, () => '+=100.4');
      const scrollTo = followScrollTo(2500);

      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 2400, behavior: 'instant' }]]);
    });

    // A trigger created before the next scroll event scrolls back up to GSAP's cached number.
    it('tells GSAP\'s scroll function where it scrolled', async () => {
      const scroller = vi.fn();
      const { Cls } = makeClass(scroller as { rec?: unknown });
      const { vars, self } = setupScenes(Cls);

      followScrollTo(2500);
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(scroller).toHaveBeenLastCalledWith(2400);
    });

    describe('the last kill', () => {
      it('keeps the structure until the scroll stops, and refresh() leaves it alone', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        await flushMicrotasks();
        dwell = 50;
        controller.refresh();

        expect(paddingTotal()).toBe(300);
        expect(scrollTops(scrollTo)).toEqual([]);

        Cls.scrolling = false;
        vi.advanceTimersByTime(100);
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(query('.root').parentElement).toBe(query('.host'));
        expect(scrollTops(scrollTo)).toEqual([2200]);
        expect(Cls.refresh).toHaveBeenCalledTimes(1);
      });

      // GSAP measures in that refresh, and nothing refreshes it again once the scroll stops.
      it('tears down in a GSAP refresh before the scroll stops', async () => {
        const scroller = { rec: 2500 };
        const { Cls, gsapRefresh } = makeClass(scroller);
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        await flushMicrotasks();
        gsapRefresh();

        expect(livePaddings()).toHaveLength(0);
        expect(scroller.rec).toBe(2200);

        Cls.scrolling = false;
        vi.advanceTimersByTime(100);
        expect(Cls.refresh).not.toHaveBeenCalled();
        expect(scrollTo).not.toHaveBeenCalled();
      });

      // Inside a trigger callback, the first scroll after a pause doesn't read as scrolling yet.
      it('waits out a GSAP update alone, and tears down before GSAP measures', async () => {
        const { Cls, gsapRefresh } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const paddingsAtGsapRefresh: number[] = [];

        Cls.refresh.mockImplementation(() => {
          gsapRefresh();
          paddingsAtGsapRefresh.push(livePaddings().length);
        });
        Cls.isUpdating = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        expect(livePaddings()).toHaveLength(3);

        Cls.isUpdating = false;
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(paddingsAtGsapRefresh).toEqual([0]);
      });

      it('tears down at once inside GSAP\'s refresh', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);

        Cls.scrolling = true;
        Cls.isRefreshing = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        Cls.isRefreshing = false;

        expect(livePaddings()).toHaveLength(0);
      });

      it('reuses the structure for a registration before the scroll stops', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        controller.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
        controller.refresh();

        // As at rest: the setup puts the dwell back, and no GSAP refresh keeps the content.
        expect(livePaddings()).toHaveLength(1);
        expect(scrollTops(scrollTo)).toEqual([]);

        Cls.scrolling = false;
        await flushMicrotasks();
        vi.advanceTimersByTime(100);
        expect(livePaddings()).toHaveLength(1);
      });

      it('hands the root back to a new instance that only resolves a trigger on it', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const next = new StickyScrollTrigger(query('.root'));

        expect(livePaddings()).toHaveLength(3);

        next.createResolvedTrigger({ trigger: query('.s1') });
        expect(livePaddings()).toHaveLength(0);
        expect(query('.root').parentElement).toBe(query('.host'));
        next.destroy();
      });

      // Mid-scroll the keep waits for GSAP's record, which the batch's GSAP refresh has.
      it('keeps the content in the GSAP refresh after a resolve took the hold down', () => {
        const scroller = { rec: 2500 };
        const { Cls, gsapRefresh } = makeClass(scroller);
        const { vars, self } = setupScenes(Cls);

        followScrollTo(2500);
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const next = new StickyScrollTrigger(query('.root'));

        next.createResolvedTrigger({ trigger: query('.s1') });
        gsapRefresh();

        expect(scroller.rec).toBe(2200);
        next.destroy();
      });

      // A gsap.context revert and re-run on the same instance, mid-freeze: the progress goes on.
      it('leaves the scroll alone once the scroll stops after the same setup ran again', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(150);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        ['.s1', '.s2', '.s3'].forEach((sel) =>
          controller.createStickyTrigger({ trigger: query(sel), end: '+=100' }));
        await flushMicrotasks();

        Cls.scrolling = false;
        vi.advanceTimersByTime(100);
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(3);
        expect(Cls.refresh).toHaveBeenCalledTimes(1);
        expect(scrollTo).not.toHaveBeenCalled();
      });

      // A pin killed before the first refresh() never wrapped anything, so it schedules no batch.
      it('hands the page back from a last pin kill held by a GSAP update alone', async () => {
        const { Cls } = makeClass({ rec: 0 });

        document.body.innerHTML = '<div class="root"></div><div class="pin"></div>';

        const remove = vi.spyOn(window, 'removeEventListener');
        const controller = new StickyScrollTrigger(query('.root'));
        const vars = controller.createStickyPin({ trigger: query('.pin') });
        const self = Object.create(Cls.prototype) as ScrollTrigger;

        Cls.isUpdating = true;
        vars.onKill?.(self);
        expect(remove.mock.calls.some(([type]) => type === 'scroll')).toBe(false);

        Cls.isUpdating = false;
        await flushMicrotasks();
        expect(remove.mock.calls.some(([type]) => type === 'scroll')).toBe(true);
      });

      // A new instance per gsap.matchMedia setup expects the root back as it was. Mid-scroll the
      // content is kept only in GSAP's record, and no GSAP refresh runs here.
      it('hands the root back to a new instance on it', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const next = new StickyScrollTrigger(query('.root'));

        expect(livePaddings()).toHaveLength(3);

        next.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
        await flushMicrotasks();
        expect(livePaddings()).toHaveLength(0);
        expect(query('.root').parentElement).toBe(query('.host'));
        expect(scrollTo).not.toHaveBeenCalled();
        next.destroy();
      });

      // The guard runs ahead of the flush, so a call it rejects changes nothing.
      it('keeps the hold for a createStickyTrigger a <body> root rejects', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const next = new StickyScrollTrigger(document.body);

        expect(() => next.createStickyTrigger({ trigger: query('.s1'), end: '+=100' }))
          .toThrow(/can't hold a Scene layer/);
        await flushMicrotasks();
        expect(livePaddings()).toHaveLength(3);
        expect(scrollTo).not.toHaveBeenCalled();
        next.destroy();
      });

      // Its setup puts the dwell back by registering in the task.
      it('leaves the scroll alone for a new instance that registers, once the scroll has stopped', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        Cls.scrolling = false;

        const next = new StickyScrollTrigger(query('.root'));

        next.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
        await flushMicrotasks();
        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo).not.toHaveBeenCalled();
        next.destroy();
      });

      // A setup that registers nothing (effects off at this breakpoint) puts no dwell back.
      it('keeps the content for a new instance that registers nothing, once the scroll has stopped', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        Cls.scrolling = false;

        const next = new StickyScrollTrigger(query('.root'));

        await flushMicrotasks();
        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
        next.destroy();
      });

      // Reverting GSAP's own pins mid-scroll leaves the scroll alone too, and a new setup that
      // usually follows puts the dwell back.
      it('gives everything back on destroy() mid-scroll, leaving the scroll alone', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        controller.destroy();
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(query('.root').parentElement).toBe(query('.host'));
        expect(vi.getTimerCount()).toBe(0);
        expect(scrollTo).not.toHaveBeenCalled();
      });

      // GSAP's report of a scroll can end before the keep runs; the keep still never scrolls by
      // itself.
      it('leaves the scroll alone on destroy() mid-scroll when the scroll ends before the keep', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        controller.destroy();
        Cls.scrolling = false;
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo).not.toHaveBeenCalled();
      });

      it('keeps the content on destroy() with only the library\'s own trip since the scroll', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        document.body.insertAdjacentHTML(
          'beforeend',
          '<div class="otherRoot"><section class="otherScene"></section></div>',
        );

        const other = new StickyScrollTrigger(query('.otherRoot'));

        other.createStickyTrigger({ trigger: query('.otherScene'), end: '+=100' });
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        Cls.scrolling = false;
        other.refresh();
        expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
        scrollTo.mockClear();
        Cls.scrolling = true;
        controller.destroy();
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(1);
        expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
        other.destroy();
      });

      // As the held kill would have: the scroll has stopped, the poll just hasn't seen it yet.
      it('keeps the content on destroy() once the scroll has stopped', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        Cls.scrolling = false;
        controller.destroy();
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
      });

      it('hands the page back to a new instance on a container around it, not elsewhere', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const elsewhere = document.createElement('div');

        document.body.append(elsewhere);
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const unrelated = new StickyScrollTrigger(elsewhere);
        const section = document.createElement('section');

        elsewhere.append(section);
        unrelated.createStickyTrigger({ trigger: section, end: '+=100' });
        expect(livePaddings()).toHaveLength(3);

        const around = new StickyScrollTrigger(query('.host'));

        around.createStickyTrigger({ trigger: query('.root'), end: '+=100' });
        expect(livePaddings()).toHaveLength(0);
        expect(query('.root').parentElement).toBe(query('.host'));
        unrelated.destroy();
        around.destroy();
      });

      // Instances made up front, one per gsap.matchMedia setup, arm only when their setup runs.
      it('hands the page back to an existing instance that arms on a container around it', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const around = new StickyScrollTrigger(query('.host'));

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        expect(livePaddings()).toHaveLength(3);

        around.createStickyTrigger({ trigger: query('.root'), end: '+=100' });
        expect(livePaddings()).toHaveLength(0);

        around.refresh();
        Cls.scrolling = false;
        vi.advanceTimersByTime(100);
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(1);
        around.destroy();
      });

      // Before the default cover is read: the held wrappers hold the container away from its
      // sibling.
      it('hands the page back before an overlap registration around it reads its cover', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const after = document.createElement('div');

        query('.host').append(after);
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const around = new StickyScrollTrigger(query('.host'));

        expect(() => around.createOverlapScroll({ trigger: query('.root') })).not.toThrow();
        expect(livePaddings()).toHaveLength(0);
        around.destroy();
      });

      it('hands the page back to a pin registration around it', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const around = new StickyScrollTrigger(query('.host'));

        around.createStickyPin({ trigger: query('.root') });
        expect(livePaddings()).toHaveLength(0);
        around.destroy();
      });

      // A lazily mounted component, say: tearing down mid-scroll would jump the content.
      it('leaves the hold to the end of the scroll for a new instance that registers nothing', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const next = new StickyScrollTrigger(query('.root'));

        await flushMicrotasks();
        expect(livePaddings()).toHaveLength(3);

        Cls.scrolling = false;
        vi.advanceTimersByTime(100);
        await flushMicrotasks();
        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
        next.destroy();
      });

      it('hands the page back to a new instance on a container inside it', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);

        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const inside = new StickyScrollTrigger(query('.s2'));
        const child = document.createElement('div');

        query('.s2').append(child);
        inside.createStickyTrigger({ trigger: child, end: '+=100' });
        expect(livePaddings()).toHaveLength(0);
        inside.destroy();
      });

      // Inside GSAP's update the first scroll after a pause doesn't read as scrolling yet.
      it('leaves the scroll alone on destroy() during a GSAP update that holds the last kill', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.isUpdating = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        controller.destroy();
        // GSAP marks the scroll once the update for its first event is over.
        Cls.isUpdating = false;
        Cls.scrolling = true;
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo).not.toHaveBeenCalled();
      });

      it('leaves the scroll alone for a new instance during a GSAP update that holds the last kill', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.isUpdating = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        const next = new StickyScrollTrigger(query('.root'));

        next.createStickyTrigger({ trigger: query('.s1'), end: '+=100' });
        Cls.isUpdating = false;
        Cls.scrolling = true;
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo).not.toHaveBeenCalled();
        next.destroy();
      });

      // GSAP's 250ms sync tick runs an update at rest too.
      it('keeps the content on destroy() during a GSAP update no scroll started', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(2500);

        Cls.isUpdating = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        controller.destroy();
        Cls.isUpdating = false;
        await flushMicrotasks();

        expect(livePaddings()).toHaveLength(0);
        expect(scrollTo.mock.calls).toEqual([[{ top: 2200, behavior: 'instant' }]]);
      });

      it('tells GSAP\'s scroll function where it scrolled after a destroy() in the task', async () => {
        const scroller = vi.fn();
        const { Cls } = makeClass(scroller as { rec?: unknown });
        const { controller, vars, self } = setupScenes(Cls);

        followScrollTo(2500);
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        controller.destroy();
        await flushMicrotasks();

        expect(scroller).toHaveBeenLastCalledWith(2200);
      });

      it('reports both errors when the held teardown and the batch throw', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        let fail = false;

        vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => {
          if (!fail) return 2500;

          fail = false;
          throw new Error('teardown');
        });
        scrollToSpy();
        Cls.refresh.mockImplementation(() => {
          throw new Error('batch');
        });
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        await flushMicrotasks();

        const uncaught: unknown[] = [];
        const onUncaught = (error: unknown) => uncaught.push(error);

        Cls.scrolling = false;
        fail = true;
        process.on('uncaughtException', onUncaught);

        try {
          expect(() => vi.advanceTimersByTime(100)).toThrow('teardown');
          await flushMicrotasks();
        } finally {
          process.off('uncaughtException', onUncaught);
        }

        expect(uncaught).toEqual([new Error('batch')]);
      });

      it('still destroys the instance when the held teardown throws in destroy()', async () => {
        const { Cls, listeners } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        let fail = false;

        vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => {
          if (!fail) return 2500;

          fail = false;
          throw new Error('boom');
        });
        scrollToSpy();
        vars[0].onKill?.(self);
        await flushMicrotasks();
        Cls.scrolling = true;
        vars[1].onKill?.(self);
        vars[2].onKill?.(self);
        await flushMicrotasks();
        Cls.scrolling = false;
        fail = true;

        expect(() => controller.destroy()).toThrow('boom');
        expect(vi.getTimerCount()).toBe(0);
        expect(listeners).toHaveLength(0);
        expect(() => controller.createStickyTrigger({ trigger: query('.s1') })).toThrow();
      });

      it('leaves another instance\'s hold alone for a registration on a destroyed one', () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const around = new StickyScrollTrigger(query('.host'));

        around.destroy();
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));

        expect(() => around.createStickyTrigger({ trigger: query('.root') })).toThrow();
        expect(livePaddings()).toHaveLength(3);
        // Its held catch-up would run in a later test's GSAP refresh.
        controller.destroy();
      });

      // A kill from a page whose cleanup throws still refreshes GSAP for the triggers left.
      it('still runs the held batch when the held teardown throws', async () => {
        const { Cls, listeners } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        let fail = false;

        // The teardown's first read throws.
        vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => {
          if (!fail) return 2500;

          fail = false;
          throw new Error('boom');
        });
        scrollToSpy();
        Cls.scrolling = true;
        vars.forEach((layerVars) => layerVars.onKill?.(self));
        await flushMicrotasks();

        Cls.scrolling = false;
        fail = true;
        expect(() => vi.advanceTimersByTime(100)).toThrow('boom');
        expect(livePaddings()).toHaveLength(0);
        expect(Cls.refresh).toHaveBeenCalledTimes(1);
        expect(listeners).toHaveLength(0);
      });
    });

    // The killed layer's padding is still in the DOM until the scroll stops, and a position
    // resolves against it. jsdom puts every section at 0, so 'top -150px' reaches the viewport's
    // top at 150. It never sticks anything, so .s3 reports a top 400px off whenever a wrapper
    // around it carries position:sticky with a top, standing in for the shift a stuck one causes.
    it('resets the killed layer\'s wrappers still in place before measuring', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const s3 = query('.s3');

      Object.defineProperty(s3, 'offsetTop', {
        configurable: true,
        get: () => {
          for (let el = s3.parentElement; el; el = el.parentElement) {
            if (canStick(el)) return 400;
          }

          return 0;
        },
      });

      const before = controller.resolveScrollPosition(s3, 'top -150px');

      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(before).toBe(450);
      expect(controller.resolveScrollPosition(s3, 'top -150px')).toBe(before);
      // Its held catch-up would run in a later test's GSAP refresh.
      controller.destroy();
    });

    it('drops every listener when an earlier held batch throws', async () => {
      const { Cls, listeners, gsapRefresh } = makeClass({ rec: 0 });
      let fail = false;
      const { vars, self } = setupScenes(Cls, () => {
        if (fail) throw new Error('boom');

        return '+=100';
      });

      followScrollTo(2500);
      Cls.scrolling = true;
      vars[0].onKill?.(self);
      await flushMicrotasks();
      gsapRefresh();
      vars[1].onKill?.(self);
      await flushMicrotasks();

      fail = true;
      Cls.scrolling = false;
      Cls.refresh.mockClear();

      // The catch-up's throw goes off the stack, as inside GSAP's refreshInit, and GSAP still
      // refreshes.
      let uncaught: unknown[];

      try {
        uncaught = await runDispatch(() => vi.advanceTimersByTime(100));
      } finally {
        fail = false;
      }

      expect(uncaught.map((error) => (error as Error).message)).toEqual(['boom']);
      expect(Cls.refresh).toHaveBeenCalledTimes(1);
      expect(listeners).toHaveLength(0);
    });
  });

  // gsap.matchMedia reverts the old setup, runs the next one, then refreshes GSAP, all in one task.
  // The next setup's dwell isn't in the last kill's windows, so that keep goes and GSAP's scroll
  // number stays, as with GSAP's own pins.
  describe('a registration after the last kill in the task', () => {
    // Each layer refreshes in GSAP's refresh from its onRefreshInit, as GSAP calls it.
    const registerNext = (
      Cls: ReturnType<typeof makeClass>['Cls'],
      self: ScrollTrigger,
      ends: string[],
      controller = new StickyScrollTrigger(query('.root')),
    ) => {
      ends.forEach((end, index) => {
        const layerVars = controller.createStickyTrigger({ trigger: query(`.s${index + 1}`), end });

        Cls.addEventListener('refreshInit', () => layerVars.onRefreshInit?.(self));
      });

      return controller;
    };

    it('keeps GSAP\'s scroll number for a new instance in GSAP\'s refresh', () => {
      const scroller = { rec: 2500 };
      const { Cls, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      vars.forEach((layerVars) => layerVars.onKill?.(self));

      const next = registerNext(Cls, self, ['+=200']);

      gsapRefresh();

      // The measurement's own trip to 0 comes back to the record.
      expect(scroller.rec).toBe(2500);
      expect(scrollTops(scrollTo)).toEqual([0, 2500]);
      next.destroy();
    });

    // A gsap.context revert and re-run, with no refresh of the page's own.
    it('keeps GSAP\'s scroll number in the GSAP refresh the deferred step calls', async () => {
      const scroller = { rec: 0 };
      const { Cls, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);

      followScrollTo(2500);
      Cls.refresh.mockImplementation(() => {
        scroller.rec = window.scrollY;
        gsapRefresh();
        window.scrollTo({ top: scroller.rec, behavior: 'instant' });
        scroller.rec = 0;
      });
      vars.forEach((layerVars) => layerVars.onKill?.(self));

      const next = registerNext(Cls, self, ['+=200']);

      await flushMicrotasks();

      expect(Cls.refresh).toHaveBeenCalledTimes(1);
      expect(window.scrollY).toBe(2500);
      next.destroy();
    });

    it.each([
      ['a new instance', false],
      ['the same instance registered again', true],
    ])('keeps GSAP\'s scroll number for %s mid-scroll', async (_, same) => {
      const scroller = { rec: 2500 };
      const { Cls, gsapRefresh } = makeClass(scroller);
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(2500);

      Cls.scrolling = true;
      vars.forEach((layerVars) => layerVars.onKill?.(self));

      const next = registerNext(Cls, self, ['+=200'], same ? controller : undefined);

      gsapRefresh();
      expect(scroller.rec).toBe(2500);

      // Nothing past the measurement's own trip to 0 and back to the record.
      await flushMicrotasks();
      expect(scrollTops(scrollTo)).toEqual([0, 2500]);
      next.destroy();
    });

    // The registration releases the hold inside GSAP's refresh, ahead of the batch's listener.
    it('leaves GSAP\'s record alone when the same setup registers again from refreshInit mid-scroll', () => {
      const scroller = { rec: 2500 };
      const { Cls, listeners, gsapRefresh } = makeClass(scroller);
      const { vars, self } = setupScenes(Cls);
      let next: StickyScrollTrigger | null = null;

      followScrollTo(2500);
      Cls.scrolling = true;
      vars.forEach((layerVars) => layerVars.onKill?.(self));
      listeners.unshift(() => {
        next ??= registerNext(Cls, self, ['+=100', '+=100', '+=100']);
      });
      gsapRefresh();

      expect(scroller.rec).toBe(2500);
      next!.destroy();
    });
  });

  // Windows here: s1 0-100, s2 100-200, s3 200-300, every section at 0.
  describe('mid-freeze', () => {
    it('keeps the scroll\'s progress through a freeze that stays', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(150);

      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 50, behavior: 'instant' }]]);
    });

    it('caps that progress at the freeze\'s new dwell', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(150);

      vars[0].onKill?.(self);
      dwell = 30;
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 30, behavior: 'instant' }]]);
    });

    // Every section sits at 0 here, so the windows tie: the scroll in s2 had gone through all of
    // s1, which stays counted, and s3 hadn't started.
    it('drops the progress through a freeze that was killed, keeping the ones before it', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(150);

      vars[1].onKill?.(self);
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 100, behavior: 'instant' }]]);
    });

    // A layer registered with the kill counts as dwellBeforeReach counts it: s4's freeze ties at
    // the content's natural spot but starts after s2's, which the scroll hasn't reached.
    it('counts a layer new since the kill only if the content is past it', () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(50);
      const s4 = document.createElement('section');

      s4.className = 's4';
      query('.root').append(s4);
      vars[2].onKill?.(self);
      controller.createStickyTrigger({ trigger: s4, end: '+=100' });
      controller.refresh();

      expect(livePaddings()).toHaveLength(3);
      expect(scrollTops(scrollTo)).toEqual([0, 50]);
    });

    // An inner trigger at its outer's top: s2's freeze starts where s1's natural start ties.
    it('leaves the scroll alone when a layer after a tied freeze is killed', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(150);

      vars[2].onKill?.(self);
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(2);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('keeps a passed freeze passed when its dwell grows', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(250);

      vars[2].onKill?.(self);
      dwell = 130;
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 260, behavior: 'instant' }]]);
    });

    it('keeps the progress of a freeze registered again on the same trigger in the task', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(250);

      vars[2].onKill?.(self);
      controller.createStickyTrigger({ trigger: query('.s3'), end: '+=100' });
      await flushMicrotasks();

      expect(scrollTo).not.toHaveBeenCalled();
    });

    // No scroll goes through a hidden trigger's freeze, so none of it is progress to keep.
    it('leaves the scroll alone when a hidden trigger is shown and registered again in the kill\'s task', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const hidden = query('.s2');

      hidden.style.display = 'none';
      controller.refresh();

      const scrollTo = followScrollTo(250);

      vars[1].onKill?.(self);
      hidden.style.display = '';
      controller.createStickyTrigger({ trigger: hidden, end: '+=100' });
      await flushMicrotasks();

      expect(livePaddings()).toHaveLength(3);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    // s2's dwell goes or comes back above the content, which moves by it as without the kill. Kept
    // in place one way alone, it would drift as a page goes back and forth over a breakpoint.
    it.each([['shows again', 'none', ''], ['hides', '', 'none']])('takes only the killed dwell out of the scroll as another trigger %s', async (_, before, after) => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const { style } = query('.s2');

      style.display = before;
      controller.refresh();

      const scrollTo = followScrollTo(350);

      vars[0].onKill?.(self);
      style.display = after;
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 250, behavior: 'instant' }]]);
    });

    // The refresh() that finds s2 shown throws before it measures a window for it.
    it('counts no dwell for a trigger shown again until its window is measured', async () => {
      const { Cls } = makeClass({ rec: 0 });
      let fail = false;
      const { controller, vars, self } = setupScenes(Cls, () => {
        if (fail) throw new Error('boom');

        return '+=100';
      });
      const { style } = query('.s2');

      style.display = 'none';
      controller.refresh();
      style.display = '';
      fail = true;
      expect(() => controller.refresh()).toThrow('boom');
      fail = false;

      const scrollTo = followScrollTo(350);

      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 250, behavior: 'instant' }]]);
    });

    // Every element sits at base (jsdom has no layout), so the windows run 1000-1100, 1100-1200,
    // 1200-1300. Another instance's rebuild then takes 100px of dwell off above the container and
    // its catch-up scrolls with it, from 1250 to 1150. The new dwells are 30 each, so s3 keeps 30
    // of its 50.
    describe('with the container moved since its windows were measured', () => {
      let base = 1000;

      beforeEach(() => {
        base = 1000;
        vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(() => base);
      });

      // An instance above the container with one Scene, and what changes the dwell it takes there.
      const addAnother = () => {
        const other = document.createElement('div');

        other.innerHTML = '<section class="o1"></section><section class="o2"></section>';
        document.body.prepend(other);

        const instance = new StickyScrollTrigger(other);

        instance.createStickyTrigger({ trigger: query('.o1'), end: '+=100' });
        instance.refresh();

        return {
          rebuild: () => {
            instance.createStickyTrigger({ trigger: query('.o2'), end: '+=100' });
            instance.refresh();
          },
          show: (display: string) => {
            query('.o1').style.display = display;
            instance.refresh();
          },
        };
      };

      it.each([
        ['a rebuild', '', ({ rebuild }: ReturnType<typeof addAnother>) => rebuild()],
        ['a trigger that hides', '', ({ show }: ReturnType<typeof addAnother>) => show('none')],
        ['a trigger that shows again', 'none', ({ show }: ReturnType<typeof addAnother>) => show('')],
      ])('reads the scroll against the layout its windows were measured in after %s elsewhere', async (_, before, move) => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const another = addAnother();

        another.show(before);
        controller.refresh();

        const scrollTo = followScrollTo(1150);

        base = 900;
        move(another);
        vars[0].onKill?.(self);
        dwell = 30;
        await flushMicrotasks();

        expect(scrollTops(scrollTo)).toEqual([0, 1150, 960]);
      });

      // As before any rebuild elsewhere: what moved it (a stuck ancestor, say) didn't move its
      // windows' measurements for it.
      it('reads the scroll as it is when no other structure came down since', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { vars, self } = setupScenes(Cls);
        const scrollTo = followScrollTo(1150);

        base = 900;
        vars[0].onKill?.(self);
        dwell = 30;
        await flushMicrotasks();

        expect(scrollTo.mock.calls).toEqual([[{ top: 1030, behavior: 'instant' }]]);
      });

      // A rebuild whose refresh throws before pass 1 (on a detached pin's trigger) leaves its
      // structure unmeasured: the top the old one had says nothing about it.
      it('reads the scroll as it is for a structure not measured yet', async () => {
        const { Cls } = makeClass({ rec: 0 });
        const { controller, vars, self } = setupScenes(Cls);
        const { rebuild } = addAnother();
        const s4 = document.createElement('section');
        const pin = document.createElement('div');

        query('.root').append(s4);
        document.body.append(pin);

        controller.createStickyTrigger({ trigger: s4, end: '+=100' });

        const pinVars = controller.createStickyPin({ trigger: pin });

        pin.remove();
        expect(() => controller.refresh()).toThrow();
        pinVars.onKill?.(self);

        const scrollTo = followScrollTo(1150);

        base = 900;
        rebuild();
        vars[0].onKill?.(self);
        dwell = 30;
        await flushMicrotasks();

        expect(scrollTops(scrollTo)).toEqual([0, 1150, 1130]);
      });
    });

    // .s4 goes after .s3 in the DOM, so its freeze runs 200-300, before the content at 50.
    it('counts a freeze registered since on another trigger in full when it starts before the content', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { controller, vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(350);
      const s4 = document.createElement('section');

      s4.className = 's4';
      query('.root').append(s4);
      vars[2].onKill?.(self);
      controller.createStickyTrigger({ trigger: s4, end: '+=100' });
      await flushMicrotasks();

      expect(scrollTo).not.toHaveBeenCalled();
    });

    // Snapping to a freeze's end lands exactly there.
    it('keeps a scroll exactly at a freeze\'s end there', async () => {
      const { Cls } = makeClass({ rec: 0 });
      const { vars, self } = setupScenes(Cls);
      const scrollTo = followScrollTo(200);

      vars[0].onKill?.(self);
      await flushMicrotasks();

      expect(scrollTo.mock.calls).toEqual([[{ top: 100, behavior: 'instant' }]]);
    });
  });
});

describe('an instance that measured earlier in the same GSAP refresh', () => {
  // jsdom puts nothing anywhere, so each block's elements sit where `tops` says, which may follow
  // other blocks' padding. offsetParent stays null, so offsetTop is each one's whole documentTop.
  let tops: Record<string, () => number> = {};
  const paddingIn = (block: string) => Array.from(
    document.querySelectorAll<HTMLElement>(`.${block} div[aria-hidden="true"]`),
    (el) => parseFloat(el.style.height) || 0,
  ).reduce((sum, height) => sum + height, 0);

  beforeEach(() => {
    tops = {};
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function offsetTop(
      this: HTMLElement,
    ) {
      const block = Object.keys(tops).find((name) => this.closest(`.${name}`));

      return block ? tops[block]() : 0;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Each block holds one instance with one Scene layer whose end the test gives.
  const setupBlocks = (blocks: Record<string, () => string>) => {
    document.body.innerHTML = Object.keys(blocks)
      .map((name) => `<div class="${name}"><div class="root"><section></section></div></div>`)
      .join('');

    return Object.fromEntries(Object.entries(blocks).map(([name, end]) => {
      const controller = new StickyScrollTrigger(query(`.${name} .root`));
      const vars = controller.createStickyTrigger({ trigger: query(`.${name} section`), end });

      return [name, { controller, vars, start: () => (vars.start as () => number)() }];
    }));
  };

  // GSAP adds each trigger's onRefreshInit to its refreshInit listeners as the trigger is created,
  // and calls it with that trigger.
  const listen = (cls: ReturnType<typeof makeClass>, ...layers: ScrollTrigger.Vars[]) =>
    layers.map((vars) => {
      const self = Object.create(cls.Cls.prototype) as ScrollTrigger;
      const listener = () => vars.onRefreshInit?.(self);

      cls.listeners.push(listener);

      return listener;
    });

  it('measures again when a later handler moves its container', () => {
    const gsap = makeClass({ rec: 0 });
    let upperDwell = 100;
    const { upper, lower } = setupBlocks({
      upper: () => `+=${upperDwell}`,
      lower: () => '+=200',
    });

    tops.lower = () => 1000 + paddingIn('upper');
    upper.controller.refresh();
    lower.controller.refresh();
    listen(gsap, lower.vars, upper.vars);
    upperDwell = 300;
    gsap.gsapRefresh(true);

    expect(lower.start()).toBe(1300);
  });

  // A listener between the handlers kills a layer: the later handler only catches up, and the
  // earlier instance, inside a sticky element of the page's own, measures again at 0.
  it('measures again at 0 for a later handler that only caught up', () => {
    let scroll = 0;

    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => scroll);
    vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
      scroll = (options as ScrollToOptions).top ?? scroll;
    });
    document.body.innerHTML = `
      <div class="upper"><div class="root"><section class="u1"></section><section class="u2"></section></div></div>
      <div class="lower" style="position: sticky; top: 0px"><div class="root"><section></section></div></div>
    `;

    const gsap = makeClass({ rec: 1200 });
    const upper = new StickyScrollTrigger(query('.upper .root'));
    const lower = new StickyScrollTrigger(query('.lower .root'));
    const upperVars = ['.u1', '.u2'].map((trigger) => upper.createStickyTrigger({ trigger, end: '+=100' }));
    const lowerVars = lower.createStickyTrigger({ trigger: query('.lower section'), end: '+=200' });

    // Stuck at any scroll but the top.
    tops.lower = () => 1000 + paddingIn('upper') + (scroll > 0 ? 300 : 0);
    upper.refresh();
    lower.refresh();
    listen(gsap, lowerVars);

    const self = Object.create(gsap.Cls.prototype) as ScrollTrigger;

    gsap.listeners.push(() => upperVars[1].onKill?.(self));
    listen(gsap, upperVars[0]);
    scroll = 1200;
    gsap.gsapRefresh(true);
    scroll = 0;

    expect((lowerVars.start as () => number)()).toBe(1000 + paddingIn('upper'));
  });

  it('measures again when a later handler moves an endTrigger outside its container', () => {
    const gsap = makeClass({ rec: 0 });
    let lowerDwell = 100;

    document.body.innerHTML = `
      <div class="upper"><div class="root"><section class="c1"></section><section></section></div></div>
      <div class="lower"><div class="root"><section></section></div></div>
      <div class="after"></div>`;
    tops.lower = () => 1000;
    tops.after = () => 2000 + paddingIn('lower');

    const upper = new StickyScrollTrigger(query('.upper .root'));
    const cover = upper.createOverlapScroll({
      trigger: query('.c1'),
      endTrigger: query('.after'),
      end: 'top top',
    });
    const lower = new StickyScrollTrigger(query('.lower .root'));
    const scene = lower.createStickyTrigger({
      trigger: query('.lower section'),
      end: () => `+=${lowerDwell}`,
    });

    upper.refresh();
    lower.refresh();
    listen(gsap, cover, scene);
    lowerDwell = 300;
    gsap.gsapRefresh(true);

    expect((cover.end as () => number)()).toBe(2300);
  });

  // Two GSAP refreshes in one task (a resize handler's, say) share the record of what each instance
  // read, so one whose trigger GSAP stopped refreshing in between (disabled) measures again too.
  it('measures again for a GSAP refresh earlier in the same task', () => {
    const gsap = makeClass({ rec: 0 });
    let upperDwell = 100;
    const { upper, lower } = setupBlocks({
      upper: () => `+=${upperDwell}`,
      lower: () => '+=200',
    });

    tops.lower = () => 1000 + paddingIn('upper');
    upper.controller.refresh();
    lower.controller.refresh();

    const [lowerListener] = listen(gsap, lower.vars, upper.vars);

    gsap.gsapRefresh(true);
    gsap.Cls.removeEventListener('refreshInit', lowerListener);
    upperDwell = 300;
    gsap.gsapRefresh(true);

    expect(lower.start()).toBe(1300);
  });

  // A refresh in a later task has no record of what an instance read before, so one whose
  // trigger GSAP no longer refreshes (disabled) keeps what it measured.
  it('measures nothing again for a GSAP refresh in an earlier task', async () => {
    const gsap = makeClass({ rec: 0 });
    let upperDwell = 100;
    const { upper, lower } = setupBlocks({
      upper: () => `+=${upperDwell}`,
      lower: () => '+=200',
    });

    tops.lower = () => 1000 + paddingIn('upper');
    upper.controller.refresh();
    lower.controller.refresh();

    const [lowerListener] = listen(gsap, lower.vars, upper.vars);

    gsap.gsapRefresh(true);
    await flushMicrotasks();
    gsap.Cls.removeEventListener('refreshInit', lowerListener);
    upperDwell = 300;
    gsap.gsapRefresh(true);

    expect(lower.start()).toBe(1100);
  });

  it('measures again when a later handler moves the page\'s end its \'max\' reads', () => {
    const gsap = makeClass({ rec: 0 });
    let lowerDwell = 100;

    document.body.innerHTML = `
      <div class="upper"><div class="root"><section class="c1"></section><section></section></div></div>
      <div class="lower"><div class="root"><section></section></div></div>`;
    vi.spyOn(document.documentElement, 'scrollHeight', 'get')
      .mockImplementation(() => 3000 + paddingIn('lower'));

    const upper = new StickyScrollTrigger(query('.upper .root'));
    const cover = upper.createOverlapScroll({ trigger: query('.c1'), end: 'max' });
    const lower = new StickyScrollTrigger(query('.lower .root'));
    const scene = lower.createStickyTrigger({
      trigger: query('.lower section'),
      end: () => `+=${lowerDwell}`,
    });

    upper.refresh();
    lower.refresh();
    listen(gsap, cover, scene);
    lowerDwell = 300;
    gsap.gsapRefresh(true);

    expect((cover.end as () => number)()).toBe(3300 - window.innerHeight);
  });

  // A pin's range stops at the page's end.
  it('measures again when a later handler moves the page\'s end a pin reads', () => {
    const gsap = makeClass({ rec: 0 });
    let lowerDwell = 100;

    document.body.innerHTML = `
      <div class="upper"><div class="root"><section class="pin"></section></div></div>
      <div class="lower"><div class="root"><section></section></div></div>`;
    vi.spyOn(document.documentElement, 'scrollHeight', 'get')
      .mockImplementation(() => 3000 + paddingIn('lower'));

    const upper = new StickyScrollTrigger(query('.upper .root'));
    const pin = upper.createStickyPin({ trigger: query('.pin'), end: '+=5000' });
    const lower = new StickyScrollTrigger(query('.lower .root'));
    const scene = lower.createStickyTrigger({
      trigger: query('.lower section'),
      end: () => `+=${lowerDwell}`,
    });

    upper.refresh();
    lower.refresh();
    listen(gsap, pin, scene);
    lowerDwell = 300;
    gsap.gsapRefresh(true);

    expect(pinInner(query('.pin')).style.height).toBe('3300px');
  });

  // Creating instances top to bottom is the usual order, and a lower one's dwell moves the page's
  // end on most resizes.
  it('measures nothing again when a later handler moves the page\'s end and nothing read it', () => {
    const gsap = makeClass({ rec: 0 });
    let lowerDwell = 100;
    const upperEnd = vi.fn(() => '+=200');
    const { upper, lower } = setupBlocks({ upper: upperEnd, lower: () => `+=${lowerDwell}` });

    vi.spyOn(document.documentElement, 'scrollHeight', 'get')
      .mockImplementation(() => 3000 + paddingIn('upper') + paddingIn('lower'));
    tops.lower = () => 1000 + paddingIn('upper');
    upper.controller.refresh();
    lower.controller.refresh();
    listen(gsap, upper.vars, lower.vars);

    const perRefresh = endCallsPerRefresh(upper.controller, upperEnd);

    lowerDwell = 300;
    gsap.gsapRefresh(true);

    expect(upperEnd).toHaveBeenCalledTimes(perRefresh);
    expect(lower.start()).toBe(1200);
  });

  // middle's measurement moves top's container again, and top keeps what it read before that until
  // the next refresh: each handler measures an earlier instance once, so reads that keep moving
  // can't multiply the cost.
  it('measures each earlier instance once per handler', () => {
    const gsap = makeClass({ rec: 0 });
    let bottomDwell = 100;
    // middle's dwell follows bottom's, from bottom's last measurement.
    let middleDwell = 0;
    const topEnd = vi.fn(() => '+=200');
    const { top, middle, bottom } = setupBlocks({
      top: topEnd,
      middle: () => `+=${middleDwell}`,
      bottom: () => {
        middleDwell = bottomDwell;

        return `+=${bottomDwell}`;
      },
    });

    tops.top = () => 1000 + paddingIn('bottom') + paddingIn('middle');
    tops.middle = () => 3000 + paddingIn('bottom');
    bottom.controller.refresh();
    middle.controller.refresh();
    top.controller.refresh();
    listen(gsap, top.vars, middle.vars, bottom.vars);

    const perRefresh = endCallsPerRefresh(top.controller, topEnd);

    bottomDwell = 300;
    gsap.gsapRefresh(true);

    // Its own handler, then once for bottom's, before middle's padding grew.
    expect(topEnd).toHaveBeenCalledTimes(2 * perRefresh);
    expect(top.start()).toBe(1400);
    expect(middle.start()).toBe(3300);
  });

  it('measures nothing again when no later handler moves what it read', () => {
    const gsap = makeClass({ rec: 0 });
    let upperDwell = 100;
    const upperEnd = vi.fn(() => `+=${upperDwell}`);
    const { upper, lower } = setupBlocks({ upper: upperEnd, lower: () => '+=200' });

    tops.lower = () => 1000 + paddingIn('upper');
    upper.controller.refresh();
    lower.controller.refresh();
    listen(gsap, upper.vars, lower.vars);

    const perRefresh = endCallsPerRefresh(upper.controller, upperEnd);

    upperDwell = 300;
    gsap.gsapRefresh(true);

    expect(upperEnd).toHaveBeenCalledTimes(perRefresh);
    expect(lower.start()).toBe(1300);
  });

  it('leaves an instance\'s later handlers alone after measuring it again', () => {
    const gsap = makeClass({ rec: 0 });
    let upperDwell = 100;
    const lowerEnd = vi.fn(() => '+=200');

    document.body.innerHTML = `
      <div class="upper"><div class="root"><section class="u1"></section></div></div>
      <div class="lower"><div class="root"><section class="l1"></section><section class="l2"></section></div></div>`;
    tops.lower = () => 1000 + paddingIn('upper');

    const upper = new StickyScrollTrigger(query('.upper .root'));
    const lower = new StickyScrollTrigger(query('.lower .root'));
    const first = lower.createStickyTrigger({ trigger: query('.l1'), end: lowerEnd });
    const middle = upper.createStickyTrigger({ trigger: query('.u1'), end: () => `+=${upperDwell}` });
    const last = lower.createStickyTrigger({ trigger: query('.l2'), end: lowerEnd });

    upper.refresh();
    lower.refresh();
    listen(gsap, first, middle, last);

    const perRefresh = endCallsPerRefresh(lower, lowerEnd);

    upperDwell = 300;
    gsap.gsapRefresh(true);

    // Its own handler's refresh() and again for upper's; last's has nothing new.
    expect(lowerEnd).toHaveBeenCalledTimes(2 * perRefresh);
    expect((last.start as () => number)()).toBe(1300 + 200);
  });

  // GSAP calls every layer's handler, and a page with many layers pays for each read here.
  it('reads no layout in a handler that doesn\'t refresh', () => {
    const gsap = makeClass({ rec: 0 });

    document.body.innerHTML = `
      <div class="upper"><div class="root"><section class="u1"></section></div></div>
      <div class="lower"><div class="root"><section class="l1"></section><section class="l2"></section></div></div>`;
    tops.lower = () => 1000 + paddingIn('upper');

    const upper = new StickyScrollTrigger(query('.upper .root'));
    const lower = new StickyScrollTrigger(query('.lower .root'));
    const layers = [
      upper.createStickyTrigger({ trigger: query('.u1'), end: '+=100' }),
      ...['.l1', '.l2'].map((sel) =>
        lower.createStickyTrigger({ trigger: query(sel), end: '+=200' })),
    ];
    const reads = [
      vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')!.get!),
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get'),
      vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get'),
      vi.spyOn(Element.prototype, 'scrollHeight', 'get'),
      vi.spyOn(Element.prototype, 'scrollTop', 'get'),
      vi.spyOn(Element.prototype, 'clientHeight', 'get'),
      vi.spyOn(Element.prototype, 'getBoundingClientRect'),
      vi.spyOn(Element.prototype, 'getClientRects'),
      vi.spyOn(window, 'getComputedStyle'),
      vi.spyOn(window, 'innerHeight', 'get'),
      vi.spyOn(window, 'scrollY', 'get'),
    ];
    const readCount = () => reads.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    let readsInLast = -1;

    upper.refresh();
    lower.refresh();

    const [, , last] = listen(gsap, ...layers);

    gsap.listeners[gsap.listeners.indexOf(last)] = () => {
      const before = readCount();

      last();
      readsInLast = readCount() - before;
    };

    gsap.gsapRefresh(true);

    expect(readsInLast).toBe(0);
  });

  it('measures the other instances again when one of them throws, and rethrows off the stack', async () => {
    const gsap = makeClass({ rec: 0 });
    let upperDwell = 100;
    let failing = false;
    const { upper, first, second } = setupBlocks({
      upper: () => `+=${upperDwell}`,
      first: () => {
        if (failing) throw new Error('first end');

        return '+=200';
      },
      second: () => '+=200',
    });

    tops.first = () => 1000 + paddingIn('upper');
    tops.second = () => 2000 + paddingIn('upper');
    upper.controller.refresh();
    first.controller.refresh();
    second.controller.refresh();

    const [, , upperListener] = listen(gsap, first.vars, second.vars, upper.vars);

    // first's own handler measures; it fails only when measured again for upper's.
    gsap.listeners[gsap.listeners.indexOf(upperListener)] = () => {
      failing = true;
      upperListener();
    };

    upperDwell = 300;

    const uncaught = await runDispatch(() => gsap.gsapRefresh(true));

    expect(uncaught).toEqual([new Error('first end')]);
    expect(second.start()).toBe(2300);
    // first keeps its last measurement, which the throw left unwritten.
    expect(first.start()).toBe(1100);
    expect(paddingIn('first')).toBe(200);
  });
});

// jsdom has neither iframe loads nor moveBefore(), so a custom element's connectedCallback stands
// in for the page code a browser runs inside a move (see #runRefresh).
describe('a refresh that arrives during a DOM move', () => {
  let onConnected: (() => void) | null = null;

  if (!customElements.get('x-moved')) {
    customElements.define('x-moved', class extends HTMLElement {
      connectedCallback() {
        onConnected?.();
      }
    });
  }

  afterEach(() => {
    onConnected = null;
  });

  // Calls fn from the next connectedCallback only, so a refresh it starts can't recurse.
  const onNextConnected = (fn: () => void) => {
    onConnected = () => {
      onConnected = null;
      fn();
    };
  };

  // The library's wrappers are the only divs on these pages.
  const structureDivs = (el: HTMLElement) => {
    const chain: HTMLElement[] = [];

    for (let node = el.parentElement; node && node.tagName === 'DIV'; node = node.parentElement) {
      chain.push(node);
    }

    return chain;
  };

  it('wraps a pin once when GSAP refreshes inside the move', async () => {
    document.body.innerHTML = `
      <main class="root"><section class="pin"><x-moved></x-moved></section></main>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const { Cls } = makeClass({ rec: 0 });
    const self = Object.create(Cls.prototype) as ScrollTrigger;
    const vars = controller.createStickyPin({ trigger: query('.pin'), end: '+=100' });

    const layerRefresh = () => {
      Cls.isRefreshing = true;

      try {
        vars.onRefreshInit?.(self);
      } finally {
        Cls.isRefreshing = false;
      }
    };

    onNextConnected(layerRefresh);
    layerRefresh();

    // outer{ inner{ clickable{ trigger } } }, with .root right above.
    expect(structureDivs(query('.pin'))).toHaveLength(3);
    expect(pinOuter(query('.pin')).parentElement).toBe(query('.root'));
    expect(Cls.refresh).not.toHaveBeenCalled();

    await flushMicrotasks();

    // GSAP measured its own triggers in the half-built structure, so its refresh runs again.
    expect(Cls.refresh).toHaveBeenCalledTimes(1);
  });

  it('builds a Scene once when refresh() is called inside the move', () => {
    document.body.innerHTML = `
      <main class="root"><section class="scene"><x-moved></x-moved></section></main>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createStickyTrigger({ trigger: query('.scene'), end: '+=100' });
    onConnected = () => controller.refresh();

    expect(() => controller.refresh()).not.toThrow();
    expect(structureDivs(query('.root'))).toHaveLength(2);
  });

  it('wraps nothing for a cover killed inside an earlier cover\'s move', () => {
    document.body.innerHTML = `
      <main class="root">
        <section class="a"><x-moved></x-moved></section>
        <section class="b"></section>
        <section class="c"></section>
      </main>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createOverlapScroll({ trigger: '.a' });

    const { onKill } = controller.createOverlapScroll({ trigger: '.b' });

    onNextConnected(() => onKill?.(makeOwnClassSelf()));
    controller.refresh();
    // Drops the killed layer, and with it the only record of a wrapper it got.
    controller.refresh();
    controller.destroy();
    expect(Array.from(query('.root').children, ({ className }) => className))
      .toEqual(['a', 'b', 'c']);
  });

  // Lifted by the kill as well as by the refresh() around it, a section would keep one of the two.
  it('leaves no lift behind when a cover is killed inside another\'s move', () => {
    document.body.innerHTML = `
      <main class="root">
        <section class="a"></section>
        <section class="b"><x-moved></x-moved></section>
        <section class="c"></section>
        <section class="d"></section>
      </main>`;

    const controller = new StickyScrollTrigger(query('.root'));

    controller.createOverlapScroll({ trigger: '.a' });
    controller.createOverlapScroll({ trigger: '.b' });

    const { onKill } = controller.createOverlapScroll({ trigger: '.c' });

    onNextConnected(() => onKill?.(makeOwnClassSelf()));
    controller.refresh();
    expect(query('.d').style.zIndex).toBe('1');

    controller.destroy();
    expect(Array.from(query('.root').children, (el) => (el as HTMLElement).style.cssText))
      .toEqual(['', '', '', '']);
  });

  // The move runs page code: a component's connectedCallback, say.
  it('leaves nothing on a pin\'s trigger when a cover is killed inside its unwrap', () => {
    document.body.innerHTML = `
      <aside class="pin"><x-moved></x-moved></aside>
      <main class="root"><section class="a"></section><section class="b"></section></main>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const { onKill } = controller.createOverlapScroll({ trigger: '.a' });
    const killed = vi.fn(() => onKill?.(makeOwnClassSelf()));

    controller.createStickyPin({ trigger: '.pin', end: '+=100' });
    controller.refresh();
    expect(query('.pin').style.position).toBe('sticky');

    onNextConnected(killed);
    controller.destroy();

    expect(killed).toHaveBeenCalledTimes(1);
    expect(query('.pin').style.cssText).toBe('');
  });

  // Its own run measures after the move.
  it('doesn\'t run an instance\'s skipped refresh() again after its own run', async () => {
    document.body.innerHTML = `
      <main class="root"><section class="scene"><x-moved></x-moved></section></main>`;

    const controller = new StickyScrollTrigger(query('.root'));
    const end = vi.fn(() => '+=100');

    controller.createStickyTrigger({ trigger: query('.scene'), end });
    onNextConnected(() => controller.refresh());
    controller.refresh();

    const calls = end.mock.calls.length;

    await flushMicrotasks();

    expect(end).toHaveBeenCalledTimes(calls);
  });

  it('runs another instance\'s skipped refresh() once the move is done', async () => {
    document.body.innerHTML = `
      <main class="a"><section class="a-scene"><x-moved></x-moved></section></main>
      <main class="b"><section class="b-scene"></section></main>`;

    const a = new StickyScrollTrigger(query('.a'));
    const b = new StickyScrollTrigger(query('.b'));

    a.createStickyTrigger({ trigger: query('.a-scene'), end: '+=100' });
    b.createStickyTrigger({ trigger: query('.b-scene'), end: '+=100' });
    onNextConnected(() => b.refresh());
    a.refresh();

    expect(structureDivs(query('.b'))).toHaveLength(0);

    await flushMicrotasks();

    expect(structureDivs(query('.b'))).toHaveLength(2);
  });

  // It measures nothing until the replay, so a trip to 0 and back would only scroll mid-move.
  it('leaves the scroll alone for a refresh() skipped during the move', async () => {
    document.body.innerHTML = `
      <main class="a"><section class="a-scene"><x-moved></x-moved></section></main>
      <main class="b"><section class="b-scene"></section></main>`;

    const a = new StickyScrollTrigger(query('.a'));
    const b = new StickyScrollTrigger(query('.b'));
    let scroll = 500;
    const scrolls: number[] = [];

    vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => scroll);
    vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
      scroll = (options as ScrollToOptions).top ?? scroll;
      scrolls.push(scroll);
    });

    try {
      a.createStickyTrigger({ trigger: query('.a-scene'), end: '+=100' });
      b.createStickyTrigger({ trigger: query('.b-scene'), end: '+=100' });
      a.refresh();
      b.refresh();

      let duringMove: number[] | null = null;

      // a's teardown moves its container at the page's own scroll, unlike a build in refresh().
      onNextConnected(() => {
        const before = scrolls.length;

        b.refresh();
        duringMove = scrolls.slice(before);
      });
      a.destroy();

      expect(duringMove).toEqual([]);

      scrolls.length = 0;
      await flushMicrotasks();

      // The replay's own trip.
      expect(scrolls).toEqual([0, 500]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('drops a skipped refresh() of an instance destroyed before it runs', async () => {
    document.body.innerHTML = `
      <main class="a"><section class="a-scene"><x-moved></x-moved></section></main>
      <main class="b"><section class="b-scene"></section></main>`;

    const a = new StickyScrollTrigger(query('.a'));
    const b = new StickyScrollTrigger(query('.b'));

    a.createStickyTrigger({ trigger: query('.a-scene'), end: '+=100' });
    b.createStickyTrigger({ trigger: query('.b-scene'), end: '+=100' });
    onNextConnected(() => b.refresh());
    a.refresh();
    b.destroy();

    const uncaught = await runDispatch(() => {});

    expect(uncaught).toEqual([]);
    expect(structureDivs(query('.b'))).toHaveLength(0);
  });
});
