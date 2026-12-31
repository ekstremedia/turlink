/** Android matches /kart exactly. A site link may lead here without launching the app. See support/map_link.rs. */
export const BROWSER_MAP = '/kart/';

/** Keep the language prefix on the page people copy, share and bookmark. */
export function canonicalMapPath(path: string): string {
    return /^\/(?:nn\/|en\/|es\/)?kart\/$/.test(path) ? path.slice(0, -1) : path;
}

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
