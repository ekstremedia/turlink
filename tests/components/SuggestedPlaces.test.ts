// The places of a version in review, from yellow to green to the route's own. Synthetic places and no map.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { nextTick, ref, shallowRef } from 'vue';
import type { Suggested } from '../../resources/js/route-photos/client';
import { useSuggestedPlaces } from '../../resources/js/routes/suggested';
import { mountPage } from './mount';

const place = (kind: string, lon: number): Suggested => ({ kind, name: null, note: null, lon, lat: 60 });
const [water, bench] = [place('water', 10), place('bench', 10.1)];

function setup() {
    const route = ref('one');
    const published = shallowRef([water]);
    const suggested = shallowRef<Suggested[]>();
    const refresh = vi.fn(async () => {});
    let spots!: ReturnType<typeof useSuggestedPlaces>;
    mountPage({
        setup() {
            spots = useSuggestedPlaces(
                () => route.value,
                () => published.value,
                () => suggested.value,
                refresh,
            );
            return () => null;
        },
    });
    const looks = () => spots.places.value.map(({ kind }, index) => [kind, spots.stateOf(index)]);
    return { route, published, suggested, refresh, looks };
}
afterEach(() => vi.useRealTimers());

it('puts a suggested place after the public ones, and turns it green when it is one of them', async () => {
    vi.useFakeTimers();
    const { published, suggested, refresh, looks } = setup();
    suggested.value = [bench];
    await nextTick();
    expect(looks()).toEqual([
        ['water', undefined],
        ['bench', 'pending'],
    ]);
    // The list may lose it before the route has it. It stays yellow until the route is read again.
    refresh.mockImplementation(async () => {
        expect(looks()[1]).toEqual(['bench', 'pending']);
        published.value = [bench, water];
    });
    suggested.value = [];
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
    expect(looks()).toEqual([
        ['bench', 'approved'],
        ['water', undefined],
    ]);
    await vi.advanceTimersByTimeAsync(1600);
    expect(looks()[0]).toEqual(['bench', 'fading']);
    await vi.advanceTimersByTimeAsync(320);
    expect(looks()[0]).toEqual(['bench', undefined]);
});

it('does not read the route again when the new version came first', async () => {
    const { published, suggested, refresh, looks } = setup();
    suggested.value = [bench];
    await nextTick();
    published.value = [water, bench];
    await nextTick();
    expect(looks()[1]).toEqual(['bench', 'approved']);
    suggested.value = [];
    await nextTick();
    expect(refresh).not.toHaveBeenCalled();
});

it('takes a declined place away once the route has been read, without a word of approval', async () => {
    const { suggested, refresh, looks } = setup();
    suggested.value = [bench];
    await nextTick();
    suggested.value = [];
    await vi.waitFor(() => expect(looks()).toEqual([['water', undefined]]));
    expect(refresh).toHaveBeenCalledOnce();
});

it('hides them at once when the account is gone or another route opens', async () => {
    const { route, suggested, refresh, looks } = setup();
    suggested.value = [bench];
    await nextTick();
    suggested.value = undefined;
    await nextTick();
    expect(looks()).toEqual([['water', undefined]]);
    suggested.value = [bench];
    await nextTick();
    route.value = 'two';
    await nextTick();
    expect(looks()).toEqual([['water', undefined]]);
    expect(refresh).not.toHaveBeenCalled();
});
