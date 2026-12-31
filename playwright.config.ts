// Browser tests (`npm run test:browser`): Playwright drives headless Chromium against the BUILT
// app, the release binary serving `public/build`, never the Vite dev server. `make verify` builds
// both first (`cargo build --release`, `npm run build`); `tests/browser/global-setup.ts` says what
// is missing when they are not there. Component tests, which need no server or browser, are
// configured in `vite.config.ts`.
import { availableParallelism } from 'node:os';
import { defineConfig } from '@playwright/test';
import { stopWholeSuite } from './bin/agent/focus';
import { BASE_URL as baseURL } from './tests/browser/database';

// Its workers read this file as well, without the command.
if (process.argv[2] === 'test') stopWholeSuite('npm run test:browser', process.argv.slice(3));

// Playwright takes a worker for every second CPU: six in a Docker VM with 12 CPUs, which may have only 8 GB, shared
// with the stack. Chromium with WebGL in software crashes ("Target crashed") when that many run at once, so the
// number is capped; a machine with fewer CPUs keeps Playwright's own. TURLINK_TEST_WORKERS overrides it.
const workers = Number(process.env.TURLINK_TEST_WORKERS) || Math.max(1, Math.min(3, availableParallelism() >> 1));

/** On GitHub's runners (`.github/workflows/ci.yml`), and not everywhere that sets `CI`. */
const github = process.env.GITHUB_ACTIONS === 'true';

// No browser test may reach MET Norway or NVE, whatever the checkout's `.env` says. Set here, in the runner and in
// every worker, so that the servers some specs start for themselves (`route-source.ts`) have it too, and not only
// `start-app.sh`'s.
process.env.YR_ENABLED = 'false';
process.env.WARNINGS_ENABLED = 'false';
process.env.RADAR_ENABLED = 'false';

// By default the suite starts its OWN server (`tests/browser/start-app.sh`: the release binary
// as last built) on a port of its own, so it can never test a stale server left running, such as
// the Docker stack's on 8140. Change the port with TURLINK_TEST_PORT.
//
// TURLINK_URL (an `http://host:port` address, no path, no https) opts out: the server already
// answering there is used as it is, and one is started on that port only if nothing answers.

export default defineConfig({
    testDir: 'tests/browser',
    testMatch: '*.spec.ts',
    globalSetup: './tests/browser/global-setup.ts',
    globalTeardown: './tests/browser/global-teardown.ts',
    fullyParallel: true,
    workers,
    projects: [
        { name: 'app', testIgnore: ['big.spec.ts', 'speed.spec.ts'] },
        // The timing tests for the biggest files: only after the `app` project is done, so nothing else
        // runs beside them, and with the tests of the file one after another in one worker.
        {
            name: 'big',
            testMatch: 'big.spec.ts',
            dependencies: ['app'],
            fullyParallel: false,
            // Capturing the page on every click adds work to the hosted software renderer during the timing probe.
            ...(github && {
                use: {
                    trace: { mode: 'retain-on-failure', screenshots: false, snapshots: false },
                    screenshot: 'only-on-failure',
                },
            }),
        },
        // The speed budget of the example trip (`speed.spec.ts`): after `big`, which is after `app`, so that nothing at
        // all runs beside it. Strict (the pin itself) with TURLINK_BUDGET=strict; see the file.
        { name: 'speed', testMatch: 'speed.spec.ts', dependencies: ['big'], fullyParallel: false },
        // Safari's engine, for the layout and the motion alone, and only when it is asked for (TURLINK_WEBKIT=1,
        // docs/testing.md, "Which to run"): it needs a browser of its own, and the ordinary run neither has nor wants it.
        ...(process.env.TURLINK_WEBKIT
            ? [
                  {
                      name: 'webkit',
                      testMatch: [
                          'motion.spec.ts',
                          'map-layout.spec.ts',
                          'phones.spec.ts',
                          'theme.spec.ts',
                          'plain-languages.spec.ts',
                          'front-page.spec.ts',
                          'tech-stack.spec.ts',
                      ],
                      use: { browserName: 'webkit' as const, launchOptions: {} },
                  },
              ]
            : []),
    ],
    forbidOnly: !!process.env.CI,
    // GitHub's runners are slow and shared. A test that fails there gets one more try, and is called flaky when it passes.
    retries: github ? 1 : 0,
    // They have no graphics card either: a few shared CPUs draw every map, and a step into 3D alone can take longer than
    // Playwright's own 5 seconds. A wait ends as soon as what it waits for is there, so a longer limit costs a passing test
    // nothing. How fast the site is has tests of its own (`big`, `speed`), with their own limits.
    timeout: github ? 90_000 : 30_000,
    // The heaviest 3D views took them half a minute to more than a minute each, and failed on time alone. They run on every
    // other machine, and other 3D tests still run on GitHub (docs/testing.md, "Flaky or broken").
    grepInvert: github ? /@slow-3d/ : undefined,
    expect: { timeout: github ? 20_000 : 5_000 },
    // Traces and failure output stay in target/, which git and Docker already ignore.
    outputDir: 'target/browser-results',
    reporter: 'list',
    use: {
        baseURL,
        trace: 'retain-on-failure',
        // The tool installs a service worker once its page is idle (`resources/js/gpx/offline.ts`). A worker answers some of
        // the page's requests itself, which would hide them from the request logs and `page.route` that every other spec
        // reads, so the specs run without one. `tests/browser/offline.spec.ts` is the one that turns it on.
        serviceWorkers: 'block',
        // What comes and goes eases both ways (R43 of docs/map-screen.md), and a spec that reads a place or a size, or that
        // something is gone, wants the end of it. With reduced motion everything switches at once; `motion.spec.ts` has it on.
        reducedMotion: 'reduce',
        // The site follows the device until the visitor chooses a theme, and Playwright's device is light by default: the
        // specs run in a dark one, the design's first theme. A spec of the other stores it, or emulates it (`theme.spec.ts`).
        colorScheme: 'dark',
        // `$CHROME` names another headless shell, such as a launcher that starts one with the GPU on a Mac; unset (CI, the
        // Docker image) Playwright uses the one `npx playwright install --only-shell chromium` fetched.
        launchOptions: { executablePath: process.env.CHROME || undefined },
    },
    webServer: {
        command: 'tests/browser/start-app.sh',
        // `/up` is the health check: it answers once the server accepts requests.
        url: `${baseURL}/up`,
        reuseExistingServer: Boolean(process.env.TURLINK_URL),
        env: {
            SERVER_HOST: '127.0.0.1',
            SERVER_PORT: new URL(baseURL).port || '80',
            // Without a .env the app runs as production, which answers 400 to any Host header
            // other than APP_URL's. `start-app.sh` supplies the rest (sessions, key, database), so
            // that the server never depends on the developer's `.env`.
            APP_URL: baseURL,
            // The committed tile fixtures, so the map's files can be fetched through the real binary.
            TILES_PATH: 'tests/fixtures/tiles',
        },
    },
});
