// The map's style file, fetched once per page load.
//
// `/map/outdoor.json` is a static file of ours, the same for every trip and every language, and the
// page makes a new map for each file the visitor opens. Fetching it again each time would be a
// request (and a parse) for nothing, so the first fetch is kept for the life of the page. It lives
// here, in the page's own code, and not in the lazily loaded map chunk: the style travels in
// parallel with that chunk, not after it. The browser's HTTP cache would answer a second request
// too, but not without a round trip to revalidate.

import { STYLE_MS } from '../map/retry';
import type { StyleJson } from '../map/style';

/** Where the style is. */
export const STYLE_URL = '/map/outdoor.json';

let style: Promise<StyleJson> | undefined;

/**
 * The style, as parsed JSON. The same promise is returned for every call; one that failed is
 * forgotten, so the next trip tries again instead of showing the same failure for good.
 */
export function fetchStyle(): Promise<StyleJson> {
    style ??= load().catch((error: unknown) => {
        style = undefined;
        throw error;
    });
    return style;
}

async function load(): Promise<StyleJson> {
    const response = await fetch(STYLE_URL, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: AbortSignal.timeout(STYLE_MS),
    });
    if (!response.ok) throw new Error(`the style answered ${response.status}`);
    return (await response.json()) as StyleJson;
}

/** Forgets the kept style; for tests, which give each test its own `fetch`. */
export function forgetStyle(): void {
    style = undefined;
}
