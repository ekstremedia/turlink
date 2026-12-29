// Clipboard permission can arrive after another copy, a withdrawal or a switch to a reader preview.
import { onBeforeUnmount, ref } from 'vue';

/** Confirm only the latest copy. Keep denied text available for manual selection until its context changes. */
export function useClipboardFeedback(copied: () => void, clear?: () => void) {
    const manualCopy = ref('');
    let attempt = 0;

    function resetCopy() {
        attempt++;
        manualCopy.value = '';
        clear?.();
    }
    onBeforeUnmount(resetCopy);

    async function copy(text: string) {
        if (!text) return;
        const current = ++attempt;
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            if (current !== attempt) return;
            clear?.();
            manualCopy.value = text;
            return;
        }
        if (current !== attempt) return;
        manualCopy.value = '';
        copied();
    }

    return { copy, manualCopy, resetCopy };
}
