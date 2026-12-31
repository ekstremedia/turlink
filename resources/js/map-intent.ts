// Beside the map menu alone: every page loads map-address.ts, and none of the others opens the app.
import { canonicalMapPath } from './map-address';

/** Only a deliberate press can leave the browser. Restrict the intent to TurLink and fall back to the same web map. */
export function androidMapIntent({
    origin,
    pathname,
    search,
    hash,
}: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>): string {
    const page = canonicalMapPath(pathname);
    if (!/^\/(?:nn\/|en\/|es\/)?kart$/.test(page)) return '';
    const view = search + hash.replaceAll('#Intent;', '%23Intent;');
    const fallback = encodeURIComponent(origin + page + '/' + view);
    return `intent://turlink.no${page}${view}#Intent;scheme=https;package=no.turlink.app;S.browser_fallback_url=${fallback};end`;
}
