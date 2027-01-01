// The name, description and place editors can reopen after the saved item was changed or an edit undone.
import { ref } from 'vue';
import { useDialogDraft } from '../../dialog-draft';

/** Restore only edits to the flat fields of this item. Warn before replacing a newer edit to the same field. */
export function useEditorDraft<T extends object>(reset: () => void) {
    let active: { key: string; base: T } | undefined;
    const conflict = ref(false);
    function clear() {
        active = undefined;
        conflict.value = false;
    }
    const drafts = useDialogDraft<{ base: T; fields: T }>(() => {
        clear();
        reset();
    });
    function edit(key: string, saved: T, recovered?: T | null) {
        const kept = drafts.take(key);
        const base = { ...saved };
        active = { key, base };
        conflict.value = false;
        if (!kept) return { fields: { ...(recovered ?? saved) }, previous: undefined };
        const fields = { ...saved };
        for (const field of Object.keys(kept.fields) as (keyof T)[]) {
            const value = kept.fields[field];
            if (value === kept.base[field] || value === saved[field]) continue;
            fields[field] = value;
            if (saved[field] !== kept.base[field]) {
                conflict.value = true;
                // Closing again must not silence the warning.
                base[field] = kept.base[field];
            }
        }
        return { fields, previous: kept.base };
    }
    function changed(fields: T) {
        const base = active?.base;
        return !!base && (Object.keys(fields) as (keyof T)[]).some((key) => fields[key] !== base[key]);
    }
    function dismiss(fields: T) {
        if (active) drafts.keep(active.key, { base: active.base, fields: { ...fields } });
        active = undefined;
    }
    return { edit, dismiss, changed, conflict, clear };
}
