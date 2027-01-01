// Component test for the error page: the text of the status, the generic text for any other
// status, and the server's own message when the page carries no texts at all. With texts it also has
// the site header and a way home; without them it has neither, because it could not name them.
import { describe, expect, it, vi } from 'vite-plus/test';
import Error from '../../resources/js/pages/Error.vue';
import type { Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { mountPage } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

describe('Error page', () => {
    function mount(status: number, messages: Messages | null = nb, locale = 'nb') {
        inertia.reset();
        const languages = [{ code: locale, href: '/unknown', name: 'Example' }];
        return mountPage(
            Error,
            { languages, error: { status, message: 'Server Reason' } },
            { messages: messages ?? {}, locale },
        );
    }
    /** What the page says in its main part: the status, the text and the links sit in separate elements, so they read joined. */
    const said = (host: HTMLElement) => host.querySelector('main')!.textContent!.replace(/\s+/g, ' ').trim();

    it('shows the status and the text for it, and a way home', () => {
        expect(said(mount(404))).toBe('404Fant ikke siden.HjemKart');
        expect(said(mount(503))).toBe('503TurLink er midlertidig utilgjengelig. Prøv igjen om litt.Hjem');
    });

    it('has a text for every status the app renders', () => {
        for (const status of [403, 404, 419, 429, 500, 503]) {
            const host = mount(status);
            expect(host.querySelectorAll('main .walk-contours[aria-hidden="true"]')).toHaveLength(1);
            expect(said(host)).toContain(nb[`error.${status}` as keyof typeof nb]);
            expect(host.querySelectorAll('main a[href="/kart/"]')).toHaveLength(status === 404 ? 1 : 0);
        }
    });

    it('is called what it says, in its language, and not by the English reason', () => {
        mount(404);
        expect(document.title).toBe('Fant ikke siden · TurLink');
        mount(404, en, 'en');
        expect(document.title).toBe('Page not found · TurLink');
        // The advice after the first sentence is for the page, not for a tab.
        mount(419);
        expect(document.title).toBe('Siden har gått ut på tid · TurLink');
        mount(418);
        expect(document.title).toBe('Noe gikk galt · TurLink');
    });

    it('uses the generic text for any other status', () => {
        expect(said(mount(418))).toBe('418Noe gikk galt.Hjem');
    });

    it.each([404, 500])('shows only the server message for a %i when the page carries no texts', (status) => {
        const host = mount(status, null);

        expect(host.querySelector('main .walk-contours')).not.toBeNull();
        expect(said(host)).toBe(`${status}Server Reason`);
        expect(host.querySelector('header')).toBeNull();
        expect(host.querySelector('a')).toBeNull();
    });

    it('wears the site header and leads home in the language of the address', () => {
        const host = mount(404, en, 'en');

        expect(host.querySelector('header .lang a')?.getAttribute('href')).toBe('/unknown');
        expect(host.querySelector('header .brand')?.getAttribute('href')).toBe('/en');
        expect([...host.querySelectorAll('main a')].map((link) => link.getAttribute('href'))).toEqual([
            '/en',
            '/en/kart/',
        ]);
        expect(said(host)).toBe('404Page not found.HomeMap');
    });
});
