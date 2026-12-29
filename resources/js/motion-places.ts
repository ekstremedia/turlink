// Parts that change places (R43 of docs/map-screen.md): the rows of a list that make room for one another, and whatever stands
// somewhere else after a change of the layout. Apart from `motion.ts`, which every page loads.
import { nextTick, shallowRef, watch, type Ref } from 'vue';
import { canMove, EASE, PANE_MS, reducedMotion, settled } from './motion';

/**
 * `useLeaving` for the rows of a list: a row that `rows` no longer has stays in its place, flagged `leaving`, until it has eased
 * out. The others glide to make room for one that comes, and together when one has gone. Each row is drawn with
 * `data-row` as `key` gives it, in `list`:
 *
 *     const drawn = useLeavingRows(() => notes.value, (note) => note.id, list);
 *     <p v-for="{ row, leaving } in drawn" :key="row.id" :data-row="row.id" class="comes from-below" :inert="leaving">
 *
 * Where more than the list itself moves (sections under one another), `around` says what glides, in the page's order. While a
 * part glides a press goes past it: a row that arrives must not put another button under the finger.
 */
export function useLeavingRows<T>(
    rows: () => readonly T[],
    key: (row: T) => string | number,
    list: Readonly<Ref<HTMLElement | null>>,
    around?: () => Iterable<Element>,
) {
    const drawn = shallowRef(rows().map((row) => ({ row, leaving: false })));
    const parts = () => [...(list.value?.children ?? [])] as HTMLElement[];
    const move = (change: () => void) => glide(around?.() ?? parts(), change, PANE_MS, { pointerEvents: 'none' });
    const element = (id: string | number) => parts().find((part) => part.dataset.row === String(id)) ?? null;

    watch(rows, async (now) => {
        const next = now.map((row) => ({ row, leaving: false }));
        const kept = new Set(now.map(key));
        // A row that goes keeps the place it had: after the row that stood before it.
        drawn.value.forEach((old, index, all) => {
            const id = key(old.row);
            if (kept.has(id) || !canMove(element(id))) return;
            const before = all
                .slice(0, index)
                .findLast((row) => next.some(({ row: other }) => key(other) === key(row.row)));
            const at = before ? next.findIndex(({ row }) => key(row) === key(before.row)) + 1 : 0;
            next.splice(at, 0, { row: old.row, leaving: true });
        });
        const going = next.filter((row) => row.leaving).map(({ row }) => key(row));
        await move(() => (drawn.value = next));
        if (going.length === 0) return;
        await Promise.all(going.map((id) => settled(element(id))));
        const gone = new Set(going);
        // One that was wanted again meanwhile is not `leaving` any more.
        const left = drawn.value.filter(({ row, leaving }) => !leaving || !gone.has(key(row)));
        if (left.length < drawn.value.length) await move(() => (drawn.value = left));
    });
    return drawn;
}

/**
 * Folds a section of a page in or out (`change`), and lets the sections after it glide to their places. The list
 * inside comes and goes by CSS, and takes no room on its way out.
 */
export function foldSection(section: Element | null | undefined, change: () => void) {
    const after: Element[] = [];
    for (let next = section?.nextElementSibling; next; next = next.nextElementSibling) after.push(next);
    return glide(after, change);
}

/** The animation `glide` gives a part, by which the next one finds it. */
const GLIDE = 'glide';

/**
 * Runs `change`, which moves `parts` to other places on the page, and lets each glide to its own from where it was seen. A part
 * on its way turns round from where it is; one that was not there before, or is not after, is left alone. It moves by
 * `transform`, so a part that comes or goes by `translate` at the same time does both. Of two parts with one inside the other the
 * outer is given first. `meanwhile` is what else holds for a part on its way.
 */
export async function glide(
    parts: Iterable<Element>,
    change: () => void,
    duration = PANE_MS,
    meanwhile: Record<string, string> = {},
) {
    const were = [...parts].map((part) => [part as HTMLElement, part.getBoundingClientRect()] as const);
    change();
    await nextTick();
    if (reducedMotion()) return;
    for (const [part, was] of were) {
        if (!part.isConnected || !was.width || !('getAnimations' in part)) continue;
        for (const animation of part.getAnimations()) if (animation.id === GLIDE) animation.cancel();
        const is = part.getBoundingClientRect();
        const [x, y] = [was.left - is.left, was.top - is.top];
        if (!is.width || (Math.abs(x) < 0.5 && Math.abs(y) < 0.5)) continue;
        const [from, to] = [`translate(${x}px, ${y}px)`, 'none'].map((transform) => ({ transform, ...meanwhile }));
        part.animate([from!, to!], {
            id: GLIDE,
            duration,
            easing: EASE,
        });
    }
}
