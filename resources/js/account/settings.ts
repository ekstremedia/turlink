// The account's settings save themselves on My profile.
// A change is one `PATCH /account/me` with that setting alone, so that nothing the app saved
// meanwhile is written over. The rules are the server's (`profile::UpdateSettings`).
import { router } from '@inertiajs/vue3';
import { onScopeDispose, reactive, ref } from 'vue';
import type { Settings } from '../account';
import { csrfToken } from './passkeys';

/** The choices the page offers: metres hidden at each end of a trip, and the days a link lives. */
export const PRESET_HIDE = [0, 200, 500, 1000];
export const PRESET_DAYS = [1, 7, 30, 90, 365];

/** The choices, with the account's own value when the app set one that is not among them. */
export const withCurrent = (presets: number[], current: number | null) =>
    current === null || presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);

/** The settings as the controls hold them: `null` is a link that never expires, which the server sends as no number at all. */
export type SettingValues = Omit<Settings, 'share_link_days'> & { share_link_days: number | null };
export type SettingName = keyof SettingValues;

/** Longer than a save takes on a poor line; after it the control says that something went wrong instead of keeping quiet. */
const PATIENCE_MS = 15_000;

/**
 * Saves one setting for the account `viewerId`. Answers the text key of the reason it was refused, or `null` when it is saved.
 */
async function save(viewerId: number, name: SettingName, value: unknown): Promise<string | null> {
    const token = csrfToken();
    try {
        const response = await fetch('/account/me', {
            method: 'PATCH',
            credentials: 'same-origin',
            // Someone who presses and leaves the page has still chosen.
            keepalive: true,
            signal: AbortSignal.timeout(PATIENCE_MS),
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'X-Expected-Account': String(viewerId),
                ...(token ? { 'X-XSRF-TOKEN': token } : {}),
            },
            body: JSON.stringify({ settings: { [name]: value } }),
        });
        if (response.ok) return null;
        if (response.headers.get('X-Account-Mismatch') === '1') return OTHER_ACCOUNT;
        // A text key, of a refused setting too (`http::errors`).
        return (await response.json()).message ?? 'error.generic';
    } catch {
        return 'error.generic';
    }
}

/** Another account has signed in to this browser since the page was drawn: nothing here is about the one signed in. */
const OTHER_ACCOUNT = 'other-account';

/**
 * `shown` is what the controls show, and `change` is a press on one of them: it shows at once and is saved after what is already
 * on its way, so the last choice wins. `saves` counts what was saved. A refusal puts the saved value back,
 * with its text key in `refused`.
 */
export function useSettings(settings: Settings, viewerId: number) {
    const saved: SettingValues = { ...settings, share_link_days: settings.share_link_days ?? null };
    const shown = reactive({ ...saved });
    const refused = reactive<Partial<Record<SettingName, string>>>({});
    const saves = ref(0);
    const waiting = new Set<SettingName>();
    let sending = false;
    let left = false;
    onScopeDispose(() => (left = true));

    function change<Name extends SettingName>(name: Name, value: SettingValues[Name]) {
        shown[name] = value;
        delete refused[name];
        waiting.add(name);
        if (!sending) void send();
    }

    async function send() {
        sending = true;
        // A setting changed again while the loop runs is added anew, and the loop comes to it.
        for (const name of waiting) {
            waiting.delete(name);
            const value = shown[name];
            if (value === saved[name]) continue;
            const reason = await save(viewerId, name, value);
            if (reason === OTHER_ACCOUNT) return location.reload();
            if (reason === null) {
                Object.assign(saved, { [name]: value });
                saves.value++;
                // Back to this page shows what is saved and not what it first came with. Another page has its own props.
                if (!left) router.replaceProp('settings', { ...saved });
            } else if (!waiting.has(name)) {
                Object.assign(shown, { [name]: saved[name] });
                refused[name] = reason;
            }
        }
        sending = false;
    }

    return { shown, refused, saves, change };
}
