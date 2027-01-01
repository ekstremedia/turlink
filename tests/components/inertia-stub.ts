// A stand-in for `@inertiajs/vue3`, for the component tests of the pages that send forms. The real
// client talks to the server, which a component test has none of; what these tests are about is the
// page's side of it: which fields it sends, to where, what it shows while the visit is out and when
// the server refuses. The real thing, over a real server, is `tests/browser/account.spec.ts`.
//
// A test file installs it with
//     vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);
// and then reads `inertia.visits`, answers one with `visit.refuse({...})` (the server said no, with
// these errors) or `visit.accept()`, and sets `inertia.page` for what `usePage()` gives.
import { defineComponent, h, reactive } from 'vue';

type Data = Record<string, unknown>;
type Errors = Record<string, string>;

/** The options of a visit that the pages use. */
interface Options {
    onError?: (errors: Errors) => void;
    onStart?: () => void;
    onSuccess?: () => void;
    onNetworkError?: (error: Error) => void;
    onHttpException?: (response: unknown) => unknown;
    onCancel?: () => void;
    onFinish?: () => void;
    replace?: boolean;
    only?: string[];
}

/** One request a page sent, waiting for the test to answer it. */
export interface Visit {
    method: 'get' | 'post' | 'put' | 'delete' | 'reload';
    url: string;
    /** What the page sent: the form's own fields, and nothing of its helpers. */
    data: Data;
    /** How a router visit was asked for (`replace`, `only`). */
    options?: Options;
    /** The server refused it: these field errors come back, as they do after a redirect with errors. */
    refuse: (errors: Errors) => void;
    /** The server took it. */
    accept: () => void;
    /** The request never got an answer (the device is offline, the server is down). */
    networkError: () => void;
    /** The server answered with an error status, and a body if it has one. Answers what the page's handler did (`false` keeps the page). */
    httpException?: (status: number, data?: unknown) => unknown;
}

export const inertia = {
    /** The visits sent so far, oldest first. */
    visits: [] as Visit[],
    /** The props a page changed itself (`router.replaceProp`), by their path. */
    replaced: {} as Data,
    /** What `usePage()` answers. */
    page: reactive({ props: {} as Data, flash: {} as Data, url: '/' }),
    /** Called at the moment a visit leaves, to see what the page had done by then. */
    onSend: undefined as (() => void) | undefined,
    /** Who listens for a visit about to start (`router.on('before', …)`). */
    before: new Set<() => void>(),
    reset() {
        this.visits.length = 0;
        this.before.clear();
        this.replaced = {};
        this.page.props = {};
        this.page.flash = {};
        this.page.url = '/';
        this.onSend = undefined;
    },
};

function useForm<T extends Data>(initial: T) {
    const fields = { ...initial };
    const form = reactive({
        ...initial,
        errors: {} as Errors,
        processing: false,
        reset(...names: string[]) {
            for (const name of names.length ? names : Object.keys(fields)) (form as Data)[name] = fields[name];
        },
        clearErrors() {
            form.errors = {};
        },
    }) as unknown as T & {
        errors: Errors;
        processing: boolean;
        reset: (...names: string[]) => void;
        clearErrors: () => void;
    } & Record<'post' | 'put' | 'delete', (url: string, options?: Options) => void>;

    for (const method of ['post', 'put', 'delete'] as const) {
        Object.assign(form, {
            [method](url: string, options: Options = {}) {
                // The errors stay until the answer, as Inertia's do: a page that wants them gone takes them away itself.
                form.processing = true;
                const data = Object.fromEntries(Object.keys(fields).map((name) => [name, (form as Data)[name]]));
                const done = () => {
                    form.processing = false;
                    options.onFinish?.();
                };
                options.onStart?.();
                inertia.onSend?.();
                inertia.visits.push({
                    method,
                    url,
                    data,
                    refuse(errors) {
                        form.errors = errors;
                        options.onError?.(errors);
                        done();
                    },
                    accept() {
                        form.clearErrors();
                        options.onSuccess?.();
                        // Inertia uses the successful form values as the defaults for the next reset.
                        for (const name of Object.keys(fields)) (fields as Data)[name] = (form as Data)[name];
                        done();
                    },
                    networkError() {
                        options.onNetworkError?.(new Error('Network Error'));
                        done();
                    },
                    httpException(status, data) {
                        const kept = options.onHttpException?.({ status, data });
                        done();
                        return kept;
                    },
                });
            },
        });
    }
    return form;
}

/** One visit of the router, recorded like a form's, for the test to answer. */
function record(method: Visit['method'], url: string, data: Data, options: Options) {
    for (const listener of inertia.before) listener();
    options.onStart?.();
    inertia.onSend?.();
    inertia.visits.push({
        method,
        url,
        data,
        options,
        refuse: (errors) => {
            options.onError?.(errors);
            options.onFinish?.();
        },
        accept: () => {
            options.onSuccess?.();
            options.onFinish?.();
        },
        networkError: () => {
            options.onNetworkError?.(new Error('Network Error'));
            options.onFinish?.();
        },
        httpException: (status, data) => {
            const kept = options.onHttpException?.({ status, data });
            options.onFinish?.();
            return kept;
        },
    });
}

/** `router.post(url, data, options)` and the others the pages use, recorded like a form's visit. */
const router = {
    on: (event: 'before' | 'httpException', listener: () => void) => {
        if (event === 'before') inertia.before.add(listener);
        return () => inertia.before.delete(listener);
    },
    get: (url: string, data: Data = {}, options: Options = {}) => record('get', url, data, options),
    post: (url: string, data: Data = {}, options: Options = {}) => record('post', url, data, options),
    put: (url: string, data: Data = {}, options: Options = {}) => record('put', url, data, options),
    delete: (url: string, options: Options = {}) => record('delete', url, {}, options),
    /** A plain visit to an address (after a login by passkey); `reload` is the same page asked for again. */
    visit: (url: string, options: Options = {}) => record('get', url, {}, options),
    reload: (options: Options & { only?: string[] } = {}) => record('reload', '', { only: options.only }, options),
    /** A prop changed on the page itself (no request): kept apart from the visits, by its path. */
    replaceProp: (name: string, value: unknown) => {
        inertia.replaced[name] = value;
    },
    /** A visit that replaces the history entry (the tool takes `#example` out of the address). */
    replace: (options: Options & { url: string }) => record('get', options.url, {}, options),
};

/** An Inertia link, drawn as the plain link the browser gets. A click starts a visit, as far as a listener can tell. */
const Link = defineComponent({
    props: { href: { type: String, required: true } },
    setup: (props, { slots, attrs }) => {
        const follow = (event: Event) => {
            if (!inertia.before.size) return;
            event.preventDefault();
            for (const listener of inertia.before) listener();
        };
        return () => h('a', { ...attrs, href: props.href, onClick: follow }, slots.default?.());
    },
});

/** The title a page gives itself. The real one also keeps the tags the server sent. */
const Head = defineComponent({
    props: { title: { type: String, required: true } },
    setup: (props) => () => {
        document.title = props.title;
        return null;
    },
});

export const inertiaModule = { useForm, router, Link, Head, usePage: () => inertia.page };
