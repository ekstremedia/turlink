// What an approval does to something on show: green for a moment, and then like the others. A photo and a place do the same.
import { onBeforeUnmount, shallowRef } from 'vue';
import { SCREEN_MS } from '../motion';

/** Green, and then on its way to the ordinary white. */
export type Mark = 'approved' | 'fading';

/** How long it is green before it is like the others. */
const APPROVED_MS = 1600;

/** The marks of what is on show, by id. `changed` is told as they fade and go, not as they are set. */
export function useMarks(changed = () => {}) {
    const marks = shallowRef<ReadonlyMap<string, Mark>>(new Map());
    let timers: ReturnType<typeof setTimeout>[] = [];
    function mark(ids: string[], as?: Mark) {
        const next = new Map(marks.value);
        for (const id of ids) {
            if (as) next.set(id, as);
            else next.delete(id);
        }
        marks.value = next;
    }
    function celebrate(ids: string[]) {
        if (!ids.length) return;
        mark(ids, 'approved');
        const later = (as: Mark | undefined, ms: number) =>
            timers.push(
                setTimeout(() => {
                    mark(ids, as);
                    changed();
                }, ms),
            );
        later('fading', APPROVED_MS);
        later(undefined, APPROVED_MS + SCREEN_MS);
    }
    function forget() {
        timers.forEach(clearTimeout);
        timers = [];
        marks.value = new Map();
    }
    onBeforeUnmount(forget);
    return { marks, celebrate, forget };
}
