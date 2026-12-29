// The service worker of the GPX tool: the glue between the browser's events and `handlers.ts`, which holds the logic.
// Built by `vite.sw.config.ts` (`npm run build:sw`) into `public/build/gpx-sw.js` (one file, not hashed: the browser asks for the
// same address each time it checks for a new version, and a changed file is a new version). The build plan, the id of the build
// and the list of files to keep, is written into it as `__GPX_SW__`.
//
// This file is the only one of `resources/js/sw/` that touches `self`, so the rest can be tested without a worker.
import {
    type BuildPlan,
    type ClientLike,
    type ExtendableLike,
    type FetchLike,
    type MessageLike,
    createWorker,
} from './handlers';

declare const __GPX_SW__: BuildPlan;

/** The few members of `ServiceWorkerGlobalScope` this file uses: the DOM library the project compiles with does not have it. */
interface WorkerScope {
    registration: { scope: string; navigationPreload?: { enable(): Promise<void> } };
    location: { origin: string };
    caches: CacheStorage;
    clients: { matchAll(options?: unknown): Promise<ClientLike[]>; claim(): Promise<void> };
    skipWaiting(): Promise<void>;
    fetch: typeof fetch;
    addEventListener(type: string, listener: (event: never) => void): void;
}
const scope = self as unknown as WorkerScope;

const worker = createWorker({
    plan: __GPX_SW__,
    scope: new URL(scope.registration.scope).pathname,
    origin: scope.location.origin,
    caches: scope.caches,
    fetch: (request) => scope.fetch(request),
    clients: scope.clients,
    skipWaiting: () => scope.skipWaiting(),
    navigationPreload: scope.registration.navigationPreload,
    now: () => Date.now(),
});

scope.addEventListener('install', worker.onInstall as (event: ExtendableLike) => void);
scope.addEventListener('activate', worker.onActivate as (event: ExtendableLike) => void);
scope.addEventListener('fetch', worker.onFetch as (event: FetchLike) => void);
scope.addEventListener('message', worker.onMessage as (event: MessageLike) => void);
