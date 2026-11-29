# Contributing

## Setup

Node.js `24.22.3` (see `.nvmrc`).

```bash
npm ci
npm run dev
```

## Development workflow

| command                                    | description                                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `npm run dev`                              | Starts the Vite dev server for `demo/`                                                    |
| `npm run build`                            | Production build of `demo/`                                                               |
| `npm run build:lib`                        | Builds the library into `dist/` (ESM/IIFE, unminified + minified, plus `.d.ts`)           |
| `npm run preview`                          | Previews the `demo/` build output                                                         |
| `npm run typecheck`                        | Runs `tsc --noEmit` for the library, the demo, and the e2e tests                          |
| `npm run lint` / `format` / `format:check` | Lints/formats with ESLint + Prettier                                                      |
| `npm test` / `test:watch`                  | Vitest unit tests                                                                         |
| `npm run playwright:install`               | First run only: fetches Chromium, WebKit and Firefox for Playwright into the shared cache |
| `npm run test:e2e`                         | Playwright e2e tests                                                                      |

## File layout

| path                                                          | description                                                     |
| ------------------------------------------------------------- | --------------------------------------------------------------- |
| `src/`                                                        | The library itself. Can be used by copying this directory as-is |
| `src/*.test.ts`                                               | Unit tests (Vitest)                                             |
| `e2e/StickyScrollTrigger.spec.ts`                             | Real-browser behavior tests (Playwright)                        |
| `demo/src/main.ts` / `demo/index.html` / `demo/src/style.css` | Visual-only demo (not covered by automated tests)               |
| `ARCHITECTURE.md`                                             | Internal structure and the reasoning behind design decisions    |

Before opening a PR, run the following command sequence:

`npm run format:check && npm run typecheck && npm test && npm run build:lib && npm run build && npm run test:e2e`

CI (`.github/workflows/ci.yml`) runs the same sequence.

Husky hooks are set up automatically by the `prepare` script during `npm ci`: `pre-commit` runs `lint-staged` (ESLint + Prettier on staged files), and `pre-push` runs `typecheck` and `test`.

Test split:

- Node (Vitest): `position.test.ts`, `freezeWindow.test.ts`
- jsdom (Vitest): every other `src/*.test.ts`, each marked with `// @vitest-environment jsdom`
- Real browser (Playwright): `e2e/StickyScrollTrigger.spec.ts`

Tests that call `forceJsRamp` override feature detection, so the `scroll` listener fallback runs on
all three engines.

Rule of thumb: layout-dependent behavior (for example `documentTop`) belongs in e2e.

## Coding conventions

- Comments should explain why something is the way it is, never what the code already makes obvious.
- Write each reason out in full in one place, and refer to it from anywhere else that needs it. An error message should say enough to act on, but the derivation behind it belongs in a single comment or README section, not repeated in all three.
- If you change the public API (the exports of `src/index.ts`), update the corresponding part of the README in the same change.

## Commit messages

Use a clear subject line that describes the change (for example: `fix: throw when endTrigger is a forward reference`).
