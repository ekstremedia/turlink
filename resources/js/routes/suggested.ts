// The places on the map of an open route: its own, and those in a version that waits for a reviewer. Only their sender and an
// admin are told of the latter (`route-photos/PhotoButton.vue` asks). Approved while it is on show, one turns green for a moment.
import { computed, shallowRef, watch } from 'vue';
import type { PinState } from '../map/route-pins';
import type { Suggested } from '../route-photos/client';
import { useMarks } from '../route-photos/marks';

/** Places have no id. Two of a kind at one point are the same. */
export const samePlace = (a: Suggested, b: Suggested) => a.lat === b.lat && a.lon === b.lon && a.kind === b.kind;
const keyOf = ({ lat, lon, kind }: Suggested) => [lat, lon, kind].join();

/**
 * `suggested` is `undefined` when nobody may know, and then they go at once. Where one is gone from a list that was read, it was
 * decided on: `refresh` reads the route again, and until it has, the place stays as it was.
 */
export function useSuggestedPlaces(
    route: () => string | undefined,
    published: () => Suggested[],
    suggested: () => Suggested[] | undefined,
    refresh: () => Promise<void>,
) {
    const { marks, celebrate, forget } = useMarks();
    const waiting = shallowRef<Suggested[]>([]);
    const isPublic = (place: Suggested) => published().some((own) => samePlace(own, place));
    watch(route, () => {
        waiting.value = [];
        forget();
    });
    /** Those that became the route's own turn green, and wait no more. */
    const approve = () => {
        const approved = waiting.value.filter(isPublic);
        if (!approved.length) return;
        celebrate(approved.map(keyOf));
        waiting.value = waiting.value.filter((place) => !approved.includes(place));
    };
    watch(published, approve);
    let turn = 0;
    watch(suggested, async (now) => {
        const mine = ++turn;
        const gone = now
            ? waiting.value.filter((old) => !isPublic(old) && !now.some((one) => samePlace(one, old)))
            : [];
        waiting.value = [...(now ?? []), ...gone];
        if (!gone.length) return;
        await refresh();
        if (mine !== turn) return;
        // The watcher of the public places may not have run yet, and would find nothing left to turn green.
        approve();
        waiting.value = now!;
    });
    const places = computed(() => [...published(), ...waiting.value.filter((place) => !isPublic(place))]);
    const stateOf = (index: number): PinState | undefined => {
        const place = places.value[index];
        if (!place) return undefined;
        return index < published().length ? marks.value.get(keyOf(place)) : 'pending';
    };
    return { places, stateOf };
}
