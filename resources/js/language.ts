// A language is another address of this page. Keep the component, the map and any unfinished work.
import { canonicalMapPath } from './map-address';
import { router } from '@inertiajs/vue3';

let pending: VoidFunction | undefined;

/** Leave modified clicks to the browser. A normal click needs only the localized page props. */
export function changeLanguage(event: MouseEvent, close?: () => void) {
    if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
        return;
    const link = event.currentTarget as HTMLAnchorElement;
    const url = new URL(link.href);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    close?.();
    if (link.hreflang === document.documentElement.lang) {
        pending?.();
        return;
    }
    // Map controls write the camera to the address without a hashchange. Read it at the press.
    // Inertia keeps the map mounted. This visit never leaves the document.
    url.pathname = canonicalMapPath(url.pathname);
    url.hash = location.hash;
    let cancel: VoidFunction;
    router.visit(url, {
        // Back and Forward remount Inertia components. Don't leave a second copy of an active walk or edit.
        replace: true,
        onCancelToken(token) {
            cancel = token.cancel;
            pending = cancel;
        },
        onFinish() {
            if (pending === cancel) pending = undefined;
        },
        only: ['locale', 'messages', 'languages', 'head'],
        preserveState: true,
        preserveScroll: true,
        showProgress: false,
    });
}
