// Client entry for the Inertia app: boots Vue, resolves pages from resources/js/pages and
// installs Vapor support. Loaded only by Inertia pages; the landing page loads no script file.
import '../css/app.css';
import { resolveServerHead } from '@inertiajs/core';
import { createInertiaApp, router, usePage } from '@inertiajs/vue3';
import { vaporInteropPlugin, watch, type DefineComponent } from 'vue';
import { createI18n, I18N_KEY, type I18nProps } from './i18n';
import { pageBack } from './history';
import { reducedMotion } from './motion';

// Every page is a chunk of its own, loaded when it is first shown. The panel's are found through `admin-pages.ts`.
const pages = import.meta.glob<{ default: DefineComponent }>(['./pages/**/*.vue', '!./pages/admin/**']);

// Register before the router, which would otherwise remount the map on a panel's Back step.
window.addEventListener('popstate', (event) => pageBack.consume?.(event));
window.addEventListener('hashchange', (event) => pageBack.hash?.(event));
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
