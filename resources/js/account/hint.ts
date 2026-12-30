// The "someone is signed in" hint, kept true by the frame of a page (`SiteHeader.vue`, `QuietShell.vue`). A module of its own, so
// that `account.ts`, which the map's recorder reads too, knows nothing of Inertia.
import { usePage } from '@inertiajs/vue3';
import { watchEffect } from 'vue';
import { rememberAccount, type AuthProps } from '../account';

/**
 * Writes down on this device what the server says of the visitor, on every page of the `web` group (they share `auth`), for as
 * long as the component lives. A public page (`/rediger-kart`) shares no `auth`: it has no say, and the stored hint
 * stays as it was.
 */
export function useAccountHint() {
    const page = usePage<Partial<AuthProps>>();
    watchEffect(() => {
        const auth = page.props.auth;
        if (auth) rememberAccount(auth.user !== null);
    });
}
