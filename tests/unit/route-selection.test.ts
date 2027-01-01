// A map press, a row and Back lead to different places. No hidden selection survives Close.
import { expect, it } from 'vite-plus/test';
import { createSelection } from '../../resources/js/routes/selection';

const shared = [
    { id: 'long', length_m: 20 },
    { id: 'short', length_m: 10 },
    { id: 'own', walk: true as const },
];
it.each([false, true])('opens one route at once and returns to its origin (list %s)', (listed) => {
    const s = createSelection();
    if (listed) s.find();
    const route = { id: 'trail', part: 2 };
    s.pick([route], [1, 2]);
    expect(s.state.step).toBe('open');
    expect(s.current()).toBe(route);
    expect(s.state.full).toBe(false);
    s.state.full = true;
    s.back();
    expect(s.state.step).toBe('open');
    s.back();
    expect(s.state.step).toBe(listed ? 'list' : 'map');
    expect(s.current()).toBeUndefined();
});
it('keeps a walk on its card, then opens an unambiguous walker route on first press', () => {
    const s = createSelection();
    s.pick([{ id: 'trip', walk: true }]);
    expect(s.state.step).toBe('card');
    s.pick([{ id: 'route', community: true }]);
    expect(s.state.step).toBe('open');
    s.back();
    expect(s.state.step).toBe('map');
});
it('keeps an own walk first even when a shared walk and a marked route are shorter', () => {
    const selection = createSelection();
    selection.pick([
        { id: 'friend', walk: true, shared: true, length_m: 25 },
        { id: 'long', length_m: 20 },
        { id: 'own', walk: true, length_m: 50 },
        { id: 'short', length_m: 10 },
    ]);
    expect(selection.state.hits.map(({ id }) => id)).toEqual(['own', 'friend', 'short', 'long']);
});
it('puts walks first, pages both ways and opens a repeated press on the same part', () => {
    const s = createSelection();
    s.pick(shared, [1, 2]);
    expect(s.current()?.id).toBe('own');
    s.page(-1);
    expect(s.current()?.id).toBe('long');
    s.page(4);
    expect(s.current()?.id).toBe('short');
    s.pick(shared, [1, 2]);
    expect(s.state.step).toBe('open');
    s.state.full = true;
    s.back();
    expect(s.state.step).toBe('open');
    s.back();
    expect(s.state.step).toBe('card');
    s.pick([{ id: 'short', part: 0 }], [2, 3]);
    expect(s.state.step).toBe('open');
    expect(s.current()?.part).toBe(0);
    s.back();
    expect(s.current()).toBeUndefined();
    expect(s.state.step).toBe('map');
});
it('starts with the short list only above five and distinguishes Back from Close', () => {
    const s = createSelection();
    s.find();
    s.state.level = 'full';
    const hits = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
    s.pick(hits.slice(1), [1, 2]);
    expect(s.state.step).toBe('card');
    s.pick(hits.slice(0, 1).concat(hits.slice(2), [{ id: 'new' }]), [2, 3]);
    expect(s.state.step).toBe('pick');
    s.page(3);
    s.choose();
    s.back();
    expect(s.current()?.id).toBe('4');
    s.back();
    expect(s.state.step).toBe('list');
    expect(s.state.level).toBe('full');
    s.open();
    s.close();
    expect(s.state.list).toBe(false);
    expect(s.state.step).toBe('map');
});
it('Find always returns to the last tab with nothing selected', () => {
    const s = createSelection();
    s.state.tab = 'mine';
    s.pick(shared, [1, 2]);
    s.find();
    expect(s.state.tab).toBe('mine');
    expect(s.current()).toBeUndefined();
    s.back();
    s.page(1);
    s.pick([], [0, 0]);
    expect(s.state.step).toBe('map');
});
it('says that a walk was withdrawn until something else is chosen, and not when the person closes it', () => {
    const s = createSelection();
    const walk = { id: 'friend', walk: true as const, shared: true };
    s.pick([walk]);
    s.close();
    expect(s.state.withdrawn).toBe(false);
    s.pick([walk]);
    s.refreshWalks(() => undefined);
    expect(s.state.step).toBe('map');
    // The panel closes itself after that, which is no closing by the person.
    s.close();
    expect(s.state.withdrawn).toBe(true);
    s.find();
    expect(s.state.withdrawn).toBe(false);
});
