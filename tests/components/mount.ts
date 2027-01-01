// Mounts a Vapor component on its own, with the page's texts, and cleans up after the test.
import { createApp, createVaporApp, nextTick, vaporInteropPlugin } from 'vue';
import { afterEach } from 'vite-plus/test';
import { createI18n, I18N_KEY, type Messages } from '../../resources/js/i18n';
import nb from '../../lang/nb.json';

// jsdom has no `inert`. A browser has the property, and without it Vue writes the attribute `inert="false"`, which is there.
if (!('inert' in HTMLElement.prototype))
    Object.defineProperty(HTMLElement.prototype, 'inert', {
        configurable: true,
        get(this: HTMLElement) {
            return this.hasAttribute('inert');
        },
        set(this: HTMLElement, on: boolean) {
            this.toggleAttribute('inert', !!on);
        },
    });
// Nor does it scroll.
if (!('scrollIntoView' in Element.prototype))
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: () => {} });

let apps: Array<ReturnType<typeof createVaporApp>> = [];
const appOf = new WeakMap<HTMLElement, ReturnType<typeof createVaporApp>>();

afterEach(() => {
    apps.forEach((app) => app.unmount());
    apps = [];
    document.body.innerHTML = '';
});

let pages: Array<ReturnType<typeof createApp>> = [];

afterEach(() => {
    pages.forEach((app) => app.unmount());
    pages = [];
});

/**
 * An Inertia page (a virtual-DOM component made of Vapor ones) in a new element of the document, with the
 * texts of `locale`. The page's props are what the server's page object would give it.
 */
export function mountPage(
    component: unknown,
    props: Record<string, unknown> = {},
    { locale = 'nb', messages = nb as Messages }: { locale?: string; messages?: Messages } = {},
) {
    const host = document.createElement('div');
    document.body.append(host);
    // The page is a plain component; the shared `.vue` typing for tests says Vapor.
    const app = createApp(component as never, props);
    app.use(vaporInteropPlugin);
    app.provide(
        I18N_KEY,
        createI18n(() => ({ locale, messages })),
    );
    app.mount(host);
    pages.push(app);
    return host;
}

/** Takes every mounted page away now, as Inertia does when a visit replaces the page. */
export function unmountPages() {
    pages.forEach((app) => app.unmount());
    pages = [];
}

/** The component in a new element of the document, in `locale` (Bokmål by default). */
export function mountVapor(
    component: Parameters<typeof createVaporApp>[0],
    props: Record<string, unknown> = {},
    { locale = 'nb', messages = nb as Messages }: { locale?: string; messages?: Messages } = {},
) {
    const host = document.createElement('div');
    document.body.append(host);
    const app = createVaporApp(component, props);
    // The toolbar also renders the shared, virtual-DOM route and place dialogs.
    app.use(vaporInteropPlugin);
    app.provide(
        I18N_KEY,
        createI18n(() => ({ locale, messages })),
    );
    app.mount(host);
    apps.push(app);
    appOf.set(host, app);
    return host;
}

/** Takes the component mounted in `host` away now, as the page does when a trip is replaced. */
export function unmountVapor(host: HTMLElement) {
    const app = appOf.get(host);
    if (!app) return;
    // Out of the list the cleanup hook walks: a Vapor app cannot be unmounted twice.
    apps = apps.filter((other) => other !== app);
    appOf.delete(host);
    app.unmount();
}

/**
 * Lets the parts of a page ease out, as a browser does and jsdom, which animates nothing, does not: every element has an animation
 * that is over when `end` is called. `stop` takes it away again.
 */
export function easing() {
    const proto = Element.prototype as { getAnimations?: unknown };
    const ends: (() => void)[] = [];
    proto.getAnimations = () => [{ finished: new Promise<void>((resolve) => ends.push(resolve)) }];
    return {
        end: async () => {
            for (const end of ends.splice(0)) end();
            for (let turn = 0; turn < 8; turn++) await nextTick();
        },
        stop: () => void delete proto.getAnimations,
    };
}

export { nextTick };
