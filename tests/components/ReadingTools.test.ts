// Component test for the language switcher: four plain links, the current language marked, and
// nothing that stores a choice.
import { router } from '@inertiajs/vue3';
import { createVaporApp } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import ReadingTools from '../../resources/js/components/ReadingTools.vue';
import { createI18n, I18N_KEY } from '../../resources/js/i18n';
import en from '../../lang/en.json';

const languages = [
    { code: 'nb', name: 'Norsk bokmål', href: '/rediger-kart' },
    { code: 'nn', name: 'Nynorsk', href: '/nn/rediger-kart' },
    { code: 'en', name: 'English', href: '/en/rediger-kart' },
    { code: 'es', name: 'Español', href: '/es/rediger-kart' },
];

describe('ReadingTools', () => {
    let app: ReturnType<typeof createVaporApp> | undefined;

    afterEach(() => {
        app?.unmount();
        app = undefined;
        vi.restoreAllMocks();
        document.body.innerHTML = '';
        localStorage.clear();
    });

    function mountSwitcher() {
        const host = document.createElement('div');
        document.body.append(host);
        app = createVaporApp(ReadingTools, { languages });
        app.provide(
            I18N_KEY,
            createI18n(() => ({ locale: 'en', messages: en })),
        );
        app.mount(host);
        return host;
    }

    it('links to the same page in every language', () => {
        const links = [...mountSwitcher().querySelectorAll('a')];

        expect(links.map((link) => [link.textContent?.trim(), link.getAttribute('href')])).toEqual([
            ['Norsk bokmål', '/rediger-kart'],
            ['Nynorsk', '/nn/rediger-kart'],
            ['English', '/en/rediger-kart'],
            ['Español', '/es/rediger-kart'],
        ]);
        expect(links.map((link) => link.getAttribute('lang'))).toEqual(['nb', 'nn', 'en', 'es']);
    });

    it('marks only the current language', () => {
        const current = [...mountSwitcher().querySelectorAll('a[aria-current]')];

        expect(current.map((link) => link.textContent?.trim())).toEqual(['English']);
    });

    it('keeps the current language and theme together', () => {
        const tools = mountSwitcher();
        expect(tools.querySelector('summary')?.textContent?.trim()).toBe('Language: English');
        expect(tools.querySelector('[data-theme-switch]')).not.toBeNull();
    });

    it('asks for the page in the new language and stores nothing', () => {
        const visit = vi.spyOn(router, 'visit').mockImplementation(() => {});
        mountSwitcher().querySelectorAll('a')[1]!.click();

        expect(visit).toHaveBeenCalledOnce();
        expect(visit.mock.calls[0]![0]).toEqual(new URL(`${location.origin}/nn/rediger-kart`));
        expect(localStorage.length).toBe(0);
        expect(document.cookie).toBe('');
    });
});
