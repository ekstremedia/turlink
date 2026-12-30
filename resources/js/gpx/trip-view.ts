/**
 * Loading the trip view (`TripView.vue`: the map host, the inspector with the editing tools, the graphs and the export
 * dialog) on demand, and what the page does when that fails.
 *
 * Vue's `defineAsyncComponent` would do the first half, but it keeps a rejected load for the life of the page: after its
 * retries a later render gets the same failure. A visitor whose network dropped for a moment would then have a page that
 * can never show a trip again short of a reload. This loader forgets a failure when the next file begins to open, so that
 * the next open runs the import again, and it exposes the failure as a flag that the page turns into a sentence in its
 * alert region (`gpx.error.view_failed` on /rediger-kart). The trip pages (`ServerTripStage.vue`) load the view and the
 * trip's story with it, and have a button instead of a next file. (A browser that remembers a failed module fetch for
 * the page's life, as some do, still needs a reload; the import is made again regardless.)
 */
import { ref, shallowRef, type Component, type ShallowRef } from 'vue';

/** What a module that holds the trip view looks like: its default export is the component. */
export type TripViewModule = { default: Component };

/**
 * Where the trip view comes from: one import, shared by the page and the tests (a test replaces `load` to make it fail).
 * The literal specifier is what lets the bundler give the view a chunk of its own.
 */
export const tripViewSource = {
    load: (): Promise<TripViewModule> => import('../components/TripView.vue') as Promise<TripViewModule>,
};

/**
 * The loader of one page. `ensure` starts the import if the view is not there yet and nobody has failed it; `again` is
 * what a new file or "Try again" calls, which forgets an earlier failure first. A failed import is tried once more at once
 * (a network that dropped for a moment) before it is called a failure.
 */
export function createTripViewLoader(source: { load: () => Promise<TripViewModule> } = tripViewSource) {
    const component: ShallowRef<Component | null> = shallowRef(null);
    const failed = ref(false);
    let pending: Promise<void> | null = null;

    const attempt = async () => {
        try {
            return await source.load();
        } catch {
            return await source.load();
        }
    };

    function ensure(): Promise<void> {
        if (pending) return pending;
        if (component.value || failed.value) return Promise.resolve();
        pending = attempt()
            .then(
                (module) => {
                    component.value = module.default;
                },
                () => {
                    failed.value = true;
                },
            )
            .finally(() => {
                pending = null;
            });
        return pending;
    }

    /** A new file is opening: a failure of the last one is forgotten, and the view is fetched again if it is not there. */
    function again(): Promise<void> {
        failed.value = false;
        return ensure();
    }

    return { component, failed, ensure, again };
}
