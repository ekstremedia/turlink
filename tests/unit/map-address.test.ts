// The map's address inside the browser, and the link that leaves it for the Android app (#75).
import { describe, expect, it } from 'vite-plus/test';
import { BROWSER_MAP, canonicalMapPath } from '../../resources/js/map-address';
import { androidMapIntent } from '../../resources/js/map-intent';

const at = (pathname: string, search = '', hash = '') => ({ origin: 'https://example.test', pathname, search, hash });
/** Where Android goes when the app is not installed. */
const fallback = (link: string) => decodeURIComponent(/S\.browser_fallback_url=([^;]*);end$/.exec(link)![1]!);

describe('the address people copy', () => {
    it('loses the slash that keeps Android in the browser, in every language', () => {
        expect(canonicalMapPath(BROWSER_MAP)).toBe('/kart');
        for (const lang of ['nn', 'en', 'es']) expect(canonicalMapPath(`/${lang}/kart/`)).toBe(`/${lang}/kart`);
    });

    it('is left alone when it is canonical already or no map', () => {
        for (const path of ['/kart', '/en/kart', '/', '/en/', '/de/kart/', '/kart/radar/', '/rediger-kart/'])
            expect(canonicalMapPath(path)).toBe(path);
    });
});

describe('the link to the Android app', () => {
    it('opens the same view in TurLink alone, and the same web map without the app', () => {
        const view = '#13.5/61.6365/8.3135/25&-huts';
        for (const path of ['/kart', '/kart/', '/nn/kart/']) {
            const page = canonicalMapPath(path);
            const link = androidMapIntent(at(path, '?keep=yes', view));
            expect(link).toMatch(/#Intent;scheme=https;package=no\.turlink\.app;S\.browser_fallback_url=[^;]*;end$/);
            expect(link.startsWith(`intent://turlink.no${page}?keep=yes${view}#Intent;`)).toBe(true);
            expect(fallback(link)).toBe(`https://example.test${page}/?keep=yes${view}`);
        }
    });

    it('does not let the address add instructions of its own', () => {
        const link = androidMapIntent(at('/kart', '', '#Intent;package=com.example.other;end'));
        expect(link.match(/#Intent;/g)).toHaveLength(1);
        expect(link).toContain(
            '/kart%23Intent;package=com.example.other;end#Intent;scheme=https;package=no.turlink.app;',
        );
    });

    it('is not made for any other page', () => {
        for (const path of ['/', '/en/', '/rediger-kart', '/kart/radar']) expect(androidMapIntent(at(path))).toBe('');
    });
});
