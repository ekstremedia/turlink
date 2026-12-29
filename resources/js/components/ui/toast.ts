// A stack belongs to its screen. One message expiring never resets the others' timers.
import { onBeforeUnmount, shallowRef } from 'vue';
import type { IconName } from '../../icons';
import { TOAST_MS } from '../../motion';

/** Give each occurrence its own id so repeated words animate and are announced again. */
export interface ToastMessage {
    id: number;
    text: string;
    icon?: IconName;
    testid?: string;
    /** The same event was already announced in another live region. */
    silent?: boolean;
    /** When present the whole message is a button leading to a dialog. */
    openDialog?: () => void;
}

/** Show the newest confirmation first. Dismiss related messages together when their context changes. */
export function useToasts<Extra extends object = object>() {
    type T = ToastMessage & Extra;
    let nextId = 0;
    const messages = shallowRef<readonly T[]>([]);
    const timers = new Map<number, ReturnType<typeof setTimeout>>();

    function dismiss(matches: (message: T) => boolean = () => true) {
        const keep = messages.value.filter((message) => {
            if (!matches(message)) return true;
            clearTimeout(timers.get(message.id));
            timers.delete(message.id);
            return false;
        });
        if (keep.length !== messages.value.length) messages.value = keep;
    }

    function show(content: Omit<ToastMessage, 'id'> & Extra, lifetime = TOAST_MS) {
        const message = { ...content, id: ++nextId };
        messages.value = [message, ...messages.value];
        timers.set(
            message.id,
            setTimeout(() => dismiss((row) => row.id === message.id), lifetime),
        );
    }

    onBeforeUnmount(() => dismiss());
    return {
        get messages() {
            return messages.value;
        },
        show,
        dismiss,
    };
}
