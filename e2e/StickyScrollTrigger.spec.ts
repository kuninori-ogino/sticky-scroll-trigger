import { test, expect, type Locator, type Page } from '@playwright/test';

// Reads the scene element's --progress CSS custom property (0-1).
// main.ts drives this value via createStickyTrigger's scrub, and it should only move
// while sticky-pinned. gsap.fromTo's initial state sets --progress before any test can observe
// the element, so a missing/unparseable value here means the property name drifted from what
// main.ts actually sets (or the tween never ran). Throwing surfaces that immediately, instead of
// `|| 0` silently reading it as a legitimate "at rest" value indistinguishable from the real one.
const readProgress = (locator: Locator) =>
  locator.evaluate((el) => {
    const raw = getComputedStyle(el).getPropertyValue('--progress');
    const value = parseFloat(raw);

    if (Number.isNaN(value)) {
      throw new Error(`--progress is missing or unparseable (raw value: "${raw}")`);
    }

    return value;
  });
// Until a scroll from `from` has moved and stood still for a few frames (a Firefox wheel step is
// smooth and can start late). Gives up after a second if it never moves (the page end).
const waitForScrollToSettle = (page: Page, from: number) =>
  page.evaluate(async (start) => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

    for (let i = 0; i < 60 && window.scrollY === start; i += 1) await frame();

    let still = 0;

    for (let i = 0; i < 600 && still < 3; i += 1) {
      const last = window.scrollY;

      await frame();
      still = window.scrollY === last ? still + 1 : 0;
    }
  }, from);
// Whether any ancestor of the target element (up to document.body) has position:sticky applied.
// createStickyTrigger generates an anonymous wrapper div each time, so this walks computedStyle
// rather than checking class names.
const hasStickyAncestor = (locator: Locator) =>
  locator.evaluate((el) => {
    let node = el.parentElement;

    while (node) {
      if (getComputedStyle(node).position === 'sticky') return true;

      node = node.parentElement;
    }

    return false;
  });

// documentTop depends on offsetTop/offsetParent/clientTop,
// so it can't be verified in jsdom's layout-free environment (it would always return 0
// and pass through trivially).
// This only makes sense in a real browser, so it lives here.
test('documentTop returns the absolute position including ancestors\' borders', async ({ page }) => {
  await page.goto('/fixtures/documentTop.html');

  const measure = () =>
    page.evaluate(() => {
      const el = document.getElementById('target') as HTMLElement;
      const documentTop = (window as unknown as { __documentTop: (el: HTMLElement) => number })
        .__documentTop;

      return {
        measured: documentTop(el),
        truth: el.getBoundingClientRect().top + window.scrollY,
        // Sum of ancestors' border-top. Without the clientTop correction, the measurement would
        // fall short by exactly this much.
        borders: Array.from(document.querySelectorAll<HTMLElement>('.Frame, .Inner')).reduce(
          (sum, node) => sum + node.clientTop,
          0,
        ),
      };
    });
  const atTop = await measure();

  expect(atTop.borders).toBeGreaterThan(0);
  // atTop.measured (documentTop, an offsetTop chain) is always integer-valued, but
  // atTop.truth (getBoundingClientRect) can be fractional under subpixel layout. This fixture's
  // all-integer dimensions happen to make them agree exactly today, but that's incidental, so
  // this only asserts agreement to within offsetTop's own rounding (±0.5px).
  expect(atTop.measured).toBeCloseTo(atTop.truth, 0);

  // Being an absolute position, the value should stay the same even while scrolled
  // (this is why getBoundingClientRect isn't used)
  await page.evaluate(() => window.scrollTo(0, 400));

  const scrolled = await measure();

  // Both sides are documentTop's own (integer) output, so exact equality is appropriate here.
  expect(scrolled.measured).toBe(atTop.measured);
  expect(scrolled.measured).toBeCloseTo(scrolled.truth, 0);
});

// The above only proves stability against scroll position for position:relative ancestors; it
// doesn't touch position:sticky at all. This is the case ARCHITECTURE.md's "Two-pass position
// measurement" section is actually about: an ancestor that's *actively stuck* (not just carrying
// the sticky CSS, but currently pinned by the browser) does shift documentTop for its
// descendants. That's the real, correctness reason refresh() resets sticky before measuring
// (not just a performance nicety), since refresh() can run while the page is scrolled into an
// already-stuck earlier layer (e.g. a resize-triggered refresh mid-scroll).
test('documentTop is corrupted by an actively-stuck sticky ancestor (why pass 1 resets sticky before measuring)', async ({ page }) => {
  await page.goto('/fixtures/documentTop.html');

  const result = await page.evaluate(() => {
    const documentTop = (window as unknown as { __documentTop: (el: HTMLElement) => number })
      .__documentTop;

    // Mirrors this library's own Scene-layer shape: container > wrapper > (spacer, target),
    // with room after the wrapper for it to actually engage while scrolling.
    document.body.innerHTML = `
      <div style="height:1000px"></div>
      <div>
        <div id="wrapper">
          <div style="height:50px"></div>
          <div id="target" style="height:80px"></div>
        </div>
        <div style="height:2000px"></div>
      </div>
      <div style="height:1500px"></div>
    `;

    const target = document.getElementById('target') as HTMLElement;
    const wrapper = document.getElementById('wrapper') as HTMLElement;

    window.scrollTo(0, 0);

    const beforeSticky = documentTop(target);

    wrapper.style.position = 'sticky';
    wrapper.style.top = '0px';

    const stickyNotYetStuck = documentTop(target);

    window.scrollTo(0, 1400); // well past wrapper's natural position (1000px), so it's engaged

    return {
      beforeSticky,
      stickyNotYetStuck,
      stuck: documentTop(target),
      isActuallyStuck: target.getBoundingClientRect().top < 100,
    };
  });

  expect(result.isActuallyStuck).toBe(true); // sanity check the scenario actually engaged sticky
  // Merely carrying position:sticky (while not stuck) doesn't shift anything.
  expect(result.stickyNotYetStuck).toBe(result.beforeSticky);
  // But once genuinely stuck, the measurement shifts by the scrolled-past-engagement distance.
  expect(result.stuck).toBe(result.beforeSticky + 400);
});

// The offsetParent chain leaves out what html and body put above the page. WordPress's admin bar is
// a margin on html.
for (const [shape, css] of [
  ['a margin on html', 'html { margin-top: 32px }'],
  ['a border and a padding on html', 'html { border-top: 12px solid; padding-top: 20px }'],
  ['a margin on a relative body', 'body { position: relative; margin-top: 32px }'],
  [
    'a margin collapsing through a relative body',
    'body { position: relative } .Spacer:first-child { margin-top: 32px }',
  ],
  [
    'a border and a padding on a relative body',
    'body { position: relative; border-top: 12px solid; padding-top: 20px }',
  ],
  ['a relative body\'s top', 'body { position: relative; top: 32px }'],
  ['a border on a static body', 'body { border-top: 12px solid }'],
  [
    'a border on a body that is a scroller of its own',
    'html, body { overflow-x: hidden } body { border-top: 12px solid }',
  ],
  [
    'a border on a body that is a scroller under a clipped html',
    'html { overflow-x: clip } body { overflow-x: hidden; border-top: 12px solid }',
  ],
]) {
  test(`documentTop counts ${shape}`, async ({ page }) => {
    await page.goto('/fixtures/documentTop.html');
    await page.addStyleTag({ content: css });

    const gaps = await page.evaluate(() => {
      const { __documentTop } = window as unknown as { __documentTop: (el: Element) => number };
      const absolute = document.createElement('div');

      absolute.style.cssText = 'position: absolute; top: 90px';
      document.body.append(absolute);

      return [0, 400].flatMap((scroll) => {
        window.scrollTo(0, scroll);

        return [
          document.documentElement,
          document.body,
          document.querySelector('.Frame')!,
          document.getElementById('target')!,
          absolute,
        ].map((el) => __documentTop(el) - el.getBoundingClientRect().top - window.scrollY);
      });
    });

    expect(gaps).toEqual(Array(10).fill(0));
  });
}

// documentTop of body and the target, with css as body's inline style.
const topsUnder = (page: Page, css: string) => page.evaluate((value) => {
  const { __documentTop } = window as unknown as { __documentTop: (el: Element) => number };

  document.body.style.cssText = value;

  return [document.body, document.getElementById('target')!].map((el) => __documentTop(el));
}, css);

// A page transition can be moving body while a refresh() measures.
test('documentTop leaves a transform on a relative body out', async ({ page }) => {
  await page.goto('/fixtures/documentTop.html');

  const base = 'position: relative; margin-top: 32px';
  const still = await topsUnder(page, base);

  for (const css of ['transform: translateY(20px)', 'transform: scale(0.9)']) {
    expect(await topsUnder(page, `${base}; ${css}`), css).toEqual(still);
  }
});

// Libraries lock the page behind a modal this way, and a resize can refresh() meanwhile.
for (const position of ['static', 'relative']) {
  test(`documentTop stays put while a scroll lock moves a ${position} body`, async ({ page }) => {
    await page.goto('/fixtures/documentTop.html');
    await page.addStyleTag({
      content: `html { margin-top: 32px } body { position: ${position}; margin-top: 60px }`,
    });
    await page.evaluate(() => window.scrollTo(0, 400));

    const free = await topsUnder(page, '');

    for (const lock of ['fixed', 'absolute']) {
      expect(await topsUnder(page, `position: ${lock}; top: -400px; width: 100%`), lock)
        .toEqual(free);
    }
  });
}

// The corruption above cancels out for a Scene layer's own dwell computation (it's a difference
// of two documentTop calls sharing the same stuck ancestors), but createStickyPin's trigger and
// endTrigger aren't guaranteed to: both are allowed outside the shared container entirely. This
// exercises that gap through the real controller (not the low-level documentTop primitive):
// pinTrigger is nested inside a Scene layer, pinEndTrigger is outside it, so if refresh() runs
// while that Scene layer is stuck, an unfixed refreshPins would compute a wrong spacer height.
test('createStickyPin computes the same spacer height whether refresh() runs at scroll 0 or while an ancestor Scene layer is already stuck', async ({ page }) => {
  await page.goto('/fixtures/pinRefreshWhileStuck.html');

  type FixtureWindow = Window & {
    __refresh: () => void;
    __pinSpacerHeight: () => number;
    __sceneFreezeWindow: () => { start: number; end: number };
  };

  const evalRefresh = () => page.evaluate(() => (window as unknown as FixtureWindow).__refresh());
  const evalSpacerHeight = () =>
    page.evaluate(() => (window as unknown as FixtureWindow).__pinSpacerHeight());

  await evalRefresh();

  const baseline = await evalSpacerHeight();

  expect(baseline).toBeGreaterThan(0); // sanity check the pin actually computed some dwell

  // Scroll to the middle of the scene's own freeze window, guaranteed stuck, using the exact
  // same numbers this module hands GSAP, rather than guessing from rendered layout.
  const freezeWindow = await page.evaluate(() =>
    (window as unknown as FixtureWindow).__sceneFreezeWindow());

  expect(freezeWindow.end).toBeGreaterThan(freezeWindow.start); // sanity check the scene has dwell

  await page.evaluate(
    (mid) => window.scrollTo(0, mid),
    (freezeWindow.start + freezeWindow.end) / 2,
  );

  await evalRefresh();

  // Where a stuck measurement actually shows. The Scene pass runs first and rewrites its own sticky
  // top from the same corrupted reading, landing the wrapper at its engagement threshold for the
  // current scroll, so the pin pass then measures a zero offset and the spacer below is unchanged.
  const sceneWhileStuck = await page.evaluate(() =>
    (window as unknown as FixtureWindow).__sceneFreezeWindow());

  expect(sceneWhileStuck).toEqual(freezeWindow);

  const whileStuck = await evalSpacerHeight();

  expect(whileStuck).toBe(baseline);
});

// #innerPin sits 150px down #outerPin's trigger, at 350; its range runs to .tail's top at 2100,
// plus its own 50px. At scroll 600 #outerPin has been stuck for 400px. Registered first, the
// inner pin is measured before the outer one is written in either pass order.
for (const reverse of [false, true]) {
  test(`a pin inside another pin's trigger keeps its range through a refresh() while that pin is stuck (${reverse ? 'inner' : 'outer'} pin registered first)`, async ({ page }) => {
    await page.goto(`/fixtures/pinInsidePin.html${reverse ? '?reverse' : ''}`);

    type FixtureWindow = Window & { __refresh: () => void; __innerRange: () => number };

    const rangeAfterRefresh = () => page.evaluate(() => {
      const w = window as unknown as FixtureWindow;

      w.__refresh();

      return w.__innerRange();
    });

    expect(await rangeAfterRefresh()).toBe(1800);

    await page.evaluate(() => window.scrollTo(0, 600));

    expect(await rangeAfterRefresh()).toBe(1800);
  });
}

// resolveScrollPosition is meant to return a fixed absolute scroll position for a given
// element/clause, independent of when it's called. Once refresh() has applied a Scene
// wrapper's position:sticky CSS, the browser keeps engaging and disengaging it natively as
// scroll changes, with no further refresh() call involved (this test doesn't issue a second
// one). So calling resolveScrollPosition while an earlier Scene layer is actively stuck is a
// real scenario, not just a theoretical one. target is nested inside the scene's sticky
// wrapper (see "Two-pass position measurement"), so an unprotected documentTop(target) call
// would drift by however far scroll has advanced past the scene's engagement point.
test('resolveScrollPosition returns the same absolute position whether called at scroll 0 or while an ancestor Scene layer is already stuck', async ({ page }) => {
  await page.goto('/fixtures/resolveScrollPositionWhileStuck.html');

  type FixtureWindow = Window & {
    __resolveScrollPosition: (position: string) => number;
    __sceneFreezeWindow: () => { start: number; end: number };
  };

  const evalResolve = () =>
    page.evaluate(() => (window as unknown as FixtureWindow).__resolveScrollPosition('top top'));
  const baseline = await evalResolve();
  const freezeWindow = await page.evaluate(() =>
    (window as unknown as FixtureWindow).__sceneFreezeWindow());

  expect(freezeWindow.end).toBeGreaterThan(freezeWindow.start); // sanity check the scene has dwell

  // Scroll to the middle of the scene's own freeze window, guaranteed stuck, using the exact
  // same numbers this module hands GSAP, rather than guessing from rendered layout.
  await page.evaluate(
    (mid) => window.scrollTo(0, mid),
    (freezeWindow.start + freezeWindow.end) / 2,
  );

  const whileStuck = await evalResolve();

  expect(whileStuck).toBe(baseline);
});

// createResolvedTrigger doesn't restrict endTrigger to the shared container, so this is how an
// element after it reaches resolveScrollPosition.
test('createResolvedTrigger\'s end against an endTrigger after the container lands where endTrigger really reaches the viewport', async ({ page }) => {
  await page.goto('/fixtures/resolveOutsideRoot.html');

  const result = await page.evaluate(() => {
    const footer = document.querySelector('.footer')!;

    return {
      resolved: (window as unknown as { __resolvedEnd: () => number }).__resolvedEnd(),
      actual: window.scrollY + footer.getBoundingClientRect().top,
    };
  });

  expect(result.resolved).toBeCloseTo(result.actual, 0);
});

// A Scene layer's dwell delays an element only if the layer freezes before the element gets there,
// whatever their DOM order: .heading sits inside .scene but gets there first, and .above sits
// before .lateScene but gets there after it freezes.
test('resolveScrollPosition counts a Scene layer\'s dwell by which comes first, the freeze or the element', async ({ page }) => {
  await page.goto('/fixtures/resolveFreezeOrder.html');

  type FixtureWindow = Window & { __topAtResolved: (selector: string) => number };

  const topAtResolved = (selector: string) =>
    page.evaluate((sel) => (window as unknown as FixtureWindow).__topAtResolved(sel), selector);

  expect(await topAtResolved('.heading')).toBeCloseTo(0, 0);
  expect(await topAtResolved('.above')).toBeCloseTo(0, 0);
});

// #end sits inside .tallScene's trigger but reaches the top before .tallScene freezes, so it
// arrives one .scene dwell after the release. Counting .tallScene's dwell because its trigger
// starts first held the release 500px too long.
test('an unregistered endTrigger inside a scene\'s trigger doesn\'t count a dwell that comes after it arrives', async ({
  page,
}) => {
  await page.goto('/fixtures/endTriggerFreezeOrder.html');

  type FixtureWindow = Window & { __sceneRange: () => { start: number; end: number } };

  const { start, end } = await page.evaluate(() =>
    (window as unknown as FixtureWindow).__sceneRange());

  expect(await findArrivalScroll(page, 'end')).toBe(end + (end - start));
});

// .second ends where .first's bottom edge would leave the top of the viewport without .second's
// own dwell, and .first's own freeze delays that edge. Left out, the end fell before .second's
// start and the window collapsed, as it does under plain GSAP pins (1680-1680); GSAP's pins with
// `pinnedContainer: '.first'` give 1680-1900, the same as here.
test('a registered endTrigger counts its own dwell when it freezes before the point the end names', async ({
  page,
}) => {
  await page.goto('/fixtures/registeredEndTrigger.html');

  type FixtureWindow = Window & { __secondRange: () => { start: number; end: number } };

  const { start, end } = await page.evaluate(() =>
    (window as unknown as FixtureWindow).__secondRange());
  const bottomAtTop = await page.evaluate(() => {
    const first = document.querySelector('.first')!;
    const max = document.documentElement.scrollHeight - window.innerHeight;

    for (let scroll = 0; scroll <= max; scroll += 1) {
      window.scrollTo(0, scroll);

      if (first.getBoundingClientRect().bottom <= 0) return scroll;
    }

    return null;
  });

  expect(end).toBeGreaterThan(start);
  expect(bottomAtTop).toBe(end + (end - start));
});

// Each of these two windows moves with the other's dwell, so they resolve in dependency order.
// Whatever they resolve to must match where the page actually stands still.
test('two Scene windows that move each other resolve to windows the page freezes for', async ({ page }) => {
  await page.goto('/fixtures/endTriggerFlip.html');

  const windows = await page.evaluate(() =>
    (window as unknown as { __windows: () => [number, number][] }).__windows());
  const stillRuns = await page.evaluate(() => {
    const scene = document.querySelector('.first')!;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const runs: [number, number][] = [];
    let previous: number | null = null;
    let runStart: number | null = null;

    for (let scroll = 0; scroll <= max; scroll += 1) {
      window.scrollTo(0, scroll);

      const top = scene.getBoundingClientRect().top;

      if (previous !== null && top === previous) runStart ??= scroll - 1;
      else if (runStart !== null) {
        runs.push([runStart, scroll - 1]);
        runStart = null;
      }

      previous = top;
    }

    return runs;
  });

  expect(windows[0][1]).toBeGreaterThan(windows[0][0]);
  expect(windows[1][1]).toBeGreaterThan(windows[1][0]);
  expect(stillRuns).toEqual(windows);
});

// A Scene layer freezes when its trigger reaches its start anchor, after every freeze that began
// first, whatever the DOM order. The reported windows have to be where the page stands still,
// each trigger at its anchor as its window opens.
for (const layout of [
  'nested',
  'offsetRoot',
  'threeLayers',
  'overlap',
  'overlapClauseEnd',
  'overlapEndTrigger',
  'nestedClauseEnd',
  'nestedDefaultEnds',
  'nestedMutualEnds',
  'nestedMutualEndsInside',
  'nestedMutualEndsThree',
]) {
  test(`Scene layers freeze in the order their triggers arrive (${layout})`, async ({ page }) => {
    await page.goto(`/fixtures/freezeOrder.html?layout=${layout}`);

    type Reported = { selector: string; start: string; window: [number, number]; edge: number };
    type Result = { reported: Reported[]; stillRuns: [number, number][]; viewportHeight: number };
    type FixtureWindow = Window & { __freezeOrder: () => Result };

    const { reported, stillRuns, viewportHeight } = await page.evaluate(() =>
      (window as unknown as FixtureWindow).__freezeOrder());
    const anchorOf = { top: 0, center: viewportHeight / 2, bottom: viewportHeight };

    reported.forEach(({ selector, start: clause, window: [start, end], edge }) => {
      expect(end, selector).toBeGreaterThan(start);
      expect(edge, selector)
        .toBeCloseTo(anchorOf[clause.split(' ')[1] as keyof typeof anchorOf], 0);
    });
    expect(stillRuns).toEqual(reported.map(({ window }) => window).sort((a, b) => a[0] - b[0]));
  });
}

// A default end takes in the dwell of the scenes nested inside trigger, and a self end and a
// marker at the same point get the same window. Window lengths are GSAP's own, created
// inner-first; nested starts aren't, since plain pins place a point inside a pinned element early.
for (const [layout, expected] of [
  ['twoLevels', [[1000, 1900], [2100, 2200]]],
  ['threeLevels', [[1000, 3000], [3200, 3900], [4100, 4200]]],
  ['selfEnd', [[1000, 2100], [2300, 2600]]],
  ['markerEnd', [[1000, 2100], [2300, 2600]]],
] as const) {
  test(`nested scenes lengthen the ends that hold them (${layout})`, async ({ page }) => {
    await page.goto(`/fixtures/nestedDefaults.html?layout=${layout}`);

    type Result = { windows: [number, number][]; stillRuns: [number, number][] };

    const { windows, stillRuns } = await page.evaluate(() =>
      (window as unknown as { __nestedDefaults: () => Result }).__nestedDefaults());

    expect(windows).toEqual(expected);
    expect(stillRuns).toEqual(windows);
  });
}

type SceneMargins = {
  windows: [number, number][];
  stillRuns: [number, number][];
  unwrappedTops: number[];
  tops: number[];
  unwrappedTailTop: number;
  tailTop: number;
  liveEndReads: number[];
};

const dwellOf = (windows: [number, number][]) =>
  windows.reduce((sum, [start, end]) => sum + end - start, 0);

const readSceneMargins = async (page: Page, layout: string) => {
  await page.goto(`/fixtures/sceneMargins.html?layout=${layout}`);
  await page.waitForFunction(() => '__sceneMargins' in window);

  return page.evaluate(() =>
    (window as unknown as { __sceneMargins: () => SceneMargins }).__sceneMargins());
};

// A bottom margin ending the shared container, its own or its content's, used to collapse out of
// the innermost Scene wrapper into the first freeze with any dwell: 16px held it 16px long, -20px
// released it 20px early.
for (const layout of [
  'trailingMargin',
  'trailingMarginZeroDwell',
  'containerMargin',
  'negativeTrailingMargin',
]) {
  test(`Scene layers stop freezing where their windows end (${layout})`, async ({ page }) => {
    const { windows, stillRuns } = await readSceneMargins(page, layout);

    expect(stillRuns).toEqual(windows.filter(([start, end]) => end > start));
  });
}

// Only the bottom margin is held in: the root's first child still collapses its top margin with the
// previous sibling's bottom margin, as it does unwrapped.
test('wrapping the shared container leaves the positions before the first freeze unchanged', async ({
  page,
}) => {
  const { windows, unwrappedTops, tops } = await readSceneMargins(page, 'topMargin');

  expect(windows[0][0]).toBeGreaterThan(0);
  expect(tops).toEqual(unwrappedTops);
});

// The bottom margin ending the shared container collapses with the top margin of what follows it,
// as unwrapped, with the dwell added between: it used to stay inside the innermost wrapper, adding
// the two (40 + 30 for 40), and the freezes still end where their windows do.
for (const layout of [
  'collapseAfter',
  'collapseAfterOuterDwellOnly',
  'collapseAfterNoDwell',
  'collapseAfterNegative',
  'collapseAfterContainerMargin',
  'collapseAfterPageMargin',
  'collapseAfterEm',
  'collapseAfterMixedNoDwell',
]) {
  test(`what follows the shared container sits where it does unwrapped, past the dwell (${layout})`, async ({
    page,
  }) => {
    const { windows, stillRuns, unwrappedTailTop, tailTop } = await readSceneMargins(page, layout);

    expect(tailTop).toBeCloseTo(unwrappedTailTop + dwellOf(windows), 1);
    expect(stillRuns).toEqual(windows.filter(([start, end]) => end > start));
  });
}

// Where the margin can't get out of the outermost wrapper (a flex or grid item, or a page rule
// padding it), carrying it would leave it above the dwell, freezing that much longer: the margin is
// held in as unwrapped there, and the freezes end on their windows.
for (const layout of ['flexParent', 'gridParent', 'wrapperPadding']) {
  test(`a trailing margin that can't collapse out stays in without lengthening a freeze (${layout})`, async ({
    page,
  }) => {
    const { windows, stillRuns, unwrappedTailTop, tailTop } = await readSceneMargins(page, layout);

    expect(stillRuns).toEqual(windows.filter(([start, end]) => end > start));
    expect(tailTop).toBe(unwrappedTailTop + dwellOf(windows));
  });
}

// Margins of both signs ending the container are held in too: their sum adds to the top margin of
// what follows instead of collapsing with it, and the freezes end on their windows.
for (const [layout, offset] of [
  ['collapseAfterMixed', 30],
  ['collapseAfterMixedNegative', 10],
  ['collapseAfterMixedEqual', 30],
  ['collapseAfterMixedNextNegative', -10],
] as const) {
  test(`margins of both signs ending the container stay in without lengthening a freeze (${layout})`, async ({
    page,
  }) => {
    const { windows, stillRuns, unwrappedTailTop, tailTop } = await readSceneMargins(page, layout);

    expect(stillRuns).toEqual(windows.filter(([start, end]) => end > start));
    expect(tailTop).toBe(unwrappedTailTop + offset + dwellOf(windows));
  });
}

test('a refresh() after the container\'s parent turns flex or back holds or carries the margin', async ({
  page,
}) => {
  await readSceneMargins(page, 'flexParent');

  for (const [display, gap] of [['block', 40], ['flex', 70], ['block', 40]] as const) {
    const { windows, stillRuns, tailTop, footerBottom } = await page.evaluate((value) => {
      const win = window as unknown as {
        __setParentDisplay: (display: string) => void;
        __sceneMargins: () => SceneMargins;
      };

      win.__setParentDisplay(value);

      return {
        ...win.__sceneMargins(),
        footerBottom: document.getElementById('footer')!.getBoundingClientRect().bottom + window.scrollY,
      };
    }, display);

    // 40 above 30: collapsed in block flow, both kept between flex items.
    expect(tailTop, display).toBe(footerBottom + gap + dwellOf(windows));
    expect(stillRuns, display).toEqual(windows.filter(([start, end]) => end > start));
  }
});

// Every refresh() tries carrying the margin out before holding it in. Where it can't get out, the
// try leaves the page as tall, so a refresh() at the bottom keeps the scroll.
test('a refresh() that holds the trailing margin in leaves the page and the scroll where they were', async ({
  page,
}) => {
  await readSceneMargins(page, 'flexParent');

  const [before, after] = await page.evaluate(async () => {
    const win = window as unknown as { __refresh: () => void };
    const state = () => [document.documentElement.scrollHeight, window.scrollY];

    window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise((resolve) => requestAnimationFrame(resolve));

    const at = state();

    win.__refresh();
    await new Promise((resolve) => requestAnimationFrame(resolve));

    return [at, state()];
  });

  expect(after).toEqual(before);
});

// A killed scene's level stays in the DOM without the margin it carried, so what follows moves
// with a margin changed after the kill.
test('a killed scene\'s level carries no margin once the container\'s margin changes', async ({ page }) => {
  await readSceneMargins(page, 'collapseAfterCarriedKill');

  const { windows, tailTop, footerBottom } = await page.evaluate(() => {
    const win = window as unknown as {
      __killThenSetRootMargin: (index: number, margin: string) => void;
      __sceneMargins: () => SceneMargins;
    };

    win.__killThenSetRootMargin(0, '0px');

    return {
      ...win.__sceneMargins(),
      footerBottom: document.getElementById('footer')!.getBoundingClientRect().bottom + window.scrollY,
    };
  });

  // 40 above 30 once the 50 is gone, and the second scene's dwell alone.
  expect(tailTop).toBe(footerBottom + 40 + windows[1][1] - windows[1][0]);
});

// With the last scene killed or its trigger hidden, margins of both signs collapse out as
// unwrapped, even where a pin keeps the structure.
for (const how of ['killing', 'hiding']) {
  test(`${how} the last scene lets margins of both signs collapse out again`, async ({ page }) => {
    await readSceneMargins(page, 'collapseAfterMixedKillPinned');

    const gap = await page.evaluate((hide) => {
      const win = window as unknown as {
        __killThenRefresh: (index: number) => void;
        __refresh: () => void;
      };
      const top = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();

      if (hide) {
        document.getElementById('first')!.style.display = 'none';
        win.__refresh();
      } else {
        win.__killThenRefresh(0);
      }

      return top('.tail').top - top('#footer').bottom;
    }, how === 'hiding');

    // 40 and -10 collapse with the 30 after them to 30.
    expect(gap).toBe(30);
  });
}

// With no margin to carry at refresh(), the sentinel holds the margin in, so one that shows up
// after it (a class added without a refresh()) can't lengthen a freeze.
test('a trailing margin that shows up after refresh() leaves the freezes on their windows', async ({
  page,
}) => {
  await readSceneMargins(page, 'marginLater');

  const { windows, stillRuns } = await page.evaluate(() => {
    const win = window as unknown as {
      __setTrailingMarginOnly: (margin: string) => void;
      __sceneMargins: () => SceneMargins;
    };

    win.__setTrailingMarginOnly('40px');

    return win.__sceneMargins();
  });

  expect(stillRuns).toEqual(windows.filter(([start, end]) => end > start));
});

test('a refresh() after the trailing margin changes moves what follows the container with it', async ({
  page,
}) => {
  await readSceneMargins(page, 'collapseAfter');

  for (const margin of ['10px', '0px', '60px', '-20px']) {
    const { windows, stillRuns, tailTop, unwrapped } = await page.evaluate((value) => {
      const win = window as unknown as {
        __setTrailingMargin: (margin: string) => void;
        __sceneMargins: () => SceneMargins;
      };

      win.__setTrailingMargin(value);

      const result = win.__sceneMargins();
      // The dwell sits below the footer, so the footer is where it is unwrapped.
      const footer = document.getElementById('footer')!;
      const margins = [
        parseFloat(getComputedStyle(footer).marginBottom),
        parseFloat(getComputedStyle(document.querySelector('.tail')!).marginTop),
      ];

      return {
        ...result,
        unwrapped: footer.getBoundingClientRect().bottom + window.scrollY
          + Math.max(...margins, 0) + Math.min(...margins, 0),
      };
    }, margin);

    expect(tailTop, margin).toBe(unwrapped + dwellOf(windows));
    expect(stillRuns, margin).toEqual(windows.filter(([start, end]) => end > start));
  }
});

// An instance above lets this one's sentinel go for its end function and holds it again after.
test('an end function of an instance above leaves a held margin of both signs held', async ({ page }) => {
  const before = await readSceneMargins(page, 'collapseAfterMixed');
  const after = await page.evaluate(() => {
    const win = window as unknown as {
      __refreshInstanceAbove: () => void;
      __sceneMargins: () => SceneMargins;
    };

    win.__refreshInstanceAbove();

    return win.__sceneMargins();
  });

  // The instance above adds its 100px block and no dwell.
  expect(after.tailTop).toBe(before.tailTop + 100);
  expect(after.stillRuns).toEqual(before.stillRuns.map(([start, end]) => [start + 100, end + 100]));
});

// An end function reading below the container sees it where it is unwrapped, plus the dwell of the
// layers before (here the first scene's 300). The second refresh() calls it with the margin the
// first carried in place, and a sentinel the first held let go.
for (const layout of ['collapseAfterLiveEnd', 'collapseAfterMixedLiveEnd', 'flexParentLiveEnd']) {
  test(`an end function re-evaluated below the shared container reads it past the earlier dwell only (${layout})`, async ({
    page,
  }) => {
    const { unwrappedTailTop } = await readSceneMargins(page, layout);
    const reads = await page.evaluate(() => {
      const win = window as unknown as { __refresh: () => void; __liveEndReads: number[] };

      win.__refresh();

      return win.__liveEndReads;
    });

    expect(reads.at(-1)).toBe(unwrappedTailTop + 300);
  });
}

// A cover layer's window counts a Scene layer's dwell only when the scene freezes first. Counted by
// DOM order, insideTallScene ran 500px late and midRise ended 500px early.
for (const layout of ['insideTallScene', 'midRise', 'handover']) {
  test(`a cover layer's freeze window matches the rise it describes (${layout})`, async ({ page }) => {
    await page.goto(`/fixtures/coverFreezeOrder.html?layout=${layout}`);

    type CoverWindow = { start: number; end: number; riseStart: number; riseEnd: number };
    type FixtureWindow = Window & { __coverWindow: () => CoverWindow };

    const { start, end, riseStart, riseEnd } = await page.evaluate(() =>
      (window as unknown as FixtureWindow).__coverWindow());

    expect([start, end]).toEqual([riseStart, riseEnd]);
  });
}

// A stuck pin shifts documentTop for itself and everything inside it, the same way a stuck Scene
// wrapper does, so every measurement resets pins as well as wrappers first.
test('measurements taken while a pin is stuck match the ones taken at scroll 0', async ({ page }) => {
  await page.goto('/fixtures/pinStuckMeasure.html');

  type Measured = { pinIn: number; pinOut: number; sceneEnd: number; pinInTopAtScroll: number };

  type FixtureWindow = Window & { __measureAt: (scroll: number) => Measured };

  const measureAt = (y: number) =>
    page.evaluate((scroll) => (window as unknown as FixtureWindow).__measureAt(scroll), y);
  const atTop = await measureAt(0);
  const whileStuck = await measureAt(2500);

  // sanity check: #pinIn really is stuck at the viewport's top there
  expect(whileStuck.pinInTopAtScroll).toBeCloseTo(0, 0);
  expect({ ...whileStuck, pinInTopAtScroll: 0 }).toEqual({ ...atTop, pinInTopAtScroll: 0 });
});

// A read held across another instance's long nested wrapper chain: WebKit stalled on one held
// position: sticky with every inset auto, for seconds per refresh().
test('a refresh() that reads inside another instance\'s deep nesting stays quick', async ({ page }) => {
  await page.goto('/fixtures/measureAcrossNested.html');

  type FixtureWindow = Window & { __refreshAt: (scroll: number) => number };

  for (const y of [0, 3000]) {
    const ms = await page.evaluate(
      (scroll) => (window as unknown as FixtureWindow).__refreshAt(scroll),
      y,
    );

    expect(ms, `scroll ${y}`).toBeLessThan(1000);
  }
});

test('a read inside another instance\'s wrappers moved past their freeze, at rest or just after a jump to the top, matches the one at scroll 0', async ({ page }) => {
  await page.goto('/fixtures/measurePastDormant.html');
  await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);

  type FixtureWindow = Window & {
    __readAt: (scroll: number, jump: boolean) => Promise<{ read: number; moved: number }>;
  };

  const readAt = (y: number, jump = false) => page.evaluate(
    ([scroll, toTop]) => (window as never as FixtureWindow).__readAt(scroll, toTop),
    [y, jump] as const,
  );
  const atTop = await readAt(0);
  const below = await readAt(6000);

  expect(below.moved).toBe(8);
  expect(below.read).toBe(atTop.read);

  // At the top already, with the table still as it was far below.
  expect(await readAt(6000, true)).toEqual({ read: atTop.read, moved: 8 });
});

// GSAP's refreshInit dispatch reaches A's layer handler before B's table starts its own phase.
test('a GSAP refresh far below another instance created later, or just after a jump from there to the top, measures what ends inside it as at scroll 0', async ({ page }) => {
  await page.goto('/fixtures/measurePastDormant.html?order=ab');
  await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);

  type FixtureWindow = Window & {
    __coverEndAt: (scroll: number, jump: boolean) => Promise<number>;
  };

  const coverEndAt = (y: number, jump = false) => page.evaluate(
    ([scroll, toTop]) => (window as never as FixtureWindow).__coverEndAt(scroll, toTop),
    [y, jump] as const,
  );
  const atTop = await coverEndAt(0);

  expect(await coverEndAt(6000)).toBe(atTop);
  expect(await coverEndAt(6000, true)).toBe(atTop);
});

test('measurements taken while another instance or the page holds them stuck match the ones taken at scroll 0', async ({ page }) => {
  await page.goto('/fixtures/measureAroundStuck.html');

  type Measured = {
    [key: string]: unknown;
    stuck: number[];
    absolute: number;
    absoluteOnPage: number;
    absoluteInPin: number;
    absoluteInPinOnPage: number;
  };

  type FixtureWindow = Window & { __measureAt: (scroll: number) => Measured };

  const measureAt = (y: number) =>
    page.evaluate((scroll) => (window as unknown as FixtureWindow).__measureAt(scroll), y);
  const atTop = await measureAt(0);

  // Nothing is stuck at scroll 0, so .absolute's position there is the one .auth gives it, plus
  // C's 200px dwell, whose freeze starts above it.
  expect(atTop.absolute).toBe(atTop.absoluteOnPage + 200);
  // With no instances given, getScrollTop measures #absoluteInPin as it lays out, with no dwell.
  expect(atTop.absoluteInPin).toBe(atTop.absoluteInPinOnPage);

  // sanity check: #pinA is held at the viewport's top at 1800, and #pinB and .auth too at 3000
  for (const [y, stuck] of [[1800, [0, 300, 900]], [3000, [0, 0, 0]]] as const) {
    const measured = await measureAt(y);

    expect(measured.stuck).toEqual(stuck);

    expect({
      ...measured,
      stuck: atTop.stuck,
      absoluteOnPage: atTop.absoluteOnPage,
      absoluteInPinOnPage: atTop.absoluteInPinOnPage,
    }, `scroll ${y}`).toEqual(atTop);
  }
});

// The page's own sticky element, and another instance's pin, are the author's: a measurement reads
// them where GSAP does without writing to them, a direct one at rest included.
for (const shape of ['top', 'pin']) {
  test(`a measurement writes nothing to a stuck element it doesn't own (${shape})`, async ({ page }) => {
    type FixtureWindow = Window & {
      __ready?: boolean;
      __read: () => { resolved: number };
      __directAt: (scroll: number) => Promise<{ direct: number; writes: number }>;
    };

    await page.goto(`/fixtures/stuckAtScrollZero.html?case=${shape}`);
    await page.waitForFunction(() => (window as never as FixtureWindow).__ready === true);

    const fresh = await page.evaluate(() => (window as never as FixtureWindow).__read());
    const atRest = await page.evaluate(
      (scroll) => (window as never as FixtureWindow).__directAt(scroll),
      1500,
    );

    expect(atRest).toEqual({ direct: fresh.resolved, writes: 0 });
  });
}

// GSAP measures at scroll 0, where a page sticky element with a top larger than its natural top,
// or a bottom-sticky one, is stuck already, as is another instance's pin with such a top.
for (const shape of ['top', 'bottom', 'fraction', 'contents', 'pin']) {
  test(`a sticky element stuck at scroll 0 is measured where GSAP measures it (${shape})`, async ({ page }) => {
    type Read = {
      scene: number;
      gscene: number;
      resolved: number;
      plain: number;
      held: boolean;
    };

    type FixtureWindow = Window & {
      __ready?: boolean;
      __read: () => Read;
      __refreshAt: (scroll: number) => Read;
    };

    await page.goto(`/fixtures/stuckAtScrollZero.html?case=${shape}`);
    await page.waitForFunction(() => (window as never as FixtureWindow).__ready === true);

    const fresh = await page.evaluate(() => (window as never as FixtureWindow).__read());

    expect(fresh.scene).toBe(fresh.gscene);

    for (const y of [0, 1500, 0]) {
      const read = await page.evaluate(
        (scroll) => (window as never as FixtureWindow).__refreshAt(scroll),
        y,
      );

      expect(read, `scroll ${y}`).toEqual({
        scene: fresh.gscene,
        gscene: fresh.gscene,
        resolved: fresh.plain + 200,
        plain: fresh.plain,
        held: false,
      });
    }
  });
}

// A refresh at the top read another instance's layer stuck at 0 as unstuck, unlike one from below
// and GSAP; a resolved trigger's start read it unstuck after every refresh. With that layer's
// dormancy on, it was laid out unstuck at 0 on a refresh from below or after a jump to the top too.
for (const bmode of ['auto', 'always']) {
  test(`what ends or starts inside another instance's layer stuck at scroll 0 lands where GSAP measures it (nestedStickyOptimization ${bmode})`, async ({ page }) => {
    type Read = {
      cover: number;
      read: number;
      release: number | null;
      resolved: number;
      gsap: number;
    };

    type FixtureWindow = Window & {
      __ready?: boolean;
      __stuckAtZero: () => Promise<boolean>;
      __refreshAt: (scroll: number, kind: 'own' | 'gsap', jump: boolean) => Promise<Read>;
    };

    await page.goto(`/fixtures/stuckLayerAtScrollZero.html?bmode=${bmode}`);
    await page.waitForFunction(() => (window as never as FixtureWindow).__ready === true);

    const stuckAtZero = await page.evaluate(
      () => (window as never as FixtureWindow).__stuckAtZero(),
    );

    expect(stuckAtZero).toBe(true);

    const cases = [
      [0, 'own', false],
      [100, 'own', false],
      [3000, 'own', false],
      [0, 'gsap', false],
      [100, 'gsap', false],
      [3000, 'gsap', false],
      [3000, 'own', true],
      [3000, 'gsap', true],
    ] as const;

    for (const [y, kind, jump] of cases) {
      const { gsap, ...read } = await page.evaluate(
        ([scroll, refresh, toTop]) => (window as never as FixtureWindow)
          .__refreshAt(scroll, refresh, toTop),
        [y, kind, jump] as const,
      );

      expect(read, `${kind} refresh ${jump ? 'on a jump from' : 'at'} ${y}`).toEqual({
        cover: gsap,
        read: gsap,
        release: gsap,
        resolved: gsap,
      });
    }
  });
}

// The read holds the instance's own wrapper unstuck and puts it back, so a table state written for
// it meanwhile would leave it off its place until its state changed.
test('an instance\'s own wrapper stuck at scroll 0 is stuck again after a read just after a jump to the top', async ({ page }) => {
  type Own = { read: number; position: string; top: number };

  type FixtureWindow = Window & {
    __ready?: boolean;
    __ownReadAfterJump: (scroll: number) => Promise<Own>;
  };

  await page.goto('/fixtures/stuckLayerAtScrollZero.html');
  await page.waitForFunction(() => (window as never as FixtureWindow).__ready === true);

  const ownReadAfterJump = (y: number) => page.evaluate(
    (scroll) => (window as never as FixtureWindow).__ownReadAfterJump(scroll),
    y,
  );
  const atTop = await ownReadAfterJump(0);

  expect(atTop.position).toBe('sticky');
  expect(await ownReadAfterJump(3000)).toEqual(atTop);
});

// measureViewportHeight follows the same technique GSAP itself uses to dodge resizes caused
// by a mobile browser's address bar showing/hiding:
// "append a height:100vh div to body and read its offsetHeight."
// Headless Chromium can't reproduce a mobile browser's dynamic URL-bar resizing itself,
// so all that can be confirmed here is "the implementation isn't broken": it returns a value
// close to window.innerHeight under a normal viewport, and it leaves no measuring div behind.
test('measureViewportHeight returns a sane value in a real browser and leaves no measuring div behind', async ({ page }) => {
  await page.goto('/fixtures/documentTop.html');

  const result = await page.evaluate(() => {
    const measureViewportHeight = (window as unknown as { __measureViewportHeight: () => number })
      .__measureViewportHeight;
    const bodyChildrenBefore = document.body.children.length;
    const height = measureViewportHeight();

    return {
      height,
      innerHeight: window.innerHeight,
      bodyChildrenAfter: document.body.children.length,
      bodyChildrenBefore,
    };
  });

  // Both sides are already integers (offsetHeight/innerHeight are spec'd as such), but under
  // fractional device pixel ratios the two can independently round a fractional 100vh by ±1px,
  // so this allows that instead of requiring bit-for-bit equality.
  expect(Math.abs(result.height - result.innerHeight)).toBeLessThanOrEqual(1);
  expect(result.bodyChildrenAfter).toBe(result.bodyChildrenBefore); // no leftover measuring div
});

// createOverlapScroll's cover layer never creates its own dwell padding, but a preceding Scene
// layer's does. The document's true max scroll position is only known once that padding has
// actually been written to the DOM. This confirms refreshScenesAndCovers's two-pass
// documentMaxScroll re-measurement actually lands on the right number in a real browser: a bug
// here (e.g. forgetting the re-measure and only ever using the pass-1 placeholder of 0) would
// leave freezeEnd close to 0 instead of matching the real scroller max.
test('createOverlapScroll\'s end: \'max\' resolves to the real document max scroll position, accounting for a preceding Scene layer\'s dwell', async ({ page }) => {
  await page.goto('/fixtures/maxEnd.html');

  const result = await page.evaluate(() => {
    const coverFreezeEnd = (
      window as unknown as { __coverFreezeEnd: () => number }
    ).__coverFreezeEnd;
    const viewportHeight = window.innerHeight;

    return {
      freezeEnd: coverFreezeEnd(),
      truth: document.documentElement.scrollHeight - viewportHeight,
    };
  });

  expect(result.freezeEnd).toBe(result.truth);
});

// The cover's 'max' is read before the pin pass resizes the pin's range, which the 2000px shrink
// left running past the page's new end.
test('createOverlapScroll\'s end: \'max\' follows a page shrink in one refresh despite a pin range sized for the longer page', async ({ page }) => {
  await page.goto('/fixtures/coverMaxAfterShrink.html');

  const result = await page.evaluate(() => {
    const w = window as unknown as {
      __shrink: () => void;
      __coverEnd: () => number;
      __maxScroll: () => number;
    };

    w.__shrink();

    return { coverEnd: w.__coverEnd(), gsapMax: w.__maxScroll() };
  });

  // A 2800px page in a 720px viewport, so the resized range no longer sticks out.
  expect(result.gsapMax).toBe(2080);
  expect(result.coverEnd).toBe(result.gsapMax);
});

test('resolveScrollPosition(el, \'max\') matches the document\'s real max scroll position', async ({ page }) => {
  await page.goto('/fixtures/maxEnd.html');

  const result = await page.evaluate(() => {
    const resolveScrollPosition = (
      window as unknown as {
        __resolveScrollPosition: (el: HTMLElement, position: string) => number;
      }
    ).__resolveScrollPosition;
    const cover = document.querySelector('.overlapScroll__cover') as HTMLElement;
    const viewportHeight = window.innerHeight;

    return {
      resolved: resolveScrollPosition(cover, 'max'),
      truth: document.documentElement.scrollHeight - viewportHeight,
    };
  });

  expect(result.resolved).toBe(result.truth);
});

// '+100%' (no '=') used to be treated as dwell (= one viewport height), but GSAP itself only
// treats a string starting with the literal '+=' as relative-to-start; anything else is a
// position clause resolved against endTrigger (here, trigger itself, since endTrigger defaults
// to it). All 3 scenes share the same (deliberately viewport-height-unequal) trigger height,
// so if '+100%' were still being treated as dwell, its window would match the '+=100%' scene's
// instead of its own trigger's height, and createStickyTrigger's own end/start defaults
// ('100% 0' / '0 0', matching GSAP's defaults for a pinned trigger) should produce that same
// trigger-height dwell without either being specified at all.
test('end: \'+100%\' (and createStickyTrigger\'s own end/start defaults) resolve against the trigger\'s own height, not the viewport', async ({ page }) => {
  await page.goto('/fixtures/endFormat.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __clauseWindow: () => { start: number; end: number };
      __dwellWindow: () => { start: number; end: number };
      __defaultWindow: () => { start: number; end: number };
      __viewportHeight: () => number;
    };
    const clause = win.__clauseWindow();
    const dwell = win.__dwellWindow();
    const defaultWindow = win.__defaultWindow();

    return {
      clauseDwell: clause.end - clause.start,
      dwellDwell: dwell.end - dwell.start,
      defaultDwell: defaultWindow.end - defaultWindow.start,
      triggerHeight: document.querySelector('.clauseScene')!.getBoundingClientRect().height,
      viewportHeight: win.__viewportHeight(),
    };
  });

  // sanity check they're distinguishable
  expect(result.triggerHeight).not.toBe(result.viewportHeight);
  expect(result.clauseDwell).toBeCloseTo(result.triggerHeight, 0);
  expect(result.dwellDwell).toBe(result.viewportHeight);
  // createStickyTrigger's own defaults ('100% 0' end, '0 0' start) match GSAP's own defaults for
  // a pinned trigger with end/start omitted, so this should behave the same as clauseVars (dwell
  // for the trigger's own height). A regression here wouldn't be caught by any test that always
  // passes end/start explicitly.
  expect(result.defaultDwell).toBeCloseTo(result.triggerHeight, 0);
});

// createStickyTrigger's default end ('100% 0') must resolve against an explicit, non-self
// endTrigger's own height, not the trigger's own height, matching GSAP's
// `parsedEndTrigger = vars.endTrigger || trigger`. .customEndTriggerScene (111px) sits directly
// before .customEndTrigger (555px) in DOM order, with no other scene between them, so the
// expected dwell reduces to a hand-checkable value: .customEndTriggerScene's own raw height
// (111px, the untouched gap between the two elements) plus .customEndTrigger's own height
// (555px) that the default end clause resolves against, 666px total, regardless of any dwell
// padding contributed by the other scenes earlier in the fixture.
test('createStickyTrigger\'s default end resolves against an explicit endTrigger\'s own height, not the trigger\'s own', async ({ page }) => {
  await page.goto('/fixtures/endFormat.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __customEndTriggerWindow: () => { start: number; end: number };
    };
    const customEndTrigger = win.__customEndTriggerWindow();

    return {
      customEndTriggerDwell: customEndTrigger.end - customEndTrigger.start,
      triggerHeight:
        document.querySelector('.customEndTriggerScene')!.getBoundingClientRect().height,
      endTriggerHeight:
        document.querySelector('.customEndTrigger')!.getBoundingClientRect().height,
    };
  });

  // sanity check they're distinguishable
  expect(result.triggerHeight).not.toBe(result.endTriggerHeight);
  expect(result.customEndTriggerDwell)
    .toBeCloseTo(result.triggerHeight + result.endTriggerHeight, 0);
});

// GSAP splits the two '+=' end forms at ScrollTrigger.js:1397: one holding a space is a position
// clause against endTrigger, which GSAP resolves after prefixing the start clause's element token
// onto it ('bottom' + '+=100 bottom'). The prefix is only visible in a real browser, since the
// whole difference it makes is that token's fraction of endTrigger's own height. With start
// 'bottom bottom' against a 444px endTrigger, both element sides resolve against that height and
// .spacedScene's own 222px cancels out of the dwell, leaving 444 + 100.
test('a spaced \'+=\' end resolves against endTrigger with the start clause\'s element token prefixed', async ({ page }) => {
  await page.goto('/fixtures/endFormat.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __spacedWindow: () => { start: number; end: number };
    };
    const spaced = win.__spacedWindow();

    return {
      spacedDwell: spaced.end - spaced.start,
      triggerHeight: document.querySelector('.spacedScene')!.getBoundingClientRect().height,
      endTriggerHeight:
        document.querySelector('.spacedEndTrigger')!.getBoundingClientRect().height,
    };
  });

  // sanity check they're distinguishable
  expect(result.triggerHeight).not.toBe(result.endTriggerHeight);
  expect(result.spacedDwell).toBeCloseTo(result.endTriggerHeight + 100, 0);
  // Without its element token, this end resolves to the bare 100px offset.
  expect(result.spacedDwell).not.toBeCloseTo(100, 0);
});

// createOverlapScroll's 'bottom bottom' is the one start default in this module whose element
// token isn't 'top'/'0', so it's the case that moves for a caller who never passed start.
test('createOverlapScroll\'s default start feeds a spaced \'+=\' end its own element token', async ({
  page,
}) => {
  await page.goto('/fixtures/spacedRelativeEndCover.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __spacedCoverWindows: () => {
        spaced: { start: number; end: number };
        explicit: { start: number; end: number };
      };
    };
    const windows = win.__spacedCoverWindows();

    return {
      spacedDwell: windows.spaced.end - windows.spaced.start,
      explicitDwell: windows.explicit.end - windows.explicit.start,
      viewportHeight: window.innerHeight,
      endTriggerHeight:
        document.querySelector('.endTrigger--spaced')!.getBoundingClientRect().height,
    };
  });

  // trigger's own 200px cancels out of the dwell, leaving the cover's own viewport height plus the
  // end clause's 444 + 100 against endTrigger.
  expect(result.spacedDwell)
    .toBeCloseTo(result.viewportHeight + result.endTriggerHeight + 100, 0);
  expect(result.spacedDwell).toBeCloseTo(result.explicitDwell, 0);
  // Strip the base and endTrigger's height drops out of the dwell entirely.
  expect(result.spacedDwell).not.toBeCloseTo(result.viewportHeight + 100, 0);
});

// createResolvedTrigger is the third path to the same prefix, and the one GSAP can't cover for
// itself: it hands GSAP a resolved number, so the end never reaches GSAP as a string.
test('createResolvedTrigger\'s spaced \'+=\' end lands where the clause it composes into does', async ({
  page,
}) => {
  await page.goto('/fixtures/endFormat.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __spacedResolvedEnds: () => { spaced: number; explicit: number; baseless: number };
    };

    return {
      ...win.__spacedResolvedEnds(),
      endTriggerHeight:
        document.querySelector('.spacedEndTrigger')!.getBoundingClientRect().height,
    };
  });

  expect(result.spaced).toBeCloseTo(result.explicit, 0);
  // The gap between the two forms is exactly the base: one full endTrigger height.
  expect(result.spaced - result.baseless).toBeCloseTo(result.endTriggerHeight, 0);
});

// The pin resolves its own end through index.ts's resolvePinReleaseTop rather than measure.ts's
// resolveEndSpec, so this covers the same prefix on a separate path from the clause one above.
test('createStickyPin\'s spaced \'+=\' end takes the start clause\'s element token too', async ({
  page,
}) => {
  await page.goto('/fixtures/spacedRelativeEndPin.html');

  const layout = await page.evaluate(() => {
    const win = window as unknown as {
      __pinInnerHeight: () => number;
      __pinNaturalTop: () => number;
      __endTriggerTop: () => number;
    };

    return {
      innerHeight: win.__pinInnerHeight(),
      naturalTop: win.__pinNaturalTop(),
      endTriggerTop: win.__endTriggerTop(),
      viewportHeight: window.innerHeight,
      pinHeight: document.querySelector('.pin')!.getBoundingClientRect().height,
      endTriggerHeight: document.querySelector('.endTrigger')!.getBoundingClientRect().height,
    };
  });
  // top = viewportHeight/2 - pinHeight/2 from start 'center center'; the release point is where
  // endTrigger's own center, pushed 100px further, reaches the viewport's bottom edge. Then
  // height = releaseTop - naturalTop + top + pinHeight, as in the start-clause test above.
  const releaseTop
    = layout.endTriggerTop - layout.viewportHeight + layout.endTriggerHeight / 2 + 100;
  const expected
    = releaseTop - layout.naturalTop + layout.viewportHeight / 2 + layout.pinHeight / 2;

  expect(layout.innerHeight).toBeCloseTo(expected, 0);
  // A release point without endTrigger's half-height would make the pin range 200px shorter.
  expect(layout.innerHeight).not.toBeCloseTo(expected - layout.endTriggerHeight / 2, 0);
});

// GSAP's own _parsePosition treats a value as an absolute scroll position whenever it coerces
// cleanly to a number (a plain number, or a numeric-only string), matching that for `start` too
// (previously only `end` had an equivalent, intentionally different, dwell-distance exception).
test('createStickyTrigger\'s absolute start (a bare number) ignores the trigger\'s own natural position and any preceding dwell', async ({ page }) => {
  await page.goto('/fixtures/absolutePosition.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __gapWindow: () => { start: number; end: number };
      __absoluteStartWindow: () => { start: number; end: number };
    };

    return { gap: win.__gapWindow(), absolute: win.__absoluteStartWindow() };
  });

  // sanity check gapScene actually contributes real dwell padding ahead of it
  expect(result.gap.end - result.gap.start).toBe(500);
  expect(result.absolute.start).toBe(2500);
  expect(result.absolute.end - result.absolute.start).toBe(100); // '+=100' dwell, unaffected
});

// end used to treat a bare number as a dwell distance instead; it now matches GSAP's own
// "bare number = absolute scroll position" for end too, the same as start.
test('createStickyTrigger\'s absolute end (a bare number) ignores freezeStart and any preceding dwell', async ({ page }) => {
  await page.goto('/fixtures/absolutePosition.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __gapWindow: () => { start: number; end: number };
      __absoluteEndWindow: () => { start: number; end: number };
    };

    return { gap: win.__gapWindow(), absoluteEnd: win.__absoluteEndWindow() };
  });

  // sanity check gapScene actually contributes real dwell padding ahead of it
  expect(result.gap.end - result.gap.start).toBe(500);
  expect(result.absoluteEnd.end).toBe(5000);
});

test('createStickyPin\'s absolute end (a plain number) sizes the spacer from the trigger alone, ignoring endTrigger entirely', async ({ page }) => {
  await page.goto('/fixtures/absolutePosition.html');

  const result = await page.evaluate(() => {
    const win = window as unknown as { __pinInnerHeight: () => number };
    const rect = document.querySelector('.pinTrigger')!.getBoundingClientRect();

    return {
      pinInnerHeight: win.__pinInnerHeight(),
      triggerTop: rect.top + window.scrollY,
      triggerHeight: rect.height,
    };
  });
  // height = end(3000) - triggerTop + top(0) + triggerHeight
  const expectedHeight = 3000 - result.triggerTop + result.triggerHeight;

  expect(result.pinInnerHeight).toBeCloseTo(expectedHeight, 0);
});

// Without the height outer reserves, the page would shorten by trigger's own height and
// everything below it would move up. jsdom reports every height as 0, so none of this can be
// checked in the unit tests.
test('registering a pin leaves the page the height and the layout it had without one', async ({
  page,
}) => {
  await page.goto('/fixtures/pinReservesSpace.html');

  type Snapshot = { afterTop: number; endTriggerTop: number; documentHeight: number };

  const measured = await page.evaluate(() => {
    const win = window as unknown as {
      __unregistered: () => Snapshot;
      __registered: () => Snapshot;
    };

    return { unregistered: win.__unregistered(), registered: win.__registered() };
  });

  // sanity check the fixture laid out as written: 400 lead + 20.25 + 200.5 pin + 20.25
  expect(measured.unregistered.afterTop).toBeCloseTo(641, 4);
  // Exact rather than approximate, since the reserved height has to carry the fractional part of
  // the margin box too: a rounded offsetHeight would put .after half a pixel lower.
  expect(measured.registered).toEqual(measured.unregistered);
});

// Omitting both leaves trigger resolving 'bottom top' against itself, which holds it for its own
// height, the duration GSAP's pin: true gives. A pinned element's rest position moves by exactly
// the distance it was held, so the two numbers below are the same measurement.
test('createStickyPin with no endTrigger and no end holds trigger for its own height', async ({
  page,
}) => {
  await page.goto('/fixtures/pinDefaults.html');

  const measured = await page.evaluate(() => {
    const win = window as unknown as {
      __documentTopAt: (selector: string, y: number) => number;
      __height: (selector: string) => number;
    };

    return {
      atRest: win.__documentTopAt('.selfPin', 0),
      // Past the release point (600) but short of the second pin's own engagement (1200).
      afterRelease: win.__documentTopAt('.selfPin', 900),
      height: win.__height('.selfPin'),
    };
  });

  expect(measured.atRest).toBeCloseTo(400, 0); // sanity check: the fixture's own lead
  expect(measured.height).toBeCloseTo(200, 0);
  expect(measured.afterRelease - measured.atRest).toBeCloseTo(measured.height, 0);
});

// The end default resolves against endTrigger's bottom edge, not its top, so naming an endTrigger
// and leaving end alone holds the pin for endTrigger's own height longer than 'top top' would.
test('createStickyPin\'s end default releases at endTrigger\'s bottom edge', async ({ page }) => {
  await page.goto('/fixtures/pinDefaults.html');

  const measured = await page.evaluate(() => {
    const win = window as unknown as {
      __documentTopAt: (selector: string, y: number) => number;
      __height: (selector: string) => number;
    };

    return {
      released: win.__documentTopAt('.refPin', 2400),
      endTriggerTop: win.__documentTopAt('.refEnd', 0),
      endTriggerHeight: win.__height('.refEnd'),
    };
  });

  expect(measured.endTriggerTop).toBeCloseTo(1800, 0); // sanity check: 400 + 200 + 600 + 100 + 500
  // 'top top' would have released it at 1800, the endTrigger's own top edge.
  expect(measured.released).toBeCloseTo(measured.endTriggerTop + measured.endTriggerHeight, 0);
});

// jsdom reports every position as 0, so the unit tests can check the distance but not that the
// named endTrigger (1500 in this fixture) was passed over, which is how GSAP reads a dwell too.
test('createStickyPin\'s dwell end holds for its distance and ignores endTrigger', async ({
  page,
}) => {
  await page.goto('/fixtures/pinDwellEnd.html');

  const measured = await page.evaluate(() => {
    const win = window as unknown as {
      __documentTopAt: (selector: string, y: number) => number;
    };

    return {
      atRest: win.__documentTopAt('.pin', 0),
      endTriggerTop: win.__documentTopAt('.endTrigger', 0),
      // Well past both the dwell's release point and the endTrigger a clause end would have used.
      afterRelease: win.__documentTopAt('.pin', 2200),
    };
  });

  expect(measured.atRest).toBeCloseTo(400, 0); // sanity check: the fixture's own lead
  expect(measured.endTriggerTop).toBeCloseTo(1500, 0); // 400 + 200 + 900
  // A pinned element's rest position moves by exactly the distance it was held, so this is the
  // '+=500' itself. Resolved against the endTrigger it would have been 1100.
  expect(measured.afterRelease - measured.atRest).toBeCloseTo(500, 0);
});

// The unit tests see only the spacer height this writes, not how long the browser then holds. The
// top offset moves where the pin engages without lengthening that hold.
test('createStickyPin\'s dwell end holds for its distance under a top offset', async ({ page }) => {
  await page.goto('/fixtures/pinDwellEnd.html');

  const measured = await page.evaluate(() => {
    const win = window as unknown as {
      __documentTopAt: (selector: string, y: number) => number;
      __viewportTopAt: (selector: string, y: number) => number;
    };

    return {
      atRest: win.__documentTopAt('.offsetPin', 0),
      // Between the engagement point (1510 - 30) and the release (that plus 400).
      heldTop: win.__viewportTopAt('.offsetPin', 1700),
      afterRelease: win.__documentTopAt('.offsetPin', 2200),
    };
  });

  expect(measured.atRest).toBeCloseTo(1510, 0); // 400 + 200 + 900 + 10
  expect(measured.heldTop).toBeCloseTo(30, 0); // the top option really applied
  // 400 rather than 430: the offset moved where the pin engaged, not how long it held.
  expect(measured.afterRelease - measured.atRest).toBeCloseTo(400, 0);
});

// The reserved height doesn't cover trigger's own margin. That has to collapse through inner and
// stop at outer, or the pin would rest 20px below the position its start clause names.
test('a pinned trigger with vertical margins rests at exactly the top its start names', async ({
  page,
}) => {
  await page.goto('/fixtures/pinReservesSpace.html');

  const heldTop = await page.evaluate(() =>
    (window as unknown as { __pinTopAt: (y: number) => number }).__pinTopAt(600));

  expect(heldTop).toBeCloseTo(0, 0);
});

// The id of an element that ends the pin at the viewport's top, a dwell from where the pin engages,
// or an absolute scroll position.
type PinEnd = string | { dwell: number } | { at: number };

// Each pin holds through the scroll its end names and moves a pixel later.
const expectPinsToRelease = async (page: Page, cases: readonly [string, PinEnd][]) => {
  for (const [pinId, end] of cases) {
    let release: number;

    if (typeof end === 'string') release = (await findArrivalScroll(page, end))!;
    else if ('dwell' in end) release = (await findArrivalScroll(page, pinId))! + end.dwell;
    else release = end.at;

    const [atRelease, after] = await page.evaluate(({ id, y }) => [y, y + 1].map((scroll) => {
      window.scrollTo(0, scroll);

      return document.getElementById(id)!.getBoundingClientRect().top;
    }), { id: pinId, y: release });

    expect(atRelease, `#${pinId} at ${release}`).toBeCloseTo(0, 0);
    expect(after, `#${pinId} a pixel later`).toBeCloseTo(-1, 0);
  }
};

// A Scene layer's dwell delays whichever of a pin and its endTrigger sits inside the container, so
// with one on each side the pin still has to release when the endTrigger really arrives. A dwell
// end is scroll distance and an absolute one a scroll position, as in GSAP, even when a freeze
// falls before either.
test('createStickyPin releases on time with trigger and endTrigger across the container edge', async ({
  page,
}) => {
  await page.goto('/fixtures/pinAcrossContainer.html');

  await expectPinsToRelease(page, [
    ['outer', 'innerEnd'],
    ['inner', 'outerEnd'],
    ['dwell', { dwell: 1100 }],
    ['absolute', { at: 1500 }],
  ]);
});

// While stuck, a cover's wrapper carries the pins inside it down the page, which uses none of their
// range. An endTrigger inside it comes along.
test('createStickyPin releases on time with a cover between it and its end', async ({ page }) => {
  await page.goto('/fixtures/pinAcrossCover.html');

  await expectPinsToRelease(page, [
    ['past', 'after'],
    ['dwell', { dwell: 4000 }],
    ['absolute', { at: 4100 }],
    ['between', 'heldBySecond'],
    ['along', 'heldByBoth'],
    // Its end, 3000, comes while the covers carry it, so it leaves with them, once the container's
    // bottom edge is at the viewport's.
    ['during', { at: 3280 }],
    ['late', { dwell: 300 }],
  ]);
});

// A killed cover's wrapper comes off at once, but the refresh that resizes the pin's range waits
// for the scroll to stop.
test('createStickyPin holds until its end when the covers around it are killed mid-scroll', async ({ page }) => {
  type FixtureWindow = Window & {
    __ready: boolean;
    __scrollThrough: () => Promise<{
      furthest: number;
      atRelease: number;
      after: number;
      killed: boolean[];
      scrolling: boolean;
    }>;
  };

  for (const killed of ['covered', 'covered,covered2', 'covered&carried']) {
    await page.goto(`/fixtures/pinCoverKill.html?killed=${killed}`);
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__ready);

    const result = await page.evaluate(
      () => (window as unknown as FixtureWindow).__scrollThrough(),
    );

    expect(result, killed).toEqual({
      furthest: 0,
      atRelease: 0,
      after: -1,
      killed: [true, killed.includes('covered2')],
      scrolling: true,
    });
  }
});

// The earlier cover, still stuck, would paint over what the kill puts back beside it until the
// scroll stops.
for (const killed of ['cover', 'pin']) {
  test(`a ${killed} killed mid-scroll leaves nothing under an earlier cover`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/fixtures/killBesideCover.html?killed=${killed}`);

    type FixtureWindow = Window & {
      __ready: boolean;
      __scrollPastKill: () => Promise<{ shown?: string; scrolling: boolean }>;
    };

    await page.waitForFunction(() => (window as unknown as FixtureWindow).__ready);

    expect(await page.evaluate(() => (window as unknown as FixtureWindow).__scrollPastKill()))
      .toEqual({ shown: 'pin', scrolling: true });
  });
}

// Each pin holds through the scroll its end names and moves a pixel later, whatever its margins,
// negative and percentage ones too. So do floated and inline-level pins and an inline-level flex
// item, whose top margin and line strut sit inside the range. One whose end comes before it
// engages moves on at once, even with a top margin larger than itself.
test('createStickyPin releases at the scroll its end names, whatever trigger\'s margins', async ({
  page,
}) => {
  await page.goto('/fixtures/pinMarginRelease.html');

  type FixtureWindow = Window & {
    __topsAroundRelease: (id: string) => { atRelease: number; after: number };
  };

  for (const id of [
    'bottom',
    'both',
    'negative',
    'percent',
    'float',
    'float-negative',
    'inline',
    'float-all',
    'item-inline',
    'strut',
    'strut-self',
    'before',
    'float-before',
    'self',
  ]) {
    const tops = await page.evaluate(
      (pinId) => (window as unknown as FixtureWindow).__topsAroundRelease(pinId),
      id,
    );

    expect(tops.atRelease, `#${id} at release`).toBeCloseTo(0, 0);
    expect(tops.after, `#${id} a pixel later`).toBeCloseTo(-1, 0);
  }
});

// A relative offset on trigger, inline or from a page rule, moves the pin as it moves trigger
// unpinned (GSAP's spacer carries it): each pin engages where it sits unpinned, keeps its left
// edge there, and releases where its end names, a percentage one resolved as unwrapped. One whose
// end comes before it engages pins nothing, and a rule's offset on outer and an offset since
// removed are left out. A pin inside another carries its own offset only. An end absolute inside a
// relative trigger is read where trigger lays it out, as GSAP's pin keeps its position. One a page
// rule keeps from pinning stays where the rule's offset puts it, and is resolved there.
test('createStickyPin keeps trigger\'s relative offset', async ({ page }) => {
  await page.goto('/fixtures/pinRelativeOffset.html');

  type FixtureWindow = Window & {
    __tops: (id: string) => Record<
      'beforeEngage' | 'atEngage' | 'left' | 'atRelease' | 'after',
      number
    >;
    __rest: (id: string) => number[];
    __resolved: (id: string) => number;
  };

  for (const id of [
    'inline',
    'bottom',
    'rule',
    'rule-em',
    'float',
    'rule-float',
    'percent',
    'outer-rule-pin',
    'moved',
    'float-before',
    'rule-float-before',
    'abs-rel',
    'abs-item',
    'pct-bottom',
    'pct-rtl',
    'pct-auto',
    'pct-left',
    'pct-flex',
  ]) {
    const tops = await page.evaluate(
      (pinId) => (window as unknown as FixtureWindow).__tops(pinId),
      id,
    );

    expect(tops.beforeEngage, `#${id} a pixel before it engages`).toBeCloseTo(1, 0);
    expect(tops.atEngage, `#${id} where it engages`).toBeCloseTo(0, 0);
    expect(tops.left, `#${id}'s left edge off its own`).toBeCloseTo(0, 0);
    expect(tops.atRelease, `#${id} at release`).toBeCloseTo(0, 0);
    expect(tops.after, `#${id} a pixel later`).toBeCloseTo(-1, 0);
  }

  for (const id of ['nest', 'nest-child', 'imp']) {
    expect(await page.evaluate(
      (pinId) => (window as unknown as FixtureWindow).__rest(pinId),
      id,
    ), `#${id} at rest`).toEqual([0, 0]);
  }

  expect(await page.evaluate(() => (window as unknown as FixtureWindow).__resolved('imp')), '#imp resolved')
    .toBeCloseTo(0, 0);
});

test('a pin sticks uncut under a page rule on divs that would stop or clip it', async ({ page }) => {
  type LayoutWindow = Window & { __layout: () => unknown };

  const layout = async (rule: string) => {
    await page.goto(`/fixtures/wrapperRules.html?${new URLSearchParams({ mode: 'pin', rule })}`);

    return page.evaluate(() => (window as unknown as LayoutWindow).__layout());
  };

  const without = await layout('');

  for (const rule of [
    'overflow: hidden',
    'overflow: clip',
    'columns: 2',
    'clip-path: inset(0)',
    'mask: linear-gradient(#000, #000)',
  ]) {
    expect(await layout(`.page div { ${rule} }`), rule).toEqual(without);
  }
});

// The outermost Scene wrapper takes a grid's gutters (Bootstrap's `.row > *`) as the shared
// container in its place would, border-box included, so the content narrows by them as unwrapped.
test('a Scene keeps the gutters a grid gives the shared container', async ({ page }) => {
  type LayoutWindow = Window & { __layout: () => { width: number } };

  const layout = async (rule: string) => {
    const css = `* { box-sizing: border-box } ${rule}`;

    await page.goto(`/fixtures/wrapperRules.html?${new URLSearchParams({ mode: 'scene', rule: css })}`);

    return page.evaluate(() => (window as unknown as LayoutWindow).__layout());
  };

  const without = await layout('');

  expect(await layout('.page { display: flex; flex-wrap: wrap } .page > * { width: 100%; padding: 0 12px }'))
    .toEqual({ ...without, width: without.width - 24 });
});

type MarginLayout = Record<string, number | null>;
type MarginWindow = Window & {
  __layout: (name: string) => { natural: MarginLayout; once: MarginLayout; twice: MarginLayout };
  __range: (name: string) => Promise<{
    natural: MarginLayout;
    wrapped: MarginLayout;
    tops: { beforeStart: number; afterStart: number; beforeEnd: number; afterEnd: number };
    killed: MarginLayout;
  }>;
  __transitions: (register: boolean) => Record<string, number>;
  __crossInstance: (order: string) => { natural: number; once: number; twice: number };
  __itemPadding: (register: boolean) => { sibLeft: number; sibWidth: number; next: number };
  __nestedPercent: (register: boolean) => { sib: number; next: number };
  __nestedPercentRefresh: () => { sib: number; next: number; held: string };
  __nestedChange: (around: string) => {
    natural: { wide: number; narrow: number };
    wrapped: { wide: number; narrow: number; back: number };
  };
  __combo: (shape: string, withPin: boolean) => { start: number; end: number; next: number };
};

const expectLayout = (actual: MarginLayout, natural: MarginLayout, label: string) => {
  for (const [key, value] of Object.entries(natural)) {
    if (value === null) expect(actual[key], `${label} ${key}`).toBeNull();
    else expect(actual[key], `${label} ${key}`).toBeCloseTo(value, 1);
  }
};

const MARGIN_CASES = [
  'edges',
  'ownBottom',
  'floatBefore',
  'nested',
  'padded',
  'nestedOnly',
  'childBottom',
  'negative',
  'transformed',
  'floatInside',
  'sectionEnd',
  'borderBox',
  'childRule',
  'childRulePercent',
  'childRuleCalc',
  'childRuleImportant',
  'childRulePadding',
  'childRuleAlign',
  'childRuleMinHeight',
  'childRuleHeight',
  'childRuleHidden',
  'childRuleNested',
  'childRuleVertical',
  'childRuleList',
  'empty',
  'clears',
];

// A block pin's wrappers leave its margins collapsing as they do unwrapped, the margins its
// content's edges pass through included, and floats around it stay where they were: the page
// lays out as though the pin weren't registered, from the first refresh() on. A trigger with no box
// of its own has no rect to engage, so it's checked here only.
for (const name of [...MARGIN_CASES, 'pageEnd', 'contentsTrigger']) {
  test(`a block pin leaves the page laid out as unwrapped (${name})`, async ({ page }) => {
    await page.goto('/fixtures/pinMarginCollapse.html');

    const result = await page.evaluate(
      (caseName) => (window as never as MarginWindow).__layout(caseName),
      name,
    );

    expectLayout(result.once, result.natural, 'after one refresh()');
    expectLayout(result.twice, result.natural, 'after two');
  });
}

// A rule bordering the pin's wrapper on top moves trigger inside it by the border, as rules
// matching a wrapper do, but its bottom margins still escape: what follows stays in place.
test('a rule bordering a block pin\'s wrapper on top leaves what follows in place', async ({ page }) => {
  await page.goto('/fixtures/pinMarginCollapse.html');

  const result = await page.evaluate(
    () => (window as never as MarginWindow).__layout('childRuleBorderTop'),
  );

  for (const [label, layout] of [['after one refresh()', result.once], ['after two', result.twice]] as const) {
    expect(layout.next, `${label} next`).toBeCloseTo(result.natural.next!, 1);
    expect(layout.height, `${label} height`).toBeCloseTo(result.natural.height!, 1);
  }
});

// A tall pin's computed height comes rounded, which outer is held at: its bottom margin still
// escapes, and what follows sits where it would unwrapped, but for that rounding.
test('a tall block pin of a fractional height keeps its bottom margin', async ({ page }) => {
  await page.goto('/fixtures/pinMarginCollapse.html');

  const result = await page.evaluate(() => (window as never as MarginWindow).__layout('tall'));

  for (const [label, layout] of [['after one refresh()', result.once], ['after two', result.twice]] as const) {
    expect(layout.next, `${label} next`).toBeCloseTo(result.natural.next!, 0);
  }
});

// The same pins through ScrollTrigger: they engage at their top and release at their end as
// before, and killing them moves nothing, since the wrappers held no margin of their own. A
// transform keeps a pin at its scaled offset while stuck, so only its kill is checked.
for (const name of MARGIN_CASES) {
  test(`a block pin engages, releases and is killed in place (${name})`, async ({ page }) => {
    await page.goto('/fixtures/pinMarginCollapse.html');

    const result = await page.evaluate(
      (caseName) => (window as never as MarginWindow).__range(caseName),
      name,
    );

    expectLayout(result.wrapped, result.natural, 'registered');
    expectLayout(result.killed, result.natural, 'killed');

    if (name === 'transformed') return;

    // A pin at the page's top has no scroll before its start.
    if (result.wrapped.pin! >= 5) expect(result.tops.beforeStart).toBeCloseTo(5, 1);

    expect(result.tops.afterStart).toBeCloseTo(0, 1);
    expect(result.tops.beforeEnd).toBeCloseTo(0, 1);
    expect(result.tops.afterEnd).toBeCloseTo(-50, 1);
  });
}

// A pin taken out of the flow or made a flex item holds no margin a block-flow refresh() gave
// its wrapper, and gets it back when it's a block again.
test('a pin\'s margins follow it through display: none, a flex parent and back', async ({ page }) => {
  await page.goto('/fixtures/pinMarginCollapse.html');

  const natural = await page.evaluate(() => (window as never as MarginWindow).__transitions(false));

  await page.goto('/fixtures/pinMarginCollapse.html');

  const wrapped = await page.evaluate(() => (window as never as MarginWindow).__transitions(true));

  for (const [state, next] of Object.entries(natural)) {
    expect(wrapped[state], state).toBeCloseTo(next, 1);
  }
});

// A nested pin's margin changed between refreshes reaches the pin around it on the first refresh(),
// whether that pin is an item, holds the margin in with its padding or lets it through.
for (const around of ['item', 'padded', 'block']) {
  test(`a pin around another follows its changed margin on one refresh() (${around})`, async ({ page }) => {
    await page.goto('/fixtures/pinMarginCollapse.html');

    const { natural, wrapped } = await page.evaluate(
      (a) => (window as never as MarginWindow).__nestedChange(a),
      around,
    );

    expect(wrapped.wide, 'registered').toBeCloseTo(natural.wide, 1);
    expect(wrapped.narrow, 'narrowed').toBeCloseTo(natural.narrow, 1);
    expect(wrapped.back, 'widened again').toBeCloseTo(natural.wide, 1);
  });
}

// A nested pin is read at the width its enclosing item pin's trigger has now, not the one the last
// refresh() held on that pin's wrapper, so its text and percentage margin follow a resize on one
// refresh(), and its auto height isn't mistaken for one following inner and held.
test('a pin inside an item pin follows a resize on one refresh()', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 600 });
  await page.goto('/fixtures/pinMarginCollapse.html');

  const natural = await page.evaluate(
    () => (window as never as MarginWindow).__nestedPercent(false),
  );

  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto('/fixtures/pinMarginCollapse.html');
  await page.evaluate(() => (window as never as MarginWindow).__nestedPercent(true));
  await page.setViewportSize({ width: 700, height: 600 });

  const once = await page.evaluate(
    () => (window as never as MarginWindow).__nestedPercentRefresh(),
  );

  expect(once.sib, 'sibling after the nested pin').toBeCloseTo(natural.sib, 1);
  expect(once.next, 'after the row').toBeCloseTo(natural.next, 1);
  expect(once.held, 'height held on the nested trigger').toBe('');
});

// An item pin's wrapper keeps its content box, so a rule padding it in trigger's place doesn't eat
// into the box it holds for trigger: the sibling and what follows stay where they were.
test('a flex item pin whose wrapper a rule pads leaves its row in place', async ({ page }) => {
  await page.goto('/fixtures/pinMarginCollapse.html');

  const natural = await page.evaluate(() => (window as never as MarginWindow).__itemPadding(false));

  await page.goto('/fixtures/pinMarginCollapse.html');

  const wrapped = await page.evaluate(() => (window as never as MarginWindow).__itemPadding(true));

  for (const [key, value] of Object.entries(natural)) {
    expect(wrapped[key as keyof typeof wrapped], key).toBeCloseTo(value, 1);
  }
});

// One instance's pin inside another's: whichever instance refreshes first, the enclosing pin is
// read with the inner one's margins already in place.
for (const order of ['a,b', 'b,a']) {
  test(`a pin inside another instance's pin keeps the page in place (${order})`, async ({ page }) => {
    await page.goto('/fixtures/pinMarginCollapse.html');

    const result = await page.evaluate(
      (o) => (window as never as MarginWindow).__crossInstance(o),
      order,
    );

    expect(result.once).toBeCloseTo(result.natural, 1);
    expect(result.twice).toBeCloseTo(result.natural, 1);
  });
}

// A Scene or cover layer before, around or after a pin gets the GSAP window it would get with
// the pin unregistered.
for (const shape of ['pinBeforeScene', 'pinInScene', 'pinEndsScene', 'pinBeforeCover', 'pinEndsRoot']) {
  test(`a pin leaves the window of a layer beside it alone (${shape})`, async ({ page }) => {
    await page.goto('/fixtures/pinMarginCollapse.html');

    const without = await page.evaluate(
      (s) => (window as never as MarginWindow).__combo(s, false),
      shape,
    );

    await page.goto('/fixtures/pinMarginCollapse.html');

    const withPin = await page.evaluate(
      (s) => (window as never as MarginWindow).__combo(s, true),
      shape,
    );

    expect(withPin.start, 'start').toBeCloseTo(without.start, 1);
    expect(withPin.end, 'end').toBeCloseTo(without.end, 1);
    expect(withPin.next, 'next').toBeCloseTo(without.next, 1);
  });
}

// A pin's wrappers stay out of the page's stacking and positioning: trigger's own z-index still
// ranks it against its siblings, and a position:fixed element inside it still follows the
// viewport.
test('createStickyPin leaves trigger\'s z-index and fixed descendants working', async ({ page }) => {
  await page.goto('/fixtures/pinWrapperEffects.html?case=stacking');
  await page.waitForFunction(() => (window as unknown as { __ready: boolean }).__ready);

  const onTop = await page.evaluate(() => {
    window.scrollTo(0, 500);

    return document.elementFromPoint(10, 50)!.id;
  });

  expect(onTop).toBe('pin');

  await page.goto('/fixtures/pinWrapperEffects.html?case=fixed');
  await page.waitForFunction(() => (window as unknown as { __ready: boolean }).__ready);

  const fixedTops = await page.evaluate(() => [0, 300, 1200].map((y) => {
    window.scrollTo(0, y);

    return document.getElementById('fixed')!.getBoundingClientRect().top;
  }));

  expect(fixedTops).toEqual([0, 0, 0]);
});

// The range runs past trigger over the content after it, and a positioned or transformed ancestor,
// or a flex or grid item's own painting, puts it above that content. It takes no clicks there,
// while trigger's own pointer-events still apply.
for (const ancestor of ['relative', 'transform', 'flex', 'grid']) {
  test(`createStickyPin's range leaves the content it runs over clickable (${ancestor})`, async ({ page }) => {
    await page.goto(`/fixtures/pinWrapperEffects.html?case=clicks&ancestor=${ancestor}`);
    await page.waitForFunction(() => (window as unknown as { __ready: boolean }).__ready);

    const hits = await page.evaluate(() => {
      const hitAt = (id: string) => {
        const box = document.getElementById(id)!.getBoundingClientRect();

        return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.id;
      };

      window.scrollTo(0, 200);

      // #next's padding, under the range and clear of the pin at 0-100.
      const before = {
        link: hitAt('link'),
        background: document.elementFromPoint(10, 200)?.id,
        pinLink: hitAt('pinLink'),
      };
      const pin = document.getElementById('pin')!;

      pin.classList.add('off');

      const pinLinkOff = hitAt('pinLink');

      // inert on an ancestor reaches trigger, as the README says, where its pointer-events don't.
      pin.classList.remove('off');
      pin.closest('section')!.inert = true;

      return { ...before, pinLinkOff, pinLinkInert: hitAt('pinLink') };
    });

    // With the pin's own pointer-events: none or an inert section, a click on it falls through to
    // #next.
    expect(hits).toEqual({
      link: 'link',
      background: 'next',
      pinLink: 'pinLink',
      pinLinkOff: 'next',
      pinLinkInert: 'next',
    });
  });
}

// A pin held past the page's last scroll position keeps its range inside the page, so the page is
// as tall with the pin as without it: at the top, mid-freeze, where a stuck wrapper carries the pin
// down, and at the bottom.
test('a pin held past the end of the page doesn\'t make the page taller', async ({ page }) => {
  // 600 + 100 + 1000, and 400 + 100 + 1000 + the scene's 500px dwell padding.
  for (const [scenario, expected] of [['endOutside', 1700], ['endInside', 2000]] as const) {
    await page.goto(`/fixtures/pinWrapperEffects.html?case=${scenario}`);
    await page.waitForFunction(() => (window as unknown as { __ready: boolean }).__ready);

    const heights = await page.evaluate(() => {
      const height = () => document.documentElement.scrollHeight;
      const atTop = height();

      window.scrollTo(0, 250);

      const midFreeze = height();

      window.scrollTo(0, height());

      const atBottom = height();

      return {
        atTop,
        midFreeze,
        atBottom,
        pinTop: document.getElementById('pin')!.getBoundingClientRect().top,
      };
    });

    expect(heights, scenario).toEqual({
      atTop: expected,
      midFreeze: expected,
      atBottom: expected,
      pinTop: 0,
    });
  }
});

// A pin whose trigger has no box keeps its range inside the page too: the range sits where the
// wrapper does, not at the trigger's documentTop of 0.
for (const pinDisplay of ['none', 'contents']) {
  test(`a display: ${pinDisplay} pin held past the end of the page doesn't make the page taller`, async ({
    page,
  }) => {
    // 600 + 1000, and 400 + 1000 + the scene's 500px dwell padding.
    for (const [scenario, expected] of [['endOutside', 1600], ['endInside', 1900]] as const) {
      await page.goto(`/fixtures/pinWrapperEffects.html?case=${scenario}&pinDisplay=${pinDisplay}`);
      await page.waitForFunction(() => (window as unknown as { __ready: boolean }).__ready);

      expect(await page.evaluate(() => document.documentElement.scrollHeight), scenario)
        .toBe(expected);
    }
  });
}

// The page's end is measured with every pin range cleared, so another instance's range left over
// from a longer page isn't counted as page: 100 + 100 + 300 + 1000 once it shrinks.
test('pins in two instances held past the end let the page shrink', async ({ page }) => {
  await page.goto('/fixtures/pinWrapperEffects.html?case=twoInstances');
  await page.waitForFunction(() => (window as unknown as { __ready: boolean }).__ready);

  const height = await page.evaluate(() =>
    (window as unknown as { __shrink: () => number }).__shrink());

  expect(height).toBe(1500);
});

// pinItemBox.html's hooks. Boxes are [left, document top, width, height] by element id.
type PinItemBoxes = Record<string, number[]>;
interface PinItemBoxWindow {
  __ready: boolean;
  __natural: PinItemBoxes;
  __pageWidth: number;
  __boxes: () => PinItemBoxes;
  __ranges: () => Record<string, number[]>;
  __refresh: () => void;
}

const loadPinItemBox = async (page: Page, query: string) => {
  await page.goto(`/fixtures/pinItemBox.html?${query}`);
  await page.waitForFunction(() => (window as never as PinItemBoxWindow).__ready);

  // Read after a second refresh(), which finds inner as the first one left it.
  return page.evaluate(() => {
    const win = window as never as PinItemBoxWindow;

    win.__refresh();

    const boxes = win.__boxes();

    window.scrollTo(0, 400);

    return {
      natural: win.__natural,
      boxes,
      pageWidth: [win.__pageWidth, document.documentElement.scrollWidth],
      pinTopAt400: document.getElementById('pin')!.getBoundingClientRect().top,
      ranges: win.__ranges(),
    };
  });
};

// Sub-pixel layout can round a width a hair differently once outer holds it in px.
const expectBoxes = (actual: PinItemBoxes, expected: PinItemBoxes, label: string) => {
  expect(Object.keys(actual), label).toEqual(Object.keys(expected));
  Object.entries(expected).forEach(([id, box]) => {
    box.forEach((value, i) => expect(actual[id][i], `${label} #${id}[${i}]`).toBeCloseTo(value, 0));
  });
};

// Every box but the pins' own.
const withoutPins = (boxes: PinItemBoxes) =>
  Object.fromEntries(Object.entries(boxes).filter(([id]) => id !== 'pin' && id !== 'pinB'));

// A pin's wrappers take trigger's place among its siblings. Without outer holding trigger's box
// there, a flex item shrinks to its text and the sibling takes the rest, a stretched item reserves
// only its content, and a float stops floating; without trigger holding its own, its percentages,
// a stretched height or a flexed width resolve again inside outer.
for (const [layout, description, query] of [
  ['basis', 'flex item with a fixed basis', ''],
  ['percent', 'flex item with a percentage width', ''],
  ['grow', 'growing flex item', ''],
  ['start', 'flex item not stretched', ''],
  ['margin', 'flex item with margins', ''],
  ['autoMargin', 'flex item pushed by an auto margin', ''],
  ['widthGrow', 'flex item grown past the width it declares', ''],
  ['widthShrink', 'flex item shrunk below the width it declares', ''],
  ['heightPercent', 'flex item with a percentage height', ''],
  ['column', 'item growing down a flex column', ''],
  ['grid', 'grid item', ''],
  ['gridArea', 'grid item placed by area', ''],
  ['gridLines', 'grid item on explicit grid lines', ''],
  ['gridPercent', 'grid item with a percentage width', ''],
  ['ruleGrid', 'grid item placed by a rule on the row\'s children', ''],
  ['ruleFlex', 'flex item sized by a rule on the row\'s children', ''],
  ['childMargin', 'flex item whose child has margins', 'content=childMargin'],
  ['percent', 'flex item inside a display: contents element', 'contents=1'],
  ['percentAuto', 'flex item with a percentage width wrapping text', 'content=text'],
  ['widthGrowAuto', 'flex item grown past its width wrapping text', 'content=text'],
  ['percentRight', 'flex item with a percentage width after its sibling', ''],
  ['float', 'float', ''],
  ['floatPercent', 'float with a percentage width', ''],
  ['floatClear', 'float clearing the one before it', ''],
  ['blockClear', 'block clearing a float', ''],
  ['inlineBlock', 'inline-block', ''],
  ['hidden', 'flex item hidden with display: none', ''],
  ['block', 'block with margins', ''],
]) {
  test(`a pinned ${description} keeps its own box and its siblings in place`, async ({ page }) => {
    const result = await loadPinItemBox(page, `layout=${layout}&${query}`);

    // #child's top margin collapses through trigger inside outer, where the item held it, moving
    // trigger's own box down off its content (README "createStickyPin").
    if (layout === 'childMargin') {
      expectBoxes(withoutPins(result.boxes), withoutPins(result.natural), layout);
    } else {
      expectBoxes(result.boxes, result.natural, layout);
    }

    // A float's outer held too wide moves no sibling's box, only the page's width, so that's
    // checked too.
    expect(result.pageWidth[1], `${layout} page width`).toBe(result.pageWidth[0]);
  });
}

// What README "createStickyPin" recommends for keeping an item's own box: the item stays the
// page's own element, and a plain div inside it is the pin, so nothing has to stand in for it.
for (const layout of ['basis', 'percent', 'autoMargin', 'widthGrow', 'heightPercent', 'gridLines', 'floatPercent']) {
  test(`a div pinned inside a ${layout} item keeps every box`, async ({ page }) => {
    const result = await loadPinItemBox(page, `layout=${layout}&wrap=1`);

    expectBoxes(result.boxes, result.natural, layout);
    expect(result.pinTopAt400).toBeCloseTo(0, 0);
  });
}

for (const pins of ['pin,pinB', 'pinB,pin']) {
  test(`two pins in one flex row keep their siblings in place, created as ${pins}`, async ({ page }) => {
    const result = await loadPinItemBox(page, `layout=two&pins=${pins}`);

    expectBoxes(result.boxes, result.natural, pins);
  });
}

test('a pinned flex item leaves a Scene layer below as it was, created either side of it', async ({
  page,
}) => {
  const scenes = [];

  for (const scene of ['before', 'after']) {
    const result = await loadPinItemBox(page, `layout=basis&scene=${scene}`);

    expectBoxes(withoutPins(result.boxes), withoutPins(result.natural), scene);
    expect(result.boxes.pin[2]).toBeCloseTo(200, 0);
    expect(result.pinTopAt400).toBeCloseTo(0, 0);
    scenes.push(result.ranges.scene);
  }

  expect(scenes[1]).toEqual(scenes[0]);
  expect(scenes[0]).toEqual([1400, 1700]);
});

// A trigger in a hidden part of the page has no box to hold, so outer goes by the flex properties
// it copied until a refresh() can measure one.
test('a flex item pinned while hidden keeps its width once shown, and its siblings on refresh()', async ({
  page,
}) => {
  await page.goto('/fixtures/pinItemBox.html?layout=basis&hide=1');
  await page.waitForFunction(() => (window as never as PinItemBoxWindow).__ready);

  // Shown and read in one task, so no refresh() comes in between.
  const { shown, refreshed, natural } = await page.evaluate(() => {
    const win = window as never as PinItemBoxWindow;

    document.getElementById('wrap')!.style.display = '';

    const width = win.__boxes().pin[2];

    win.__refresh();

    return { shown: width, refreshed: win.__boxes(), natural: win.__natural };
  });

  expect(shown).toBeCloseTo(200, 0);
  expectBoxes(withoutPins(refreshed), withoutPins(natural), 'hide');
});

// outer holds the item's box in px, as GSAP's pin-spacer does, so the box is the one the container
// gave trigger at the last refresh().
test('a pinned flex item takes the box a resized container gives it on refresh()', async ({ page }) => {
  for (const layout of ['basis', 'percent', 'grow']) {
    const { natural } = await loadPinItemBox(page, `layout=${layout}&width=900`);
    const { boxes } = await loadPinItemBox(page, `layout=${layout}&narrow=1`);

    expectBoxes(withoutPins(boxes), withoutPins(natural), layout);
  }
});

// The box is read with the wrappers out of the layout, not with trigger moved out of them.
test('refresh() of a pinned flex item keeps an iframe and focus inside it', async ({ page }) => {
  await loadPinItemBox(page, 'layout=basis&content=iframe');

  const result = await page.evaluate(async () => {
    const input = document.getElementById('input') as HTMLInputElement;
    const frame = document.querySelector('iframe')!;
    const frameWindow = () => frame.contentWindow as (Window & { __mark?: boolean }) | null;
    const wrapped = document.getElementById('pin')!.parentElement!.id !== 'row';
    // A move replaces the frame's window at once, which drops the mark.
    const kept = () => frameWindow()?.__mark === true;
    let blurs = 0;

    frameWindow()!.__mark = true;
    input.focus();
    input.value = 'abc';
    input.setSelectionRange(1, 2);
    input.addEventListener('blur', () => blurs++);
    (window as never as PinItemBoxWindow).__refresh();

    const keptInRefresh = kept();

    // Past whatever refresh() leaves for a microtask.
    await new Promise((resolve) => requestAnimationFrame(resolve));

    return {
      wrapped,
      frameKept: [keptInRefresh, kept()],
      blurs,
      focused: document.activeElement === input,
      selection: [input.selectionStart, input.selectionEnd],
    };
  });

  expect(result).toEqual({
    wrapped: true,
    frameKept: [true, true],
    blurs: 0,
    focused: true,
    selection: [1, 2],
  });
});

interface PinPercentHeightWindow {
  __ready: boolean;
  __natural: Record<string, number[]>;
  __inline: string;
  __boxes: () => Record<string, number[]>;
  __refresh: () => void;
  __stickyRefresh: () => void;
  __kill: () => Promise<void>;
}

const loadPinPercentHeight = async (page: Page, query: Record<string, string>) => {
  await page.goto(`/fixtures/pinPercentHeight.html?${new URLSearchParams(query)}`);
  await page.waitForFunction(() => (window as never as PinPercentHeightWindow).__ready);
};

// Inside the wrappers, a percentage height or min-height would resolve against inner (the pin
// range) instead of trigger's container, so refresh() holds it in px as read in place, as GSAP's
// pin does. Under an auto-height parent it resolves to nothing, as unpinned.
for (const [description, query] of [
  ['height: 50% in a 400px box', { pin: 'height: 50%' }],
  // Its bottom margin still escapes it: outer is measured with the height held.
  ['height: 50% and a bottom margin in a 400px box', { pin: 'height: 50%; margin-bottom: 30px' }],
  ['height: 100% in a 400px box', { pin: 'height: 100%' }],
  ['min-height: 100% in a 400px box', { pin: 'min-height: 100%' }],
  ['height: 100% under an auto-height parent', { pin: 'height: 100%', box: '' }],
  ['min-height: 100% under an auto-height parent', { pin: 'min-height: 100%', box: '' }],
  ['min-height: 100% as a flex item', { pin: 'min-height: 100%', item: '1' }],
  // The held height is !important too, or the stylesheet's would win over it.
  ['stylesheet min-height: 100% !important', { sheet: 'min-height: 100% !important' }],
  ['max-height: 50% clamping it in a 1000px box', { box: 'height: 1000px', pin: 'height: 450px; max-height: 50%' }],
  ['stylesheet width: 25% !important as a flex item', { item: '1', flex: '0 1 auto', sheet: 'width: 25% !important' }],
  // Read with the enclosing pin in its own place, where its own percentage resolves.
  ['nested pin, both height: 50%', { pin: 'height: 50%', nested: 'height: 50%' }],
  // Fitted first, so the enclosing pin is read around an outer already at its item's width.
  ['nested flex item with width: 25%', { box: '', nested: 'width: 25%', row: '1' }],
] as const) {
  test(`a pin with ${description} keeps its box, and the page below it`, async ({ page }) => {
    await loadPinPercentHeight(page, query);

    // Read after a second refresh(), which finds inner as the first one left it.
    const result = await page.evaluate(async () => {
      const win = window as never as PinPercentHeightWindow;

      win.__refresh();

      const boxes = win.__boxes();

      window.scrollTo(0, 200);
      await new Promise((resolve) => requestAnimationFrame(resolve));

      return {
        natural: win.__natural,
        boxes,
        topAt200: document.getElementById('pin')!.getBoundingClientRect().top,
      };
    });

    expectBoxes(result.boxes, result.natural, description);
    expect(result.topAt200).toBeCloseTo(0, 0);
  });
}

// A pin released before it would engage pins nothing, but inner still holds trigger's own height,
// so a percentage on trigger doesn't resolve against a range of 0 and collapse it.
for (const [description, query] of [
  ['max-height: 100% under an auto-height parent', { pin: 'max-height: 100%', box: '' }],
  ['height: 100% in a 400px box', { pin: 'height: 100%' }],
] as const) {
  test(`a pin with ${description} and an end before its start keeps its box`, async ({ page }) => {
    await loadPinPercentHeight(page, { ...query, end: 'top bottom' });

    const result = await page.evaluate(() => {
      const win = window as never as PinPercentHeightWindow;

      win.__refresh();

      return { natural: win.__natural, boxes: win.__boxes() };
    });

    expectBoxes(result.boxes, result.natural, description);
  });
}

// A nested pin's margins collapse through the enclosing pin's edges as they do unwrapped, the
// enclosing pin read with them already on the nested one's outer, so both pins and what follows
// stay where they were.
test('a pin inside another lets its margins collapse through it, and the page below in place', async ({
  page,
}) => {
  await loadPinPercentHeight(page, { box: '', nested: 'height: 50px; margin: 30px 0' });

  const result = await page.evaluate(() => {
    const win = window as never as PinPercentHeightWindow;

    win.__refresh();

    return { natural: win.__natural, boxes: win.__boxes() };
  });

  expectBoxes(result.boxes, result.natural, 'nested margins');
});

// A block pin's height is held only where it resolves against inner's, so one sized by its content,
// in px or in vh keeps following its content and the viewport between refreshes (GSAP skips its
// refresh on a mobile toolbar resize).
// A percentage max-height under an auto-height parent clamps nothing, inside the wrappers or out.
for (const pin of ['', 'height: 50vh', 'height: 30px', 'max-height: 100%']) {
  test(`a block pin with ${pin || 'an auto height'} is left to its own height rules`, async ({ page }) => {
    await loadPinPercentHeight(page, { pin, box: '' });

    const result = await page.evaluate(() => {
      const element = document.getElementById('pin')!;
      const inline = element.style.cssText;
      const before = element.getBoundingClientRect().height;

      (element.firstElementChild as HTMLElement).style.height = '100px';

      return { inline, before, grown: element.getBoundingClientRect().height };
    });

    // Only the author's own inline values and the pin's sticky position.
    expect(result.inline).not.toContain('!important');

    if (!pin || pin.startsWith('max-height')) expect([result.before, result.grown]).toEqual([20, 100]);
  });
}

// outer keeps its height while inner is probed: otherwise WebKit moved the scroll of a page
// scrolled past the pin, and a smooth scroll stopped in WebKit and Firefox.
for (const pin of ['', 'height: 50%']) {
  test(`refresh() past a block pin with ${pin || 'an auto height'} leaves the scroll alone`, async ({ page }) => {
    // An auto-height box, so outer's height reaches the page.
    await loadPinPercentHeight(page, { pin, box: '' });

    const result = await page.evaluate(async () => {
      const win = window as never as PinPercentHeightWindow;
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

      window.scrollTo(0, 2000);
      win.__stickyRefresh();

      const atRest = window.scrollY;

      window.scrollTo({ top: 500, behavior: 'smooth' });

      // Refresh mid-scroll, once the smooth scroll has moved.
      for (let i = 0; i < 600 && window.scrollY === atRest; i += 1) await frame();

      win.__stickyRefresh();

      // Until the scroll has stood still for a while.
      let still = 0;

      while (still < 10) {
        const last = window.scrollY;

        await frame();
        still = window.scrollY === last ? still + 1 : 0;
      }

      return { atRest, smooth: window.scrollY };
    });

    expect(result).toEqual({ atRest: 2000, smooth: 500 });
  });
}

// Only the height is held on a pin in block flow, so a container that changes width without a
// resize (a sidebar opening, say) still moves trigger's width and auto margins at once.
for (const [description, pin, widths] of [
  ['its full width', '', [[0, 1200], [0, 900]]],
  ['a percentage width', 'width: 50%; height: 50%', [[0, 600], [0, 450]]],
  ['a max-width centered by auto margins', 'max-width: 800px; margin: 0 auto', [[200, 800], [50, 800]]],
] as const) {
  test(`a block pin with ${description} follows its container's width before a refresh()`, async ({ page }) => {
    await loadPinPercentHeight(page, { pin, frame: 'width: 1200px' });

    const result = await page.evaluate(() => {
      const box = () => {
        const { left, width } = document.getElementById('pin')!.getBoundingClientRect();

        return [left, width];
      };

      const before = box();

      document.getElementById('frame')!.style.width = '900px';

      return [before, box()];
    });

    result.forEach((box, i) => box.forEach((value, j) => {
      expect(value, `${description} [${i}][${j}]`).toBeCloseTo(widths[i][j], 0);
    }));
  });
}

test('killing a pin with a percentage height puts its own inline box back', async ({ page }) => {
  const pin = 'height: 50%; max-height: 90%; min-height: 10px !important; width: 50%';

  await loadPinPercentHeight(page, { pin });

  const result = await page.evaluate(async () => {
    const win = window as never as PinPercentHeightWindow;
    const element = document.getElementById('pin')!;
    const held = [element.style.height, element.style.maxHeight, element.style.minHeight];

    await win.__kill();

    return { inline: win.__inline, held, restored: element.style.cssText };
  });

  expect(result.held).toEqual(['200px', '200px', '200px']);
  expect(result.restored).toBe(result.inline);
});

// The unit tests run on jsdom's CSSOM: this checks that browsers declare a var() shorthand's
// longhands the same way.
test('a flex item pin keeps its inline padding, margin and flex written through var()', async ({ page }) => {
  await loadPinPercentHeight(page, {
    item: '1',
    flex: 'var(--f)',
    pin: '--f: 0 1 auto; --p: 20px; width: 300px; padding: var(--p); margin: var(--p) 0',
    children: 'flex: 1',
  });

  const result = await page.evaluate(async () => {
    const win = window as never as PinPercentHeightWindow;
    const element = document.getElementById('pin')!;

    win.__refresh();

    const { width, paddingTop, marginTop } = getComputedStyle(element);

    await win.__kill();

    const restored = ['padding', 'margin', 'flex'].map((property) => element.style.getPropertyValue(property));

    return { held: [width, paddingTop, marginTop], restored };
  });

  expect(result.held).toEqual(['300px', '20px', '20px']);
  expect(result.restored).toEqual(['var(--p)', 'var(--p) 0', 'var(--f)']);
});

// The element side of createStickyPin's start clause resolves against trigger's own height:
// 'bottom bottom' has to become a sticky top of viewportHeight - 60, a number the clause never
// states. jsdom reports every height as 0, so that term only shows up in a real browser.
test('createStickyPin\'s start clause pins trigger by its own bottom edge, and releases at endTrigger', async ({
  page,
}) => {
  await page.goto('/fixtures/pinStartClause.html');

  const layout = await page.evaluate(() => {
    const win = window as unknown as {
      __pinInnerHeight: () => number;
      __pinNaturalTop: () => number;
      __endTriggerTop: () => number;
    };

    return {
      innerHeight: win.__pinInnerHeight(),
      naturalTop: win.__pinNaturalTop(),
      releaseTop: win.__endTriggerTop(),
      viewportHeight: window.innerHeight,
      pinHeight: document.querySelector('.pin')!.getBoundingClientRect().height,
    };
  });

  // height = releaseTop - triggerTop + top + triggerHeight, with top = viewportHeight - 60.
  expect(layout.pinHeight).toBeCloseTo(60, 0);
  expect(layout.innerHeight).toBeCloseTo(
    layout.releaseTop - layout.naturalTop + layout.viewportHeight,
    0,
  );

  const heldBottom = await page.evaluate((y) => {
    window.scrollTo(0, y);

    return document.querySelector('.pin')!.getBoundingClientRect().bottom;
  }, layout.releaseTop - 300);

  // Pinned by its bottom edge: it rests against the viewport's bottom, not its top.
  expect(heldBottom).toBeCloseTo(layout.viewportHeight, 0);

  const releasedBottom = await page.evaluate((y) => {
    window.scrollTo(0, y);

    return document.querySelector('.pin')!.getBoundingClientRect().bottom;
  }, layout.releaseTop + 200);

  // Past the release point it scrolls away with the page, 1:1 with the extra 200px.
  expect(releasedBottom).toBeCloseTo(layout.viewportHeight - 200, 0);
});

// A trigger whose border box lands between two whole pixels keeps its fraction, where offsetHeight
// would leave the pin resting a quarter of a pixel short of the viewport's bottom edge. jsdom has
// no layout, so it can't tell a rounded height from a fractional one.
test('a pin whose height falls between whole pixels rests exactly where its start clause names', async ({
  page,
}) => {
  await page.goto('/fixtures/pinFractionalHeight.html');

  const pin = page.locator('.pin');
  const box = await pin.evaluate((el: HTMLElement) => ({
    height: el.getBoundingClientRect().height,
    rounded: el.offsetHeight,
    top: parseFloat(el.style.top),
    viewportHeight: window.innerHeight,
  }));

  // The fixture's own arithmetic, confirmed here so a CSS edit can't quietly make the rest of
  // this test pass for the wrong reason.
  expect(box.height).toBeCloseTo(70.75, 2);
  expect(box.rounded).toBe(71);
  expect(box.top).toBeCloseTo(box.viewportHeight - box.height, 2);

  const heldBottom = await page.evaluate(() => {
    const releaseTop = (window as unknown as { __endTriggerTop: () => number }).__endTriggerTop();

    window.scrollTo(0, releaseTop - 300);

    return document.querySelector('.pin')!.getBoundingClientRect().bottom;
  });

  expect(heldBottom).toBeCloseTo(box.viewportHeight, 1);
});

// Once a scrollbar takes space instead of overlaying, WebKit reports a height with the horizontal
// bar already taken out of it, 15px short of what the pin occupies. offsetHeight takes precedence
// there, so the pin rests on the viewport's bottom edge in every engine, whichever way its
// scrollbars behave. Falling back that way loses the fraction, hence the whole-pixel tolerance
// where the test above holds two decimals.
test('a scrollbar that takes space doesn\'t shrink the height a pin\'s start clause resolves against', async ({
  page,
}) => {
  await page.goto('/fixtures/pinScrollbarHeight.html');

  const box = await page.locator('.pin').evaluate((el: HTMLElement) => ({
    height: el.getBoundingClientRect().height,
    top: parseFloat(el.style.top),
    viewportHeight: window.innerHeight,
  }));

  expect(box.top).toBeCloseTo(box.viewportHeight - box.height, 0);

  const heldBottom = await page.evaluate(() => {
    const releaseTop = (window as unknown as { __endTriggerTop: () => number }).__endTriggerTop();

    window.scrollTo(0, releaseTop - 300);

    return document.querySelector('.pin')!.getBoundingClientRect().bottom;
  });

  expect(heldBottom).toBeCloseTo(box.viewportHeight, 0);
});

// The return shape of batchKill.html's run(), exposed as window.__runBatchKillAll/
// __runBatchKillPartial. survivorAfter is null for the all-killed case (s3 is killed too, so
// there's no survivor to snapshot); the partial-kill tests below rely on it being present.
interface BatchKillResult {
  rootMoveCount: number;
  killedCount: number;
  survivorBefore: { module: number[]; gsap: number[] };
  survivorAfter: { module: number[]; gsap: number[] } | null;
}

// Reproduces a scenario where N triggers get killed synchronously within the same task
// (e.g. gsap.matchMedia() teardown).
// Moving the subtree containing rootElement causes iframes to reload and focus to be lost,
// so this is coalesced into a single microtask.
// This confirms that root movement remains a single operation with a real browser and real GSAP.
test('killing every trigger within the same task still moves rootElement only once', async ({ page }) => {
  await page.goto('/fixtures/batchKill.html');

  const result = await page.evaluate(() =>
    (window as unknown as { __runBatchKillAll: () => Promise<BatchKillResult> })
      .__runBatchKillAll());

  expect(result.killedCount).toBe(3);
  expect(result.rootMoveCount).toBe(1);
});

// Killing s1 and s2 shrinks the survivor s3's freeze window (since precedingGaps decreases), and
// a kill that only removes layers leaves their levels in place, so root doesn't move.
// Only once both the internal freezeStart/freezeEnd and GSAP's own cached start/end agree
// does the scroll position stay in sync with animation progress after a kill.
// This confirms the wiring that calls GSAP's static refresh via self.constructor
// (see index.ts's scheduleCatchUp) also works with real GSAP.
test('the surviving layer\'s freeze window, shifted by a kill, is tracked by GSAP\'s own cache too', async ({ page }) => {
  await page.goto('/fixtures/batchKill.html');

  const result = await page.evaluate(() =>
    (window as unknown as { __runBatchKillPartial: () => Promise<BatchKillResult> })
      .__runBatchKillPartial());

  expect(result.killedCount).toBe(2);
  expect(result.rootMoveCount).toBe(0);
  // the surviving layer's freeze window itself should have changed after the kill (otherwise
  // this test is meaningless)
  expect(result.survivorAfter!.module).not.toEqual(result.survivorBefore.module);
  // GSAP's side matches the module's internal value too (not stuck on a stale cache)
  expect(result.survivorAfter!.gsap).toEqual(result.survivorAfter!.module);
});

test('scene1 gets pinned by native sticky while scrolling, and --progress advances from 0 to 1', async ({
  page,
}) => {
  await page.goto('/fixtures/scenario.html');

  const scene = page.locator('.scene--1');

  await expect(scene).toHaveCount(1);
  await expect.poll(() => readProgress(scene)).toBeCloseTo(0, 2);

  await scene.scrollIntoViewIfNeeded();

  let progress = 0;
  let sawSticky = false;

  for (let i = 0; i < 80 && progress < 0.99; i += 1) {
    const before = await page.evaluate(() => window.scrollY);

    await page.mouse.wheel(0, 120);
    await waitForScrollToSettle(page, before);
    progress = await readProgress(scene);

    if (!sawSticky && progress > 0.05 && progress < 0.95) {
      sawSticky = await hasStickyAncestor(scene);
    }
  }

  expect(progress).toBeGreaterThan(0.9);
  expect(sawSticky).toBe(true);
});

test('overlapScroll__trigger and overlapScroll__cover overlap via the overlap-scroll effect', async ({ page }) => {
  await page.goto('/fixtures/scenario.html');

  const trigger = page.locator('.overlapScroll__trigger').first();
  const cover = page.locator('.overlapScroll__cover').first();

  await trigger.scrollIntoViewIfNeeded();

  let overlapped = false;

  for (let i = 0; i < 80 && !overlapped; i += 1) {
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(20);

    const [triggerBox, coverBox] = await Promise.all([trigger.boundingBox(), cover.boundingBox()]);

    if (triggerBox && coverBox) {
      overlapped = coverBox.y < triggerBox.y + triggerBox.height;
    }
  }

  expect(overlapped).toBe(true);
});

// .plainSection--fade is a plain GSAP ScrollTrigger effect that uses neither createStickyTrigger
// nor createOverlapScroll.
// Since it sits inside the sticky nesting (within .container__inner),
// its on-screen movement lags behind actual scroll distance by exactly the combined dwell
// of the Scene layers above it.
// main.ts uses start/end corrected for that lag via resolveScrollPosition();
// without the correction, the fade's trigger position would be off by hundreds to thousands
// of px, making the element jump instantly.

test('.plainSection--fade\'s fade stays in sync with the element becoming visible', async ({ page }) => {
  await page.goto('/fixtures/scenario.html');

  const box = page.locator('.plainSection--fade .plainSection__box');
  const viewportHeight = page.viewportSize()?.height ?? 720;
  // scrollIntoViewIfNeeded lands unpredictably when the element's height exceeds the viewport,
  // so this steps directly through scrollTo() across a range guaranteed
  // to cross the trigger position, anchored to the static position at scroll=0.
  const staticTop = await page.evaluate(() => {
    window.scrollTo(0, 0);

    return document.querySelector('.plainSection--fade .plainSection__box')!.getBoundingClientRect()
      .top;
  });
  let topWhenHalfVisible: number | null = null;
  const start = Math.max(0, Math.round(staticTop) - 200);

  for (let y = start; y <= start + 2500 && topWhenHalfVisible === null; y += 60) {
    await page.evaluate((yy) => window.scrollTo(0, yy), y);
    await page.waitForTimeout(20);

    const opacity = await box.evaluate((el) => parseFloat(getComputedStyle(el).opacity));

    if (opacity > 0.5) {
      topWhenHalfVisible = (await box.boundingBox())?.y ?? null;
    }
  }

  expect(topWhenHalfVisible).not.toBeNull();
  // Without the correction, opacity would reach 1 while the element is still off-screen
  // (top > viewportHeight), so the fade would already look finished by the time it enters view.
  expect(topWhenHalfVisible as number).toBeLessThan(viewportHeight);
});

// .partialSticky__pin is plain position:sticky, using neither JS nor GSAP.
// It sits inside the sticky nesting (within .container__inner), but plain sticky's own rule
// still applies unmodified regardless of the ancestor nesting structure: it pins only within the
// bounds of the block wrapping it (the pin's inner, stretched to the pin range inside an outer
// that keeps the flow at the pin's own margin box). So this library needs no correction here.
// It keeps pinning across not just partialSticky__content
// but the following 2 sections too (filler and block--outro).
test('.partialSticky__pin stays sticky across multiple sections and later releases', async ({ page }) => {
  await page.goto('/fixtures/scenario.html');

  // Since it sits inside the sticky nesting, this element's "static" position and the position
  // actually reached by scrolling don't match (they differ by the ancestors' dwell).
  // This converges on the correct scroll position by measuring iteratively.
  let y = await page.evaluate(() => {
    window.scrollTo(0, 0);

    return document.querySelector('.partialSticky')!.getBoundingClientRect().top;
  });

  for (let i = 0; i < 60; i += 1) {
    const top = await page.evaluate((yy) => {
      window.scrollTo(0, yy);

      return document.querySelector('.partialSticky')!.getBoundingClientRect().top;
    }, y);

    if (Math.abs(top) < 5) break;

    y += top;
  }

  const label = page.locator('.partialSticky__pin');
  let previousTop: number | null = null;
  let maxJump = 0;
  let sawHeld = false;
  let sawReleasedAfterHeld = false;
  const start = Math.max(0, Math.round(y) - 200);

  for (let yy = start; yy <= start + 3500 && !sawReleasedAfterHeld; yy += 40) {
    await page.evaluate((v) => window.scrollTo(0, v), yy);
    await page.waitForTimeout(15);

    const box = await label.boundingBox();

    if (!box) continue;

    if (previousTop !== null) {
      const delta = Math.abs(box.y - previousTop);

      maxJump = Math.max(maxJump, delta);

      if (delta < 3) sawHeld = true;

      if (sawHeld && delta > 20) sawReleasedAfterHeld = true;
    }

    previousTop = box.y;
  }

  expect(sawHeld).toBe(true);
  expect(sawReleasedAfterHeld).toBe(true);
  // Since scrolling advances 40px at a time,
  // the delta outside the held/released sections should stay close to that too.
  expect(maxJump).toBeLessThan(80);
});

// .spanScenePin__pin is placed with scene 3 (a layer that stretches the document
// via createStickyTrigger's dwell) sitting between trigger and endTrigger,
// a regression test for using a scene layer between a pin's trigger and endTrigger.
// index.ts calls refreshPins() after refreshScenesAndCovers inside refresh()
// for exactly this reason.
// This confirms the label's pin never releases before scene 3's --progress reaches 1.
test('.spanScenePin__pin stays pinned until scene 3\'s dwell is fully consumed', async ({ page }) => {
  await page.goto('/fixtures/scenario.html');

  let y = await page.evaluate(() => {
    window.scrollTo(0, 0);

    return document.querySelector('.spanScenePin')!.getBoundingClientRect().top;
  });

  for (let i = 0; i < 60; i += 1) {
    const top = await page.evaluate((yy) => {
      window.scrollTo(0, yy);

      return document.querySelector('.spanScenePin')!.getBoundingClientRect().top;
    }, y);

    if (Math.abs(top) < 5) break;

    y += top;
  }

  const label = page.locator('.spanScenePin__pin');
  const scene3 = page.locator('.scene--3');
  let previousTop: number | null = null;
  let sawHeld = false;
  let sawReleasedAfterHeld = false;
  let releasedWhileScene3Mid = false;
  const start = Math.max(0, Math.round(y) - 200);

  for (let yy = start; yy <= start + 4000 && !sawReleasedAfterHeld; yy += 40) {
    await page.evaluate((v) => window.scrollTo(0, v), yy);
    await page.waitForTimeout(15);

    const box = await label.boundingBox();

    if (!box) continue;

    if (previousTop !== null) {
      const delta = Math.abs(box.y - previousTop);

      if (delta < 3) sawHeld = true;

      if (sawHeld && delta > 20) {
        sawReleasedAfterHeld = true;

        if ((await readProgress(scene3)) < 0.95) releasedWhileScene3Mid = true;
      }
    }

    previousTop = box.y;
  }

  expect(sawHeld).toBe(true);
  expect(sawReleasedAfterHeld).toBe(true);
  expect(releasedWhileScene3Mid).toBe(false);
});

// refresh() is meant to be idempotent no matter how many times it runs (see index.ts's
// createAutoRefreshHandler). This fixture registers a pin right before a Scene layer in DOM
// order and calls refresh() exactly once, unlike scenario.html/demo which call it repeatedly
// during setup and so would never expose a bug confined to the very first call.
test('a Scene layer after a not-yet-wrapped pin gets a stable freeze window on the first refresh()', async ({
  page,
}) => {
  await page.goto('/fixtures/pinBeforeScene.html');

  const readSceneFreezeWindow = () =>
    page.evaluate(() =>
      (window as unknown as { __sceneFreezeWindow: () => { start: number; end: number } })
        .__sceneFreezeWindow());
  const afterFirstRefresh = await readSceneFreezeWindow();

  await page.evaluate(() => (window as unknown as { __refreshAgain: () => void }).__refreshAgain());

  const afterSecondRefresh = await readSceneFreezeWindow();

  expect(afterFirstRefresh).toEqual(afterSecondRefresh);
});

// A pin's wrappers leave its margins collapsing as they do unwrapped, so its kill moves nothing
// below it, and GSAP's cached start of the Scene layer there stays the module's.
test('killing a pin leaves the freeze window of the Scene layer below it, in the module and in GSAP', async ({
  page,
}) => {
  await page.goto('/fixtures/pinKillRemeasure.html');

  const result = await page.evaluate(() =>
    (
      window as unknown as {
        __runPinKill: () => Promise<{
          before: { module: number; gsap: number };
          after: { module: number; gsap: number };
        }>;
      }
    ).__runPinKill());

  // 100 lead + 60 collapsed margin + 300 pin
  expect(result.before).toEqual({ module: 460, gsap: 460 });
  expect(result.after).toEqual(result.before);
});

// A pin grown since the last refresh() moves what's below it once it's unwrapped: the kill's
// re-measure moves the Scene layer's window with it, and GSAP's cached start follows.
test('killing a pin grown since the last refresh() moves the Scene layer below it, in GSAP too', async ({
  page,
}) => {
  await page.goto('/fixtures/pinKillRemeasure.html');

  const result = await page.evaluate(() =>
    (
      window as unknown as {
        __runPinKill: (grow: number) => Promise<{
          before: { module: number; gsap: number };
          after: { module: number; gsap: number };
        }>;
      }
    ).__runPinKill(40));

  expect(result.before.module).toBe(460);
  expect(result.after).toEqual({ module: 500, gsap: 500 });
});

// GSAP's refresh turns smooth off and scrolls to 0 to measure, but Chromium and Firefox still
// scrolled smoothly, so GSAP measured partway down the page, with what the covers hold still stuck.
test('under scroll-behavior: smooth, a GSAP refresh while scrolled down measures the page\'s own triggers correctly', async ({ page }) => {
  interface SmoothScrollRefreshWindow {
    __ready: boolean;
    __window: () => number[];
    __isScrolling: () => boolean;
    __refresh: () => number;
  }

  const open = async (query: string) => {
    await page.goto(`/fixtures/smoothScrollRefresh.html${query}`);
    await page.waitForFunction(() => (window as never as SmoothScrollRefreshWindow).__ready);
  };

  const refreshAt = async (top: number) => {
    await page.evaluate(async (y) => {
      window.scrollTo({ top: y, behavior: 'instant' });
      // The scroll event, which GSAP counts a scroll from, can come a frame later.
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
    }, top);
    await page.waitForFunction(
      () => !(window as never as SmoothScrollRefreshWindow).__isScrolling(),
    );

    return page.evaluate(() => {
      const w = window as never as SmoothScrollRefreshWindow;
      const measured = w.__refresh();

      return { measured, window: w.__window(), scroll: window.scrollY };
    });
  };

  await open('?auto');

  const { measured } = await refreshAt(1300);

  await open('');

  // #inner's top is at 900: 80% and 20% of the 720px viewport above it.
  for (const top of [1300, 3000]) {
    expect(await refreshAt(top)).toEqual({ measured, window: [324, 756], scroll: top });
    await expect(page.locator('html')).toHaveCSS('scroll-behavior', 'smooth');
  }
});

// GSAP measures a new trigger at the current scroll, where stuck Scene layers have moved the pin.
// createStickyPin's onRefreshInit queues the refresh GSAP's own pin gets after creation.
interface PinCreateMidPageWindow {
  __ready: boolean;
  __refreshes: () => number;
  __isScrolling: () => boolean;
  __createPin: () => number[];
  __window: () => number[];
  __killPin: () => void;
  __refreshAll: () => void;
  __createWatcher: () => () => number;
  __frames: (n: number) => Promise<void>;
}

const openPinCreateMidPage = async (page: Page, top: number) => {
  await page.goto('/fixtures/pinCreateMidPage.html');
  await page.waitForFunction(() => (window as never as PinCreateMidPageWindow).__ready);
  // The scroll event, which GSAP counts a scroll from, can come a frame after scrollTo().
  await page.evaluate(async (y) => {
    window.scrollTo(0, y);
    await (window as never as PinCreateMidPageWindow).__frames(2);
  }, top);
  await page.waitForFunction(() => !(window as never as PinCreateMidPageWindow).__isScrolling());
};

const createPinAt = async (page: Page, top: number) => {
  await openPinCreateMidPage(page, top);

  return page.evaluate(async () => {
    const w = window as never as PinCreateMidPageWindow;
    const before = w.__refreshes();
    const created = w.__createPin();

    await w.__frames(2);

    return { created, settled: w.__window(), refreshes: w.__refreshes() - before };
  });
};

test('a pin created while scrolled down gets the window it gets at the top, from the next frame', async ({
  page,
}) => {
  const atTop = await createPinAt(page, 0);
  const down = await createPinAt(page, 1500);

  // As GSAP first measures it there.
  expect(down.created).not.toEqual(atTop.created);
  expect(down.settled).toEqual(atTop.settled);
  expect([atTop.refreshes, down.refreshes]).toEqual([1, 1]);
});

// The kill's own GSAP refresh doesn't reach the killed pin, yet cancels the queued one.
test('a pin killed in the task that created it refreshes GSAP once', async ({ page }) => {
  await openPinCreateMidPage(page, 1500);

  const refreshes = await page.evaluate(async () => {
    const w = window as never as PinCreateMidPageWindow;
    const before = w.__refreshes();

    w.__createPin();
    w.__killPin();
    await w.__frames(3);

    return w.__refreshes() - before;
  });

  expect(refreshes).toBe(1);
});

// GSAP dispatches refreshInit over its live listener array.
test('a GSAP refresh that cancels a new pin\'s queued one still calls the triggers created after it', async ({
  page,
}) => {
  await openPinCreateMidPage(page, 0);

  const result = await page.evaluate(async () => {
    const w = window as never as PinCreateMidPageWindow;

    w.__createPin();

    const calls = w.__createWatcher();
    const before = w.__refreshes();

    w.__refreshAll();
    await w.__frames(3);

    return { refreshes: w.__refreshes() - before, calls: calls() };
  });

  // Its creation, then that refresh, and no queued one after it.
  expect(result).toEqual({ refreshes: 1, calls: 2 });
});

// A refresh mid-scroll scrolls to 0 and back, which stops a fling.
test('a pin created mid-scroll leaves GSAP\'s refresh until the scroll stops', async ({ page }) => {
  const { settled: atTop } = await createPinAt(page, 0);

  await openPinCreateMidPage(page, 900);

  const during = await page.evaluate(async () => {
    const w = window as never as PinCreateMidPageWindow;
    const before = w.__refreshes();

    for (let i = 0; i < 30; i += 1) {
      window.scrollBy(0, 20);

      if (i === 5) w.__createPin();

      await w.__frames(1);
    }

    return { refreshes: w.__refreshes() - before, scrollY: window.scrollY, before };
  });

  expect(during).toMatchObject({ refreshes: 0, scrollY: 1500 });

  await page.waitForFunction(
    (before) => (window as never as PinCreateMidPageWindow).__refreshes() > before,
    during.before,
  );

  expect(await page.evaluate(() => (window as never as PinCreateMidPageWindow).__window()))
    .toEqual(atTop);
});

// GSAP measures a new trigger alone, so a Scene layer created after load leaves its dwell out of
// the triggers below it created earlier. Its onRefreshInit queues the refresh a GSAP pin gets
// after creation.
interface LayerCreateAfterLoadWindow {
  __ready: boolean;
  __refreshes: () => number;
  __create: () => number[][];
  __windows: () => number[][];
  __refreshAll: () => void;
  __frames: (n: number) => Promise<void>;
}

test('layers created after load out of DOM order get their windows from the next frame', async ({
  page,
}) => {
  await page.goto('/fixtures/layerCreateAfterLoad.html');
  await page.waitForFunction(() => (window as never as LayerCreateAfterLoadWindow).__ready);

  const result = await page.evaluate(async () => {
    const w = window as never as LayerCreateAfterLoadWindow;
    const before = w.__refreshes();
    const created = w.__create();

    await w.__frames(2);

    const settled = w.__windows();
    const refreshes = w.__refreshes() - before;

    w.__refreshAll();

    return { created, settled, refreshes, refreshed: w.__windows() };
  });

  // As GSAP first measures them.
  expect(result.created).not.toEqual(result.refreshed);
  expect(result.settled).toEqual(result.refreshed);
  expect(result.refreshes).toBe(1);
});

interface LayerCreateNearEndWindow {
  __ready: boolean;
  __changeAt: (y: number, change: string, atRest: boolean) => Promise<{
    scrolling: boolean;
    scrollY: number;
    thirdTop: number;
    callbacks: string[];
  }>;
}

const changeNearEnd = async (
  page: Page,
  { query, y, change, atRest }: { query: string; y: number; change: string; atRest: boolean },
) => {
  await page.goto(`/fixtures/layerCreateNearEnd.html${query}`);
  await page.waitForFunction(() => (window as never as LayerCreateNearEndWindow).__ready);

  return page.evaluate(
    (args) => (window as never as LayerCreateNearEndWindow).__changeAt(...args),
    [y, change, atRest] as const,
  );
};

// The rebuild takes the dwell off the page for a moment. Firefox and WebKit then cut the scroll or,
// with content below the container, moved it to the end of the page. With that content in view,
// every engine followed it down when a section was appended in the same task (4600) or the
// container's first layer was created (2300).
// setupAgain puts the layers back one by one: anchoring follows the missing one's dwell up the page
// and down again, and undoing only the way up left the page a dwell further down each time.
for (const { query, y, change, atRest } of [
  { query: '', y: 3900, change: 'add', atRest: true },
  { query: '', y: 3900, change: 'add', atRest: false },
  { query: '', y: 3900, change: 'reorder', atRest: false },
  { query: '?below', y: 3900, change: 'add', atRest: true },
  { query: '?below', y: 3900, change: 'reorder', atRest: false },
  { query: '?below', y: 4600, change: 'append', atRest: true },
  { query: '?below&empty', y: 2300, change: 'addLast', atRest: true },
  { query: '?below&empty', y: 2300, change: 'addLast', atRest: false },
  { query: '?below', y: 2300, change: 'setupAgain', atRest: true },
  { query: '?below', y: 4300, change: 'setupAgain', atRest: false },
]) {
  test(`a rebuild near the container's end leaves the scroll where it is (${change}${query} at ${y}, ${atRest ? 'at rest' : 'while scrolling'})`, async ({ page }) => {
    const result = await changeNearEnd(page, { query, y, change, atRest });

    expect(result).toMatchObject({ scrolling: !atRest, scrollY: y, callbacks: [] });
  });
}

// The rebuild's dormancy table is for the scroll the browser cut, where the third layer is far off
// and relative. Read in the same task, before the scroll event would correct it.
test('a layer frozen on screen reads as pinned right after a rebuild that cut the scroll', async ({ page }) => {
  const result = await changeNearEnd(page, { query: '?third', y: 3900, change: 'add', atRest: true });

  expect(result).toMatchObject({ scrollY: 3900, thirdTop: 0 });
});

// scenario.html no longer manually binds refreshInit (see the earlier commit removing it), relying
// solely on this module's own onRefreshInit auto-binding (createAutoRefreshHandler). That binding
// has to run before GSAP recomputes each trigger's start/end during a resize-triggered refresh;
// otherwise the freeze window would be computed from the filler's old height. This confirms the
// ordering holds for a real window resize, not just the explicit refresh() call at setup.
test('a real window resize re-runs refresh() before GSAP recomputes trigger positions', async ({ page }) => {
  await page.goto('/fixtures/resizeRefreshOrdering.html');

  const readStart = () =>
    page.evaluate(() => (window as unknown as { __sceneStart: () => number }).__sceneStart());
  const before = await readStart();

  expect(before).toBe(10); // sanity check: matches the filler's starting height

  await page.evaluate(() => {
    const win = window as unknown as { __growFiller: () => void; __armRefresh: () => void };

    win.__growFiller();
    win.__armRefresh();
  });

  const viewport = page.viewportSize()!;

  await page.setViewportSize({ width: viewport.width, height: viewport.height - 10 });
  // GSAP refreshes 0.2s after the last resize event.
  await page.evaluate(() => (window as unknown as { __refreshed: Promise<void> }).__refreshed);

  const after = await readStart();

  expect(after - before).toBe(490); // filler grew from 10px to 500px
});

// The scenario-style fixtures all give the cover explicit position/z-index CSS and never call
// destroy(), so liftAboveStickyWrapper's "only fill in what the author left static/auto" branch
// runs in a real browser only here and in strictCsp.html below. destroyRestoresLayout.html's cover
// has no such CSS, so this exercises both that branch and destroy()'s restore/unbuild together.
test('destroy() restores the cover\'s lifted position/z-index and unwinds the DOM', async ({ page }) => {
  await page.goto('/fixtures/destroyRestoresLayout.html');

  const readCoverStyle = () =>
    page.evaluate(() =>
      (
        window as unknown as {
          __coverComputedStyle: () => { position: string; zIndex: string };
        }
      ).__coverComputedStyle());
  const triggerIsDirectRootChild = () =>
    page.evaluate(() =>
      (window as unknown as { __triggerIsDirectRootChild: () => boolean })
        .__triggerIsDirectRootChild());
  const styleWhileBuilt = await readCoverStyle();

  expect(styleWhileBuilt.position).toBe('relative');
  expect(styleWhileBuilt.zIndex).toBe('1');
  expect(await triggerIsDirectRootChild()).toBe(false);

  await page.evaluate(() => (window as unknown as { __destroy: () => void }).__destroy());

  const styleAfterDestroy = await readCoverStyle();

  expect(styleAfterDestroy.position).toBe('static');
  expect(styleAfterDestroy.zIndex).toBe('auto');
  expect(await triggerIsDirectRootChild()).toBe(true);
});

// Everything this module adds to a page goes in through CSSOM: inline writes for the cover lift,
// a constructed stylesheet for the scroll-margin ramps. A Content Security Policy's style-src
// governs neither, so a page with a strict policy needs no exception. The fixture carries a <style>
// element of its own as the control: it stays inert under this policy, so the module's own results
// are evidence about CSSOM rather than about the policy.
interface CspReport {
  cover: { position: string; zIndex: string };
  probePosition: string;
  moduleSheetCount: number;
  rampProperty: string;
  scrollMarginTop: string | null;
}

test('both halves still work under a style-src policy without \'unsafe-inline\'', async ({ page }) => {
  await page.goto('/fixtures/strictCsp.html');

  const read = () =>
    page.evaluate(() => (window as unknown as { __report: () => CspReport }).__report());
  const report = await read();
  const usesCssRamp = await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported());

  expect(report.probePosition).toBe('static');
  expect(report.cover).toEqual({ position: 'relative', zIndex: '1' });
  expect(report.scrollMarginTop).not.toBe('');
  // No scroll timelines, no stylesheet: the ramps come from the scroll listener instead.
  expect(report.moduleSheetCount).toBe(usesCssRamp ? 1 : 0);
  expect(report.rampProperty.trim()).toBe('0px');

  // Scrolling into the scene's freeze window (0..800, the scene being at the top of the document)
  // advances the ramp. On the CSS path nothing else could have moved it: that path registers no
  // scroll listener, so a value here is the adopted stylesheet's animation actually running.
  await page.evaluate(() => window.scrollTo(0, 400));
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  const midDwell = await read();

  expect(parseFloat(midDwell.rampProperty)).toBeCloseTo(400, 0);

  await page.evaluate(() => window.scrollTo(0, 0));

  await page.evaluate(() => (window as unknown as { __destroy: () => void }).__destroy());

  const afterDestroy = await read();

  expect(afterDestroy.cover).toEqual({ position: 'static', zIndex: 'auto' });
  expect(afterDestroy.moduleSheetCount).toBe(0);
  expect(afterDestroy.scrollMarginTop).toBe('');
});

// scroll-margin-top synchronization (see src/scrollMargin.ts). Nested sticky decouples an
// element's document position from the scroll position at which it reaches the viewport top, so
// the browser's own one-shot scroll-into-view calculation lands short. refresh() declares that
// difference through scroll-margin-top instead of asking the caller to intercept anything. None
// of this can be checked without layout, so it lives here rather than in index.test.ts.

// Scans for the scroll position at which an element's top edge first reaches the viewport top.
// Sticky makes the painted position a non-linear function of scroll, so this is walked rather
// than derived.
const findArrivalScroll = (page: import('@playwright/test').Page, id: string, at = 0) =>
  page.evaluate(({ elementId, top }) => {
    const el = document.getElementById(elementId) as HTMLElement;
    const max = document.documentElement.scrollHeight - window.innerHeight;

    for (let scroll = 0; scroll <= max; scroll += 1) {
      window.scrollTo(0, scroll);

      if (el.getBoundingClientRect().top <= top) return scroll;
    }

    return null;
  }, { elementId: id, top: at });

// Performs one native jump and reports where it landed. `how` covers both routes into the same
// CSSOM View algorithm: a real fragment navigation, and a direct scrollIntoView call.
// The scroll-driven ramps that carry the scroll-dependent half of the correction are advanced by
// the browser, not by this module, so a frame has to pass after moving the scroll position before
// the jump reads them; otherwise it would aim using the previous position's value.
const jumpTo = async (
  page: import('@playwright/test').Page,
  id: string,
  from: number,
  how: 'anchorClick' | 'scrollIntoView',
) => {
  const nextFrame = () =>
    page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  await page.evaluate(() => {
    history.replaceState(null, '', location.pathname + location.search);
  });
  await page.evaluate((scroll) => window.scrollTo(0, scroll), from);
  await nextFrame();

  if (how === 'anchorClick') await page.click(`#link-${id}`);
  else await page.evaluate((elementId) => document.getElementById(elementId)?.scrollIntoView(), id);

  await nextFrame();

  return page.evaluate((elementId) => ({
    scroll: Math.round(window.scrollY),
    rectTop: Math.round(
      (document.getElementById(elementId) as HTMLElement).getBoundingClientRect().top,
    ),
  }), id);
};

const expectAnchorsToLand = async (page: import('@playwright/test').Page) => {
  for (const id of ['beforeScene1', 'afterScene1', 'afterScene2']) {
    const arrival = await findArrivalScroll(page, id);

    for (const how of ['anchorClick', 'scrollIntoView'] as const) {
      // 4 starting positions cover the boundaries a landing depends on: above every freeze window,
      // mid-dwell inside scene1's, mid-dwell inside scene2's while scene1's is already fully
      // consumed (afterScene2's own lag sums both, so this is the one combination the other three
      // starting positions can't reach for it), and past both windows entirely. 700 is dropped
      // rather than kept alongside 0: both sit above scene1's window (800), so every ramp reads 0
      // at either one and they land identically.
      for (const from of [0, 1400, 2600, 3500]) {
        const landed = await jumpTo(page, id, from, how);

        expect(
          landed,
          `#${id} via ${how} from ${from}`,
        ).toEqual({ scroll: arrival, rectTop: 0 });
      }
    }
  }
};

test('a native same-page anchor lands exactly on target, from any starting scroll position', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const usesCssRamp = await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported());

  expect(await page.evaluate(() =>
    (window as never as { __moduleSheetCount: () => number }).__moduleSheetCount()))
    .toBe(usesCssRamp ? 1 : 0);

  await expectAnchorsToLand(page);
});

// Makes feature detection report no scroll-driven animations, so every engine takes the JS ramp.
const forceJsRamp = (page: import('@playwright/test').Page) =>
  page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);

    Object.defineProperty(CSS, 'supports', {
      value: (property: string, value?: string) => {
        if (property.includes('animation-timeline')) return false;

        return value === undefined ? supports(property) : supports(property, value);
      },
    });
  });

// An engine without scroll-driven animations once got the ramps' stylesheet anyway: the
// unparseable animation-timeline left a 0s animation that jumped every ramp to the full dwell at
// load (see ARCHITECTURE.md's "Why the animation rule needs an explicit @supports gate"). This
// checks that no sheet is adopted and every ramp reads 0px before any 'scroll' event has fired.
test('a native same-page anchor lands exactly on target with the JS ramp, from any starting scroll position', async ({
  page,
}) => {
  await forceJsRamp(page);
  await page.goto('/fixtures/scrollMargin.html');

  expect(await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported())).toBe(false);
  expect(await page.evaluate(() =>
    (window as never as { __moduleSheetCount: () => number }).__moduleSheetCount())).toBe(0);

  const ramps = await page.evaluate(() => {
    const cs = getComputedStyle(document.getElementById('afterScene1') as HTMLElement);

    return [0, 1].map((i) => cs.getPropertyValue(`--sst0-c${i}`).trim());
  });

  expect(ramps.every((value) => value === '' || value === '0px')).toBe(true);

  await expectAnchorsToLand(page);
});

// Opens hashOnLoad.html at the hash and returns where the page settles. held keeps the load event
// from coming: 'late' lets it come once the page has settled, 'never' doesn't.
const openAtHash = async (
  page: Page,
  hash: string,
  { setup = '', held }: { setup?: string; held?: 'late' | 'never' } = {},
) => {
  const settle = () => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route('**/held.js', async (route) => {
    await released;
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  });

  const query = [setup && `setup=${setup}`, held && 'held'].filter(Boolean).join('&');

  await page.goto(`/fixtures/hashOnLoad.html?${query}#${hash}`, { waitUntil: 'commit' });
  await page.waitForFunction(() => (window as never as { __setUp?: boolean }).__setUp);

  if (held) {
    await settle();
    expect(await page.evaluate(() => document.readyState)).not.toBe('complete');
  }

  if (held !== 'never') {
    release();
    await page.waitForFunction(() => document.readyState === 'complete');
    await settle();
  }

  return page.evaluate(() => Math.round(window.scrollY));
};

// The browser can scroll to the fragment twice while the page loads. The ramps still held their
// values for scroll 0 the second time, so the page opened past the target by the dwell above it
// (3000 instead of 2400).
for (const [hash, top] of [['afterOne', 2400], ['afterTwo', 5200]] as const) {
  test(`a page opened at #${hash} lands on it`, async ({ page }) => {
    expect(await openAtHash(page, hash)).toBe(top);
  });

  test(`a page opened at #${hash} lands on it with the layers created on load`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === 'chromium', 'Chromium has scrolled for the last time by then, as under GSAP\'s pin.');

    expect(await openAtHash(page, hash, { setup: 'load' })).toBe(top);
  });

  test(`a page opened at #${hash} lands on it with the layers created on DOMContentLoaded and a late load`, async ({ page }) => {
    expect(await openAtHash(page, hash, { setup: 'DOMContentLoaded', held: 'late' })).toBe(top);
  });

  test(`a page opened at #${hash} lands on it with the layers created on DOMContentLoaded and no load event`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === 'firefox', 'Firefox scrolls again only after load, as under GSAP\'s pin.');

    expect(await openAtHash(page, hash, { setup: 'DOMContentLoaded', held: 'never' })).toBe(top);
  });
}

// Creating the second layer rebuilds the nesting, and scrolling back after it stopped Chromium a
// dwell or more short of the target.
for (const [hash, top] of [['afterOne', 2700], ['afterTwo', 5800]] as const) {
  test(`a page opened at #${hash} lands on it with a second layer created after a paint and a late load`, async ({ page }) => {
    expect(await openAtHash(page, hash, { setup: 'paint', held: 'late' })).toBe(top);
  });
}

// A cover's wrapper holds everything before trigger stuck until the cover's parent ends, carrying
// it down the page. A jump from below the cover's start landed late by that carry (at 1720 from
// 2500 for an element arriving at 0); now one from anywhere lands where a jump from the top does
// unwritten. A Scene layer after the cover's parent once took the carry back off as its dwell was
// consumed, so a jump from past it landed late by the room. The room ends at the parent's content
// box less the wrapper's bottom margin, and a wrapper inside another carries less what the outer
// one has.
for (const [label, query] of [
  ['cover only', ''],
  ['Scene layer before', 'scene=before'],
  ['Scene layer after', 'scene=after'],
  ['padded parent', 'shape=padded'],
  ['row of covers', 'shape=row'],
  ['default start', 'start=default'],
  ['stuck from the top', 'shape=early'],
  ['refreshed while scrolling', 'gsap=1'],
] as const) {
  test(`a same-page link into a cover's leading range lands as from the top, from any start (${
    label
  })`, async ({ page }) => {
    await page.goto(`/fixtures/coverScrollMargin.html?${query}`);

    const { start, end, max, ids } = await page.evaluate(() => ({
      ...(window as never as { __coverWindow: () => { start: number; end: number } })
        .__coverWindow(),
      max: document.documentElement.scrollHeight - window.innerHeight,
      ids: ['intro', 'heading', 'trigger', 'cover', 'afterGroup']
        .filter((id) => document.getElementById(id)),
    }));

    if (query === 'gsap=1') {
      expect(await page.evaluate((scroll) =>
        (window as never as { __refreshWhileScrolling: (y: number) => Promise<boolean> })
          .__refreshWhileScrolling(scroll), Math.round(end) + 300)).toBe(true);
      await page.waitForFunction(() =>
        !(window as never as { __isScrolling: () => boolean }).__isScrolling());
    }

    for (const id of ids) {
      // Where a jump from the top lands with no correction: where the element sits at scroll 0.
      // With a Scene layer, every element here reaches the top before the pin, so on its arrival.
      const unwritten = query.startsWith('scene')
        ? await findArrivalScroll(page, id)
        : await page.evaluate(
            ({ elementId, last }) => {
              window.scrollTo(0, 0);

              return Math.min(last, Math.round(
                document.getElementById(elementId)!.getBoundingClientRect().top,
              ));
            },
            { elementId: id, last: max },
          );

      for (const how of ['anchorClick', 'scrollIntoView'] as const) {
        const fromTop = await jumpTo(page, id, 0, how);

        expect(fromTop.scroll, `#${id} via ${how} from the top`).toBe(unwritten);

        // Mid-rise, below the rise while the wrapper still carries, and past the cover's parent.
        for (const from of [Math.round((start + end) / 2), Math.round(end) + 600, max]) {
          expect(await jumpTo(page, id, from, how), `#${id} via ${how} from ${from}`).toEqual(fromTop);
        }
      }
    }
  });
}

// A wrapper stuck from the top of the page already carries at scroll 0, which the correction leaves
// out. That used to be a constant in each target's value, so a jump made after the kill but before
// its refresh landed late by that carry.
test('a same-page link followed right after a cover stuck from the top is killed lands as unwritten', async ({
  page,
}) => {
  await page.goto('/fixtures/coverScrollMargin.html?shape=early&scene=after&gsap=1');

  const landed = await page.evaluate(() =>
    (window as never as { __killCoverAndJump: (id: string) => number }).__killCoverAndJump('heading'));

  expect(landed).toBe((await jumpTo(page, 'heading', 0, 'scrollIntoView')).scroll);
});

// A Scene window opening before scroll 0 ('top center' on a Scene at the top of the page) has
// consumed part of its dwell there, so the cover's wrapper after it isn't stuck there yet, though
// it would be without that Scene. Counted as stuck, its carry read -60px at the top, landing a
// jump 60px off.
test('a cover\'s carry reads 0 at the top of the page under a Scene window opening before it', async ({
  page,
}) => {
  await page.goto('/fixtures/coverScrollMargin.html?scene=before&sceneStart=center&shape=early');

  const carries = () => page.evaluate(() =>
    (window as never as { __carries: (id: string) => string[] }).__carries('heading'));

  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(await carries()).toEqual(['0px']);

  const fromTop = await jumpTo(page, 'heading', 0, 'scrollIntoView');
  const max = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);

  expect(await jumpTo(page, 'heading', max, 'scrollIntoView')).toEqual(fromTop);
});

// #second's absolute start falls inside #first's window. GSAP gets the written start and length,
// but the page can't freeze twice at once: it stands still once, through both windows, and a
// position counts only the part of #second's window #first hadn't frozen. Counting the whole
// window, #early, which arrives before either freeze, landed 800px late.
test('an absolute start inside another window freezes the page once, and positions follow it', async ({
  page,
}) => {
  await page.goto('/fixtures/absoluteOverlap.html');

  type Result = {
    windows: [number, number][];
    stillRuns: [number, number][];
    resolved: Record<string, number>;
  };

  const { windows, stillRuns, resolved } = await page.evaluate(() =>
    (window as unknown as { __absoluteOverlap: () => Result }).__absoluteOverlap());

  expect(windows).toEqual([[1000, 2000], [1500, 2300]]);
  expect(stillRuns).toEqual([[1000, 2300]]);

  for (const id of ['early', 'between', 'after']) {
    const arrival = await findArrivalScroll(page, id);

    expect(resolved[id], `resolveScrollPosition(#${id})`).toBe(arrival);

    for (const how of ['anchorClick', 'scrollIntoView'] as const) {
      expect(await jumpTo(page, id, 0, how), `#${id} via ${how}`)
        .toEqual({ scroll: arrival, rectTop: 0 });
    }
  }
});

// Without the correction the same jumps land short by every preceding layer's dwell, which is
// what makes the numbers above meaningful rather than trivially true.
test('the same anchors land short of their target when the correction is opted out of', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html?scrollMarginTargets=none');

  expect(
    await page.evaluate(() =>
      (window as never as { __inlineScrollMarginTop: (id: string) => string })
        .__inlineScrollMarginTop('afterScene1')),
  ).toBe('');

  const arrival = await findArrivalScroll(page, 'afterScene1');
  const landed = await jumpTo(page, 'afterScene1', 0, 'anchorClick');

  // Exactly one preceding layer's dwell short, leaving the target still below the viewport top.
  expect(landed.scroll).toBe((arrival ?? 0) - 800);
  expect(landed.rectTop).toBeGreaterThan(0);
});

// An author's own scroll-margin-top (a fixed-header offset, typically) has to keep applying: the
// correction is added to it, not written over it.
test('an author\'s own scroll-margin-top still applies on top of the correction', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const arrival = await findArrivalScroll(page, 'withAuthorMargin');

  // 40px of author margin means stopping 40px earlier, leaving the element 40px below the top.
  for (const from of [0, 1400]) {
    expect(
      await jumpTo(page, 'withAuthorMargin', from, 'anchorClick'),
      `from ${from}`,
    ).toEqual({ scroll: (arrival ?? 0) - 40, rectTop: 40 });
  }
});

// Written as a plain inline value, the correction lost to the stylesheet's !important, so these
// jumps landed short of the target.
test('an author\'s !important scroll-margin-top in a stylesheet still gets the correction', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const arrival = await findArrivalScroll(page, 'withImportantMargin');

  for (const from of [0, 1400]) {
    expect(
      await jumpTo(page, 'withImportantMargin', from, 'anchorClick'),
      `from ${from}`,
    ).toEqual({ scroll: (arrival ?? 0) - 40, rectTop: 40 });
  }
});

// The emitted rules themselves, checked against the same freeze window the fixture reports. jsdom
// never reaches this path, reporting no scroll-timeline support, so it never sees a stylesheet to
// check.
test('the adopted stylesheet ramps one custom property across each layer\'s own freeze window', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const usesCssRamp = await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported());

  test.skip(!usesCssRamp, 'only meaningful where the ramps are driven by CSS');

  const scene1 = await page.evaluate(() =>
    (window as never as { __scene1FreezeWindow: () => { start: number; end: number } })
      .__scene1FreezeWindow());
  const css = await page.evaluate(() =>
    (window as never as { __moduleSheetText: () => string }).__moduleSheetText());

  // Read back through the CSSOM, so these are the engine's own serializations rather than the
  // strings the module wrote: the block axis is dropped as the default, and the `animation`
  // shorthand comes back as longhands.
  expect(css).toMatch(/animation-timeline:\s*scroll\(root/);
  expect(css).toContain(`${scene1.start}px ${scene1.end}px`); // scene1's slice of animation-range
  // Two Scene layers, so two ramped properties, each with its own registration and keyframes.
  expect(css).toContain('@property --sst0-c0');
  expect(css).toContain('@property --sst0-c1');
  expect(css).toMatch(new RegExp(`--sst0-c0:\\s*${scene1.end - scene1.start}px`));
});

test('refresh() rewrites the adopted stylesheet only when a freeze window moved', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const usesCssRamp = await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported());

  test.skip(!usesCssRamp, 'only meaningful where the ramps are driven by CSS');

  const replaces = () => page.evaluate(() => {
    const { replaceSync } = CSSStyleSheet.prototype;
    let count = 0;

    CSSStyleSheet.prototype.replaceSync = function counted(this: CSSStyleSheet, text: string) {
      count += 1;
      replaceSync.call(this, text);
    };

    try {
      (window as never as { __refresh: () => void }).__refresh();
    } finally {
      CSSStyleSheet.prototype.replaceSync = replaceSync;
    }

    return count;
  });
  const sheetText = () => page.evaluate(() =>
    (window as never as { __moduleSheetText: () => string }).__moduleSheetText());
  const before = await sheetText();

  expect(await replaces()).toBe(0);

  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.lead')!.style.height = '500px';
  });

  expect(await replaces()).toBe(1);

  const scene1 = await page.evaluate(() =>
    (window as never as { __scene1FreezeWindow: () => { start: number; end: number } })
      .__scene1FreezeWindow());
  const after = await sheetText();

  expect(after).toContain(`${scene1.start}px ${scene1.end}px`);
  expect(after).not.toBe(before);
});

// Windows at zero remove the sheet, and the one built when they return starts empty.
test('the adopted stylesheet comes back in full when the freeze windows return', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html?dwell=live');

  const usesCssRamp = await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported());

  test.skip(!usesCssRamp, 'only meaningful where the ramps are driven by CSS');

  const sheetText = () => page.evaluate(() =>
    (window as never as { __moduleSheetText: () => string }).__moduleSheetText());
  const refreshWithDwell = (dwell: number) => page.evaluate((px) =>
    (window as never as { __setDwellAndRefresh: (px: number) => void })
      .__setDwellAndRefresh(px), dwell);
  const before = await sheetText();

  expect(before).toContain('@property --sst0-c0');

  await refreshWithDwell(0);
  expect(await page.evaluate(() =>
    (window as never as { __moduleSheetCount: () => number }).__moduleSheetCount())).toBe(0);

  await refreshWithDwell(800);
  expect(await sheetText()).toBe(before);
});

test('destroy() hands scroll-margin-top back and removes the injected stylesheet', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  expect(
    await page.evaluate(() =>
      (window as never as { __inlineScrollMarginTop: (id: string) => string })
        .__inlineScrollMarginTop('afterScene1')),
  ).not.toBe('');

  const sheetsBefore = await page.evaluate(() =>
    (window as never as { __moduleSheetCount: () => number }).__moduleSheetCount());
  const usesCssRamp = await page.evaluate(() =>
    (window as never as { __scrollDrivenAnimationsSupported: () => boolean })
      .__scrollDrivenAnimationsSupported());

  // Without scroll timelines the ramps are driven by the scroll listener instead, and no
  // stylesheet is built at all.
  expect(sheetsBefore).toBe(usesCssRamp ? 1 : 0);

  await page.evaluate(() => (window as never as { __destroy: () => void }).__destroy());

  expect(
    await page.evaluate(() =>
      (window as never as { __inlineScrollMarginTop: (id: string) => string })
        .__inlineScrollMarginTop('afterScene1')),
  ).toBe('');
  // The author's own value survives the round trip untouched.
  expect(
    await page.evaluate(() =>
      (window as never as { __computedScrollMarginTop: (id: string) => string })
        .__computedScrollMarginTop('withAuthorMargin')),
  ).toBe('40px');
  expect(
    await page.evaluate(() =>
      (window as never as { __moduleSheetCount: () => number }).__moduleSheetCount()),
  ).toBe(0);
});

// Regression test for a real bug: the author's scroll-margin-top used to be read only once, the
// first time this module saw a target, and then never again: reading it back on a later sync
// would have returned this module's own calc(), not the author's value, so re-reading on every
// pass was skipped rather than distinguishing the two. That meant a responsive header height (or
// any other author change to the same property) got silently stuck at whatever value was in
// effect the moment the target was first synced. scrollMargin.ts's sync() now resets each target
// to its pre-module inline value before re-reading, mirroring the reset-then-measure two-pass
// pattern refreshScenesAndCovers already uses for the same reason.
test('a change to the author\'s scroll-margin-top is picked up on a later refresh()', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const before = await jumpTo(page, 'withAuthorMargin', 0, 'anchorClick');

  expect(before.rectTop).toBe(40); // sanity check: the original 40px author margin is in effect

  await page.evaluate(() =>
    (window as never as { __setHeaderHeightAndRefresh: (px: number) => void })
      .__setHeaderHeightAndRefresh(120));

  const arrival = await findArrivalScroll(page, 'withAuthorMargin');
  const after = await jumpTo(page, 'withAuthorMargin', 0, 'anchorClick');

  expect(after.scroll).toBe((arrival ?? 0) - 120);
  expect(after.rectTop).toBe(120);

  // And a later refresh() with no further change is stable, rather than drifting from
  // repeatedly folding the same author value back in.
  await page.evaluate(() =>
    (window as never as { __setHeaderHeightAndRefresh: (px: number) => void })
      .__setHeaderHeightAndRefresh(120));

  const stable = await jumpTo(page, 'withAuthorMargin', 0, 'anchorClick');

  expect(stable).toEqual(after);
});

// --sst-scroll-margin-top-offset (see scrollMargin.ts's own "Nudging the landing spot on
// purpose" comment): a reserved custom property for deliberately landing short of or past a
// target, independent of both the dwell correction and the author's own scroll-margin-top.
// Being an ordinary var(), the browser reads it live at scroll-into-view time, so unlike the
// author-value correction this needs no refresh() call to take effect.
test('--sst-scroll-margin-top-offset nudges the landing spot without a refresh() call, in either direction', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  const arrival = await findArrivalScroll(page, 'afterScene1');

  const jump = async (offsetPx: number | null) => {
    await page.evaluate((px) => {
      const el = document.getElementById('afterScene1') as HTMLElement;

      if (px === null) el.style.removeProperty('--sst-scroll-margin-top-offset');
      else el.style.setProperty('--sst-scroll-margin-top-offset', `${px}px`);
      // Deliberately no refresh() call here: the whole point is that this applies live.
    }, offsetPx);

    return jumpTo(page, 'afterScene1', 0, 'anchorClick');
  };

  expect(await jump(null)).toEqual({ scroll: arrival, rectTop: 0 });
  // Positive: lands short, leaving the target further down the viewport.
  expect(await jump(30)).toEqual({ scroll: (arrival ?? 0) - 30, rectTop: 30 });
  // Negative: overshoots, leaving the target above the viewport top.
  expect(await jump(-30)).toEqual({ scroll: (arrival ?? 0) + 30, rectTop: -30 });
});

// The same fixture as resolveScrollPosition's freeze-order test, through a native jump.
test('a native jump counts a Scene layer\'s dwell by which comes first, the freeze or the target', async ({
  page,
}) => {
  await page.goto('/fixtures/resolveFreezeOrder.html');

  for (const id of ['heading', 'above']) {
    const arrival = await findArrivalScroll(page, id);

    // Above every freeze window, mid-dwell in the first scene, and past both.
    for (const from of [0, 1300, 4000]) {
      expect(await jumpTo(page, id, from, 'scrollIntoView'), `#${id} from ${from}`).toEqual({
        scroll: arrival,
        rectTop: 0,
      });
    }
  }
});

// An engine drops a scroll-margin-top value it finds too long, leaving every jump uncorrected.
// findArrivalScroll's pixel-by-pixel scan is slow through this much nesting in WebKit, so arrival
// is checked at the landing spot instead: the target is at the top there, and a pixel earlier it
// isn't.
test('a native jump past many Scene layers still lands exactly on target', async ({ page }) => {
  await page.goto('/fixtures/manyScenes.html');

  const landed = await jumpTo(page, 'target', 0, 'scrollIntoView');
  const topOnePixelEarlier = await page.evaluate((scroll) => {
    window.scrollTo(0, scroll - 1);

    return document.getElementById('target')!.getBoundingClientRect().top;
  }, landed.scroll);

  expect(landed.rectTop).toBe(0);
  expect(topOnePixelEarlier).toBeGreaterThan(0);
});

// Asked to stop 80px down, #nearTop gets there 60px before .topScene freezes rather than 20px
// after, so that scene's dwell stops counting. Only a decision made in CSS sees that without a
// refresh().
test('--sst-scroll-margin-top-offset decides which Scene layers count, without a refresh() call', async ({
  page,
}) => {
  await page.goto('/fixtures/resolveFreezeOrder.html');
  await page.evaluate(() => {
    document.getElementById('nearTop')!.style.setProperty('--sst-scroll-margin-top-offset', '80px');
  });

  const arrival = await findArrivalScroll(page, 'nearTop', 80);

  expect(await jumpTo(page, 'nearTop', 0, 'scrollIntoView')).toEqual({
    scroll: arrival,
    rectTop: 80,
  });
});

// --sst-scroll-margin-top-offset inherits like any other custom property, so setting it once on
// the shared container applies it to every target inside, without repeating it per element.
test('--sst-scroll-margin-top-offset applies to every target when set once on an ancestor', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  await page.evaluate(() => {
    document.querySelector('.container__inner')?.setAttribute(
      'style',
      '--sst-scroll-margin-top-offset: 20px',
    );
  });

  for (const id of ['beforeScene1', 'afterScene1', 'afterScene2']) {
    const arrival = await findArrivalScroll(page, id);
    const landed = await jumpTo(page, id, 0, 'anchorClick');

    expect(landed, `#${id}`).toEqual({ scroll: (arrival ?? 0) - 20, rectTop: 20 });
  }
});

// The --sst-scroll-margin-top-offset tests above jump from 0. An offset set on the whole page has
// to combine with the dwell correction on a jump started mid-dwell too.
test('--sst-scroll-margin-top-offset combines correctly with the dwell correction on a jump started mid-dwell', async ({
  page,
}) => {
  await page.goto('/fixtures/scrollMargin.html');

  await page.evaluate(() => {
    document.documentElement.style.setProperty('--sst-scroll-margin-top-offset', '20px');
  });

  const scene1 = await page.evaluate(() =>
    (window as never as { __scene1FreezeWindow: () => { start: number; end: number } })
      .__scene1FreezeWindow());
  const midDwell = Math.round((scene1.start + scene1.end) / 2);
  const arrival = await findArrivalScroll(page, 'afterScene1');
  const landed = await jumpTo(page, 'afterScene1', midDwell, 'anchorClick');

  expect(landed).toEqual({ scroll: (arrival ?? 0) - 20, rectTop: 20 });
});

interface NestedStickySweep {
  out: { y: number; height: number; tops: number[]; points: number[] }[];
  demoted: number;
}

interface NestedStickyWindow {
  __sweep: (positions: number[]) => Promise<NestedStickySweep>;
  __maxScroll: () => number;
  __probe: () => { start: number; end: number; onRefreshTop: number; plain: number[] };
  __demoted: () => HTMLElement[];
  __sticky: { refresh(): void; destroy(): void };
  __gsapRefresh: () => void;
  __probeRefreshes: () => number;
}

// Scrolls through the page in `count` odd-sized steps, one frame each. 50 steps catch what 150
// do, down to a demotion boundary 30px into a sticky range; 30 steps miss some.
const sweepNestedSticky = async (page: Page, query: string, count: number) => {
  await page.goto(`/fixtures/nestedSticky.html?${query}`);

  return page.evaluate(async (steps) => {
    const w = window as never as NestedStickyWindow;
    const stride = Math.floor(w.__maxScroll() / steps) | 1;
    const positions: number[] = [];

    for (let y = 0; y <= w.__maxScroll(); y += stride) positions.push(y);

    return w.__sweep(positions);
  }, count);
};

// Demoting a far sticky element to relative at the offset sticky would give it must leave every
// position and the paint order exactly as full sticky has them. The demoted count keeps the
// comparison from passing with nothing demoted.
// pinEnd=+=20000 runs the inner pin's range to the page's end, which every wrapper above it would
// carry past the end if moved down; important=1 holds a pin trigger sticky against the static
// measurement, and importantTop=1 gives it a top the library didn't write, both of which leave it
// unmodeled; authorTop=auto leaves the author sticky element with no inset, which never sticks;
// transition puts one on the pin triggers and the library's wrappers, which would make a demotion
// slide, !important or not.
for (const layout of [
  'scenes',
  'pincover',
  'author',
  'author&authorTop=auto',
  'pincover&pinEnd=%2B%3D20000',
  'pincover&important=1',
  'pincover&importantTop=1',
  'scenes&transition=all%201s%20!important',
  'pincover&transition=all%201s',
]) {
  test(`nestedStickyOptimization moves nothing on the ${layout} layout`, async ({ page }) => {
    test.slow();

    const on = await sweepNestedSticky(page, `layout=${layout}&mode=always`, 50);
    const off = await sweepNestedSticky(page, `layout=${layout}&mode=off`, 50);

    expect(on.demoted).toBeGreaterThan(0);
    expect(off.demoted).toBe(0);
    expect(on.out.map(({ y }) => y)).toEqual(off.out.map(({ y }) => y));
    expect(on.out.map(({ height }) => height)).toEqual(off.out.map(({ height }) => height));

    const worst = Math.max(...on.out.flatMap(({ tops }, i) =>
      tops.map((top, j) => Math.abs(top - off.out[i].tops[j]))));

    expect(worst).toBeLessThan(0.5);
    expect(on.out.map(({ points }) => points)).toEqual(off.out.map(({ points }) => points));
  });
}

test('nestedStickyOptimization leaves a sticky element inside a scroll box alone', async ({ page }) => {
  const on = await sweepNestedSticky(page, 'layout=author&mode=always', 40);

  expect(on.demoted).toBeGreaterThan(0);
  expect(await page.locator('.scrollBox header').evaluate((el) => el.style.cssText)).toBe('');
});

// 'auto' is the library's call; today that's WebKit at 7 or more nested sticky levels.
test('nestedStickyOptimization auto turns on only on WebKit', async ({ page, browserName }) => {
  const on = await sweepNestedSticky(page, 'layout=scenes&mode=auto&n=8', 20);

  if (browserName === 'webkit') expect(on.demoted).toBeGreaterThan(0);
  else expect(on.demoted).toBe(0);
});

// GSAP measures every trigger at scroll 0 inside its own refresh, so a refresh from mid-page has
// to show it the layout full sticky has there, then put the current scroll's state back before
// onRefresh runs, also for a refresh() called from onRefresh. With no result handed to
// ScrollTrigger.create(), that refresh can't be told apart, so nothing is demoted at all.
for (const [created, reenter] of [[true, false], [true, true], [false, false]]) {
  test(`a GSAP refresh from mid-page measures the same with nestedStickyOptimization on${created ? '' : ', no result created'}${reenter ? ', refresh() from onRefresh' : ''}`, async ({
    page,
  }) => {
    const measure = async (mode: string) => {
      // GSAP's own refreshes run by the end of load, which goto waits for.
      await page.goto(`/fixtures/nestedSticky.html?layout=pincover&mode=${mode}&create=${created ? 1 : 0}&reenter=${reenter ? 1 : 0}`);

      return page.evaluate(async () => {
        const w = window as never as NestedStickyWindow;

        window.scrollTo(0, 3000);
        await new Promise((resolve) => requestAnimationFrame(resolve));

        const before = w.__probeRefreshes();

        w.__gsapRefresh();

        const sameTask = w.__demoted().length;
        const { out } = await w.__sweep([window.scrollY]);

        return {
          probe: w.__probe(),
          tops: out[0].tops,
          sameTask,
          refreshes: w.__probeRefreshes() - before,
        };
      });
    };

    const on = await measure('always');
    const off = await measure('off');

    // __gsapRefresh() is the only GSAP refresh the measurement sees.
    expect([on.refreshes, off.refreshes]).toEqual([1, 1]);
    expect(on.probe).toEqual(off.probe);

    if (created) expect(on.sameTask).toBeGreaterThan(0);
    else expect(on.sameTask).toBe(0);

    on.tops.forEach((top, i) => expect(Math.abs(top - off.tops[i])).toBeLessThan(0.5));
  });
}

// A pin trigger is the page's own element: a demotion would stay on it, under the page's CSS.
test('nestedStickyOptimization never demotes a pin trigger, and destroy() gives it back as it was', async ({ page }) => {
  await sweepNestedSticky(page, 'layout=pincover&mode=always', 2);

  const before = await page.evaluate(async () => {
    const w = window as never as NestedStickyWindow;
    const pin = document.getElementById('pinOut')!;

    await w.__sweep([0]);

    const atZero = pin.style.position;
    const demoted = w.__demoted().length;

    w.__sticky.destroy();

    return { atZero, demoted, after: pin.style.cssText };
  });

  // The wrappers around it are demoted at 0.
  expect(before.demoted).toBeGreaterThan(0);
  expect(before.atZero).toBe('sticky');
  expect(before.after).toBe('z-index: 3;');
});

// Without demotion, WebKit takes seconds to lay out 16 nested sticky levels once (13.8s measured).
test('16 nested Scene layers load quickly with nestedStickyOptimization always', async ({ page }) => {
  await page.goto('/fixtures/nestedSticky.html?layout=scenes&mode=always&n=16');

  const elapsed = await page.evaluate(async () => {
    const w = window as never as NestedStickyWindow;
    const t0 = performance.now();

    w.__sticky.refresh();
    await w.__sweep([1500, 4000]);

    return performance.now() - t0;
  });

  expect(elapsed).toBeLessThan(2000);
});

// A cover's 'max' or outside end takes a second pass, whose reads saw every wrapper sticky.
for (const coverEnd of ['max', 'outside']) {
  test(`16 nested Scene layers with a cover's ${coverEnd} end load quickly with nestedStickyOptimization always`, async ({ page }) => {
    await page.goto(`/fixtures/nestedSticky.html?layout=pincover&mode=always&n=16&coverEnd=${coverEnd}`);

    const elapsed = await page.evaluate(async () => {
      const w = window as never as NestedStickyWindow;
      const t0 = performance.now();

      w.__sticky.refresh();
      await w.__sweep([1500, 4000]);

      return performance.now() - t0;
    });

    expect(elapsed).toBeLessThan(2000);
  });
}

// #card1's window, if it has a layer, then the tops of the sections shown at every 100px of scroll.
const readHiddenLayers = (page: Page) => page.evaluate(() => {
  const sections = Array.from(document.querySelectorAll('section'))
    .filter((section) => section.offsetHeight > 0);
  const max = document.documentElement.scrollHeight - window.innerHeight;
  const card1 = (window as unknown as HiddenLayersWindow).__card1();
  const read = [`card1 ${card1?.start}-${card1?.end}`];

  for (let scroll = 0; scroll <= max; scroll += 100) {
    window.scrollTo(0, scroll);
    read.push(`${scroll}: ${sections.map((section) =>
      `${section.id} ${Math.round(section.getBoundingClientRect().top)}`).join(', ')}`);
  }

  return read;
});

interface HiddenLayersWindow {
  __card1: () => { start: number; end: number } | undefined;
  __progress: (id: string) => number;
  __refresh: () => void;
  __refreshedAt: () => number | null;
}

// A hidden trigger measures at 0, so its layer froze the page from the top: a Scene for its dwell,
// and a cover's wrapper the sections before it for good.
for (const [layers, query] of [['next to others', ''], ['alone', 'only&']]) {
  test(`layers hold nothing while a breakpoint hides their sections (${layers})`, async ({ page }) => {
    const load = async (width: number, extra = '') => {
      await page.setViewportSize({ width, height: 720 });
      await page.goto(`/fixtures/hiddenLayers.html?${query}${extra}`);

      return readHiddenLayers(page);
    };

    const narrow = await load(600, 'without');
    const wide = await load(1000);

    expect(await load(600)).toEqual(narrow);

    // While held, #card1 is carried down the page, which a link to it leaves out.
    const fromTop = await jumpTo(page, 'card1', 0, 'scrollIntoView');

    expect(await jumpTo(page, 'card1', fromTop.scroll + 900, 'scrollIntoView')).toEqual(fromTop);

    for (const [width, expected] of [[1000, wide], [600, narrow]] as const) {
      await page.setViewportSize({ width, height: 720 });
      await expect.poll(() => page.evaluate(() =>
        (window as unknown as HiddenLayersWindow).__refreshedAt())).toBe(width);
      expect(await readHiddenLayers(page), `at ${width}px`).toEqual(expected);
    }
  });
}

// An animation on something still shown (a title fading in, say) would otherwise never play, or
// never finish where the window it had lies past the end of the shorter page.
for (const from of [600, 1000]) {
  test(`a layer whose section a breakpoint hides still runs its animation (loaded at ${from}px)`, async ({ page }) => {
    const progress = () => page.evaluate(() =>
      (window as unknown as HiddenLayersWindow).__progress('wideScene'));

    await page.setViewportSize({ width: from, height: 720 });
    await page.goto('/fixtures/hiddenLayers.html');
    await page.setViewportSize({ width: 600, height: 720 });
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as HiddenLayersWindow).__refreshedAt())).toBe(600);
    expect(await progress()).toBe(0);
    await page.evaluate(() => window.scrollTo(0, 100));
    await expect.poll(progress).toBe(1);
  });
}

// Hidden, #scene must not count as before its window: its scrub would show it, the next refresh
// would find it shown, past its window, and hide it.
test('a section its own scrub hides stays hidden over refreshes', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 720 });
  await page.goto('/fixtures/hiddenLayers.html?hidesItself');

  const states = await page.evaluate(async () => {
    const win = window as unknown as HiddenLayersWindow;
    const frame = () => new Promise(requestAnimationFrame);
    const seen: string[] = [];

    window.scrollTo(0, 3500);
    await frame();
    await frame();

    for (let i = 0; i < 4; i += 1) {
      win.__refresh();
      await frame();
      await frame();
      seen.push(`${document.getElementById('scene')!.style.display} ${win.__progress('scene')} ${window.scrollY}`);
    }

    return seen;
  });

  expect(states).toEqual(Array.from({ length: 4 }, () => 'none 1 3500'));
});

// matchMediaCover.html's record: base's next sibling as each setup saw it, and what threw.
interface MatchMediaWindow {
  __matchMedia: { seen: (string | null)[]; errors: string[] };
}

// gsap.matchMedia kills the old breakpoint's triggers and runs the next setup in the same task.
// A cover wrapper left in place until the deferred rebuild hid base's next sibling from that setup,
// so createOverlapScroll's default cover wasn't found and an explicit one wasn't base's sibling.
for (const explicit of [false, true]) {
  test(`a matchMedia switch re-creates an overlap on the same trigger (${explicit ? 'explicit' : 'default'} cover)`, async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 720 });
    await page.goto(`/fixtures/matchMediaCover.html${explicit ? '?explicit' : ''}`);

    const read = () => page.evaluate(() => (window as never as MatchMediaWindow).__matchMedia);

    await expect.poll(async () => (await read()).seen.length).toBe(1);
    await page.setViewportSize({ width: 600, height: 720 });
    await expect.poll(async () => (await read()).seen.length).toBe(2);
    await page.setViewportSize({ width: 1000, height: 720 });
    await expect.poll(async () => (await read()).seen.length).toBe(3);

    expect(await read()).toEqual({ seen: ['cover', 'cover', 'cover'], errors: [] });

    // base holds with its bottom on the viewport's ('bottom bottom'), top at -280px, while cover
    // scrolls over it.
    const baseTop = await page.evaluate(async () => {
      window.scrollTo(0, 580);
      await new Promise(requestAnimationFrame);

      return document.querySelector('.base')!.getBoundingClientRect().top;
    });

    expect(baseTop).toBeCloseTo(720 - 1000, 0);

    // One wrapper around base, none left over from the earlier breakpoints.
    const shape = await page.evaluate(() => {
      const root = document.querySelector('.root')!;

      return {
        wrapperParent: document.querySelector('.base')!.parentElement!.parentElement === root,
        rootChildren: root.children.length,
      };
    });

    expect(shape).toEqual({ wrapperParent: true, rootChildren: 3 });
  });
}

// coverAfterBuild.html's reading: the cover layer's window and each listed element's
// position/z-index.
interface CoverAfterBuild {
  cover: [number, number];
  lifted: string[];
}

const loadCoverAfterBuild = async (page: Page, query: string) => {
  await page.goto(`/fixtures/coverAfterBuild.html?${query}`);

  return page.evaluate(() => (
    window as never as { __run: () => Promise<CoverAfterBuild> }
  ).__run());
};

// Each layout comes out the same whichever registers first.
for (const order of ['coverFirst', 'coverLast']) {
  test(`a cover next to a pin keeps its window and lift after the pin's kill (${order})`, async ({ page }) => {
    // base's bottom meets the viewport's at -120 and cover's top reaches 0 at 600.
    expect(await loadCoverAfterBuild(page, `layout=pinKill&order=${order}`)).toEqual({
      cover: [-120, 600],
      lifted: ['relative/1', 'relative/1'],
    });
  });

  test(`a cover next to a pin with a top margin ends where the pin arrives (${order})`, async ({ page }) => {
    expect(await loadCoverAfterBuild(page, `layout=pinMargin&order=${order}`)).toEqual({
      cover: [-120, 640],
      lifted: ['relative/1'],
    });
  });

  test(`a cover on another instance's root is the element after it (${order})`, async ({ page }) => {
    // .inner holds three 400px sections and the Scene's 300px dwell, and starts at 600.
    expect(await loadCoverAfterBuild(page, `layout=nestedRoot&order=${order}`)).toEqual({
      cover: [1080, 2100],
      lifted: ['relative/1'],
    });
  });
}

// The common shape: a pin on wide viewports only, its cover on every one.
test('a cover keeps its window and lift once a matchMedia switch reverts the pin next to it', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 720 });

  const wide = await loadCoverAfterBuild(page, 'layout=matchMedia');

  await page.setViewportSize({ width: 600, height: 720 });
  // The revert unwraps the pin.
  await page.waitForFunction(() => document.querySelector('.pin')!.parentElement!.classList.contains('root'));

  const narrow = await page.evaluate(() => (
    window as never as { __read: () => Promise<CoverAfterBuild> }
  ).__read());

  expect(wide).toEqual({ cover: [-120, 600], lifted: ['relative/1'] });
  expect(narrow).toEqual(wide);
});

// matchMediaNewInstance.html's record, read after each switch settles.
interface MatchMediaNewInstanceState {
  setups: number;
  errors: string[];
  rootConnected: boolean;
  documentHeight: number;
  scrollMarginTop: string | null;
}

// Each setup builds its own instance and never destroys it. The previous instance's teardown took
// the new one's wrappers, and root with them, out of the document on the second switch, and each
// instance read the one before's scroll-margin-top as the author's own.
test('a matchMedia switch with a new instance per setup keeps the layout of the first visit', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 720 });
  await page.goto('/fixtures/matchMediaNewInstance.html');

  const read = () => page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    return (window as never as { __matchMediaNewInstance: () => MatchMediaNewInstanceState })
      .__matchMediaNewInstance();
  });
  const states: MatchMediaNewInstanceState[] = [];

  for (const [index, width] of [1000, 600, 1000, 600].entries()) {
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(async () => (await read()).setups).toBe(index + 1);
    states.push(await read());
  }

  expect(states.map(({ errors, rootConnected }) => ({ errors, rootConnected }))).toEqual(
    Array(4).fill({ errors: [], rootConnected: true }),
  );
  expect(states[2].documentHeight).toBe(states[0].documentHeight);
  expect(states[3].documentHeight).toBe(states[1].documentHeight);
  expect(states[2].scrollMarginTop).toBe(states[0].scrollMarginTop);
  expect(states[3].scrollMarginTop).toBe(states[1].scrollMarginTop);
});

// killRefreshAnchor.html's hooks.
interface KillRefreshAnchorWindow {
  __ready: boolean;
  __scrollTo: (y: number, hold?: boolean) => Promise<number>;
  __killAndRefresh: (killAll: boolean) => Promise<{
    sameTask: { tailTop: number; plainStart: number | null };
    settled: { tailTop: number; scrollY: number };
  }>;
  __kill: (killAll: boolean) => Promise<{
    paddingsInTask: number;
    sameTask: number;
    settled: { tailTop: number; scrollY: number };
  }>;
  __killFirst: (atRest: boolean) => Promise<{
    scrolling: boolean;
    progress: number;
    held: { tailTop: number; scrollY: number };
    settled: { tailTop: number; scrollY: number; progress: number };
  }>;
  __recreateSecond: () => Promise<{
    progress: number;
    settled: { tailTop: number; scrollY: number; progress: number };
  }>;
  __state: () => { tailTop: number; scrollY: number };
}

const openKillRefreshAnchor = async (
  page: Page,
  end?: string,
  optimization?: string,
  noAnchor = false,
) => {
  const params = new URLSearchParams();

  if (end) params.set('end', end);

  if (optimization) params.set('optimization', optimization);

  if (noAnchor) params.set('noanchor', '');

  const query = params.size ? `?${params}` : '';

  await page.goto(`/fixtures/killRefreshAnchor.html${query}`);
  await page.waitForFunction(() => (window as never as KillRefreshAnchorWindow).__ready);
};

// The rebuild takes the killed dwell off above the viewport. The browser's anchoring keeps the
// content in place, unless GSAP scrolls back to the number it recorded before. 'always' turns
// dormancy on in every engine.
for (const optimization of ['auto', 'always']) {
  test(`a kill and a ScrollTrigger.refresh() in the same task keep the content in place (nestedStickyOptimization ${optimization})`, async ({ page }) => {
    await openKillRefreshAnchor(page, undefined, optimization);

    const before = await page.evaluate(
      () => (window as never as KillRefreshAnchorWindow).__scrollTo(2500),
    );
    const result = await page.evaluate(
      () => (window as never as KillRefreshAnchorWindow).__killAndRefresh(false),
    );

    expect(result.sameTask.tailTop).toBeCloseTo(before, 0);
    expect(result.settled.tailTop).toBeCloseTo(before, 0);
    // s1's and s2's dwell (2 x 200) are gone above the viewport.
    expect(result.settled.scrollY).toBeCloseTo(2100, 0);
  });
}

// Without the browser's anchoring, the record GSAP scrolls back to is the only thing that keeps
// the content in place.
test('a kill and a ScrollTrigger.refresh() in the same task keep the content in place without scroll anchoring', async ({ page }) => {
  await openKillRefreshAnchor(page, undefined, undefined, true);

  const before = await page.evaluate(
    () => (window as never as KillRefreshAnchorWindow).__scrollTo(2500),
  );
  const result = await page.evaluate(
    () => (window as never as KillRefreshAnchorWindow).__killAndRefresh(false),
  );

  expect(result.settled.tailTop).toBeCloseTo(before, 0);
  expect(result.settled.scrollY).toBeCloseTo(2100, 0);
});

// With no GSAP refresh to scroll back, the library scrolls itself, where the browser's anchoring
// hasn't already kept the content.
for (const noAnchor of [false, true]) {
  for (const killAll of [false, true]) {
    test(`${killAll ? 'the last kill' : 'a kill'} with no GSAP refresh in the task keeps the content in place (scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
      await openKillRefreshAnchor(page, undefined, undefined, noAnchor);

      const before = await page.evaluate(
        () => (window as never as KillRefreshAnchorWindow).__scrollTo(2500),
      );
      const result = await page.evaluate(
        (all) => (window as never as KillRefreshAnchorWindow).__kill(all),
        killAll,
      );

      // At rest, the last kill tears down and keeps the content within its task; the others wait
      // for the batch.
      if (killAll) {
        expect(result.paddingsInTask).toBe(0);
        expect(result.sameTask).toBeCloseTo(before, 0);
      }

      expect(result.settled.tailTop).toBeCloseTo(before, 0);
      // Two or all three 200px dwells are gone above the viewport.
      expect(result.settled.scrollY).toBeCloseTo(killAll ? 1900 : 2100, 0);
    });
  }
}

// s2 freezes over 800-1000 and is halfway through at 900. Without s1's dwell above it the freeze
// runs 600-800, so the scroll lands at 700, where the tail below the container sits as before.
// A kill while scrolling leaves everything as it is until the scroll stops: a scroll then would
// stop a fling.
for (const atRest of [true, false]) {
  for (const noAnchor of [false, true]) {
    test(`a kill ${atRest ? 'at rest' : 'while scrolling'} mid-freeze keeps the scroll's progress through that freeze (scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
      await openKillRefreshAnchor(page, undefined, undefined, noAnchor);

      const before = await page.evaluate(
        (hold) => (window as never as KillRefreshAnchorWindow).__scrollTo(900, hold),
        !atRest,
      );
      const result = await page.evaluate(
        (rest) => (window as never as KillRefreshAnchorWindow).__killFirst(rest),
        atRest,
      );

      expect(result.scrolling).toBe(!atRest);
      expect(result.progress).toBeCloseTo(0.5, 2);

      if (!atRest) {
        expect(result.held.tailTop).toBeCloseTo(before, 0);
        expect(result.held.scrollY).toBeCloseTo(900, 0);
      }

      expect(result.settled.tailTop).toBeCloseTo(before, 0);
      expect(result.settled.scrollY).toBeCloseTo(700, 0);
      expect(result.settled.progress).toBeCloseTo(0.5, 2);
    });
  }
}

// s2 created again on its trigger brings the same dwell back, so the scroll stays at 900, halfway
// through its freeze, as with a GSAP pin reverted and created again.
for (const noAnchor of [false, true]) {
  test(`a freeze killed and created again in one task keeps its progress (scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
    await openKillRefreshAnchor(page, undefined, undefined, noAnchor);

    const before = await page.evaluate(
      () => (window as never as KillRefreshAnchorWindow).__scrollTo(900),
    );
    const result = await page.evaluate(
      () => (window as never as KillRefreshAnchorWindow).__recreateSecond(),
    );

    expect(result.progress).toBeCloseTo(0.5, 2);
    expect(result.settled.tailTop).toBeCloseTo(before, 0);
    expect(result.settled.scrollY).toBeCloseTo(900, 0);
    expect(result.settled.progress).toBeCloseTo(0.5, 2);
  });
}

// twoInstanceKill.html's hooks.
interface TwoInstanceKillWindow {
  __ready: boolean;
  __windows: () => [number, number][];
  __killBoth: () => Promise<{ scrollY: number; windows: [number, number][] }>;
}

// b2 freezes over 2600-3600. Without a1's dwell above and b3's inside it, it runs 2400-3200, so a
// scroll 850 or 950 into it keeps the 800 it has and lands at its end. The first layer handler in
// GSAP's refresh runs the other instance's catch-up before its own: b's in ab, before anything
// above it moves, and a's in ba, which scrolls up by a1's 200 under b's stale windows.
for (const order of ['ab', 'ba']) {
  for (const noAnchor of [false, true]) {
    for (const y of [3450, 3550]) {
      test(`a kill in each of two instances in one task keeps the lower one's progress (${order}, scroll ${y}, scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
        await page.goto(`/fixtures/twoInstanceKill.html?order=${order}${noAnchor ? '&noanchor' : ''}`);
        await page.waitForFunction(() => (window as never as TwoInstanceKillWindow).__ready);

        expect(await page.evaluate(() => (window as never as TwoInstanceKillWindow).__windows()))
          .toEqual([[2000, 2200], [2600, 3600], [4000, 4200]]);

        await page.evaluate((top) => window.scrollTo(0, top), y);

        const result = await page.evaluate(
          () => (window as never as TwoInstanceKillWindow).__killBoth(),
        );

        expect(result.windows.slice(0, 2)).toEqual([[1800, 2000], [2400, 3200]]);
        expect(result.scrollY).toBeCloseTo(3200, 0);
      });
    }
  }
}

// The refresh's own trip to 0 is no scroll to hold the kill's catch-up for.
for (const refresh of ['library', 'gsap']) {
  test(`a kill right after a ${refresh} refresh at rest keeps the content at once`, async ({ page }) => {
    await page.goto('/fixtures/killAfterTrip.html');
    await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);

    type FixtureWindow = Window & {
      __killAfterRefresh: (refresh: string) => Promise<{ counted: boolean; scrollY: number }>;
    };

    const result = await page.evaluate(
      (which) => (window as never as FixtureWindow).__killAfterRefresh(which),
      refresh,
    );

    // GSAP did count the trip, and the 300px dwell above came off in the kill's task.
    expect(result).toEqual({ counted: true, scrollY: 2200 });
  });
}

// With no layer left, no onRefreshInit runs refresh(), so the rebuild has to come from the kill.
// Past both killed layers' freezes, the content keeps its place without their 300px dwells.
for (const order of ['ba', 'ab']) {
  test(`kills in two instances keep the content, one in a stuck element (${order})`, async ({ page }) => {
    await page.goto(`/fixtures/killAcrossStuck.html?order=${order}`);
    await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);

    type FixtureWindow = Window & { __killAt: (scroll: number) => Promise<number> };

    const kept = await page.evaluate(
      (scroll) => (window as never as FixtureWindow).__killAt(scroll),
      2500,
    );

    expect(kept).toBe(1900);
  });
}

test('a GSAP refresh in the kill\'s task measures the layout without the killed layers', async ({ page }) => {
  await openKillRefreshAnchor(page);

  const result = await page.evaluate(
    () => (window as never as KillRefreshAnchorWindow).__killAndRefresh(true),
  );

  // The tail sits at 200 + 3 x 400 with no dwell left.
  expect(result.sameTask.plainStart).toBeCloseTo(1400, 0);
  expect(result.sameTask.tailTop).toBeCloseTo(1400, 0);
});

// A resize changes a viewport-relative dwell above the viewport too, and GSAP keeps its recorded
// scroll then.
test('a resize refresh keeps GSAP\'s recorded scroll when the dwell above changes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openKillRefreshAnchor(page, '+=50%');
  await page.evaluate(() => (window as never as KillRefreshAnchorWindow).__scrollTo(2500));
  await page.setViewportSize({ width: 1280, height: 900 });

  const state = () => page.evaluate(() => (window as never as KillRefreshAnchorWindow).__state());

  // The dwell above grows by 3 x 90 and the scroll stays at GSAP's number.
  await expect.poll(async () => (await state()).tailTop).toBeCloseTo(250, 0);
  expect((await state()).scrollY).toBeCloseTo(2500, 0);
});

// At 1150 the last layer's padding is in view, below s3.
test('content added at the end of the shared container leaves what\'s in view in place', async ({ page }) => {
  await openKillRefreshAnchor(page);
  await page.evaluate(() => (window as never as KillRefreshAnchorWindow).__scrollTo(1150));

  const top = await page.evaluate(async () => {
    document.querySelector('.root')!.append(document.createElement('section'));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    return document.querySelector('.s3')!.getBoundingClientRect().top;
  });

  expect(top).toBe(250);
});

// selfKill.html's hooks.
interface SelfKillWindow {
  __ready: boolean;
  __scrollSteps: (steps: number, by: number) => Promise<{ tops: number[]; kills: string[] }>;
}

// Each layer kills itself in onLeave, mid-scroll. The tail below the layers moves with every
// step and never jumps when a kill takes a dwell off above it.
for (const noAnchor of [false, true]) {
  test(`a layer that kills itself while scrolling leaves the content where the scroll put it (scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
    await page.goto(`/fixtures/selfKill.html${noAnchor ? '?noanchor' : ''}`);
    await page.waitForFunction(() => (window as never as SelfKillWindow).__ready);

    const { tops, kills } = await page.evaluate(
      () => (window as never as SelfKillWindow).__scrollSteps(30, 100),
    );
    const steps = tops.slice(1).map((top, i) => Math.round(top - tops[i]));

    expect(kills).toEqual(['.s1', '.s2', '.s3']);
    expect(steps).toEqual(steps.map(() => -100));
  });
}

// killKeepsState.html's hooks.
interface KillKeepsStateWindow {
  __ready: () => boolean;
  __run: () => Promise<{ killed: boolean; loads: number; focused: boolean; rootMoves: number }>;
}

// iframeLoad.html's result.
interface IframeLoadResult {
  errors: string[];
  rowChildren: number;
  range: number[] | null;
  tail: number[];
  scroll: number;
  toggles: boolean[];
  loads: number;
  frameKept: [boolean, boolean] | null;
  focused: boolean;
  readyAtBuild: DocumentReadyState;
  readyAtRebuild: DocumentReadyState | null;
}

// held keeps each frame's response back until the page releases it (see iframeLoad.html), so the
// document's load waits on the frame however long the page takes to build.
const loadIframeLoad = async (page: Page, query: string, held = false) => {
  const pageErrors: string[] = [];
  const releases = new Map<string, () => void>();
  const released = (name: string) => new Promise<void>((resolve) => releases.set(name, resolve));
  const holds = { frame: released('frame'), outer: released('outer') };

  await page.exposeBinding('__release', (_source, name: string) => releases.get(name)?.());

  if (held) {
    await page.route('**/fixtures/iframeLoadFrame.html', async (route) => {
      await holds.frame;
      await route.continue();
    });
    await page.route(/iframeLoadFrame\.html\?outer$/, async (route) => {
      await holds.outer;
      await route.continue();
    });
  }

  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`/fixtures/iframeLoad.html?${query}`);
  await page.waitForFunction(() => (window as never as { __result?: IframeLoadResult }).__result);

  const result = await page.evaluate(() =>
    (window as never as { __result: IframeLoadResult }).__result);

  return { ...result, errors: [...result.errors, ...pageErrors] };
};

// Moving a subtree whose iframe the document's load still waits for fires window load inside the
// move, where GSAP refreshes.
for (const impl of ['pin', 'scene']) {
  for (const ms of [50, 300]) {
    test(`a ${impl} built ${ms} ms in, while an iframe inside it loads, is built once with the values it has without one`, async ({
      page,
      context,
    }) => {
      const result = await loadIframeLoad(page, `impl=${impl}&ms=${ms}`, true);
      const reference = await loadIframeLoad(await context.newPage(), `impl=${impl}&noframe`);

      expect(result.readyAtBuild).toBe('interactive');
      expect(result.errors).toEqual([]);
      expect(result.rowChildren).toBe(2);
      expect(result.range).toEqual(reference.range);
      expect(result.tail).toEqual(reference.tail);
      // A Scene's dwell above keeps the content in place, past 1000.
      expect(result.scroll).toBe(reference.scroll);
      expect(result.toggles).toEqual(reference.toggles);
    });
  }
}

// Adding a layer rebuilds the nesting, which moves the frame again.
for (const impl of ['pin', 'scene']) {
  test(`a layer added to a ${impl} while an iframe inside it loads rebuilds once with the values it has without one`, async ({
    page,
    context,
  }) => {
    const result = await loadIframeLoad(page, `impl=${impl}&rebuild`, true);
    const reference = await loadIframeLoad(await context.newPage(), `impl=${impl}&rebuild&noframe`);

    // The first frame was still loading when the layer came.
    expect(result.readyAtRebuild).toBe('interactive');
    expect(result.errors).toEqual([]);
    expect(result.rowChildren).toBe(2);
    expect(result.range).toEqual(reference.range);
    expect(result.tail).toEqual(reference.tail);
    expect(result.scroll).toBe(reference.scroll);
    expect(result.toggles).toEqual(reference.toggles);
  });
}

// moveBefore() moves the subtree without reloading the iframe or dropping focus. WebKit has
// none, and a plain move reloads the frame.
for (const impl of ['pin', 'scene']) {
  test(`building a ${impl} keeps an iframe and focus inside it where the browser has moveBefore()`, async ({
    page,
    browserName,
  }) => {
    const result = await loadIframeLoad(page, `impl=${impl}&afterLoad`);
    const atomic = await page.evaluate(() => 'moveBefore' in Element.prototype);

    expect(atomic).toBe(browserName !== 'webkit');
    expect(result.errors).toEqual([]);
    // A plain move blurs the input and replaces the frame's window at once.
    expect(result.focused).toBe(atomic);
    expect(result.frameKept).toEqual([atomic, atomic]);

    if (!atomic) {
      const loads = () => (window as never as { __loads: () => number }).__loads();

      // The reload's load comes later.
      await page.waitForFunction(loads);
      expect(await page.evaluate(loads)).toBe(1);
    }
  });
}

// Another layer's kill, or s1's own mid-scroll (onLeave, once: true), leaves s3's iframe loaded
// once and its input focused, as GSAP's own pins do: the killed level stays in place. So does
// killing the last Scene layer while a cover or a pin stays.
for (const [mode, name] of [
  ['', 'killing another layer'],
  ['self', 'a layer killing itself in onLeave'],
  ['once', 'a once: true layer'],
  ['cover', 'killing the last Scene layer with a cover left'],
  ['pin', 'killing the last Scene layer with a pin left'],
]) {
  test(`${name} keeps an iframe and focus inside the container`, async ({ page }) => {
    await page.goto(`/fixtures/killKeepsState.html${mode ? `?${mode}` : ''}`);
    await page.waitForFunction(() => (window as never as KillKeepsStateWindow).__ready());

    const result = await page.evaluate(() => (window as never as KillKeepsStateWindow).__run());

    expect(result).toEqual({ killed: true, loads: 1, focused: true, rootMoves: 0 });
  });
}

// revertMidScroll.html's hooks.
interface RevertMidScrollWindow {
  __ready: boolean;
  __scrollAndRerun: (steps: number, by: number) => Promise<{
    moves: number[];
    scrolling: boolean;
    libraryScrolls: string[];
  }>;
  __rerunAtRest: (rerun: boolean) => Promise<number>;
  __rest: () => Promise<void>;
}

// The revert's kills wait for the end of the scroll, and the new instance takes the old one's
// structure down first. Keeping the content there would scroll mid-fling and shift the content by
// the dwell the new setup puts back; left alone, as GSAP's own pins are, nothing moves.
for (const destroy of [false, true]) {
  for (const noAnchor of [false, true]) {
    test(`a setup run again mid-scroll${destroy ? ' after destroy()' : ''} leaves the content and the scroll alone (scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
      const params = [destroy && 'destroy', noAnchor && 'noanchor'].filter(Boolean).join('&');

      await page.goto(`/fixtures/revertMidScroll.html${params ? `?${params}` : ''}`);
      await page.waitForFunction(() => (window as never as RevertMidScrollWindow).__ready);
      await page.evaluate(() => window.scrollTo(0, 2500));
      // So the steps below start their own scroll.
      await page.evaluate(() => (window as never as RevertMidScrollWindow).__rest());

      const { moves, scrolling, libraryScrolls } = await page.evaluate(
        () => (window as never as RevertMidScrollWindow).__scrollAndRerun(20, 20),
      );

      expect(scrolling).toBe(true);
      expect(moves).toEqual(moves.map(() => -20));
      expect(libraryScrolls).toEqual([]);
    });
  }
}

// At rest the last kill keeps the content, unless the setup runs again in the same task and puts
// the dwell back. Every 200px dwell is above the viewport here.
for (const destroy of [false, true]) {
  for (const rerun of [true, false]) {
    if (!destroy && !rerun) continue;

    for (const noAnchor of [false, true]) {
      test(`a setup ${rerun ? 'run again' : 'reverted'} at rest${destroy ? ' with destroy()' : ''} leaves the content in place (scroll anchoring ${noAnchor ? 'off' : 'on'})`, async ({ page }) => {
        const params = [destroy && 'destroy', noAnchor && 'noanchor'].filter(Boolean).join('&');

        await page.goto(`/fixtures/revertMidScroll.html${params ? `?${params}` : ''}`);
        await page.waitForFunction(() => (window as never as RevertMidScrollWindow).__ready);
        await page.evaluate(() => window.scrollTo(0, 2500));

        const shift = await page.evaluate(
          (again) => (window as never as RevertMidScrollWindow).__rerunAtRest(again),
          rerun,
        );

        expect(shift).toBe(0);
      });
    }
  }
}

// matchMediaNested.html's setup and GSAP refresh counts.
interface MatchMediaNestedWindow {
  __setups: number;
  __refreshes: number;
}

// The switch rebuilds every layer inside GSAP's refresh. A layout read before dormancy demoted
// them again froze WebKit for over 25s at 20 nested levels.
for (const scroll of [1500, 3000]) {
  test(`a matchMedia switch at ${scroll}px over 20 nested Scene layers finishes quickly`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/fixtures/matchMediaNested.html');
    await page.waitForFunction(() => (window as never as MatchMediaNestedWindow).__setups === 1);
    await page.evaluate(async (y) => {
      window.scrollTo(0, y);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, scroll);

    const t0 = Date.now();

    await page.setViewportSize({ width: 600, height: 720 });
    await page.waitForFunction(
      () => (window as never as MatchMediaNestedWindow).__setups === 2,
      null,
      { timeout: 10000 },
    );
    await page.evaluate(() => new Promise(requestAnimationFrame));

    expect(Date.now() - t0).toBeLessThan(5000);
  });
}

// Without scroll-driven animations (Safari before 26), the JS ramp made the same read, so any
// resize froze WebKit, breakpoint switch or not.
for (const width of [600, 1000]) {
  test(`a resize to ${width}px at 3000px over 20 nested Scene layers finishes quickly with the JS ramp`, async ({ page }) => {
    await forceJsRamp(page);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/fixtures/matchMediaNested.html');
    await page.waitForFunction(() => (window as never as MatchMediaNestedWindow).__setups === 1);

    const refreshes = await page.evaluate(async () => {
      window.scrollTo(0, 3000);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      return (window as never as MatchMediaNestedWindow).__refreshes;
    });
    const t0 = Date.now();

    await page.setViewportSize({ width, height: 720 });
    await page.waitForFunction(
      (before) => (window as never as MatchMediaNestedWindow).__refreshes > before,
      refreshes,
      { timeout: 10000 },
    );
    await page.evaluate(() => new Promise(requestAnimationFrame));

    expect(Date.now() - t0).toBeLessThan(5000);
  });
}

// layoutReads.html's hooks and its log of layout reads.
interface LayoutReadsWindow {
  __reads: { sticky: number; caller: string }[] | undefined;
  __layoutReads: {
    refreshes: () => number;
    refresh: () => void;
    killSomeAndRefresh: () => void;
    killSome: () => boolean;
    killAll: () => boolean;
    isScrolling: () => boolean;
  };
}

// A layout read while every wrapper is sticky is what nestedStickyOptimization exists to avoid:
// WebKit took over 25s for one at 16 nested levels. The table keeps a few levels near the scroll
// sticky, so a read seeing more than that sits between refresh()'s sticky writes and the table
// demoting them again.
for (const ramp of ['css', 'js']) {
  for (const [scenario, label] of [
    ['refresh', 'a refresh() call'],
    ['resize', 'a resize'],
    ['kill', 'a kill and ScrollTrigger.refresh()'],
    ['killSome', 'a kill\'s batch'],
    ['killAll', 'the last kill'],
    ['killSomeScrolling', 'a kill\'s batch held for the end of a scroll'],
    ['killAllScrolling', 'the last kill held for the end of a scroll'],
  ] as const) {
    test(`no layout read in ${label} sees every wrapper sticky (${ramp} scroll-margin ramp)`, async ({ page, browserName }) => {
      test.skip(browserName !== 'chromium', 'counts reads, which any engine would count the same');

      // A refresh() that threw partway would make fewer reads and could pass for the wrong reason.
      const errors: string[] = [];

      page.on('pageerror', (error) => errors.push(error.message));
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`/fixtures/layoutReads.html?ramp=${ramp}`);
      await page.waitForFunction(() => (window as never as LayoutReadsWindow).__layoutReads);

      const refreshes = await page.evaluate(async () => {
        const w = window as never as LayoutReadsWindow;

        window.scrollTo(0, 3000);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        w.__reads = [];

        return w.__layoutReads.refreshes();
      });

      if (scenario === 'refresh') {
        await page.evaluate(() => (window as never as LayoutReadsWindow).__layoutReads.refresh());
      } else if (scenario === 'kill') {
        await page.evaluate(
          () => (window as never as LayoutReadsWindow).__layoutReads.killSomeAndRefresh(),
        );
      } else if (scenario === 'killSome' || scenario === 'killAll') {
        // GSAP reports the scroll above for 200ms; a kill before then waits for it to stop.
        await page.waitForFunction(
          () => !(window as never as LayoutReadsWindow).__layoutReads.isScrolling(),
        );

        // Past the batch and the ScrollTrigger.refresh() it calls.
        const held = await page.evaluate(async (all) => {
          const w = window as never as LayoutReadsWindow;
          const scrolling = all ? w.__layoutReads.killAll() : w.__layoutReads.killSome();

          for (let i = 0; i < 50; i += 1) await Promise.resolve();

          return scrolling;
        }, scenario === 'killAll');

        expect(held).toBe(false);
      } else if (scenario === 'killSomeScrolling' || scenario === 'killAllScrolling') {
        const held = await page.evaluate(
          (all) => {
            const w = window as never as LayoutReadsWindow;

            return all ? w.__layoutReads.killAll() : w.__layoutReads.killSome();
          },
          scenario === 'killAllScrolling',
        );

        expect(held).toBe(true);
        // The held batch ends in a ScrollTrigger.refresh().
        await page.waitForFunction(
          (before) => (window as never as LayoutReadsWindow).__layoutReads.refreshes() > before,
          refreshes,
        );
      } else {
        await page.setViewportSize({ width: 1000, height: 720 });
        await page.waitForFunction(
          (before) => (window as never as LayoutReadsWindow).__layoutReads.refreshes() > before,
          refreshes,
        );
      }

      const reads = await page.evaluate(() => {
        const w = window as never as LayoutReadsWindow;
        const log = w.__reads!;

        w.__reads = undefined;

        return log;
      });
      const offending = reads.filter(({ sticky }) => sticky > 8).map(({ caller }) => caller);

      expect(errors).toEqual([]);
      expect(reads.length).toBeGreaterThan(0);
      expect([...new Set(offending)]).toEqual([]);
    });
  }
}

// refreshInitChanges.html's hooks.
interface RefreshInitChangesWindow {
  __refreshInitChanges: { refreshes: () => number; windows: () => [number, number][] };
}

// GSAP's refresh calls every layer's onRefreshInit before it measures. A later layer's callback
// can change the DOM or a variable an earlier layer's end reads, and every window has to see both.
test('a later layer\'s onRefreshInit changes reach every window in GSAP\'s refresh', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/fixtures/refreshInitChanges.html');
  await page.waitForFunction(
    () => (window as never as RefreshInitChangesWindow).__refreshInitChanges,
  );

  const read = () => page.evaluate(() => {
    const hooks = (window as never as RefreshInitChangesWindow).__refreshInitChanges;

    return { refreshes: hooks.refreshes(), windows: hooks.windows() };
  });
  const wide = await read();

  // 200 above, 300 per section, each scene's dwell pushing the next one down.
  expect(wide.windows).toEqual([[200, 400], [700, 900], [1200, 1400]]);

  await page.setViewportSize({ width: 1000, height: 720 });
  await expect.poll(async () => (await read()).refreshes).toBeGreaterThan(wide.refreshes);

  // #s0 dwells 250 longer, which also delays #s1 and #s2; #s1 is 250 taller, which delays #s2.
  expect((await read()).windows).toEqual([[200, 650], [950, 1150], [1700, 1900]]);
});

// refreshCount.html's hook.
interface RefreshCountWindow {
  __countRefreshes: () => number;
}

// Reading the page's height for a pin clears every pin range and puts it back.
test('a GSAP refresh runs refresh() once per instance with pins on the page', async ({ page }) => {
  await page.goto('/fixtures/refreshCount.html');
  await page.waitForFunction(() => (window as never as RefreshCountWindow).__countRefreshes);

  const count = () =>
    page.evaluate(() => (window as never as RefreshCountWindow).__countRefreshes());

  expect(await count()).toBe(1);

  await page.evaluate(() => window.scrollTo(0, 700));
  expect(await count(), 'mid-page').toBe(1);
});

// instanceOrder.html's hooks.
interface InstanceOrderWindow {
  __ready?: boolean;
  __windows: () => [number, number][];
  __refreshes: () => number;
  __betweenEnd: () => number;
  __ScrollTrigger: { refresh: () => void };
}

// GSAP's refresh runs each instance's refreshInit in the order its triggers were created, so in
// these layouts the lower instance measures before the upper one moves what it read: its container,
// or (layout=max) the page's end the upper cover's 'max' reads. In layout=endTrigger and
// layout=ancestor, it resizes what the upper cover ends at without moving its top.
const instanceOrderLayouts = [
  'layout=dwell&order=after',
  'layout=dwell&order=after&cover',
  'layout=dwell&order=remount',
  'layout=dwell&order=remount&cover',
  'layout=max',
  'layout=endTrigger',
  'layout=ancestor',
];

const loadInstanceOrder = async (page: Page, query: string, height: number) => {
  await page.setViewportSize({ width: 1000, height });
  await page.goto(`/fixtures/instanceOrder.html?${query}`);
  await page.waitForFunction(() => (window as never as InstanceOrderWindow).__ready === true);
};

const readInstanceOrder = (page: Page) =>
  page.evaluate(() => (window as never as InstanceOrderWindow).__windows());

for (const query of instanceOrderLayouts) {
  for (const [from, to] of [[600, 900], [900, 600]]) {
    test(`a resize gives two instances the windows of a fresh load (${query}, ${from} -> ${to})`, async ({ page }) => {
      await loadInstanceOrder(page, query, to);

      const fresh = await readInstanceOrder(page);

      await loadInstanceOrder(page, query, from);

      const refreshes = () =>
        page.evaluate(() => (window as never as InstanceOrderWindow).__refreshes());
      const before = await refreshes();

      await page.setViewportSize({ width: 1000, height: to });
      await expect.poll(refreshes).toBeGreaterThan(before);
      // Anything the refresh left to a frame has run by the second one.
      await page.evaluate(() => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }));

      expect(await readInstanceOrder(page)).toEqual(fresh);
      // One refresh got there.
      expect(await refreshes()).toBe(before + 1);
    });
  }
}

// Checks the cover's end against the element itself, where the matrix above checks a fresh load.
test('a cover ends where its endTrigger ends after a later instance\'s onRefreshInit resizes it', async ({ page }) => {
  const read = () => page.evaluate(() => {
    const hooks = window as never as InstanceOrderWindow;

    return { coverEnd: hooks.__windows()[0][1], endTriggerEnd: hooks.__betweenEnd() };
  });

  await loadInstanceOrder(page, 'layout=endTrigger', 600);

  const before = await read();
  const refreshes = () =>
    page.evaluate(() => (window as never as InstanceOrderWindow).__refreshes());
  const count = await refreshes();

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(refreshes).toBeGreaterThan(count);
  // Anything the refresh left to a frame has run by the second one.
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));

  const after = await read();

  expect(before.coverEnd).toBe(before.endTriggerEnd);
  // 200px tall below an 800px viewport, 500px from there on.
  expect(after.endTriggerEnd).toBe(before.endTriggerEnd + 300);
  expect(after.coverEnd).toBe(after.endTriggerEnd);
});

// An iframe's height is its viewport, so setting it resizes synchronously and the refreshes below
// all run in one task, as a resize handler's would. second: a refresh before the resize, which
// leaves its record of what each instance read in place for the one after it. split: a refresh
// at each of two sizes.
const sameTaskRefreshes = {
  one: ['resize', 'refresh'],
  second: ['refresh', 'resize', 'refresh'],
  split: ['resizeMid', 'refresh', 'resize', 'refresh'],
} as const;

// instanceOrderFrame.html's hook: the framed page's window.
interface InstanceOrderFrameWindow {
  __inner: () => (InstanceOrderWindow & Window) | null;
}

const loadInstanceOrderFrame = async (page: Page, query: string, height: number) => {
  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.goto(
    `/fixtures/instanceOrderFrame.html?height=${height}&inner=${encodeURIComponent(query)}`,
  );
  await page.waitForFunction(
    () => (window as never as InstanceOrderFrameWindow).__inner()?.__ready === true,
  );
};

for (const query of instanceOrderLayouts) {
  for (const [shape, steps] of Object.entries(sameTaskRefreshes)) {
    test(`refreshes in the task of a resize give two instances the windows of a fresh load (${query}, ${shape})`, async ({ page }) => {
      const readFrame = () => page.evaluate(
        () => (window as never as InstanceOrderFrameWindow).__inner()!.__windows(),
      );

      await loadInstanceOrderFrame(page, query, 900);

      const fresh = await readFrame();

      await loadInstanceOrderFrame(page, query, 600);

      const sameTask = await page.evaluate((stepList) => {
        const frame = document.getElementById('frame') as HTMLIFrameElement;
        const inner = (window as never as InstanceOrderFrameWindow).__inner()!;

        const resizeTo = (height: number) => {
          frame.style.height = `${height}px`;
          // Reading it lays the frame out at the new size.
          void inner.innerHeight;
        };

        stepList.forEach((step) => {
          if (step === 'refresh') inner.__ScrollTrigger.refresh();
          else resizeTo(step === 'resize' ? 900 : 750);
        });

        return { innerHeight: inner.innerHeight, windows: inner.__windows() };
      }, [...steps]);

      expect(sameTask.innerHeight).toBe(900);
      expect(sameTask.windows).toEqual(fresh);
    });
  }
}

// liveEnd.html's hooks.
interface LiveEndWindow {
  __ready?: boolean;
  __windows: () => [number, number][];
  __gsapRefresh: () => void;
  __refresh: () => void;
  __isRefreshing: () => boolean;
  __callGsapRefresh?: boolean;
}

const loadLiveEnd = async (page: Page, query: string) => {
  await page.goto(`/fixtures/liveEnd.html?${query}`);
  await page.waitForFunction(() => (window as never as LiveEndWindow).__ready === true);
};

// GSAP calls an end function with the earlier pins' spacers in place and the later ones' gone, so a
// dwell read from the page's height or a position below the instance takes only what comes before
// it. Read with every padding in place instead, the dwell would grow with its own padding on every
// refresh.
for (const end of ['height', 'below']) {
  for (const shape of ['instances=one', 'instances=two', 'layers=two']) {
    test(`an end function reading the layout gets GSAP's windows, refresh after refresh (end=${end}, ${shape})`, async ({ page }) => {
      const read = () => page.evaluate(() => (window as never as LiveEndWindow).__windows());
      const query = `end=${end}&${shape}`;

      await loadLiveEnd(page, `${query}&impl=gsap`);

      const gsapWindows = await read();

      await loadLiveEnd(page, query);

      expect(await read()).toEqual(gsapWindows);

      await page.evaluate(() => {
        const w = window as never as LiveEndWindow;

        w.__gsapRefresh();
        w.__refresh();
        w.__gsapRefresh();
      });

      expect(await read()).toEqual(gsapWindows);
    });
  }
}

// GSAP carries out a ScrollTrigger.refresh() an end function calls, then refresh() throws, and
// GSAP's next refresh measures the windows it would have.
test('a ScrollTrigger.refresh() from an end function throws out of refresh() and leaves GSAP working', async ({ page }) => {
  const read = () => page.evaluate(() => (window as never as LiveEndWindow).__windows());

  await loadLiveEnd(page, 'end=height&instances=two&impl=gsap');

  const gsapWindows = await read();

  await loadLiveEnd(page, 'end=height&instances=two');

  expect(await read()).toEqual(gsapWindows);
  expect(await page.evaluate(() => {
    const w = window as never as LiveEndWindow;

    w.__callGsapRefresh = true;

    try {
      w.__refresh();
    } catch (error) {
      return { message: (error as Error).message, refreshing: w.__isRefreshing() };
    }

    return null;
  })).toEqual({
    message: expect.stringContaining('ScrollTrigger.refresh() was called from a start or end function'),
    refreshing: false,
  });

  await page.evaluate(() => (window as never as LiveEndWindow).__gsapRefresh());

  expect(await read()).toEqual(gsapWindows);
});

// Calling the end function again takes the padding out, the instance below's too, which shortens
// the page, and the browser clamps the scroll to it.
for (const fromEnd of [0, 150]) {
  test(`a refresh() ${fromEnd ? `${fromEnd}px above` : 'at'} the page's end keeps the scroll`, async ({ page }) => {
    await loadLiveEnd(page, 'end=height&instances=two');

    const before = await page.evaluate(async (offset) => {
      scrollTo(0, document.documentElement.scrollHeight - innerHeight - offset);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      return scrollY;
    }, fromEnd);

    expect(before).toBeGreaterThan(1000);
    expect(await page.evaluate(() => {
      (window as never as LiveEndWindow).__refresh();

      return scrollY;
    })).toBe(before);
  });
}

// liveEndSpacer.html's hooks.
interface LiveEndSpacerWindow {
  __ready?: boolean;
  __expected: number;
  __end: () => number;
}

// During the end function's call, a bare block after an earlier layer's trigger stands in for its
// dwell, so a position read below comes out late by what a margin collapse past the trigger takes
// off, or by a flex column's gap (README). An endTrigger clause on the element gets where it
// arrives.
for (const [description, query, late] of [
  ['collapsing margins', { a: 'margin-bottom:30px', n: 'margin-top:50px' }, 30],
  ['a flex column gap', { root: 'display:flex;flex-direction:column;gap:20px' }, 20],
  // #b's 20px and #a's 30px bottom margins each stop at a block, so they add to #n's 50px top
  // margin instead of collapsing into it.
  ['a layer inside another', { a: 'margin-bottom:30px', n: 'margin-top:50px', inA: '1' }, 50],
] as const) {
  for (const [name, extra, lateBy] of [
    ['an end function reading a position below an earlier layer reads it past a bare block for the dwell', {}, late],
    ['an endTrigger clause on an element below an earlier layer ends where it arrives', { clause: '1' }, 0],
  ] as const) {
    test(`${name} (${description})`, async ({ page }) => {
      await page.goto(`/fixtures/liveEndSpacer.html?${new URLSearchParams({ ...query, ...extra })}`);
      await page.waitForFunction(() => (window as never as LiveEndSpacerWindow).__ready === true);

      const { end, expected } = await page.evaluate(() => {
        const w = window as never as LiveEndSpacerWindow;

        return { end: w.__end(), expected: w.__expected };
      });

      expect(end - expected).toBe(lateBy);
    });
  }
}

interface PinStickyResetWindow {
  __ready: boolean;
  __reads: (positions: number[]) => Promise<number[]>;
  __bottom: () => string;
}

const loadPinStickyReset = async (page: Page, query: Record<string, string>) => {
  await page.goto(`/fixtures/pinStickyReset.html?${new URLSearchParams(query)}`);
  await page.waitForFunction(() => (window as never as PinStickyResetWindow).__ready);
};

// A read gives the unstuck position at every scroll: before the pin (0), stuck (900) and past its
// range (1600). A relative offset on the pin moves it there, as it does unpinned.
for (const [description, query, expected] of [
  ['a pin the page makes position: sticky', { sheet: 'position: sticky; top: 50px' }, 700],
  ['a pin the page makes position: sticky !important', { sheet: 'position: sticky !important; top: 50px !important' }, 700],
  ['a pin with a stylesheet top', { sheet: 'top: 30px' }, 700],
  ['a pin with a stylesheet top !important', { sheet: 'top: 30px !important' }, 700],
  ['a pin with a stylesheet bottom', { sheet: 'bottom: 40px' }, 700],
  ['a pin with a stylesheet bottom !important', { sheet: 'bottom: 40px !important' }, 700],
  ['a pin with a stylesheet position: relative and a top', { sheet: 'position: relative; top: 30px' }, 730],
  ['an absolute child of a pin', { abs: '1' }, 720],
  ['an absolute child of a layer', { kind: 'scene', abs: '1' }, 320],
] as const) {
  test(`the position read for ${description} is the same stuck or not`, async ({ page }) => {
    await loadPinStickyReset(page, query);

    const reads = await page.evaluate(
      (positions) => (window as never as PinStickyResetWindow).__reads(positions),
      [0, 900, 1600],
    );

    expect(reads).toEqual([expected, expected, expected]);
  });
}

for (const [inline, expected] of [
  ['', '/'],
  ['bottom: 7px', '7px/'],
  ['bottom: 7px !important', '7px/important'],
] as const) {
  test(`a pin trigger with ${inline ? `inline ${inline}` : 'no inline bottom'} has it back after a read while stuck`, async ({ page }) => {
    await loadPinStickyReset(page, { inline });

    const bottom = await page.evaluate(async () => {
      const win = window as never as PinStickyResetWindow;

      await win.__reads([900]);

      return win.__bottom();
    });

    expect(bottom).toBe(expected);
  });
}

interface SvgTargetsWindow {
  __ready: boolean;
  __sticky: { refresh: () => void };
  __windows: () => [number, number][];
  __positions: (target: string | Element) => [number, number];
  __inSlot: (markup: string) => [number, number][];
  __topAt: (selector: string, scroll: number) => Promise<number>;
}

const loadSvgTargets = async (page: Page, query: Record<string, string>) => {
  await page.goto(`/fixtures/svgTargets.html?${new URLSearchParams(query)}`);
  await page.waitForFunction(() => (window as never as SvgTargetsWindow).__ready);
};

const readSvgWindows = (page: Page) =>
  page.evaluate(() => (window as never as SvgTargetsWindow).__windows());
const svgTopAt = (page: Page, selector: string, scroll: number) =>
  page.evaluate(([target, at]) =>
    (window as never as SvgTargetsWindow).__topAt(target, at), [selector, scroll] as const);

// An SVG element has no offsetTop or offsetHeight, so every number read off one was NaN. The <div>
// (#box) at the same place gives the numbers each has to match.
for (const [target, description] of [
  ['box', 'a <div>'],
  ['chart', 'an <svg>'],
  ['bar', 'a <rect> scaled by its viewBox'],
  ['label', 'HTML inside a scaled <foreignObject>'],
] as const) {
  test(`${description} is measured like a <div> in its place`, async ({ page }) => {
    await loadSvgTargets(page, { target, use: 'trigger' });
    expect(await readSvgWindows(page))
      .toEqual([[2701, 3001], [2701 - 0.8 * 720, 2801 - 0.2 * 720]]);

    await loadSvgTargets(page, { target, use: 'endTrigger' });
    // The first is a Scene layer, whose own dwell delays the other two ends by 401.
    expect(await readSvgWindows(page)).toEqual([[2400, 2801], [200, 3202], [1000, 3202]]);

    await loadSvgTargets(page, { target });

    // Before, inside and past the dwell above it.
    for (const scroll of [0, 1300, 3200]) {
      const positions = await page.evaluate(async ([selector, at]) => {
        const win = window as never as SvgTargetsWindow;

        await win.__topAt(selector, at);

        return win.__positions(selector);
      }, [`#${target}`, scroll] as const);

      expect(positions, `read at ${scroll}`).toEqual([2391, 2701]);
    }

    await loadSvgTargets(page, { target, use: 'pinEnd' });
    expect(await svgTopAt(page, '#first', 2700)).toBe(0);
    expect(await svgTopAt(page, '#first', 2901)).toBe(-100);
  });
}

// Painted boxes are all an <svg> gives, so what moves one of them alone has to come back out.
for (const [description, markup] of [
  ['nothing around it', '%s'],
  ['a transform of its own', '<style>#probe { transform: translateY(40px) scale(1.5) rotate(10deg); transform-origin: 20px 10px }</style>%s'],
  ['a scaled ancestor', '<div style="transform: scale(0.5)"><div style="height: 90px"></div>%s</div>'],
  ['an ancestor scaled and moved by properties of their own', '<div style="scale: 0.5; translate: 0 50px"><div style="height: 90px"></div>%s</div>'],
  ['a box of no height in a scaled ancestor', '<div style="height: 200px; transform: scale(0.5)"><div style="position: relative; height: 0"><div style="position: absolute; top: 90px">%s</div></div></div>'],
  // 90px down is its middle, the point it shrinks to. Anywhere else the two would differ.
  ['an ancestor scaled to 0', '<div style="height: 180px; transform: scale(0)"><div style="height: 90px"></div>%s</div>'],
  // Rounded differently, the two would be up to 1px apart, and a freeze starting level with one
  // would hold the other for its whole dwell.
  ['fractions of a px above it', '<div style="padding-top: 100.4px"><div style="padding-top: 20.4px">%s</div></div>'],
  ['a position: fixed of its own', '<style>#probe { position: fixed; top: 70px }</style><div style="position: relative">%s</div>'],
  // The transform makes it scroll with the page.
  ['a position: fixed of its own in a transformed ancestor', '<style>#probe { position: fixed; top: 70px }</style><div style="height: 300px; transform: translateY(10px)">%s</div>'],
  ['an empty position: fixed box around it', '<div style="position: fixed; top: 70px"><div style="position: absolute">%s</div></div>'],
  ['a position: fixed ancestor', '<div style="position: fixed; top: 70px">%s</div>'],
  ['a position: fixed ancestor scaled to 0', '<div style="position: fixed; top: 70px; height: 180px; transform: scale(0)"><div style="height: 90px"></div>%s</div>'],
] as const) {
  test(`an <svg> with ${description} is where a <div> in its place is`, async ({ page }) => {
    await loadSvgTargets(page, {});

    for (const scroll of [0, 1300, 3200]) {
      const [svg, div] = await page.evaluate(async ([html, at]) => {
        const win = window as never as SvgTargetsWindow;

        await win.__topAt('#box', at);

        return win.__inSlot(html);
      }, [markup, scroll] as const);

      expect(svg, `read at ${scroll}`).toEqual(div);
    }
  });
}

// Its painted box is all zeros, which must not be read as the top of the viewport.
test('a hidden <svg> is at 0 wherever the page is, like a hidden <div>', async ({ page }) => {
  await loadSvgTargets(page, {});

  const tops = await page.evaluate(async () => {
    const win = window as never as SvgTargetsWindow;

    document.body.insertAdjacentHTML('beforeend', `<div>
      <svg id="hidden" style="display: none"></svg><div id="hiddenDiv" style="display: none"></div>
      <svg><defs><linearGradient id="undrawn" /></defs></svg>
    </div>`);
    await win.__topAt('#box', 1300);

    return ['#hidden', '#hiddenDiv', '#undrawn'].map((selector) => win.__positions(selector)[1]);
  });

  expect(tops).toEqual([0, 0, 0]);
});

// <body>'s own offsetTop is 0 whatever its margin, and an inline box starts at its first line, here
// one above the <svg>, so neither is a place to measure from. A shadow root ends the way up.
for (const [description, markup, shadow] of [
  ['straight in a <body> with a margin', '<svg class="probe"></svg>', false],
  ['in a positioned link that starts a line above', '<div>text <a style="position: relative"><svg class="probe"></svg></a></div>', false],
  ['in a shadow root', '<svg class="probe"></svg>', true],
] as const) {
  test(`an <svg> ${description} is where it is painted`, async ({ page }) => {
    await loadSvgTargets(page, {});

    const [read, painted] = await page.evaluate(async ([html, inShadow]) => {
      const win = window as never as SvgTargetsWindow;
      const root = inShadow
        ? document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' })
        : document.body;

      document.body.style.margin = '50px';
      root.append(document.createRange().createContextualFragment(html));
      await win.__topAt('#box', 1300);

      const svg = root.querySelector('.probe')!;

      return [win.__positions(svg)[1], svg.getBoundingClientRect().top + window.scrollY];
    }, [markup, shadow] as const);

    expect(read).toBeCloseTo(painted, 0);
  });
}

// The dwell of a layer above stands in the page as a spacer after its trigger while a later end
// function runs. Inside an <svg> that spacer would take no room, and the function would read 300px
// short.
for (const [inFlow, description] of [
  ['div', 'on a <div>'],
  ['svg', 'inside an <svg>'],
] as const) {
  test(`an end function counts the dwell of a layer above ${description}`, async ({ page }) => {
    await loadSvgTargets(page, { inFlow, use: 'liveEnd' });

    expect(await readSvgWindows(page)).toEqual([[3200, 3500], [3600, 4400]]);
  });
}

test('a refresh() while a pinned <svg> is scaled keeps the room it takes', async ({ page }) => {
  await loadSvgTargets(page, { target: 'chart', use: 'pin' });

  const after = () => page.evaluate(() => {
    const { left, bottom } = document.getElementById('after')!.getBoundingClientRect();

    return [left, bottom + window.scrollY];
  });
  const before = await after();

  await page.evaluate(() => {
    document.getElementById('chart')!.style.transform = 'scale(1.5)';
    (window as never as SvgTargetsWindow).__sticky.refresh();
  });

  expect(await after()).toEqual(before);
  // Pinned for the 300px it was given, from 2701: its painted top is 25px above its own.
  expect(await svgTopAt(page, '#chart', 2990)).toBe(-25);
  expect(await svgTopAt(page, '#chart', 3041)).toBe(-65);
});

test('a pin inside a scaled <foreignObject> leaves what follows it in place', async ({ page }) => {
  await loadSvgTargets(page, {});

  const unpinned = await svgTopAt(page, '#underLabel', 0);

  await loadSvgTargets(page, { target: 'label', use: 'pin' });
  expect(await svgTopAt(page, '#underLabel', 0)).toBe(unpinned);
});

test('an <svg> pins', async ({ page }) => {
  await loadSvgTargets(page, { target: 'chart', use: 'pin' });

  expect(await svgTopAt(page, '#chart', 2601)).toBe(100);
  expect(await svgTopAt(page, '#chart', 2850)).toBe(0);
  expect(await svgTopAt(page, '#chart', 3101)).toBe(-100);
});

// The correction written over an SVG id's scroll-margin-top was NaN, so it lost the author's own
// 30px too. #inContents sits in a display: contents parent, which has no box to measure from: a
// refresh() mid-page must not count the scroll into its position.
test('a same-page link to an <svg> lands at its own scroll-margin-top from anywhere', async ({ page }) => {
  await loadSvgTargets(page, {});

  for (const refreshAt of [0, 2600]) {
    await page.evaluate(async (at) => {
      const win = window as never as SvgTargetsWindow;

      await win.__topAt('#box', at);
      win.__sticky.refresh();
    }, refreshAt);

    for (const id of ['chart', 'inContents']) {
      for (const from of [0, 1300, 3200]) {
        const landed = await jumpTo(page, id, from, 'scrollIntoView');

        expect(landed.rectTop, `#${id} from ${from}, refreshed at ${refreshAt}`).toBe(30);
      }
    }
  }
});
