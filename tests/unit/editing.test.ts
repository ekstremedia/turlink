// The editor of the open trip over the REAL core: each action is one edit and one step of undo, what the visitor is
// told, which point is selected and where the graph's cursor is, the keys, and what happens when nothing can be done.
import { describe, expect, it, vi } from 'vite-plus/test';
import { nextTick, watch } from 'vue';
import { createEditing } from '../../resources/js/gpx/editing';
import { nearestVertex } from '../../resources/js/gpx/hit';
import { createI18n } from '../../resources/js/i18n';
import { fixtureText, openForEditing } from './support';
import nb from '../../lang/nb.json';

const key = (init: KeyboardEventInit & { key: string }, target?: HTMLElement) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    if (target) Object.defineProperty(event, 'target', { value: target });
    return event;
};

/** How far apart two points of the same track are, in metres (the scan's own measure). */
const metresBetween = (a: { lon: number; lat: number }, b: { lon: number; lat: number }) =>
    nearestVertex(
        { lon: Float64Array.of(a.lon), lat: Float64Array.of(a.lat), pointCount: 1 } as never,
        b.lon,
        b.lat,
        1e6,
    )!.metres;

async function loop() {
    const stack = await openForEditing(fixtureText('loop'));
    stack.editing.toggle();
    return stack;
}

it('moves a waypoint beyond the first page by index and keeps the imported symbol, name and note', async () => {
    const place =
        '<wpt lat="61" lon="8"><ele>200</ele><name>Lake</name><desc>By the gate</desc><sym>Custom</sym></wpt>';
    const { editing, track } = await openForEditing(
        '<gpx version="1.1">' + place.repeat(52) + '<trk><trkseg><trkpt lat="61" lon="8"/></trkseg></trk></gpx>',
    );
    editing.toggle();
    editing.setTool('translate');
    const before = track();
    const at = { lon: 8.1, lat: 61.1 };
    expect(await editing.movePlace(52, at)).toBe(false);
    expect(await editing.movePlace(51, { lat: 61, lon: 8 })).toBe(false);
    expect(await editing.movePlace(51, at)).toBe(true);
    expect(track().waypoints).toHaveLength(52);
    expect(track().waypoints.slice(0, 51)).toEqual(before.waypoints.slice(0, 51));
    expect(track().waypoints[51]).toMatchObject({ ...at, ele: null, name: 'Lake', desc: 'By the gate', sym: 'Custom' });
    expect(track().edit.undo).toBe(1);
    await editing.undo();
    expect(track().waypoints).toEqual(before.waypoints);
});

describe('an owner correcting a recorded walk', () => {
    async function walk() {
        const { viewer, cursor, editing: file, track } = await openForEditing(fixtureText('loop'));
        file.dispose();
        const editing = createEditing(
            viewer,
            cursor,
            createI18n(() => ({ locale: 'nb', messages: nb })),
            true,
        );
        editing.setOn(true);
        editing.select(3);
        return { viewer, cursor, editing, track };
    }

    it('selects from the profile but never forwards a file edit or reads the terrain', async () => {
        const { viewer, cursor, editing, track } = await walk();
        const dispatch = vi.spyOn(viewer, 'edit');
        const heightAt = vi.fn(async () => 1);
        editing.attachMap({ centre: () => null, heightAt });
        expect(editing.recorded).toBe(true);
        editing.setTool('pan');
        editing.pressTool('select');
        cursor.fromGraph(track().distance[7]!);
        expect(editing.selected.value).toBe(7);
        for (const tool of ['translate', 'add', 'draw', 'freehand'] as const) {
            editing.pressTool(tool);
            expect(editing.tool.value).toBe('select');
        }
        for (const name of ['Insert', 's', 'M']) expect(editing.pointKey(key({ key: name }))).toBe(false);
        expect(await editing.nudge('west')).toBe(false);
        expect(await editing.move(7, 8, 61)).toBe(false);
        expect(await editing.reshape([{ lon: 8, lat: 61 }])).toBe(false);
        expect(await editing.drawAt(8, 61)).toBe(false);
        expect(await editing.insertAfterSelected()).toBe(false);
        expect(await editing.removeSelected()).toBe(false);
        expect(await editing.undo()).toBe(false);
        expect(dispatch).not.toHaveBeenCalled();
        expect(heightAt).not.toHaveBeenCalled();
    });

    it('uses the walk’s selection and history handlers for keyboard actions', async () => {
        const { editing } = await walk();
        const removeSelected = vi.spyOn(editing, 'removeSelected').mockResolvedValue(true);
        const undo = vi.spyOn(editing, 'undo').mockResolvedValue(true);
        const redo = vi.spyOn(editing, 'redo').mockResolvedValue(true);
        const nudge = vi.spyOn(editing, 'nudge').mockResolvedValue(true);
        expect(editing.pointKey(key({ key: 'PageDown' }))).toBe(true);
        expect(editing.selected.value).toBe(4);
        expect(editing.pointKey(key({ key: 'ArrowLeft' }))).toBe(true);
        expect(editing.pointKey(key({ key: 'ArrowUp', shiftKey: true }))).toBe(true);
        expect(nudge.mock.calls).toEqual([
            ['west', 1],
            ['north', 10],
        ]);
        expect(editing.pointKey(key({ key: 'Delete' }))).toBe(true);
        expect(editing.shortcut(key({ key: 'z', metaKey: true }))).toBe(true);
        expect(editing.shortcut(key({ key: 'z', ctrlKey: true, shiftKey: true }))).toBe(true);
        expect(removeSelected).toHaveBeenCalledOnce();
        expect(undo).toHaveBeenCalledOnce();
        expect(redo).toHaveBeenCalledOnce();
    });
});

describe('turning editing on', () => {
    it('refuses to clear an imported track, even after editing it', async () => {
        const { editing, track } = await loop();
        editing.select(1);
        await editing.removeSelected();
        const before = track();
        expect(await editing.clearDrawing()).toBe(false);
        expect(track()).toBe(before);
    });

    it('is off at first, and on and off again when asked, with a sentence for each', async () => {
        const { editing } = await openForEditing(fixtureText('loop'));
        expect(editing.on.value).toBe(false);

        editing.toggle();
        expect(editing.on.value).toBe(true);
        expect(editing.announcement.value).toBe(nb['gpx.edit.on']);

        editing.toggle();
        expect(editing.on.value).toBe(false);
        expect(editing.announcement.value).toBe(nb['gpx.edit.off']);
    });

    it('does not turn on for a file with nothing to edit', async () => {
        const { editing } = await openForEditing(fixtureText('route-only'));

        editing.toggle();
        editing.setOn(true);

        expect(editing.on.value).toBe(false);
        expect(editing.announcement.value).toBe('');
    });

    it('is set to what is asked, as the Overview/Edit switch and "Done" do, and says nothing when it already is so', async () => {
        const { editing } = await openForEditing(fixtureText('loop'));

        editing.setOn(false);
        expect(editing.announcement.value).toBe('');

        editing.setOn(true);
        expect(editing.on.value).toBe(true);
        expect(editing.announcement.value).toBe(nb['gpx.edit.on']);

        // Asked for again while on, it is not "toggled" off, and it says nothing of its own: a sentence said in between
        // (here a selection's) is still the last one heard.
        editing.select(3);
        const heard = editing.announcement.value;
        editing.setOn(true);
        expect(editing.on.value).toBe(true);
        expect(editing.announcement.value).toBe(heard);
        editing.setOn(false);
        expect(editing.on.value).toBe(false);
        expect(editing.announcement.value).toBe(nb['gpx.edit.off']);
    });

    it('starts again with editing off and nothing selected when another file is opened', async () => {
        const { editing, viewer } = await loop();
        editing.select(5);
        expect(editing.selected.value).toBe(5);

        await viewer.openExample('again');

        expect(editing.on.value).toBe(false);
        expect(editing.selected.value).toBeNull();
        expect(editing.announcement.value).toBe('');
    });
});

describe('selecting a point', () => {
    it('moves the graph’s cursor to it, without telling the map', async () => {
        const { editing, cursor, track } = await loop();
        const heard: Array<number | null> = [];
        cursor.onGraphMove((metres) => heard.push(metres));

        editing.select(40);

        expect(cursor.distance.value).toBe(track().distance[40]);
        expect(heard).toEqual([]);
    });

    it('follows the graph’s cursor while editing is on, and only then', async () => {
        const { editing, cursor, track } = await loop();

        cursor.fromGraph(track().distance[120]!);
        expect(editing.selected.value).toBe(120);

        editing.toggle();
        cursor.fromGraph(track().distance[10]!);
        expect(editing.selected.value).toBe(120);
    });

    it('does not follow the pointer passing over the graph: only a press, a drag or a key picks a point', async () => {
        const { editing, cursor, track } = await loop();
        cursor.fromGraph(track().distance[120]!);
        expect(editing.selected.value).toBe(120);

        // The readout and the map's marker follow a pass-over, but the selection (what the keys act on) stays.
        cursor.fromGraph(track().distance[10]!, false);
        cursor.fromGraph(track().distance[11]!, false);

        expect(editing.selected.value).toBe(120);
        expect(cursor.distance.value).toBe(track().distance[11]);
        cursor.fromGraph(track().distance[11]!, true);
        expect(editing.selected.value).toBe(11);
    });
});

describe('saying what was done', () => {
    it('empties the region before a sentence equal to the last one, for a live region only changes with new text', async () => {
        const { editing } = await loop();
        editing.select(20);
        await editing.nudge('north');
        await nextTick();
        const sentence = editing.heard.value;
        expect(sentence).toBe('Punkt 21 flyttet 1 m nord.');
        const seen: string[] = [];
        watch(editing.heard, (text) => seen.push(text), { flush: 'sync' });

        await editing.nudge('north');
        await nextTick();

        expect(seen).toEqual(['', sentence]);
    });

    // The number on the screen changes, and a screen reader that stands on the button is told nothing of that by itself.
    it('says which point the next and the previous one are, and how many are selected, without writing it twice', async () => {
        const { editing, track } = await loop();
        editing.setOn(true);
        const count = track().pointCount;
        editing.select(20);

        editing.step(1);
        expect(editing.selected.value).toBe(21);
        expect(editing.announcement.value).toBe(`Punkt 22 av ${count}`);
        expect(editing.unseen.value).toBe(true);
        expect(editing.pointKey(key({ key: 'PageUp' }))).toBe(true);
        expect(editing.announcement.value).toBe(`Punkt 21 av ${count}`);
        editing.select(0);
        editing.step(-1);
        expect(editing.announcement.value).toBe(`Punkt 1 av ${count}`);

        editing.togglePoint(1);
        expect(editing.announcement.value).toBe('2 valgt');
        editing.selectPoints([4, 5, 6]);
        expect(editing.announcement.value).toBe('3 valgt');
        await editing.nudge('north');
        expect(editing.unseen.value).toBe(false);
    });
});

describe('moving a point', () => {
    it('moves it, marks it moved, keeps its time and height, and says so', async () => {
        const { editing, track } = await loop();
        const before = track();

        const done = await editing.move(10, before.lon[10]! + 0.0003, before.lat[10]!);

        expect(done).toBe(true);
        expect(track().lon[10]).toBeCloseTo(before.lon[10]! + 0.0003, 9);
        expect(track().ele[10]).toBe(before.ele[10]);
        expect(track().marks![10]).toBe(1);
        expect(track().edit.undo).toBe(1);
        expect(editing.announcement.value).toBe('Punkt 11 flyttet.');
        expect(editing.selected.value).toBe(10);
    });

    it('nudges the selected point a metre toward each direction, ten with the large step', async () => {
        const { editing, track } = await loop();
        editing.select(20);
        const start = { lon: track().lon[20]!, lat: track().lat[20]! };

        await editing.nudge('north');
        expect(metresBetween(start, { lon: track().lon[20]!, lat: track().lat[20]! })).toBeCloseTo(1, 1);
        expect(track().lat[20]!).toBeGreaterThan(start.lat);
        expect(editing.announcement.value).toBe('Punkt 21 flyttet 1 m nord.');

        await editing.nudge('east', 10);
        expect(track().lon[20]!).toBeGreaterThan(start.lon);
        expect(editing.announcement.value).toBe('Punkt 21 flyttet 10 m øst.');
        await editing.nudge('south');
        await editing.nudge('west');
        expect(track().edit.undo).toBe(1);
    });

    it('is one step of undo for a key held down, and each press reads where the point is now', async () => {
        const { editing, track } = await loop();
        editing.select(30);
        const start = { lon: track().lon[30]!, lat: track().lat[30]! };

        // Five presses before any of them is answered.
        const presses = Array.from({ length: 5 }, () => editing.nudge('east'));
        await Promise.all(presses);

        expect(metresBetween(start, { lon: track().lon[30]!, lat: track().lat[30]! })).toBeCloseTo(5, 1);
        expect(track().edit.undo).toBe(1);
        expect(editing.busy.value).toBe(0);
    });

    it('does nothing when no point is selected', async () => {
        const { editing, track } = await loop();

        expect(await editing.nudge('north')).toBe(false);

        expect(track().edit.undo).toBe(0);
    });
});

describe('adding, deleting and trimming', () => {
    it('adds a point midway to the next one and selects it', async () => {
        const { editing, track } = await loop();
        const before = track();
        editing.select(50);

        expect(await editing.insertAfterSelected()).toBe(true);

        expect(track().pointCount).toBe(before.pointCount + 1);
        expect(track().lat[51]).toBeCloseTo((before.lat[50]! + before.lat[51]!) / 2, 9);
        expect(track().marks![51]).toBe(6);
        expect(editing.selected.value).toBe(51);
        expect(editing.announcement.value).toBe('Nytt punkt lagt til som punkt 52.');
    });

    it('adds a point where the visitor pointed', async () => {
        const { editing, track } = await loop();

        await editing.insertAt(4, 8.123, 61.456);

        expect(track().lon[5]).toBe(8.123);
        expect(track().lat[5]).toBe(61.456);
    });

    it('refuses to add after the last point of a segment, without asking the core, and says why', async () => {
        const { editing, track } = await loop();
        editing.select(track().pointCount - 1);

        expect(await editing.insertAfterSelected()).toBe(false);

        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.no_leg_after']);
        expect(track().edit.undo).toBe(0);
    });

    it('Freehand only joins recorded ends in their original order, even when picked backwards', async () => {
        const { editing, track } = await openForEditing(fixtureText('two-segments'));
        editing.toggle();
        editing.setTool('freehand');
        const before = track();
        const next = before.starts[1]!;
        await editing.pickEnd(0);
        expect(editing.joinFrom.value).toBeNull();
        await editing.pickEnd(next);
        expect(editing.canJoin(0)).toBe(false);
        expect(editing.canJoin(next - 1)).toBe(true);
        expect(track()).toBe(before);
        await editing.pickEnd(next - 1);
        expect(track().starts).toEqual([0]);
        expect(track().lon).toEqual(before.lon);
        expect(track().lat).toEqual(before.lat);
        expect(track().ele).toEqual(before.ele);
        await editing.undo();
        expect(track().starts).toEqual(before.starts);
    });

    it('bridges a recording gap backwards without reversing any original samples', async () => {
        const { editing, track } = await openForEditing(fixtureText('two-segments'));
        editing.toggle();
        editing.setTool('freehand');
        const before = track();
        const gap = before.starts[1]!;
        const end = (index: number) => ({ index, lon: before.lon[index]!, lat: before.lat[index]! });
        const ink = [
            { lon: 8.82, lat: 61.54 },
            { lon: 8.81, lat: 61.53 },
        ];
        expect(await editing.reshape(ink, { ...end(gap), to: end(0) })).toBe(false);
        expect(track()).toBe(before);
        expect(await editing.reshape(ink, { ...end(gap), to: end(gap - 1) })).toBe(true);
        const expected = [...before.lon];
        expected.splice(gap, 0, 8.81, 8.82);
        expect([...track().lon]).toEqual(expected);
        expect(track().starts).toEqual([0]);
        await editing.undo();
        expect(track().lon).toEqual(before.lon);
        expect(track().ele).toEqual(before.ele);
        expect(track().starts).toEqual(before.starts);
    });

    it('offers Connect only across an actual gap in a recording, in either selection order', async () => {
        const { editing, track } = await openForEditing(fixtureText('two-segments'));
        editing.toggle();
        const next = track().starts[1]!;
        editing.select(0);
        expect(editing.connection.value).toBeNull();
        editing.selectPoints([0, next]);
        expect(await editing.connectSelected()).toBe(false);
        expect(track().edit.undo).toBe(0);
        editing.select(next);
        expect(editing.connection.value).toBe('pick');
        editing.togglePoint(next - 1);
        expect(editing.connection.value).toBe('join');
        expect(await editing.connectSelected()).toBe(true);
        expect(track().starts).toEqual([0]);
        await editing.undo();
        expect(track().starts).toEqual([0, next]);
    });

    it('does not add across a break: the last point of the first segment has no leg', async () => {
        const { editing, track } = await openForEditing(fixtureText('two-segments'));
        editing.toggle();
        editing.select(track().starts[1]! - 1);

        expect(await editing.insertAfterSelected()).toBe(false);
    });

    it('deletes the selected point and keeps the next one selected', async () => {
        const { editing, track } = await loop();
        const before = track();
        editing.select(7);

        expect(await editing.removeSelected()).toBe(true);

        expect(track().pointCount).toBe(before.pointCount - 1);
        expect(track().lon[7]).toBe(before.lon[8]);
        expect(editing.selected.value).toBe(7);
        expect(editing.announcement.value).toBe('Punkt 8 slettet.');
    });

    it('refuses to delete the last point of the trip, and says so', async () => {
        const { editing } = await openForEditing(
            '<gpx version="1.1"><trk><trkseg><trkpt lat="61.5" lon="8.8"/></trkseg></trk></gpx>',
        );
        editing.toggle();
        editing.select(0);

        expect(await editing.removeSelected()).toBe(false);

        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.last_point']);
    });

    it('trims the start at the selected point, which is then the first, and says how many went', async () => {
        const { editing, track } = await loop();
        const before = track();
        editing.select(100);

        await editing.trimStartHere();

        expect(track().pointCount).toBe(before.pointCount - 100);
        expect(track().lon[0]).toBe(before.lon[100]);
        expect(editing.selected.value).toBe(0);
        expect(editing.announcement.value).toBe('Starten er kuttet. Punkter fjernet: 100.');
    });

    it('trims the end at the selected point, which is then the last', async () => {
        const { editing, track } = await loop();
        const before = track();
        editing.select(300);

        await editing.trimEndHere();

        expect(track().pointCount).toBe(301);
        expect(editing.selected.value).toBe(300);
        expect(editing.announcement.value).toBe(`Slutten er kuttet. Punkter fjernet: ${before.pointCount - 301}.`);
    });

    it('refuses a trim that would change nothing, at the first point', async () => {
        const { editing, track } = await loop();
        editing.select(0);

        expect(await editing.trimStartHere()).toBe(false);

        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.unchanged']);
        expect(track().edit.undo).toBe(0);
    });
});

describe('undo and redo', () => {
    it('takes every step back, one at a time or all at once, to the numbers of the untouched file', async () => {
        const { editing, track } = await loop();
        const original = track();
        editing.select(10);
        await editing.nudge('north', 10);
        editing.select(60);
        await editing.removeSelected();
        editing.select(200);
        await editing.trimEndHere();
        expect(track().edit.undo).toBe(3);
        expect(track().totals).not.toEqual(original.totals);

        await editing.undo();
        expect(track().edit).toMatchObject({ undo: 2, redo: 1 });
        expect(editing.announcement.value).toBe('Angret. Steg som kan angres: 2.');
        expect(track().pointCount).toBe(original.pointCount - 1);

        await editing.redo();
        expect(track().pointCount).toBe(201);
        expect(editing.announcement.value).toBe('Gjort om. Steg som kan gjøres om: 0.');

        await editing.reset();
        expect(track().totals).toEqual(original.totals);
        expect(Array.from(track().lat)).toEqual(Array.from(original.lat));
        expect(track().marks).toBeNull();
        expect(editing.announcement.value).toBe(nb['gpx.edit.done.reset']);
    });

    it('says there is nothing to undo when there is not', async () => {
        const { editing } = await loop();

        expect(await editing.undo()).toBe(false);
        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.nothing_to_do']);
        expect(await editing.redo()).toBe(false);
    });

    it('keeps the selection inside the trip when an undo makes it shorter', async () => {
        const { editing, track } = await loop();
        editing.select(10);
        await editing.insertAfterSelected();
        editing.select(track().pointCount - 1);
        await editing.trimEndHere();
        editing.select(10);

        await editing.undo();

        expect(editing.selected.value).toBeLessThan(track().pointCount);
    });
});

describe('the keys of the page', () => {
    it('leaves history shortcuts alone in Overview with edits to undo and redo', async () => {
        const { editing, track } = await loop();
        editing.select(5);
        await editing.removeSelected();
        await editing.removeSelected();
        await editing.undo();
        editing.setOn(false);
        for (const shortcut of [
            key({ key: 'z', ctrlKey: true }),
            key({ key: 'Z', metaKey: true, shiftKey: true }),
            key({ key: 'y', ctrlKey: true }),
        ]) {
            expect(editing.shortcut(shortcut)).toBe(false);
            expect(shortcut.defaultPrevented).toBe(false);
        }
        expect(track().edit).toMatchObject({ undo: 1, redo: 1 });
    });

    it('undoes with Ctrl+Z and Cmd+Z and redoes with Ctrl+Shift+Z, Cmd+Shift+Z and Ctrl+Y', async () => {
        const { editing, track } = await loop();
        editing.select(5);
        await editing.removeSelected();

        const undo = key({ key: 'z', ctrlKey: true });
        expect(editing.shortcut(undo)).toBe(true);
        expect(undo.defaultPrevented).toBe(true);
        await waitUntil(() => track().edit.undo === 0);

        for (const redo of [
            key({ key: 'Z', ctrlKey: true, shiftKey: true }),
            key({ key: 'z', metaKey: true, shiftKey: true }),
            key({ key: 'y', ctrlKey: true }),
        ]) {
            expect(editing.shortcut(redo)).toBe(true);
            await waitUntil(() => track().edit.undo === 1);
            expect(editing.shortcut(key({ key: 'z', metaKey: true }))).toBe(true);
            await waitUntil(() => track().edit.undo === 0);
        }
    });

    it('leaves the keys to a text box, to other combinations, and to a page with no trip', async () => {
        const { editing } = await loop();
        const input = document.createElement('input');

        expect(editing.shortcut(key({ key: 'z', ctrlKey: true }, input))).toBe(false);
        expect(editing.shortcut(key({ key: 'z' }))).toBe(false);
        expect(editing.shortcut(key({ key: 'z', ctrlKey: true, altKey: true }))).toBe(false);
        expect(editing.shortcut(key({ key: 'x', ctrlKey: true }))).toBe(false);
        expect(editing.shortcut(key({ key: 'y', ctrlKey: true, shiftKey: true }))).toBe(false);

        const { editing: empty } = await openForEditing(fixtureText('route-only'));
        const event = key({ key: 'z', ctrlKey: true });
        expect(empty.shortcut(event)).toBe(false);
        expect(event.defaultPrevented).toBe(false);
    });

    it('acts on the selected point from its own keys: arrows, Delete, Insert, Page up and Page down', async () => {
        const { editing, track } = await loop();
        editing.select(10);
        const start = track().lat[10]!;

        const up = key({ key: 'ArrowUp' });
        expect(editing.pointKey(up)).toBe(true);
        expect(up.defaultPrevented).toBe(true);
        await waitUntil(() => track().edit.undo === 1);
        expect(track().lat[10]!).toBeGreaterThan(start);

        editing.pointKey(key({ key: 'ArrowDown', shiftKey: true }));
        await waitUntil(() => editing.busy.value === 0);
        expect(editing.announcement.value).toBe('Punkt 11 flyttet 10 m sør.');

        editing.pointKey(key({ key: 'PageDown' }));
        expect(editing.selected.value).toBe(11);
        editing.pointKey(key({ key: 'PageUp' }));
        editing.pointKey(key({ key: 'PageUp' }));
        expect(editing.selected.value).toBe(9);

        const count = track().pointCount;
        editing.pointKey(key({ key: 'Insert' }));
        await waitUntil(() => track().pointCount === count + 1);
        editing.pointKey(key({ key: 'Delete' }));
        await waitUntil(() => track().pointCount === count);
    });

    it('leaves other keys and other combinations alone, and does nothing with no point selected', async () => {
        const { editing, track } = await loop();

        expect(editing.pointKey(key({ key: 'ArrowUp' }))).toBe(false);
        editing.select(10);
        expect(editing.pointKey(key({ key: 'ArrowUp', ctrlKey: true }))).toBe(false);
        expect(editing.pointKey(key({ key: 'a' }))).toBe(false);
        expect(editing.pointKey(key({ key: 'Tab' }))).toBe(false);
        expect(track().edit.undo).toBe(0);
    });

    it('keeps Page up at the first point and Page down at the last', async () => {
        const { editing, track } = await loop();
        editing.select(0);
        editing.pointKey(key({ key: 'PageUp' }));
        expect(editing.selected.value).toBe(0);
        editing.select(track().pointCount - 1);
        editing.pointKey(key({ key: 'PageDown' }));
        expect(editing.selected.value).toBe(track().pointCount - 1);
    });
});

describe('what cannot be done', () => {
    it('says so in the visitor’s language, and a code it has no words for as the general refusal', async () => {
        const { editing, viewer } = await loop();
        const original = viewer.edit;
        viewer.edit = async () => ({ ok: false, code: 'something_new' });

        expect(await editing.move(1, 8, 61)).toBe(false);

        viewer.edit = original;
        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.unknown_edit']);
    });

    it('does nothing with no file open', async () => {
        const { editing, viewer } = await loop();
        await viewer.openFile(new File(['<gpx'], 'broken.gpx'));
        expect(viewer.state.value.status).toBe('error');

        expect(await editing.undo()).toBe(false);
        expect(await editing.move(0, 8, 61)).toBe(false);
    });
});

/** Waits until `done` is true (the key handlers start an edit and do not wait for it). */
async function waitUntil(done: () => boolean) {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(done()).toBe(true);
}

describe('the Trim tool', () => {
    async function trimming(segments?: ReturnType<typeof line>[]) {
        const text = segments ? gpxOf(segments) : fixtureText('loop');
        const stack = await openForEditing(text);
        stack.editing.setOn(true);
        stack.editing.startTrim();
        return stack;
    }
    const line = (count: number, lat = 61.5) => Array.from({ length: count }, (_, i) => [8.8 + i / 1000, lat] as const);
    const gpxOf = (segments: ReturnType<typeof line>[]) =>
        `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>${segments
            .map(
                (points) =>
                    `<trkseg>${points.map(([lon, lat]) => `<trkpt lat="${lat}" lon="${lon}"/>`).join('')}</trkseg>`,
            )
            .join('')}</trk></gpx>`;

    it('cuts both ends as one step, and one undo brings them back', async () => {
        const { editing, track } = await trimming();
        const before = track();
        expect(editing.trimming.value).toBe(true);
        expect(await editing.trimTo(3, before.pointCount - 3)).toBe(true);
        expect(track().edit.undo).toBe(1);
        expect(Array.from(track().lon)).toEqual(Array.from(before.lon).slice(3, -2));
        expect(editing.announcement.value).toBe('Starten og slutten er kuttet. Punkter fjernet: 5.');
        expect(editing.trimming.value).toBe(false);
        await editing.undo();
        expect(Array.from(track().lon)).toEqual(Array.from(before.lon));
        expect(track().edit.undo).toBe(0);
        await editing.redo();
        expect(track().pointCount).toBe(before.pointCount - 5);
    });

    it('cuts one end alone, and says which', async () => {
        const { editing, track } = await trimming([line(6)]);
        await editing.trimTo(2, null);
        expect(track().pointCount).toBe(4);
        expect(editing.announcement.value).toBe('Starten er kuttet. Punkter fjernet: 2.');
        editing.startTrim();
        await editing.trimTo(null, 1);
        expect(track().pointCount).toBe(2);
        expect(editing.announcement.value).toBe('Slutten er kuttet. Punkter fjernet: 2.');
    });

    it('takes whole parts of a route and keeps the breaks between the others', async () => {
        const { editing, track } = await trimming([line(3), line(3, 61.6), line(3, 61.7)]);
        await editing.trimTo(4, 7);
        expect(track().starts).toEqual([0, 2]);
        expect([...track().lat]).toEqual([61.6, 61.6, 61.7, 61.7]);
        await editing.undo();
        expect(track().starts).toEqual([0, 3, 6]);
    });

    it('changes nothing when it is cancelled, when no end is cut, or when it is not open', async () => {
        const { editing, track } = await trimming();
        const before = track();
        expect(await editing.trimTo(null, null)).toBe(false);
        expect(editing.trimming.value).toBe(true);
        editing.endTrim();
        expect(await editing.trimTo(2, 5)).toBe(false);
        expect(track()).toBe(before);
    });

    it('opens with no point selected, and only over two points or more', async () => {
        const one = await trimming([line(1)]);
        expect(one.editing.canTrim.value).toBe(false);
        expect(one.editing.trimming.value).toBe(false);
        const two = await openForEditing(gpxOf([line(2)]));
        expect(two.editing.canTrim.value).toBe(false);
        two.editing.setOn(true);
        expect(two.editing.canTrim.value).toBe(true);
        two.editing.select(1);
        two.editing.startTrim();
        expect(two.editing.trimming.value).toBe(true);
        expect(two.editing.selected.value).toBeNull();
    });

    it('closes without a cut at another tool, an edit, a place to put down or the end of editing', async () => {
        const { editing, track } = await trimming();
        const count = track().pointCount;
        const closes = async (act: () => unknown) => {
            editing.setOn(true);
            editing.startTrim();
            expect(editing.trimming.value).toBe(true);
            await act();
            expect(editing.trimming.value).toBe(false);
            editing.placing.value = false;
        };
        await closes(() => editing.setTool('add'));
        await closes(() => (editing.placing.value = true));
        await closes(() => editing.setOn(false));
        await closes(() => editing.move(1, 8.8, 61.5));
        // The cut was asked for after an edit that moves the points under it.
        await closes(async () => {
            const moved = editing.move(1, 8.81, 61.5);
            expect(await editing.trimTo(2, null)).toBe(false);
            await moved;
        });
        expect(track().pointCount).toBe(count);
    });
});
