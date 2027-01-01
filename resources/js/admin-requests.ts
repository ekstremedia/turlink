// What the panel changes without an Inertia visit: a JSON request, and the autosave of one field. And what it does when the
// door has closed behind an open page, two hours after it was opened: the administrator confirms in a dialog over the page, and
// the same request is sent again, so that nothing typed is lost (WCAG 2.2.1).
//
// A visit would leave its answer in the page's props, which the browser keeps in its history, or in a flash on the
// server. A new password must be in neither, and an autosave has nothing else to draw.
import { router } from '@inertiajs/vue3';
import { onScopeDispose, ref, shallowRef } from 'vue';
import { csrfToken } from './account/csrf';
import type { Messages } from './i18n';

type Method = 'GET' | 'POST' | 'PATCH';

export interface Answer {
    /** The HTTP status; 0 when no answer came. */
    status: number;
    data: Record<string, any>;
}

/** How long an answer may take. The page is locked while it waits for one, and a network can hang for good. */
const TIMEOUT_MS = 15_000;

/** The same for a submission as it is read: its whole line can be some megabytes, and nothing is locked meanwhile. */
export const LINE_TIMEOUT_MS = 60_000;

/** What the server says when the door has closed (`423`, `handlers/admin/confirmations.rs`, `locked`). */
export interface Closed {
    /** The address of the confirm page, for a page that cannot ask by itself. */
    confirm: string;
    /** Whether the account has a passkey. */
    passkeys: boolean;
    messages: Messages;
}

let ask: ((closed: Closed) => Promise<boolean>) | null = null;

/** The dialog that asks (`DoorDialog.vue`) is there from now on, and until what calls this is taken away. */
export function keepTheDoor(by: NonNullable<typeof ask>) {
    ask = by;
    onScopeDispose(() => {
        if (ask === by) ask = null;
    });
}

/** Has the administrator confirm, and answers whether the door is open again. A page without the dialog, such as the map, goes to the confirm page. */
export function openTheDoor(closed: Closed): Promise<boolean> {
    if (ask) return ask(closed);
    router.visit(closed.confirm);
    return Promise.resolve(false);
}

/**
 * For the options of every Inertia visit that stays on its page: `again` sends it once more when the door has closed and been
 * opened. Without `again` nothing is asked: a reload the page makes by itself must not take the focus from who is writing.
 */
export const behindTheDoor = (again?: () => void) => ({
    onHttpException(response: { status: number; data?: unknown }) {
        if (response.status !== 423) return;
        if (again) void openTheDoor(response.data as Closed).then((open) => open && again());
        return false;
    },
});

/**
 * Sends JSON to a route of the panel, and once more when the door had closed (`423`) and the administrator has confirmed. An
 * answer that is not here in full within `timeoutMs` is none (`status: 0`): the server may have done it all the same.
 */
export async function adminRequest(
    method: Method,
    url: string,
    body: object = {},
    timeoutMs = TIMEOUT_MS,
): Promise<Answer> {
    const answer = await requestOnce(method, url, body, timeoutMs);
    if (answer.status === 423 && (await openTheDoor(answer.data as Closed)))
        return adminRequest(method, url, body, timeoutMs);
    return answer;
}

/** `adminRequest` without the question: a closed door is an answer like the others. */
export async function requestOnce(
    method: Method,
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

    return { status: response.status, data };
}

/**
 * One field of an account that saves itself (`handlers/admin/users.rs`, `update`). Each save sends the field and the
 * value it replaces, so that nothing another administrator saved meanwhile is written over.
 *
 * `draft` is what the control shows. A save that fails says why in `failure`, a text key, and leaves a text as it was typed,
 * to be mended (WCAG 3.3.1); a switch, and a value another administrator has changed, show what the server holds. One that
 * succeeds keeps the old value in `previous`, which `undo` saves back by the same rules.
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
    /** The value that was sent last. */
    let sent: Value | null = null;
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
            failure.value = data.errors?.[field]?.[0] ?? 'admin.user.failed';
            if (typeof value === 'string') return;
        }
        if (saved.value !== was && !left) router.replaceProp(`${group}.${field}`, saved.value);
        // What was typed while the request was out stays.
        if (draft.value === value) draft.value = saved.value;
    }

    /** Saves the draft, unless the server holds it already. Enter followed by leaving the field sends once. */
    async function commit(): Promise<void> {
        if (sending) {
            if (draft.value === sent) return sending;
            await sending;
            return commit();
        }
        const value = draft.value;
        if ((typeof value === 'string' ? value.trim() : value) === saved.value) {
            // What another administrator saved stands here now, and the words that say so stay.
            if (failure.value !== 'admin.user.conflict') failure.value = null;
            draft.value = saved.value;
            return;
        }
        sent = value;
        sending = send(value).finally(() => (sending = null));
        await sending;
    }

    /**
     * Leaving the field saves as Enter does. What the server has judged and refused is sent again with Enter alone. Without a
     * judgement (no answer, a closed door, a server that failed) the words say "Try again", and leaving the field does.
     */
    function leave() {
        const judged = failure.value && failure.value !== 'admin.user.failed';
        if (!judged || draft.value !== sent) void commit();
    }

    function undo() {
        if (previous.value === null) return;
        draft.value = previous.value;
        void commit();
    }

    /** Leaves what was typed, and what was wrong with it. */
    function reset() {
        draft.value = saved.value;
        failure.value = null;
    }

    return { saved, draft, previous, failure, commit, leave, undo, reset };
}
