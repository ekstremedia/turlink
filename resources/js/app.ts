// Client entry for the Inertia app: boots Vue, resolves pages from resources/js/pages and
// installs Vapor support. Loaded only by Inertia pages; the landing page loads no script file.
import '../css/app.css';
import { resolveServerHead } from '@inertiajs/core';
import { createInertiaApp, router, usePage } from '@inertiajs/vue3';
import { nextTick, vaporInteropPlugin, watch, type DefineComponent } from 'vue';
import { createI18n, I18N_KEY, type I18nProps } from './i18n';
import { focusFirst, giveFocus, keepInSight } from './focus';
import { pageBack } from './history';
import { reducedMotion } from './motion';

// Every page is a chunk of its own, loaded when it is first shown. The panel's are found through `admin-pages.ts`.
const pages = import.meta.glob<{ default: DefineComponent }>(['./pages/**/*.vue', '!./pages/admin/**']);

// Register before the router, which would otherwise remount the map on a panel's Back step.
window.addEventListener('popstate', (event) => pageBack.consume?.(event));
window.addEventListener('hashchange', (event) => pageBack.hash?.(event));

// The way past the header (`.skip` in app.html) moves the focus itself: the map keeps its place behind the address's #, and a
// share its code. It leads to the page's `main`, or to what a page marks inside it because the header is there too (the map).
const skip = document.querySelector('.skip');
skip?.addEventListener('click', (event) => {
    event.preventDefault();
    focusFirst(['[data-content]:not([inert])', 'main']);
});
// Another page in the same document: a screen reader is told nothing of it, and the focus goes with the link that was pressed. Put
// it on the new page's heading, which is then read out, unless the page has put it somewhere itself. The next page of a list
// starts at the line over the list, which says where it is (`AdminTable.vue`).
let { pathname, search } = location;
router.on('navigate', ({ detail }) => {
    const next = new URL(detail.page.url, location.href);
    const turned = next.pathname === pathname;
    if (turned && next.search === search) return;
    ({ pathname, search } = next);
    const start = turned ? ['[data-list-start]'] : [];
    // The router has the say over the scroll: to the top, or back to where somebody was. In a low window the top is all header,
    // and the keyboard goes on down to the heading of a new page.
    void nextTick(() => {
        giveFocus([...start, 'main h1', 'main'], { preventScroll: true });
        const given = document.activeElement;
        if (detail.type === 'visit' && given?.matches('main h1')) void keepInSight(given as HTMLElement);
    });
});
void createInertiaApp({
    async resolve(name) {
        const found = name.startsWith('admin/') ? (await import('./admin-pages')).pages : pages;
        const page = await found[`./pages/${name}.vue`]?.();
        if (!page) throw new Error(`Page not found: ${name}`);
        return page.default;
    },
    serverHead: true,
    defaults: {
        // Another page fades in as it does between two documents (`base.css`, R43). A form, a sort, a filter and a reload stay on
        // their page, and switch at once.
        visitOptions: (href, options) => ({
            ...options,
            viewTransition:
                (options.method ?? 'get') === 'get' &&
                !options.preserveState &&
                !options.only?.length &&
                new URL(href, location.href).pathname !== location.pathname &&
                !reducedMotion(),
        }),
    },
    progress: {
        color: 'var(--accent)',
    },
    // Inertia always creates a virtual-DOM app; this plugin is what lets Vapor
    // components (`<script setup vapor>`) mount inside it. Vapor is opt-in per component.
    withApp(app) {
        app.use(vaporInteropPlugin);
        const page = usePage<Partial<I18nProps>>();
        app.provide(
            I18N_KEY,
            createI18n(() => page.props),
        );
        // A replacement visit skips Inertia's navigate event, including the adapter's server-head update.
        watch(
            () => page.props?.locale,
            (locale) => {
                if (!locale || locale === document.documentElement.lang) return;
                document.documentElement.lang = locale;
                if (skip) skip.textContent = page.props.messages?.['common.skip'] ?? skip.textContent;
                app.config.globalProperties.$headManager.updateServerHead(resolveServerHead(page, true));
            },
        );
    },
});

if (import.meta.env.DEV && typeof document !== 'undefined') {
    document.addEventListener('laravel:restarted', (event) => {
        event.preventDefault();
        router.reload();
    });
}
