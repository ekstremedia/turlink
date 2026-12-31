// Only forms import this. A draft belongs to its mounted page and never goes into browser storage.
import { onScopeDispose } from 'vue';
import { ACCOUNT_STORAGE_KEYS, ACCOUNT_CHANGED, REMEMBERED } from './account';

/**
 * Keep unfinished input by item. Dismissal leaves it here, Cancel and a successful send clear it.
 * The owner can keep drawing the outgoing form through its fade. On account change reset that too.
 * For temporary images, pass a disposer or take ownership back when reopening the editor.
 */
export function useDialogDraft<T>(onReset?: () => void, dispose?: (item: T) => void) {
    const entries = new Map<string, T>();

    function take(key: string) {
        const item = entries.get(key);
        entries.delete(key);
        return item;
    }
    function clear(key: string) {
        const item = take(key);
        if (item !== undefined) dispose?.(item);
    }
    function keep(key: string, item: T) {
        if (entries.get(key) === item) return;
        clear(key);
        entries.set(key, item);
    }
    function reset() {
        if (dispose) for (const item of entries.values()) dispose(item);
        entries.clear();
    }
    function retire() {
        reset();
        onReset?.();
    }
    function changed(event: StorageEvent) {
        // The first successful /account/me in another tab can fill in an id for the same session.
        if (event.key === REMEMBERED && !event.oldValue && event.newValue) return;
        if (event.key === null || ACCOUNT_STORAGE_KEYS.includes(event.key)) retire();
    }
    window.addEventListener('storage', changed);
    window.addEventListener(ACCOUNT_CHANGED, retire);
    // A page in the back/forward cache stays mounted, even after leaving the site.
    window.addEventListener('pagehide', retire);
    onScopeDispose(() => {
        window.removeEventListener('storage', changed);
        window.removeEventListener(ACCOUNT_CHANGED, retire);
        window.removeEventListener('pagehide', retire);
        reset();
    });
    return { get: (key: string) => entries.get(key), keep, take, clear, reset };
}
