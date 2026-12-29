// What the panel changes without an Inertia visit: a JSON request, and the autosave of one field.
//
// A visit would leave its answer in the page's props, which the browser keeps in its history, or in a flash on the
// server. A new password must be in neither, and an autosave has nothing else to draw.
import { router } from '@inertiajs/vue3';
import { onScopeDispose, ref, shallowRef } from 'vue';
import { csrfToken } from './account/passkeys';

export interface Answer {
    /** The HTTP status; 0 when no answer came. */
    status: number;
    data: Record<string, any>;
}

/** How long an answer may take. The page is locked while it waits for one, and a network can hang for good. */
const TIMEOUT_MS = 15_000;

/** The same for a submission as it is read: its whole line can be some megabytes, and nothing is locked meanwhile. */
export const LINE_TIMEOUT_MS = 60_000;

/**
 * Sends JSON to a route of the panel. When the door has closed (`423`), the administrator is taken to it. An answer that is not here
 * in full within `timeoutMs` is none (`status: 0`): the server may have done it all the same.
 */
export async function adminRequest(
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    body: object = {},
    timeoutMs = TIMEOUT_MS,
): Promise<Answer> {
    const token = csrfToken();
    // A timer of our own (not `AbortSignal.timeout`) so that it is one a test can drive.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    let response: Response;
    let data: Record<string, any> | null;
    try {
        response = await fetch(url, {
            method,
            credentials: 'same-origin',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                ...(token ? { 'X-XSRF-TOKEN': token } : {}),
            },
            signal: abort.signal,
            // A `GET` carries none.
            ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
        });
        data = await response.json().catch(() => null);
    } catch {
        return { status: 0, data: {} };
    } finally {
        clearTimeout(timer);
    }
    if (data === null) {
        // A success cut off before its body is no answer: whoever asked does not know what was done.
        return { status: response.status < 300 ? 0 : response.status, data: {} };
    }
    if (response.status === 423) router.visit(data.confirm);

    return { status: response.status, data };
}

/**
 * One field of an account that saves itself (`handlers/admin/users.rs`, `update`). Each save sends the field and the
 * value it replaces, so that nothing another administrator saved meanwhile is written over.
 *
 * `draft` is what the control shows. A save that fails puts the server's value back and says why in `failure`, a text
 * key; one that succeeds keeps the old value in `previous`, which `undo` saves back by the same rules.
 *
 * `group` is the page prop that holds the field (`account` or `settings`). What the server answers is written there
 * too, without a request, so that Back to this page shows what is saved and not what it first came with.
 */
export function useAutosave<Value extends string | boolean>(
    url: string,
    group: 'account' | 'settings',
    field: string,
    initial: Value,
) {
    const saved = shallowRef(initial);
    const draft = shallowRef(initial);
    const previous = shallowRef<Value | null>(null);
    const failure = ref<string | null>(null);
    let sending: Promise<void> | null = null;
    // Whether the page that owns this field has been left: an answer then has no page of its own to write to.
    let left = false;
    onScopeDispose(() => (left = true));

    async function send(value: Value) {
        const was = saved.value;
        previous.value = null;
        failure.value = null;
        const { status, data } = await adminRequest('PATCH', url, { [field]: value, was: { [field]: was } });
        if (status === 200) {
            saved.value = data.value;
            if (data.value !== was) previous.value = was;
        } else if (status === 409) {
            saved.value = data.current;
            failure.value = 'admin.user.conflict';
        } else {
            failure.value = data.errors?.[field]?.[0] ?? (status === 423 ? data.message : 'admin.user.failed');
        }
        if (saved.value !== was && !left) router.replaceProp(`${group}.${field}`, saved.value);
        // What was typed while the request was out stays.
        if (draft.value === value) draft.value = saved.value;
    }

    /** Saves the draft, unless the server holds it already. Enter followed by leaving the field sends once. */
    async function commit(): Promise<void> {
        if (sending) {
            await sending;
            return commit();
        }
        const value = draft.value;
        if ((typeof value === 'string' ? value.trim() : value) === saved.value) {
            draft.value = saved.value;
            return;
        }
        sending = send(value).finally(() => (sending = null));
        await sending;
    }

    function undo() {
        if (previous.value === null) return;
        draft.value = previous.value;
        void commit();
    }

    return { saved, draft, previous, failure, commit, undo };
}
