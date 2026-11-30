// jsdom supports scroll-driven animations and constructed stylesheets, so scrollMargin.ts would
// take its CSS ramp, which jsdom can't run. The unit tests check the JS ramp; e2e covers the CSS
// one. Test files on Node's environment have no CSS.
if (typeof CSS !== 'undefined') {
  const supports = CSS.supports.bind(CSS) as (property: string, value?: string) => boolean;

  CSS.supports = (property: string, value?: string) =>
    property !== 'animation-timeline' && supports(property, value);
}
