// The /kart page itself (`pages/Map.vue`): what it shows while the device's store opens, when it cannot be opened, and
// when it turns out afterwards that it cannot be read. The screen has its own tests (`MapScreen.test.ts`), and stands
// in here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { router } from '@inertiajs/vue3';
import { h, provide, reactive } from 'vue';
import { createI18n, I18N_KEY } from '../../resources/js/i18n';
import nb from '../../lang/nb.json';
import { mountPage, nextTick, unmountPages } from './mount';

const openSession = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/record/session', () => ({ openSession }));
vi.mock('../../resources/js/map/live', () => ({}));
vi.mock('../../resources/js/components/map/MapScreen.vue', async () => {
    const { h } = await import('vue');
    return { default: { render: () => h('div', { 'data-testid': 'the-screen' }) } };
});
vi.mock('../../resources/js/components/map/ShareHost.vue', async () => {
    const { h } = await import('vue');
    return {
        default: {
            props: ['uuid', 'open'],
            emits: ['failed'],
            render(this: { uuid: string; open: boolean; $emit: (name: string) => void }) {
                return h('div', {
                    'data-testid': 'the-sheet',
                    'data-of': `${this.uuid} ${this.open ? 'open' : 'closed'}`,
                    onClick: () => this.$emit('failed'),
                });
            },
        },
    };
});

import MapPage from '../../resources/js/pages/Map.vue';

/** A session as the page uses it: `started` settles when the device has been read. */
function session(started: Promise<void> = Promise.resolve()) {
    const state = reactive({
        account: null as { owner: number } | null,
        sharing: { uuid: null as string | null, failures: 0 },
    });
    return {
        controller: { state, closeShare: vi.fn(), shareFailed: vi.fn(() => (state.sharing.uuid = null)) },
        storage: 'kept',
        started,
        dispose: vi.fn(),
    };
}

const open = () => mountPage(MapPage, { languages: [], tilesUrl: '/tiles' });
const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await nextTick();
};
const main = (host: HTMLElement) => host.querySelector<HTMLElement>('main.map-screen');
const alert = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent;
const screen = (host: HTMLElement) => host.querySelector('[data-testid="the-screen"]');

// In braces: Vitest would call a function that is returned here, the mock itself, once more after the test.
beforeEach(() => {
    openSession.mockReset();
});
afterEach(unmountPages);

describe('the map page', () => {
    it('takes the slash that keeps Android in the browser out of the address, and nothing else', async () => {
        const replace = vi.spyOn(router, 'replace').mockImplementation(() => {});
        openSession.mockResolvedValue(session());
        try {
            window.history.replaceState({}, '', '/en/kart/?keep=yes#14/61.5/8.8');
            open();
            await settle();
            expect(replace).toHaveBeenCalledExactlyOnceWith({
                url: '/en/kart?keep=yes#14/61.5/8.8',
                preserveScroll: true,
                preserveState: true,
            });
            unmountPages();
            replace.mockClear();
            window.history.replaceState({}, '', '/en/kart#14/61.5/8.8');
            open();
            await settle();
            expect(replace).not.toHaveBeenCalled();
        } finally {
            replace.mockRestore();
            window.history.replaceState({}, '', '/');
        }
    });

    it('uses the new language for recording without replacing the map session', async () => {
        const page = reactive({ locale: 'nb' });
        openSession.mockResolvedValue(session());
        const host = mountPage({
            setup() {
                provide(
                    I18N_KEY,
                    createI18n(() => page),
                );
                return () => h(MapPage as never, { languages: [], tilesUrl: '/tiles' });
            },
        });
        await settle();
        const before = screen(host);
        const { lang } = openSession.mock.calls[0]![0];
        expect(lang()).toBe('nb');
        page.locale = 'es';
        await settle();
        expect(lang()).toBe('es');
        expect(screen(host)).toBe(before);
        expect(openSession).toHaveBeenCalledOnce();
    });

    it('is busy until the store is open, and then shows the screen', async () => {
        const opened = session();
        let done!: (value: typeof opened) => void;
        openSession.mockReturnValue(new Promise((resolve) => (done = resolve)));
        const host = open();
        await settle();
        expect(main(host)!.getAttribute('aria-busy')).toBe('true');
        expect(host.querySelector('.walk-contours')).toBeNull();
        expect(alert(host)).toBeUndefined();

        done(opened);
        await settle();
        expect(screen(host)).not.toBeNull();
        expect(main(host)).toBeNull();
    });

    it('says so when the store cannot be opened, in place of a screen that cannot work', async () => {
        openSession.mockRejectedValue(new Error('no store'));
        const host = open();
        await settle();

        expect(host.querySelector('.walk-contours')).not.toBeNull();
        expect(alert(host)).toBe(nb['map.error.start']);
        expect(main(host)!.getAttribute('aria-busy')).toBe('false');
        expect(screen(host)).toBeNull();
    });

    it('takes the screen away when the device turns out not to be readable', async () => {
        let fail!: (reason: Error) => void;
        openSession.mockResolvedValue(session(new Promise((_, reject) => (fail = reject))));
        const host = open();
        await settle();
        expect(screen(host)).not.toBeNull();

        fail(new Error('the store was lost'));
        await settle();
        expect(screen(host)).toBeNull();
        expect(alert(host)).toBe(nb['map.error.start']);
    });

    it('closes a store that opened after the page was left', async () => {
        const opened = session();
        let done!: (value: typeof opened) => void;
        openSession.mockReturnValue(new Promise((resolve) => (done = resolve)));
        open();
        await settle();
        unmountPages();

        done(opened);
        await settle();
        expect(opened.dispose).toHaveBeenCalledOnce();
    });

    it('keeps the same share host for the fade and the drafts of other trips', async () => {
        const opened = session();
        openSession.mockResolvedValue(opened);
        const host = open();
        await settle();
        const sheet = () => host.querySelector<HTMLElement>('[data-testid="the-sheet"]');
        const { sharing } = opened.controller.state;
        expect(sheet()).toBeNull();

        sharing.uuid = 'a';
        await settle();
        const first = sheet()!;
        expect(first.dataset.of).toBe('a open');
        sharing.uuid = null;
        await settle();
        expect(sheet()).toBe(first);
        expect(first.dataset.of).toBe('a closed');
        sharing.uuid = 'b';
        await settle();
        expect(sheet()).toBe(first);
        expect(first.dataset.of).toBe('b open');
    });

    it('takes the sheet away at once when it cannot be fetched, and when the page is put away', async () => {
        const opened = session();
        openSession.mockResolvedValue(opened);
        const host = open();
        await settle();
        const sheet = () => host.querySelector<HTMLElement>('[data-testid="the-sheet"]');
        const { controller } = opened;

        controller.state.sharing.uuid = 'a';
        await settle();
        sheet()!.click();
        await settle();
        expect(sheet()).toBeNull();
        expect(controller.shareFailed).toHaveBeenCalledOnce();

        controller.state.sharing.uuid = 'a';
        await settle();
        expect(sheet()).not.toBeNull();
        window.dispatchEvent(new Event('pagehide'));
        await settle();
        expect(sheet()).toBeNull();
        expect(controller.closeShare).toHaveBeenCalledOnce();
    });

    it('takes the sheet away at once when the account changes: its links are that account’s', async () => {
        const opened = session();
        openSession.mockResolvedValue(opened);
        const host = open();
        await settle();
        const { state } = opened.controller;
        state.account = { owner: 7 };
        state.sharing.uuid = 'a';
        await settle();
        const sheet = () => host.querySelector('[data-testid="the-sheet"]');
        const first = sheet();
        expect(first).not.toBeNull();
        // Both changes can arrive before the next paint, without a render of a signed-out map.
        state.account = { owner: 8 };
        state.sharing.uuid = 'b';
        await settle();
        expect(sheet()).not.toBe(first);
        expect(sheet()?.getAttribute('data-of')).toBe('b open');
        state.sharing.uuid = null;
        state.account = { owner: 0 };
        await settle();
        expect(sheet()).toBeNull();
    });
});
