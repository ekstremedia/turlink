/** Android matches /kart exactly. A site link may lead here without launching the app. See support/map_link.rs. */
export const BROWSER_MAP = '/kart/';

/** Keep the language prefix on the page people copy, share and bookmark. */
export function canonicalMapPath(path: string): string {
    return /^\/(?:nn\/|en\/|es\/)?kart\/$/.test(path) ? path.slice(0, -1) : path;
}
