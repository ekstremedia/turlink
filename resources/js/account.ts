// What the pages of an account share: the device's "someone is signed in" hint, and the words of
// a server error. No page of the account is built without both.
import { nextTick, ref } from 'vue';
import { holdFocus, keepInSight, type Focusable } from './focus';
import { forgetMapView } from './map/forget-view';
import { expiredKey as previewExpiredKey } from './mark/access';
import type { I18n } from './i18n';

/** What a page may show of the account it belongs to: the three things the person typed. */
export interface Profile {
    name: string;
    username: string;
    email: string;
}

/**
 * The account's sharing defaults, friend preference and optional body measurements. The server omits a
 * missing number. A control clearing a measurement sends `null`.
 */
export interface Settings {
    share_hide_ends_m: number;
    share_gpx: boolean;
    share_link_days?: number;
    accept_friend_requests: boolean;
    weight_kg?: number | null;
    height_cm?: number | null;
}

/** One place the account is signed in, as `profile::show` sends it (`SignIn`), this device first and then by use. */
export interface SignIn {
    /** `app-7` or `browser-7`: the kind and the number, the address that ends it. */
    id: string;
    kind: 'app' | 'browser';
    /** What the app called the device, or "Firefox på Windows"; absent for an app that did not say. */
    name?: string;
    created_at: string;
    /** Absent for an app until it has been used. */
    last_used_at?: string;
    current: boolean;
}

/** How much of a trip's start and end a new share hides, in words: "200 m", or that nothing is hidden. */
export function hideText(i18n: Pick<I18n, 't' | 'number'>, metres: number): string {
    return metres
        ? i18n.t('account.settings.metres', { metres: i18n.number(metres) })
        : i18n.t('account.settings.hide_none');
}

/** How long a new link lives, in words: "30 days", or for ever when there is no number. */
export function lifeText(i18n: Pick<I18n, 't' | 'number'>, days: number | null | undefined): string {
    if (days == null) return i18n.t('account.settings.never');
    if (days === 1) return i18n.t('account.settings.days_one', { days: i18n.number(days) });
    return i18n.t('account.settings.days_other', { days: i18n.number(days) });
}

/** `auth` is shared by every page of the `web` group (`HandleInertiaRequests`): the account, or `null`. */
export interface AuthProps {
    auth: { user: Profile | null };
}

/** The `localStorage` key that `partials/theme.html` reads, so a cacheable page can show "My profile". */
const HINT = 'turlink-account';

/** Read the current hint even when registration or logout happened in another tab. */
export function hasAccountHint(): boolean {
    try {
        return localStorage.getItem(HINT) !== null;
    } catch {
        return document.documentElement.dataset.account !== undefined;
    }
}

/** Account changes in this tab, where the browser does not deliver a storage event. */
export const ACCOUNT_CHANGED = 'turlink-account-changed';

/** The generation retired by a plain 401, so a concurrent deletion can still be handled once. */
export const expiredKey = import.meta.env.MODE === 'mark-map' ? previewExpiredKey : 'turlink-expired-generation';

/**
 * Writes down on this device whether someone is signed in, and tells the document now (the inline
 * script reads it only when a page loads). It is a hint for the header's links and nothing more: the server
 * decides who may see `/profil`. Storage may be refused (private browsing), and then the hint is only the
 * document's for as long as it stays open.
 */
export function rememberAccount(signedIn: boolean, reason?: 'expired') {
    const changed = signedIn !== hasAccountHint();
    if (changed && !signedIn) forgetMapView();
    try {
        // A delayed deletion can cross only a plain refusal of the same session. Repeated
        // guest reads leave the proof intact, while an explicit logout or login retires it.
        if (signedIn || reason !== 'expired') localStorage.removeItem(expiredKey);
        // A standalone page can have its confirmed viewer in private props before the map has remembered an id.
        else if (localStorage.getItem(HINT) !== null) localStorage.setItem(expiredKey, String(accountGeneration()));
    } catch {
        // Failure to record the generation must not stop the hint from being cleared.
    }
    try {
        // Every account page says what is true on load: only a change (a login, a logout) is news to the map page.
        if ((localStorage.getItem(HINT) !== null) !== signedIn) bumpGeneration();
        if (signedIn) localStorage.setItem(HINT, '1');
        else {
            localStorage.removeItem(HINT);
            // Nobody signed in, so nobody is remembered: the id dies with the hint, on every page that clears it.
            localStorage.removeItem(REMEMBERED);
        }
    } catch {
        // No storage, no hint: the header shows the guest links on a cacheable page, as with scripts off.
    }
    if (signedIn) document.documentElement.dataset.account = '';
    else delete document.documentElement.dataset.account;
    if (changed) window.dispatchEvent(new Event(ACCOUNT_CHANGED));
}

/** The `localStorage` key of the account the map page last saw signed in under the hint (`record/account.ts`). */
export const REMEMBERED = 'turlink-account-id';

/** The `localStorage` key of the counter that every login and logout makes bigger (`accountGeneration`). */
const GENERATION = 'turlink-account-generation';

/**
 * A number that grows each time someone signs in or out in any tab of this browser (the hint going on or off, an id forgotten by
 * the login and registration pages). The map page asks `/account/me`, and trusts the answer only if this number is the one it
 * had when the request went out: the hint and the id alone look the same after "logged out and in as someone else".
 */
export function accountGeneration(): number {
    try {
        return Number(localStorage.getItem(GENERATION)) || 0;
    } catch {
        return 0;
    }
}

function bumpGeneration() {
    try {
        localStorage.setItem(GENERATION, String(accountGeneration() + 1));
    } catch {
        // No storage: there is no other tab to tell either, and no id to be wrong about.
    }
}

/** The keys whose change in another tab means that the account of this browser may have changed (the `storage` event's `key`). */
export const ACCOUNT_STORAGE_KEYS: readonly string[] = [HINT, REMEMBERED];

/** The number of the account the map page last confirmed under the present hint, or `null`: no hint, no id. */
export function rememberedAccountId(): number | null {
    try {
        const id = Number(localStorage.getItem(HINT) ? localStorage.getItem(REMEMBERED) : null);
        return Number.isInteger(id) && id > 0 ? id : null;
    } catch {
        return null;
    }
}

/**
 * Writes down which account the hint stands for (`id`), or forgets it (`null`). Only the map page, once `/account/me` answered.
 */
export function rememberAccountId(id: number | null) {
    const before = rememberedAccountId();
    try {
        if (id !== null || localStorage.getItem(REMEMBERED) !== null) localStorage.removeItem(expiredKey);
        if (id === null) {
            // The login and registration pages forget the id: someone is about to sign in, maybe as another account.
            if (localStorage.getItem(REMEMBERED) !== null) bumpGeneration();
            localStorage.removeItem(REMEMBERED);
        } else localStorage.setItem(REMEMBERED, String(id));
    } catch {
        // No storage: an offline visit is a guest's, which is the safe side.
    }
    if (before !== null && before !== id) window.dispatchEvent(new Event(ACCOUNT_CHANGED));
}

/**
 * The text of an error the server sent for a field: a key (`account.error.email_taken`) is the page's
 * own text for it, and anything else (a message the framework made, as for a form field no rule knows)
 * is shown as it came.
 */
export function errorText(i18n: Pick<I18n, 't' | 'has'>, message: string | undefined): string | undefined {
    if (!message) return undefined;
    return i18n.has(message) ? i18n.t(message) : message;
}

/**
 * Puts the focus in the first refused field of `form`, once the page shows its error, and both in sight: the person lands where
 * to fix it. A page with more than one form names the one that was sent, for another may still show an old refusal.
 */
export async function focusInvalidIn(form: ParentNode | null | undefined) {
    await nextTick();
    const field = form?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (!field) return;
    field.focus();
    void keepInSight(field, field.closest('.field, .field-row') ?? field);
}

/** The same where the page, or the dialog that is open over it, has one form. */
export const focusFirstInvalid = () => focusInvalidIn(document.querySelector('dialog[open]') ?? document);

/**
 * For a visit whose button is off while it is out, or goes away with what it did: put these two among the visit's options, and
 * the focus is held through it (`focus.ts`). `instead` is where it goes when the button is gone.
 */
export function heldVisit(instead: Focusable[] = []) {
    let over = () => {};
    return {
        onStart: () => void holdFocus(document.activeElement, new Promise<void>((done) => (over = done)), instead),
        onFinish: () => over(),
    };
}

/**
 * A form whose request got no answer: Inertia throws then, and the page would say nothing. Put `offline` among the visit's
 * options and `lost` in an alert by the button; a new visit starts anew, so that the same failure twice is announced twice. So do
 * the refusals of `form`, for the same reason. The button, which is off meanwhile, has the focus again afterwards (`heldVisit`),
 * and a refused form stays where the page is scrolled to.
 */
export function useLostConnection(form?: { clearErrors: () => unknown }) {
    const lost = ref(false);
    const held = heldVisit();
    return {
        lost,
        offline: {
            preserveScroll: 'errors' as const,
            onStart: () => {
                lost.value = false;
                form?.clearErrors();
                held.onStart();
            },
            onFinish: held.onFinish,
            onNetworkError: () => {
                lost.value = true;
                return false;
            },
        },
    };
}

// The email address typed on Log in, carried to "Forgot your password?" so it is not typed twice. Held in memory for
// that one visit: an address in the web address would be in the history and the server's log, and one in storage would
// stay on a shared computer.
let typedEmail = '';

/** Log in leaves what was typed, on the way to the forgotten password. */
export function carryEmail(email: string) {
    typedEmail = email;
}

/** The address that was left, once; empty when the page was opened another way. */
export function takeEmail(): string {
    const email = typedEmail;
    typedEmail = '';
    return email;
}
