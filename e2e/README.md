# Drydock E2E Tests

Cucumber, Playwright, and Artillery load tests for Drydock.

## Setup

```bash
npm install
```

## Running E2E Tests

```bash
npm run test:local          # Full E2E suite against a running Drydock instance
npm run test:playwright     # Playwright browser tests
npm run test:playwright:ui # Headed Playwright browser tests
npm run test:setup          # Set up test containers only
npm run test:cleanup        # Clean up test containers
```

## Load Tests

```bash
npm run load:ci          # CI load test (default)
npm run load:behavior    # Behavioral test suite
npm run load:stress      # Stress test
```

## Inventory performance

Install the UI, demo and E2E dependencies and Chrome for Testing via Playwright.
From the repository root run `npm --prefix apps/demo run build && node e2e/fleet-perf.mjs 500`.
Pass a fleet size from 200 through 2000. Rebuild after changing UI code.

The local production demo repeats its first inventory fixture with unique IDs and names.
Chrome scrolls the 1440 × 900 inventory down and back over 120 animation frames twice.
Each burst sends one UI update event per container in a single task. The script measures
dispatch and time through two animation frames, then verifies every row's name and state.
This measures the UI after SSE decoding. It excludes network and server time.

On Chrome for Testing 159.0.8154.6 on macOS arm64, a 500-row run before and after
removing repeated fleet projections and batching countdown checks gave these times in ms.

| Measurement | Before | After |
| --- | ---: | ---: |
| Navigation to all rows present | 6114 | 658 |
| First scroll, longest frame | 3124 | 129 |
| Warm scroll, p95 frame | 18.1 | 17.1 |
| Stop burst, dispatch / through two frames | 536 / 3650 | 16 / 150 |
| Start burst, dispatch / through two frames | 509 / 3634 | 14 / 167 |

At 1000 rows the warm pass had no frames over 50 ms and a p95 of 17.8 ms.
The first pass still had two frames over 50 ms. Keep native page scrolling for now.
Compare repeat runs on the same machine. The unit tests guard work per row and per
burst independently of machine speed.
