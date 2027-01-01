// A draft addresses the immutable order of the full recording, including identical stationary fixes.
import { effectScope, nextTick, ref, watch } from 'vue';
import { describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import { keptTrack, previewOf, removeFrom, type Span } from '../../resources/js/components/trip-editor/line-preview';
import { createWalkDraft } from '../../resources/js/components/trip-editor/walk-draft';
import { createI18n } from '../../resources/js/i18n';
import type { ReviewApi } from '../../resources/js/record/api';
import type { Zone } from '../../resources/js/record/types';
import { core, coreParser } from './support';

const zones = vi.fn<() => Promise<Zone[]>>();
vi.mock('../../resources/js/gpx/parser', () => ({ createParser: () => coreParser() }));
vi.mock('../../resources/js/record/store', () => ({ idbStore: async () => ({ zones }) }));
vi.mock('../../resources/js/record/core', async (original) => {
    const actual = await original<typeof import('../../resources/js/record/core')>();
    return { ...actual, recordCore: () => actual.createRecordCore(core) };
});

const values = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const line = { count: 10, lon: values, lat: values, t: values, ele: values, starts: [3, 7] };
describe('saved walk draft', () => {
    it('coalesces disjoint picks against the original order after two changes', () => {
        const cut: Span[] = [
            [1, 2, false],
            [6, 6, true],
        ];
        expect(removeFrom(10, cut, [4, 0, 1, 4])).toEqual('0-3,6-7');
        expect(removeFrom(10, cut, [2, 3])).toEqual('1-2,4-6');
        expect(cut).toEqual([
            [1, 2, false],
            [6, 6, true],
        ]);
    });
    it('trims or removes a visible interval after an earlier edit without indexing a missing point', () => {
        const spans: Span[] = [
            [2, 3, false],
            [6, 6, true],
        ];
        expect(removeFrom(10, spans, { first: 1, last: 4, keep: true })).toEqual('0-0,2-3,6-6,8-9');
        expect(removeFrom(10, spans, { first: 1, last: 4, keep: false })).toEqual('1-7');
        expect(removeFrom(10, spans, { first: 0, last: 6, keep: true })).toBeNull();
        expect(removeFrom(10, spans, { first: 1, last: 1, keep: true })).toBeNull();
    });
    it('rejects an invalid visible interval instead of clipping it to the current line', () => {
        for (const [first, last] of [
            [3, 999],
            [-1, 3],
            [2, 8],
            [2.5, 6],
            [4, 3],
        ] as const)
            for (const keep of [true, false]) expect(removeFrom(10, [[2, 3, false]], { first, last, keep })).toBeNull();
    });
    it('refuses invalid selections and leaves two points', () => {
        expect(removeFrom(10, [], [10])).toBeNull();
        expect(removeFrom(10, [], [])).toBeNull();
        expect(removeFrom(10, [], values.slice(1))).toBeNull();
        expect(removeFrom(10, [], values.slice(2))).toEqual('2-9');
        expect(removeFrom(10, [[2, 4, true]], [7])).toBeNull();
    });
    it('only displays a preview that exactly matches what Save would apply', () => {
        const plan = {
            count: 7,
            spans: [
                [1, 2, true],
                [4, 4, false],
            ],
        };
        expect(previewOf(plan, '1-2,4-4', 10)).toEqual(plan);
        expect(previewOf(plan, '1-2,5-5', 10)).toBeNull();
        expect(previewOf(plan, '1-2', 10)).toBeNull();
        expect(previewOf(plan, '1-2,4-4', 9)).toBeNull();
        expect(previewOf({ count: 9, spans: [[4, 4, 1]] }, '4-4', 10)).toBeNull();
        expect(previewOf({ count: 9, spans: [[4, '4', true]] }, '4-4', 10)).toBeNull();
        expect(previewOf(undefined, '4-4', 10)).toBeNull();
    });
    it('keeps the authoritative gap and each surviving clock reading', () => {
        const kept = keptTrack(line, [
            [0, 1, false],
            [4, 5, true],
            [8, 9, false],
        ]);
        expect(kept.t).toEqual([2, 3, 6, 7]);
        expect(kept.starts).toEqual([1, 2, 3]);
        expect(kept.count).toBe(4);
        expect(kept.ele).toEqual(kept.t);
        expect(line.starts).toEqual([3, 7]);
    });
    it('does not manufacture a break at zero or retain a removed segment boundary twice', () => {
        const kept = keptTrack(line, [
            [0, 2, true],
            [5, 6, true],
        ]);
        expect(kept.t).toEqual([3, 4, 7, 8, 9]);
        expect(kept.starts).toEqual([2]);
    });
});

describe('moving a saved walk point or marker', () => {
    const destination = { lat: 60, lon: 10 };
    const zone = { ...destination, id: 1, radius: 100, shift: { bearing: 0, fraction: 0.4 } };
    const start = { lat: 60, lon: 10.01, kind: 'water', name: 'Pump', note: 'Cold', along_m: 5, edge_m: 550 };
    const places = [
        { ...start, uuid: 'first', only_for_me: false, show_near_ends: true },
        { ...start, uuid: 'second', only_for_me: true, show_near_ends: false },
    ];

    const answer = () => ({
        status: 200,
        body: {
            revision: 'original',
            trip: { name: 'Walk' },
            track: { count: 3, lat: [60, 60, 60], lon: [10, 10.01, 10.02], t: [1000, 6000, 11000] },
            places: structuredClone(places),
        },
    });

    async function open(load = true) {
        zones.mockReset().mockResolvedValue([]);
        const current = vi.fn(() => true);
        const review = vi.fn<ReviewApi['review']>();
        if (load) review.mockResolvedValueOnce(answer());
        const close = vi.fn();
        const draft = createWalkDraft(
            {
                id: 5,
                uuid: 'walk',
                hideEndsM: 200,
                current,
                api: { review },
                draft: ref(false),
                done: vi.fn(),
                editWalk: vi.fn(),
                shown: vi.fn(),
            },
            createI18n(() => ({ locale: 'nb', messages: nb })),
            close,
        );
        if (load) await draft.load('Walk');
        return { close, draft, editing: draft.editing, current, review };
    }

    it('moves a track point locally, supports undo and redo and saves just the latest position', async () => {
        const { draft, editing, review } = await open();
        expect(await editing.move(1, 10.015, 60)).toBe(true);
        expect(await editing.move(1, 10.016, 60)).toBe(true);
        expect(Array.from(draft.ready.value!.track.lon)).toEqual([10, 10.016, 10.02]);
        expect(editing.selected.value).toBe(1);
        expect(draft.dirty.value).toBe(true);
        expect(await editing.undo()).toBe(true);
        expect(draft.ready.value!.track.lon[1]).toBe(10.015);
        expect(await editing.undo()).toBe(true);
        expect(draft.dirty.value).toBe(false);
        expect(await editing.redo()).toBe(true);
        expect(await editing.redo()).toBe(true);
        expect(review).toHaveBeenCalledOnce();
        review.mockResolvedValueOnce({ status: 200 });
        await draft.save();
        expect(review).toHaveBeenLastCalledWith('POST', 'walk', '/corrections', {
            revision: 'original',
            action: 'selection',
            moves: [{ index: 1, lat: 60, lon: 10.016 }],
        });
        draft.dispose();
    });

    it('moves a point with the arrow keys, a press a metre and a run of them one step back', async () => {
        const { draft, editing, review } = await open();
        const key = (key: string, shiftKey = false) =>
            editing.pointKey(new KeyboardEvent('keydown', { key, shiftKey, cancelable: true }));
        const metres = () => (draft.ready.value!.track.lat[1]! - 60) * 111_320;
        expect(key('ArrowUp')).toBe(false);
        editing.select(1);
        // The presses that come while the line is worked out are not lost.
        expect(key('ArrowUp')).toBe(true);
        expect(key('ArrowUp')).toBe(true);
        expect(key('ArrowUp', true)).toBe(true);
        await editing.settled();
        expect(metres()).toBeCloseTo(12, 1);
        expect(draft.ready.value!.track.lon[1]).toBeCloseTo(10.01, 9);
        expect(editing.selected.value).toBe(1);
        expect(draft.dirty.value).toBe(true);
        expect(editing.announcement.value).toBe('Punkt 2 flyttet 11 m nord.');
        expect(draft.ready.value!.track.edit.undo).toBe(1);

        // Another point is a step of its own, and so is a name given in between.
        editing.select(0);
        expect(await editing.nudge('east')).toBe(true);
        expect(draft.ready.value!.track.edit.undo).toBe(2);
        expect(await editing.details('Lake', '')).toBe(true);
        expect(await editing.nudge('east')).toBe(true);
        expect(draft.ready.value!.track.edit.undo).toBe(4);
        for (let left = 4; left; left--) expect(await editing.undo()).toBe(true);
        expect(draft.dirty.value).toBe(false);
        expect(editing.selected.value).toBe(0);
        expect(metres()).toBe(0);
        expect(review).toHaveBeenCalledOnce();
        draft.dispose();
    });

    it('moves no point with the keys while a cut waits, several are picked or a place is what moves', async () => {
        const { draft, editing } = await open();
        const key = (key: string) => editing.pointKey(new KeyboardEvent('keydown', { key, cancelable: true }));
        editing.select(1);
        editing.togglePoint(2);
        expect(key('ArrowUp')).toBe(false);
        expect(await editing.nudge('north')).toBe(false);
        editing.select(1);
        draft.range.value = { first: 1, last: 2, start: '', end: '', trim: true };
        expect(await editing.nudge('north')).toBe(false);
        draft.range.value = null;
        editing.setTool('translate');
        expect(key('ArrowUp')).toBe(false);
        expect(key('Insert')).toBe(false);
        expect(draft.step.value).toBe(0);
        draft.dispose();
    });

    it('selects the next point when one is removed, and waits for the line to be worked out', async () => {
        const { draft, editing, review } = await open();
        editing.select(2);
        review.mockResolvedValueOnce({ status: 200, body: { preview: { count: 2, spans: [[2, 2, false]] } } });
        const removed = editing.removeSelected();
        let done = false;
        const settled = editing.settled().then(() => (done = true));
        await Promise.resolve();
        expect(done).toBe(false);
        expect(await removed).toBe(true);
        await settled;
        expect(editing.busy.value).toBe(0);
        expect(editing.selected.value).toBe(1);
        draft.dispose();
    });

    it('takes a refusal away before it gives the same one again, so that it is heard again', async () => {
        const { draft, editing } = await open();
        const shown: string[] = [];
        const scope = effectScope();
        scope.run(() => watch(draft.notice, (now) => shown.push(now)));
        // Only the first point would be left, and a walk has two.
        for (let time = 0; time < 2; time++) {
            editing.select(0);
            expect(await editing.trimEndHere()).toBe(false);
            await nextTick();
        }
        scope.stop();
        draft.dispose();
        const words = nb['trip.page.two'];
        expect(shown).toEqual([words, '', words]);
    });

    it('can be opened again after a reading that failed', async () => {
        const { draft, review } = await open(false);
        review.mockResolvedValueOnce({ status: 503 });
        await expect(draft.load('Walk')).rejects.toThrow();
        review.mockResolvedValueOnce(answer());
        await draft.load('Walk');
        expect(draft.ready.value!.track.pointCount).toBe(3);
        expect(draft.ready.value!.track.edit).toMatchObject({ undo: 0, redo: 0 });
        draft.dispose();
    });

    it('uses saved indices after a cut and drops moves for removed points', async () => {
        const { draft, editing, review } = await open();
        const preview = { status: 200, body: { preview: { count: 2, spans: [[0, 0, false]] } } };
        expect(await editing.move(0, 10.001, 60)).toBe(true);
        review.mockResolvedValueOnce(preview);
        expect(await draft.remove([0])).toBe(true);
        expect(review).toHaveBeenLastCalledWith('POST', 'walk', '/corrections', {
            revision: 'original',
            action: 'selection',
            ranges: '0-0',
            preview: true,
        });
        review.mockResolvedValueOnce(preview);
        expect(await editing.move(1, 10.019, 60)).toBe(true);
        const request = {
            revision: 'original',
            action: 'selection',
            ranges: '0-0',
            moves: [{ index: 2, lat: 60, lon: 10.019 }],
        };
        expect(review).toHaveBeenLastCalledWith('POST', 'walk', '/corrections', { ...request, preview: true });
        expect(Array.from(draft.ready.value!.track.lon)).toEqual([10.01, 10.019]);
        review.mockResolvedValueOnce({ status: 200 });
        await draft.save();
        expect(review).toHaveBeenLastCalledWith('POST', 'walk', '/corrections', request);
        draft.dispose();
    });

    it('rejects invalid drops and checks zones before local movement, mixed previews and saving', async () => {
        const { draft, editing, review } = await open();
        expect(await editing.move(-1, 10, 60)).toBe(false);
        expect(await editing.move(3, 10, 60)).toBe(false);
        expect(await editing.move(1, 10.01, 60)).toBe(false);
        expect(await editing.move(1, 10, NaN)).toBe(false);
        expect(zones).not.toHaveBeenCalled();
        zones.mockResolvedValueOnce([zone]).mockRejectedValueOnce(new Error('locked'));
        expect(await editing.move(1, 10, 60)).toBe(false);
        expect(draft.notice.value).toBe(nb['trip.page.zone']);
        expect(await editing.move(1, 10, 60)).toBe(false);
        expect(draft.notice.value).toBe(nb['trip.page.zone_error']);
        expect(await editing.move(1, 10, 60)).toBe(true);
        zones.mockResolvedValue([zone]);
        expect(await draft.remove([0])).toBe(false);
        expect(draft.notice.value).toBe(nb['trip.page.zone']);
        await draft.save();
        expect(draft.notice.value).toBe(nb['trip.page.zone']);
        expect(review).toHaveBeenCalledOnce();
        draft.dispose();
    });

    it('opens the submission review only for a successfully saved walk', async () => {
        for (const status of [200, 412]) {
            const { draft, editing, review, close } = await open();
            expect(await editing.movePlace(0, destination)).toBe(true);
            review.mockResolvedValueOnce({ status });
            await draft.contribute();
            if (status === 200) expect(close).toHaveBeenCalledWith(true);
            else expect(close).not.toHaveBeenCalled();
            draft.dispose();
        }
    });

    it('moves exactly one of two identical markers in one local undo step and clears its old sharing exception', async () => {
        const { draft, editing, review } = await open();
        const line = draft.ready.value!.track.lat;
        expect(await editing.movePlace(0, destination)).toBe(true);
        const moved = { ...places[0], ...destination, edge_m: 0, show_near_ends: false };
        expect(draft.places.value).toEqual([moved, places[1]]);
        expect(draft.ready.value!.track.waypoints[0]).toMatchObject(destination);
        expect(draft.ready.value!.track.lat).toBe(line);
        expect(draft.ready.value!.track.edit.undo).toBe(1);
        expect(draft.dirty.value).toBe(true);
        expect(await editing.undo()).toBe(true);
        expect(draft.places.value).toEqual(places);
        expect(draft.dirty.value).toBe(false);
        expect(await editing.redo()).toBe(true);
        expect(draft.places.value).toEqual([moved, places[1]]);
        expect(review).toHaveBeenCalledOnce();
        review.mockResolvedValueOnce({ status: 200 });
        await draft.save();
        expect(review).toHaveBeenLastCalledWith('POST', 'walk', '/corrections', {
            revision: 'original',
            action: 'details',
            places: [
                expect.objectContaining({ ...destination, uuid: 'first', show_near_ends: false }),
                expect.objectContaining({ uuid: 'second', only_for_me: true }),
            ],
        });
        draft.dispose();
    });

    it('checks hidden zones on release and again at save, even for private markers', async () => {
        const { draft, editing, review } = await open();
        zones.mockResolvedValueOnce([zone]).mockRejectedValueOnce(new Error('locked'));
        expect(await editing.movePlace(1, destination)).toBe(false);
        expect(draft.notice.value).toBe(nb['trip.page.zone']);
        expect(await editing.movePlace(1, destination)).toBe(false);
        expect(draft.notice.value).toBe(nb['trip.page.zone_error']);
        expect(draft.step.value).toBe(0);
        expect(draft.places.value).toEqual(places);
        expect(await editing.movePlace(1, destination)).toBe(true);
        expect(draft.places.value[1]).toMatchObject({ ...destination, only_for_me: true });
        zones.mockResolvedValueOnce([zone]);
        await draft.save();
        expect(draft.notice.value).toBe(nb['trip.page.zone']);
        expect(review).toHaveBeenCalledOnce();
        draft.dispose();
    });

    it('keeps the map index aligned with the marker list across rename, delete and undo', async () => {
        const { draft, editing } = await open();
        const renamed = { ...places[0]!, name: 'Tap' };
        expect(await draft.putPlace(renamed, false)).toBe(true);
        expect(await editing.movePlace(0, destination)).toBe(true);
        expect(draft.places.value[0]).toMatchObject({ ...destination, name: 'Tap', uuid: 'first' });
        expect(await draft.putPlace(renamed, true)).toBe(true);
        expect(await draft.putPlace(renamed, true)).toBe(false);
        expect(draft.places.value).toEqual([places[1]]);
        expect(await editing.undo()).toBe(true);
        expect(draft.places.value[0]).toMatchObject({ ...destination, name: 'Tap', uuid: 'first' });
        draft.dispose();
    });

    it('rejects stale, unchanged or invalid drops, pending cuts and an account change during a zone check', async () => {
        const { draft, editing, current } = await open();
        expect(await editing.movePlace(2, destination)).toBe(false);
        expect(await editing.movePlace(0, start)).toBe(false);
        expect(await editing.movePlace(1, { lat: 91, lon: 0 })).toBe(false);
        editing.placing.value = true;
        expect(await editing.movePlace(1, destination)).toBe(false);
        editing.placing.value = false;
        draft.stale.value = true;
        expect(await editing.movePlace(0, destination)).toBe(false);
        draft.stale.value = false;
        draft.range.value = { first: 1, last: 2, start: '', end: '', trim: true };
        expect(await editing.movePlace(0, destination)).toBe(false);
        draft.range.value = null;
        expect(zones).not.toHaveBeenCalled();
        zones.mockImplementationOnce(async () => {
            current.mockReturnValue(false);
            return [];
        });
        const pending = editing.movePlace(0, destination);
        expect(await editing.movePlace(1, destination)).toBe(false);
        expect(await pending).toBe(false);
        expect(zones).toHaveBeenCalledOnce();
        expect(draft.places.value).toEqual(places);
        expect(draft.step.value).toBe(0);
        expect(editing.busy.value).toBe(0);
        draft.dispose();
    });
});
