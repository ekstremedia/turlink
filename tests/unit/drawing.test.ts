// Drawing a route with the editor over the REAL core: the first point of a blank route, the heights read from the terrain (and no
// height where there is none), the drawn route's totals with no time in them, the end-of-segment rule, a segment of its own,
// split and merge and what the visitor is told, one undo for each point, and the keyboard's ways of pointing at a place.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    createEditing,
    DRAW_STEP_M,
    TERRAIN_WAIT_MS,
    type Editing,
    type MapAccess,
} from '../../resources/js/gpx/editing';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { journalEntry } from '../../resources/js/gpx/journal-entry';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n } from '../../resources/js/i18n';
import nb from '../../lang/nb.json';
import { bytesOf, coreParser, fixtureText, openDrawn } from './support';

/** A map with a height for every place (a slope that rises with the longitude) unless `height` says otherwise. */
function fakeMap(
    height: (lon: number, lat: number) => number | null = (lon) => Math.round((lon - 8) * 1000),
): MapAccess & {
    lookups: Array<[number, number]>;
    middle: { lon: number; lat: number } | null;
} {
    const map = {
        lookups: [] as Array<[number, number]>,
        middle: { lon: 8.8, lat: 61.5 } as { lon: number; lat: number } | null,
        heightAt: async (lon: number, lat: number) => {
            map.lookups.push([lon, lat]);
            return height(lon, lat);
        },
        centre: () => map.middle,
    };
    return map;
}

/** The page's stack with a blank route open after choosing the pen. */
async function drawing(map: MapAccess | null = fakeMap()) {
    return { ...(await openDrawn(map)), map };
}

describe('separate routes in the same drawing', () => {
    const stroke = (lon: number) => [
        { lon, lat: 61.5 },
        { lon: lon + 0.001, lat: 61.501 },
    ];

    it('extends either end of a middle stroke without reordering the other routes or copying the join', async () => {
        const { editing, track } = await drawing();
        editing.setTool('freehand');
        for (const lon of [8.7, 8.8, 8.9]) await editing.reshape(stroke(lon));
        const before = track();
        const end = (index: number) => ({ index, lon: before.lon[index]!, lat: before.lat[index]! });
        for (const index of [2, 3]) {
            const prefix = index === 2;
            const added = stroke(prefix ? 8.78 : 8.82);
            const original = [...before.lon];
            const at = prefix ? 2 : 4;
            const expected = added.map((point) => point.lon);
            original.splice(at, 0, ...(prefix ? expected.reverse() : expected));
            expect(await editing.reshape(added, end(index))).toBe(true);
            expect(track().starts).toEqual([0, 2, 6]);
            expect([...track().lon]).toEqual(original);
            expect([...track().ele!]).toEqual(original.map((lon) => Math.round((lon - 8) * 1000)));
            expect(editing.selected.value).toBe(prefix ? 2 : 5);
            expect(track().edit.undo).toBe(before.edit.undo + 1);
            expect(editing.tool.value).toBe('freehand');
            await editing.undo();
            expect(track().lon).toEqual(before.lon);
            expect(track().starts).toEqual(before.starts);
            await editing.redo();
            expect([...track().lon]).toEqual(original);
            await editing.undo();
        }
    });

    it('bridges two strokes in either direction, preserving the bend and an unrelated stroke', async () => {
        const { editing, track } = await drawing();
        editing.setTool('freehand');
        for (const lon of [8.7, 8.8, 8.9]) await editing.reshape(stroke(lon));
        const before = track();
        const end = (index: number) => ({ index, lon: before.lon[index]!, lat: before.lat[index]! });
        const bend = stroke(8.75);
        for (const [a, b] of [
            [0, 4],
            [0, 5],
            [1, 4],
            [1, 5],
        ] as const) {
            for (const backwards of [false, true]) {
                const [from, to] = backwards ? [end(b), end(a)] : [end(a), end(b)];
                const ink = backwards ? bend.slice().reverse() : bend;
                expect(await editing.reshape(ink, { ...from, to })).toBe(true);
                const expected = [end(1 - a), end(a), ...bend, end(b), end(9 - b), end(2), end(3)];
                expect(track().starts).toEqual([0, 6]);
                expect([...track().lon]).toEqual(expected.map((p) => p.lon));
                expect([...track().lat]).toEqual(expected.map((p) => p.lat));
                expect(track().edit.undo).toBe(before.edit.undo + 1);
                expect(editing.selected.value).toBeNull();
                await editing.undo();
                expect(track().starts).toEqual(before.starts);
                expect(track().lon).toEqual(before.lon);
                await editing.redo();
                expect([...track().lon]).toEqual(expected.map((p) => p.lon));
                await editing.undo();
            }
        }
        expect(await editing.reshape(bend, { ...end(1), to: end(0) })).toBe(false);
        expect(await editing.reshape(bend, { ...end(1), to: { ...end(4), lat: 60 } })).toBe(false);
        expect(track().lon).toEqual(before.lon);
        expect(track().starts).toEqual(before.starts);
    });

    it('bridges very close ends with no intermediate samples in one undo step', async () => {
        const { editing, track } = await drawing();
        await editing.reshape(stroke(8.7));
        await editing.reshape(stroke(8.8));
        const before = track();
        const end = (index: number) => ({ index, lon: before.lon[index]!, lat: before.lat[index]! });
        expect(await editing.reshape([], { ...end(0), to: end(2) })).toBe(true);
        expect(track().starts).toEqual([0]);
        expect([...track().lon]).toEqual([1, 0, 2, 3].map((i) => before.lon[i]));
        await editing.undo();
        expect(track().starts).toEqual(before.starts);
        expect(track().lon).toEqual(before.lon);
    });

    it('extends a lone point forward and refuses a stale or interior endpoint', async () => {
        const { editing, track } = await drawing();
        await editing.drawAt(8.8, 61.5);
        const first = { lon: 8.8, lat: 61.5, index: 0 };
        const more = stroke(8.81);
        expect(await editing.reshape(more, first)).toBe(true);
        expect(track().starts).toEqual([0]);
        expect(editing.selected.value).toBe(2);
        expect(await editing.reshape(more, { ...first, lon: 8.7 })).toBe(false);
        expect(await editing.reshape(more, { ...more[0]!, index: 1 })).toBe(false);
        expect(await editing.reshape(stroke(8.79), first)).toBe(true);
        expect(track().starts).toEqual([0]);
        expect(track().pointCount).toBe(5);
        expect(editing.selected.value).toBe(0);
    });

    it('clears every stroke in one undoable step and starts again with the hand', async () => {
        const { editing, track } = await drawing();
        expect(await editing.clearDrawing()).toBe(false);
        for (const lon of [8.7, 8.8, 8.9]) await editing.reshape(stroke(lon));
        const before = track();
        editing.setTool('select');
        editing.selectPoints([1, 4]);
        editing.breakNext.value = true;
        expect(await editing.clearDrawing()).toBe(true);
        expect(track().pointCount).toBe(0);
        expect(track().edit.undo).toBe(before.edit.undo + 1);
        expect(editing.selected.value).toBeNull();
        expect(editing.group.value).toEqual([]);
        expect(editing.breakNext.value).toBe(false);
        expect(editing.tool.value).toBe('pan');
        expect(editing.on.value).toBe(true);
        expect(await editing.clearDrawing()).toBe(false);
        expect(await editing.undo()).toBe(true);
        expect(track().starts).toEqual(before.starts);
        expect(track().lon).toEqual(before.lon);
        expect(track().ele).toEqual(before.ele);
        expect(await editing.redo()).toBe(true);
        expect(track().pointCount).toBe(0);
        editing.setTool('draw');
        await editing.drawAt(8.85, 61.5);
        expect(track().starts).toEqual([0]);
        expect(track().pointCount).toBe(1);
    });

    it('marks a freehand end explicitly and joins the next stroke without losing a third one', async () => {
        const { editing, track } = await drawing();
        editing.setTool('freehand');
        for (const lon of [8.7, 8.8, 8.9]) await editing.reshape(stroke(lon));
        const before = track();
        expect(editing.joinFrom.value).toBeNull();
        await editing.pickEnd(0);
        expect(editing.joinFrom.value).toBe(0);
        expect(editing.canJoin(1)).toBe(false);
        expect(editing.canJoin(4)).toBe(true);
        await editing.pickEnd(1);
        expect(editing.joinFrom.value).toBe(1);
        await editing.pickEnd(1);
        expect(editing.joinFrom.value).toBeNull();
        await editing.pickEnd(5);
        expect(track()).toBe(before);
        await editing.pickEnd(1);
        expect(track().starts).toEqual([0, 4]);
        expect([...track().lon]).toEqual([0, 1, 5, 4, 2, 3].map((i) => before.lon[i]));
        expect(editing.joinFrom.value).toBeNull();
        expect(editing.tool.value).toBe('freehand');
        await editing.undo();
        expect(track().starts).toEqual(before.starts);
        expect(track().lon).toEqual(before.lon);
        await editing.pickEnd(0);
        editing.setTool('pan');
        editing.setTool('freehand');
        expect(editing.joinFrom.value).toBeNull();
        await editing.pickEnd(0);
        await editing.undo();
        expect(editing.joinFrom.value).toBeNull();
    });

    it('connects the selected ends in either direction, with undo and no extra samples', async () => {
        const { editing, track } = await drawing();
        for (const lon of [8.7, 8.8]) await editing.reshape(stroke(lon));
        const before = track();
        editing.setTool('select');
        editing.selectPoints([3, 1]);
        expect(await editing.connectSelected()).toBe(true);
        expect(track().starts).toEqual([0]);
        expect([...track().lon]).toEqual([0, 1, 3, 2].map((i) => before.lon[i]));
        expect(editing.group.value).toEqual([]);
        await editing.undo();
        expect(track().starts).toEqual([0, 2]);
        expect(track().lon).toEqual(before.lon);
        await editing.redo();
        expect(track().starts).toEqual([0]);
    });

    it('deletes a selection in one edit, rejoining each stroke without crossing a break', async () => {
        const { editing, track } = await drawing();
        for (const lon of [8.7, 8.8]) await editing.reshape([...stroke(lon), ...stroke(lon + 0.01)]);
        editing.setTool('select');
        const original = track();
        editing.select(2);
        for (const i of [5, 1, 4]) editing.togglePoint(i);
        expect(await editing.removeSelected()).toBe(true);
        expect([...track().lon]).toEqual([0, 3, 6, 7].map((i) => original.lon[i]));
        expect(track().starts).toEqual([0, 2]);
        expect(editing.selected.value).toBeNull();
        await editing.undo();
        expect(track().lon).toEqual(original.lon);
        expect(track().starts).toEqual([0, 4]);
        await editing.redo();
        expect(track().pointCount).toBe(4);
    });

    it('softens just the selected bends, leaving stroke ends and the next stroke fixed', async () => {
        const { editing, track } = await drawing();
        await editing.reshape([0, 1, 1, 0, 0].map((y, i) => ({ lat: 61.5 + y * 0.01, lon: 8.7 + i * 0.01 })));
        await editing.reshape(stroke(8.8));
        editing.setTool('select');
        const original = track();
        editing.select(1);
        for (const i of [2, 4, 5]) editing.togglePoint(i);
        expect(await editing.smoothSelected()).toBe(true);
        for (const i of [1, 2]) {
            expect(track().lat[i]).toBeLessThan(original.lat[i]!);
            expect(track().lat[i]).toBeGreaterThan(original.lat[0]!);
        }
        for (const i of [0, 3, 4, 5, 6]) expect(track().lat[i]).toBe(original.lat[i]);
        expect(track().starts).toEqual([0, 5]);
        await editing.undo();
        expect(track().lat).toEqual(original.lat);
    });

    it('leaves a straight stretch alone and can empty and restore a drawing in one step', async () => {
        const { editing, track } = await drawing();
        await editing.reshape([0, 1, 2].map((i) => ({ lon: 8 + i * 0.001, lat: 61 })));
        editing.setTool('select');
        editing.selectPoints([0, 1, 2]);
        expect(await editing.smoothSelected()).toBe(false);
        expect(track().edit.undo).toBe(1);
        expect(await editing.removeSelected()).toBe(true);
        expect(track().pointCount).toBe(0);
        await editing.undo();
        expect(track().pointCount).toBe(3);
    });

    it('keeps the strokes apart, moves only the selected one and removes the middle one in one step', async () => {
        const { editing, track } = await drawing();
        for (const lon of [8.7, 8.8, 8.9]) await editing.reshape(stroke(lon));
        expect(track().starts).toEqual([0, 2, 4]);
        editing.setTool('translate');
        editing.routePart.value = 1;
        const original = track();
        await editing.nudge('north');
        expect(track().lat[2]).toBeGreaterThan(original.lat[2]!);
        for (const i of [0, 1, 4, 5]) expect(track().lat[i]).toBe(original.lat[i]);
        const moved = track();
        expect(await editing.deleteRoute()).toBe(true);
        expect(track().starts).toEqual([0, 2]);
        expect([...track().lon]).toEqual([...original.lon.slice(0, 2), ...original.lon.slice(4)]);
        await editing.undo();
        expect(track().starts).toEqual([0, 2, 4]);
        expect(track().lat).toEqual(moved.lat);
        editing.routePart.value = null;
        expect(await editing.deleteRoute()).toBe(false);
        expect(track().pointCount).toBe(6);
    });

    it('can paste an independent copy even after deleting the last drawn route', async () => {
        const { editing, track } = await drawing();
        await editing.reshape(stroke(8.8));
        editing.setTool('translate');
        expect(await editing.pasteRoute()).toBe(false);
        editing.copyRoute();
        await editing.deleteRoute();
        expect(track().pointCount).toBe(0);
        expect(await editing.pasteRoute()).toBe(true);
        expect(track().starts).toEqual([0]);
        expect(track().lon[0]).toBeGreaterThan(8.8);
        expect(editing.routePart.value).toBe(0);
        await editing.undo();
        expect(track().pointCount).toBe(0);
        await editing.undo();
        expect(track().lon[0]).toBeCloseTo(8.8);
    });
});

describe('starting a route to draw', () => {
    it('announces the pen when chosen on an empty route', async () => {
        const { editing, track, viewer } = await drawing();

        expect(track().pointCount).toBe(0);
        expect(track().edit).toMatchObject({ drawn: true, editable: true, undo: 0 });
        expect(editing.on.value).toBe(true);
        expect(editing.tool.value).toBe('draw');
        expect(editing.announcement.value).toBe(nb['gpx.draw.started']);
        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'Tegnet rute' });
    });
});

describe('an edit that waits for the terrain while another file is opened', () => {
    /** A trip of three points, in a file of its own. */
    const other = () =>
        bytesOf(
            `<gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>${[0, 1, 2]
                .map((i) => `<trkpt lat="60.${i}" lon="9"><ele>100</ele></trkpt>`)
                .join('')}</trkseg></trk></gpx>`,
        );

    // On a slow network the height of a place takes a while, and the next file may be open before it comes.
    it.each([
        ['a point added to the line', (editing: Editing) => editing.insertAt(0, 8.801, 61.5)],
        ['a point drawn', (editing: Editing) => editing.drawAt(8.81, 61.5)],
        ['a point moved', (editing: Editing) => editing.move(0, 8.79, 61.5)],
    ])('leaves the file that is open now alone: %s', async (_, act) => {
        const map = fakeMap();
        const { editing, track, viewer } = await drawing(map);
        for (const lon of [8.8, 8.802, 8.804]) await editing.drawAt(lon, 61.5);
        let answer = (_height: number) => {};
        map.heightAt = () => new Promise((done) => (answer = done));

        const made = act(editing);
        // The job has asked for its height before the other file opens.
        await new Promise((done) => setTimeout(done));
        await viewer.openServer('En annen tur', other());
        const events: string[] = [];
        viewer.listen((event) => void events.push(event.type));
        answer(900);

        expect(await made).toBe(false);
        expect([...track().lat]).toEqual([60, 60.1, 60.2]);
        expect(events).toEqual([]);
        // Nothing is said of it either: the person is looking at another trip.
        expect(editing.announcement.value).toBe('');
        expect(editing.selected.value).toBeNull();
    });

    it('goes on with what is asked of the file that is open now', async () => {
        const map = fakeMap();
        const { editing, track, viewer } = await drawing(map);
        let answer = (_height: number) => {};
        map.heightAt = () => new Promise((done) => (answer = done));
        const late = editing.drawAt(8.8, 61.5);
        await new Promise((done) => setTimeout(done));

        await viewer.openServer('En annen tur', other());
        map.heightAt = async () => 700;
        const asked = editing.insertAt(0, 9, 60.05);
        answer(900);

        expect(await late).toBe(false);
        expect(await asked).toBe(true);
        expect(track().pointCount).toBe(4);
    });
});

describe('drawing points', () => {
    it('adds a point at the place with the terrain height there, marked as computed, and says its number and height', async () => {
        const { editing, track } = await drawing();

        expect(await editing.drawAt(8.8, 61.5)).toBe(true);

        expect(track().pointCount).toBe(1);
        expect(track().ele[0]).toBe(800);
        expect([...track().marks!]).toEqual([4]);
        expect(editing.selected.value).toBe(0);
        expect(editing.announcement.value).toBe('Punkt 1 lagt til, høyde 800 m.');
    });

    it('draws each point at the end of the route: straight lines, one undo for each, the same history as every other edit', async () => {
        const { editing, track } = await drawing();
        for (let i = 0; i < 5; i++) await editing.drawAt(8.8 + i * 0.002, 61.5);

        expect(track().pointCount).toBe(5);
        expect(track().edit.undo).toBe(5);
        expect(track().starts).toEqual([0]);
        expect(track().totals!.distanceM).toBeGreaterThan(400);
        for (let expected = 4; expected >= 0; expected--) {
            await editing.undo();
            expect(track().pointCount).toBe(expected);
        }
        await editing.redo();
        expect(track().pointCount).toBe(1);
    });

    it('has no time, speed or pause in what it measures: absent and never zero', async () => {
        const { editing, track } = await drawing();
        await editing.drawAt(8.8, 61.5);
        await editing.drawAt(8.81, 61.5);

        expect(track().totals).toMatchObject({
            elapsedS: null,
            durationS: null,
            movingTimeS: null,
            pauseTimeS: null,
            averageMovingSpeedMs: null,
        });
        expect(track().speed).toBeNull();
    });

    it('leaves the height unknown where the terrain has none, and says that, not a height of zero', async () => {
        const { editing, track } = await drawing(fakeMap(() => null));

        await editing.drawAt(8.8, 61.5);

        expect(Number.isNaN(track().ele[0]!)).toBe(true);
        expect(track().marks).toBeNull();
        expect(editing.announcement.value).toBe(nb['gpx.draw.done.append_no_height'].replace('{number}', '1'));
    });

    it('leaves the height unknown with no map at all (it is not up yet), and still draws the point', async () => {
        const { editing, track } = await drawing(null);

        expect(await editing.drawAt(8.8, 61.5)).toBe(true);

        expect(track().pointCount).toBe(1);
        expect(Number.isNaN(track().ele[0]!)).toBe(true);
    });

    it('leaves the height unknown when the lookup fails, still draws the point, and says the height could not be read', async () => {
        const broken: MapAccess = { heightAt: async () => Promise.reject(new Error('offline')), centre: () => null };
        const { editing, track, viewer } = await drawing(broken);
        const edit = vi.spyOn(viewer, 'edit');

        expect(await editing.drawAt(8.8, 61.5)).toBe(true);

        expect(Number.isNaN(track().ele[0]!)).toBe(true);
        expect(track().marks).toBeNull();
        // Not "the terrain map has no height here": it was not read, which may be different the next time.
        expect(editing.announcement.value).toBe(nb['gpx.draw.done.append_unread'].replace('{number}', '1'));
        expect(editing.announcement.value).not.toBe(nb['gpx.draw.done.append_no_height'].replace('{number}', '1'));
        // What is journalled is the call as made, with no height (a replay needs no terrain and gives the same trip).
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ op: 'append', ele: null }));
        expect(journalEntry({ op: 'append', at: 0, lon: 8.8, lat: 61.5, ele: null })[4]).toBeNaN();
    });

    it('says so too for the first point of a part of its own, and asks the terrain again for the next point', async () => {
        let failing = true;
        const flaky: MapAccess = {
            heightAt: async () => (failing ? Promise.reject(new Error('offline')) : 900),
            centre: () => null,
        };
        const { editing, track } = await drawing(flaky);
        await editing.drawAt(8.8, 61.5);
        editing.breakNext.value = true;

        await editing.drawAt(8.81, 61.5);
        expect(editing.announcement.value).toBe(nb['gpx.draw.done.new_segment_unread'].replace('{number}', '2'));

        failing = false;
        await editing.drawAt(8.82, 61.5);
        expect(track().ele[2]).toBe(900);
        expect(Number.isNaN(track().ele[1]!)).toBe(true);
    });

    it('starts a segment of its own when asked to, once, and the break stays', async () => {
        const { editing, track } = await drawing();
        await editing.drawAt(8.8, 61.5);
        await editing.drawAt(8.81, 61.5);
        editing.breakNext.value = true;

        await editing.drawAt(8.9, 61.6);
        expect(track().starts).toEqual([0, 2]);
        expect(editing.breakNext.value).toBe(false);
        expect(editing.announcement.value).toBe('Ny del startet med punkt 3, høyde 900 m.');

        await editing.drawAt(8.91, 61.6);
        expect(track().starts).toEqual([0, 2]);
        expect(track().pointCount).toBe(4);
    });

    it('does not break before the very first point: there is nothing to be apart from', async () => {
        const { editing, track } = await drawing();
        editing.breakNext.value = true;

        await editing.drawAt(8.8, 61.5);

        expect(track().starts).toEqual([0]);
    });

    it('goes on from the selected point when it ends a segment, otherwise from the end of the route', async () => {
        const { editing, track } = await drawing();
        for (let i = 0; i < 4; i++) await editing.drawAt(8.8 + i * 0.002, 61.5);
        await editing.splitHere(); // selected is point 4 (the last): refused, nothing to split after it
        editing.select(1);
        await editing.splitHere();
        expect(track().starts).toEqual([0, 2]);

        // Point 1 now ends a segment: a point drawn from it goes between the parts.
        await editing.drawAt(8.85, 61.55);
        expect(track().pointCount).toBe(5);
        expect(track().lon[2]).toBeCloseTo(8.85, 9);
        // A point in the middle of a part has no end to extend: the route's own end is where it goes.
        editing.select(3);
        await editing.drawAt(8.9, 61.6);
        expect(track().lon.at(-1)).toBeCloseTo(8.9, 9);
    });

    it('moves a drawn point and reads its height from the terrain at its new place', async () => {
        const map = fakeMap();
        const { editing, track } = await drawing(map);
        await editing.drawAt(8.8, 61.5);
        await editing.drawAt(8.81, 61.5);
        map.lookups.length = 0;

        await editing.move(0, 8.82, 61.5);

        expect(map.lookups).toEqual([[8.82, 61.5]]);
        expect(track().ele[0]).toBe(820);
        expect(track().marks![0]! & 4).toBe(4);
    });

    it('looks nothing up for a recorded file: its heights are measured and are not replaced', async () => {
        const map = fakeMap();
        const parser = coreParser();
        const viewer = createViewer(parser, async () => bytesOf(fixtureText('loop')));
        const editing = createEditing(
            viewer,
            createTripCursor(),
            createI18n(() => ({ locale: 'nb', messages: nb as never })),
        );
        await viewer.openExample('loop');
        editing.attachMap(map);
        editing.toggle();

        await editing.move(5, 8.8001, 61.5001);
        editing.select(6);
        await editing.nudge('north');

        expect(map.lookups).toEqual([]);
    });

    it('works out the height of a moved inserted point from its neighbours, not from the terrain, in an opened file', async () => {
        const map = fakeMap(() => 5000);
        const parser = coreParser();
        const viewer = createViewer(parser, async () => bytesOf(fixtureText('loop')));
        const editing = createEditing(
            viewer,
            createTripCursor(),
            createI18n(() => ({ locale: 'nb', messages: nb as never })),
        );
        await viewer.openExample('loop');
        editing.attachMap(map);
        editing.toggle();
        const track = () => {
            const state = viewer.state.value;
            if (state.status !== 'ready') throw new Error('no trip is open');
            return state.track;
        };
        editing.select(5);
        await editing.insertAfterSelected();
        const [before, after] = [track().ele[5]!, track().ele[7]!];
        expect(track().marks![6]! & 4, 'the inserted point has a worked-out height').toBe(4);

        await editing.move(6, track().lon[6]! + 0.00002, track().lat[6]! + 0.00002);

        const moved = track().ele[6]!;
        expect(moved).not.toBe(5000);
        expect(moved).toBeGreaterThanOrEqual(Math.min(before, after));
        expect(moved).toBeLessThanOrEqual(Math.max(before, after));
        expect(track().marks![6]! & 4).toBe(4);
    });
});

describe('adding a point between two drawn ones', () => {
    /** Two points drawn on flat ground, and then a hill where the next one is added. */
    async function onAHill() {
        let ground = 500;
        const map = fakeMap(() => ground);
        const stack = await drawing(map);
        await stack.editing.drawAt(8.8, 61.5);
        await stack.editing.drawAt(8.81, 61.5);
        ground = 900;
        map.lookups.length = 0;
        return { ...stack, map };
    }

    it('reads the height of the terrain there, by a click on the line and from the point’s button alike', async () => {
        const { editing, viewer, track, map } = await onAHill();
        const edit = vi.spyOn(viewer, 'edit');

        await editing.insertAt(0, 8.805, 61.5);
        editing.select(0);
        await editing.insertAfterSelected();

        expect(track().pointCount).toBe(4);
        expect([track().ele[1], track().ele[2]]).toEqual([900, 900]);
        expect(track().marks![1]! & 4).toBe(4);
        expect(map.lookups).toHaveLength(2);
        // The height is in the call, so the journal gives the same trip with no terrain.
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ op: 'insert', ele: 900 }));
        expect(journalEntry({ op: 'insert', after: 0, lon: 8.8, lat: 61.5, ele: 900 })).toEqual([3, 0, 8.8, 61.5, 900]);
    });

    it('takes the neighbours’ height where the terrain has none', async () => {
        const { editing, track, map } = await onAHill();
        map.heightAt = async () => null;

        await editing.insertAt(0, 8.805, 61.5);

        expect(track().ele[1]).toBe(500);
    });

    it('looks nothing up for a point added to an opened file', async () => {
        const map = fakeMap(() => 5000);
        const viewer = createViewer(coreParser(), async () => bytesOf(fixtureText('loop')));
        const editing = createEditing(
            viewer,
            createTripCursor(),
            createI18n(() => ({ locale: 'nb', messages: nb as never })),
        );
        await viewer.openExample('loop');
        editing.attachMap(map);
        editing.toggle();
        editing.select(5);

        await editing.insertAfterSelected();

        expect(map.lookups).toEqual([]);
    });
});

describe('taking the last point away', () => {
    it('deletes the only point of a drawing, leaving it empty with nothing selected, and one undo brings it back', async () => {
        const { editing, track } = await drawing();
        await editing.drawAt(8.8, 61.5);

        expect(await editing.removeSelected()).toBe(true);

        expect(track().pointCount).toBe(0);
        expect(editing.selected.value).toBeNull();
        expect(editing.announcement.value).toBe(nb['gpx.edit.done.delete'].replace('{number}', '1'));
        await editing.undo();
        expect(track().pointCount).toBe(1);
    });

    it('selects nothing when undo takes the last point of a drawing away', async () => {
        const { editing, track } = await drawing();
        await editing.drawAt(8.8, 61.5);

        await editing.undo();

        expect(track().pointCount).toBe(0);
        expect(editing.selected.value).toBeNull();
    });
});

describe('without a pointer', () => {
    it('draws a point at the middle of the map', async () => {
        const map = fakeMap();
        map.middle = { lon: 8.84, lat: 61.52 };
        const { editing, track } = await drawing(map);

        expect(await editing.drawAtCentre()).toBe(true);

        expect(track().lon[0]).toBeCloseTo(8.84, 9);
        expect(track().lat[0]).toBeCloseTo(61.52, 9);
    });

    it('says the map is not ready when it is not, and draws nothing', async () => {
        const { editing, track } = await drawing(null);

        expect(await editing.drawAtCentre()).toBe(false);

        expect(track().pointCount).toBe(0);
        expect(editing.announcement.value).toBe(nb['gpx.draw.no_map']);
    });

    it('draws a point a step from the last one toward each direction', async () => {
        const { editing, track } = await drawing();
        await editing.drawAt(8.8, 61.5);

        await editing.drawStep('north');
        await editing.drawStep('east', 50);

        const [first, second, third] = [0, 1, 2].map((i) => ({ lon: track().lon[i]!, lat: track().lat[i]! }));
        expect((second!.lat - first!.lat) * 111_320).toBeCloseTo(DRAW_STEP_M, 0);
        expect(second!.lon).toBeCloseTo(first!.lon, 9);
        expect((third!.lon - second!.lon) * 111_320 * Math.cos((61.5 * Math.PI) / 180)).toBeCloseTo(50, 0);
    });

    it('says there is nothing to step from before the first point, and draws nothing', async () => {
        const { editing, track } = await drawing();

        expect(await editing.drawStep('north')).toBe(false);

        expect(track().pointCount).toBe(0);
        expect(editing.announcement.value).toBe(nb['gpx.draw.no_point_to_step_from']);
    });
});

describe('splitting and merging', () => {
    async function drawn(count = 4) {
        const stack = await drawing();
        for (let i = 0; i < count; i++) await stack.editing.drawAt(8.8 + i * 0.002, 61.5);
        return stack;
    }

    it('splits after the selected point and says where, and one undo joins it again', async () => {
        const { editing, track } = await drawn();
        editing.select(1);

        expect(await editing.splitHere()).toBe(true);

        expect(track().starts).toEqual([0, 2]);
        expect(editing.announcement.value).toBe('Sporet er delt etter punkt 2.');
        await editing.undo();
        expect(track().starts).toEqual([0]);
    });

    it('merges the break after the selected point, and says so', async () => {
        const { editing, track } = await drawn();
        editing.select(1);
        await editing.splitHere();

        expect(await editing.mergeHere()).toBe(true);

        expect(track().starts).toEqual([0]);
        expect(editing.announcement.value).toBe('Delene er slått sammen etter punkt 2.');
    });

    it('refuses to merge where there is no break, and to split after the last point of a part, each in words', async () => {
        const { editing, track } = await drawn();
        editing.select(1);

        expect(await editing.mergeHere()).toBe(false);
        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.no_break_after']);

        editing.select(3);
        expect(await editing.splitHere()).toBe(false);
        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.no_leg_after']);
        expect(track().starts).toEqual([0]);
    });

    it('does nothing with no point selected', async () => {
        const { editing, track } = await drawn();
        editing.select(null);
        const before = track();

        expect(await editing.splitHere()).toBe(false);
        expect(await editing.mergeHere()).toBe(false);
        expect(track()).toBe(before);
    });

    it('splits and merges from the keyboard: S and M on the selected point', async () => {
        const { editing, track } = await drawn();
        editing.select(1);
        const press = (letter: string) =>
            editing.pointKey(new KeyboardEvent('keydown', { key: letter, bubbles: true, cancelable: true }));

        press('s');
        await vi.waitFor(() => expect(track().starts).toEqual([0, 2]));
        press('M');
        await vi.waitFor(() => expect(track().starts).toEqual([0]));
    });
});

describe('leaving a drawn route', () => {
    it('starts the next file with the tool and the pending break forgotten', async () => {
        const { editing, viewer } = await drawing();
        editing.breakNext.value = true;

        await viewer.openExample('again');

        expect(editing.tool.value).toBe('select');
        expect(editing.breakNext.value).toBe(false);
        expect(editing.on.value).toBe(false);
    });
});

// A weak signal: the request for the terrain tile is neither answered nor refused. Every edit waits for the one before it, so
// one such request held the drawing, undo and the saving for as long as it hung.
describe('drawing while the terrain does not answer', () => {
    /** A map whose lookups hang until the test answers them, or are refused at once, except at the places it already knows. */
    function hangingMap(known: (lon: number) => number | undefined = () => undefined, refuses = false) {
        const waiting: Array<{ lon: number; answer(height: number): void; fail(): void }> = [];
        const map: MapAccess = {
            heightAt(lon) {
                const height = known(lon);
                if (height !== undefined) return Promise.resolve(height);
                if (refuses) return Promise.reject(new Error('offline'));
                return new Promise((resolve, reject) => {
                    waiting.push({ lon, answer: resolve, fail: () => reject(new Error('gave up')) });
                });
            },
            centre: () => ({ lon: 8.8, lat: 61.5 }),
        };
        return { map, waiting };
    }
    const unread = (n: number) => nb['gpx.draw.done.append_unread'].replace('{number}', String(n));
    /** Lets the core, which runs beside the clock, finish what was asked of it. */
    const rest = (editing: Editing) => vi.waitFor(() => expect(editing.busy.value).toBe(0));
    const noHeight = (ele: ArrayLike<number>) => Array.from(ele).map((height) => Number.isNaN(height));

    beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
    afterEach(() => void vi.useRealTimers());

    it('draws the points without a height, says that it could not be read, and is free again', async () => {
        const { editing, track } = await drawing(hangingMap().map);

        void editing.drawAt(8.8, 61.5);
        void editing.drawAt(8.81, 61.5);
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS - 1);
        expect(track().pointCount).toBe(0);
        expect(editing.busy.value).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        // The second waited behind the first, and does not wait as long once more.
        await vi.waitFor(() => expect(track().pointCount).toBe(1));
        await vi.advanceTimersByTimeAsync(0);
        await rest(editing);

        expect(track().pointCount).toBe(2);
        expect(noHeight(track().ele)).toEqual([true, true]);
        expect(editing.announcement.value).toBe(unread(2));
        await editing.settled();
        expect(await editing.undo()).toBe(true);
        expect(track().pointCount).toBe(1);
    });

    it('takes a height that comes late but in time', async () => {
        const { map, waiting } = hangingMap();
        const { editing, track } = await drawing(map);

        void editing.drawAt(8.8, 61.5);
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS - 1000);
        waiting[0]!.answer(900);
        await rest(editing);

        expect([...track().ele]).toEqual([900]);
        // Its own limit went with the answer: nothing is left that could go off.
        expect(vi.getTimerCount()).toBe(0);
    });

    it('leaves the point as it was drawn when the answer comes afterwards, and waits for the terrain again', async () => {
        const { map, waiting } = hangingMap();
        const { editing, track } = await drawing(map);
        void editing.drawAt(8.8, 61.5);
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS);
        await rest(editing);

        waiting[0]!.answer(900);
        await vi.advanceTimersByTimeAsync(0);
        expect(noHeight(track().ele)).toEqual([true]);

        void editing.drawAt(8.81, 61.5);
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS - 1000);
        expect(track().pointCount).toBe(1);
        waiting[1]!.answer(910);
        await rest(editing);
        expect(track().ele[1]).toBe(910);
    });

    it('waits for the terrain again once the request that hung has been given up', async () => {
        const { map, waiting } = hangingMap();
        const { editing, track } = await drawing(map);
        void editing.drawAt(8.8, 61.5);
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS);
        await rest(editing);

        waiting[0]!.fail();
        await vi.advanceTimersByTimeAsync(0);
        void editing.drawAt(8.81, 61.5);
        await vi.advanceTimersByTimeAsync(1000);
        waiting[1]!.answer(910);
        await rest(editing);

        expect(track().ele[1]).toBe(910);
    });

    it('still uses the heights that the map has while another place hangs', async () => {
        const { map } = hangingMap((lon) => (lon > 8.805 ? 700 : undefined));
        const { editing, track } = await drawing(map);
        void editing.drawAt(8.8, 61.5);
        void editing.drawAt(8.81, 61.5);
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS);
        await rest(editing);

        expect(noHeight(track().ele)).toEqual([true, false]);
        expect(track().ele[1]).toBe(700);
    });

    it('waits once for a whole freehand stroke, not once for every few points of it', async () => {
        const { editing, track } = await drawing(hangingMap().map);
        editing.setTool('freehand');

        void editing.reshape(Array.from({ length: 40 }, (_, i) => ({ lon: 8.8 + i * 0.001, lat: 61.5 })));
        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS + 100);
        await rest(editing);

        expect(track().pointCount).toBe(40);
        expect(noHeight(track().ele).every(Boolean)).toBe(true);
    });

    /** Two drawn points at 800 metres, and the terrain out of reach from then on: it hangs, or refuses at once. */
    async function outOfReach(refuses = false) {
        let known = true;
        const page = await drawing(hangingMap(() => (known ? 800 : undefined), refuses).map);
        await page.editing.drawAt(8.8, 61.5);
        await page.editing.drawAt(8.81, 61.5);
        known = false;
        return { ...page, returns: () => void (known = true) };
    }
    const changes = [
        ['moved', (editing: Editing) => editing.move(1, 8.812, 61.5)],
        ['nudged', (editing: Editing) => editing.nudge('north')],
        [
            'moved with its whole route',
            (editing: Editing) => editing.moveRoute((lon, lat) => ({ lon, lat: lat + 0.01 })),
        ],
    ] as const;
    const kept = nb['gpx.edit.heights_kept'];

    it.each([...changes, ['put in between', (editing: Editing) => editing.insertAt(0, 8.805, 61.5)]] as const)(
        'does not hold the editor for a point that is %s, and empties no height',
        async (_what, edit) => {
            const { editing, track } = await outOfReach();
            const before = track();

            const done = edit(editing);
            await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS);

            expect(await done).toBe(true);
            expect(track()).not.toBe(before);
            expect(new Set(track().ele)).toEqual(new Set([800]));
            await rest(editing);
        },
    );

    it.each(changes)('keeps the height of a point that is %s with no network, and says so', async (_what, edit) => {
        const { editing, track, returns } = await outOfReach(true);

        expect(await edit(editing)).toBe(true);

        expect([...track().ele]).toEqual([800, 800]);
        expect(editing.announcement.value.endsWith(` ${kept}`)).toBe(true);
        // The next move with the network back reads it as always, and has nothing to add.
        returns();
        await editing.move(1, 8.82, 61.5);
        expect(editing.announcement.value).toBe(nb['gpx.edit.done.move'].replace('{number}', '2'));
    });

    it('still leaves the height unknown at a place that the terrain says it has none for', async () => {
        const map = fakeMap((lon) => (lon > 8.85 ? null : 800));
        const { editing, track } = await drawing(map);
        await editing.drawAt(8.8, 61.5);

        await editing.move(0, 8.9, 61.5);

        expect(noHeight(track().ele)).toEqual([true]);
        expect(editing.announcement.value).not.toContain(kept);
    });

    it('drops the point when another drawing was opened while it waited', async () => {
        const { editing, track, viewer } = await drawing(hangingMap().map);
        const drawn = editing.drawAt(8.8, 61.5);
        await vi.advanceTimersByTimeAsync(1000);
        await viewer.openDrawing('En annen rute');

        await vi.advanceTimersByTimeAsync(TERRAIN_WAIT_MS);

        expect(await drawn).toBe(false);
        expect(track().pointCount).toBe(0);
        await rest(editing);
    });
});
