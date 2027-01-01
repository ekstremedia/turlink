// The editing tools, over the REAL core and editor: what is shown and when, that every pointer action has a
// button and a key, what the point readout says, and what is announced. The page's tools in four languages.
import { describe, expect, it } from 'vite-plus/test';
import EditToolbar from '../../resources/js/components/EditToolbar.vue';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { fixtureText, openForEditing } from '../unit/support';
import { mountVapor, nextTick } from './mount';

const part = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-edit="${name}"]`);
const click = async (host: HTMLElement, name: string) => {
    part(host, name)!.click();
    await nextTick();
};
/** Turns editing on, as the toolbar's Edit button does (`StudioToolbar`), and lets the page draw. */
const turnOn = async (editing: { setOn: (on: boolean) => void }) => {
    editing.setOn(true);
    await nextTick();
};
/** Waits until no edit is waiting, then lets the page draw. */
const settled = async (editing: { busy: { value: number } }) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 100 && editing.busy.value > 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await nextTick();
};

async function open(name = 'loop', messages: Record<string, string> = nb) {
    const stack = await openForEditing(fixtureText(name), messages);
    const host = mountVapor(EditToolbar, { track: stack.track(), editing: stack.editing }, { messages });
    return { ...stack, host };
}

describe('the tools', () => {
    it('are not there for a file with nothing to edit', async () => {
        const { host } = await open('route-only');

        expect(host.querySelector('[data-edit="toolbar"]')).toBeNull();
    });

    it('start in Overview without a history row, heading, point tools or Done', async () => {
        const { host } = await open();

        expect(part(host, 'undo')).toBeNull();
        expect(part(host, 'redo')).toBeNull();
        expect(part(host, 'reset')).toBeNull();
        expect(part(host, 'tools')).toBeNull();
        expect(part(host, 'finish')).toBeNull();
        expect(host.querySelector('h2')).toBeNull();
        // The live region is there from the start, so a screen reader announces what appears in it.
        expect(host.querySelector('[data-edit="announcement"]')!.getAttribute('role')).toBe('status');
    });

    it('keep history available in Edit only, even with changes to take back', async () => {
        const { editing, track, host: first } = await open();
        editing.setOn(true);
        editing.select(5);
        await editing.removeSelected();
        editing.setOn(false);
        first.remove();
        const host = mountVapor(EditToolbar, { track: track(), editing });

        for (const action of ['undo', 'redo', 'reset']) expect(part(host, action)).toBeNull();
        expect(part(host, 'tools')).toBeNull();
        expect(part(host, 'finish')).toBeNull();
        await turnOn(editing);
        expect(part(host, 'undo')!.disabled).toBe(false);
        expect(part(host, 'undo')!.querySelector('.label')!.textContent).toBe('Angre');
    });

    it('turn on, say so, show the tools for a point and "Done", and turn off with "Done"', async () => {
        const { host, editing } = await open();

        await turnOn(editing);

        expect(editing.on.value).toBe(true);
        expect(host.querySelector('h2')!.textContent).toBe('Rediger sporet');
        expect(part(host, 'tools')).not.toBeNull();
        expect(part(host, 'finish')!.textContent!.trim()).toBe('Ferdig');
        expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe('Redigering er på.');
        expect(host.querySelector('[data-edit="readout"]')!.textContent!.trim()).toBe('Ingen punkt er valgt.');

        await click(host, 'finish');

        expect(editing.on.value).toBe(false);
        expect(part(host, 'tools')).toBeNull();
        expect(part(host, 'finish')).toBeNull();
        expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe('Redigering er av.');
    });

    it('wait for a point: every action on a point is disabled until one is selected', async () => {
        const { host, editing } = await open();
        await turnOn(editing);
        const actions = [
            'nudge-north',
            'nudge-east',
            'nudge-south',
            'nudge-west',
            'delete',
            'insert',
            'trim-start',
            'trim-end',
        ];

        expect(actions.map((name) => part(host, name)!.disabled)).toEqual(actions.map(() => true));
        editing.select(12);
        await nextTick();

        expect(actions.map((name) => part(host, name)!.disabled)).toEqual(actions.map(() => false));
    });

    it('write the selected point out: its number, how many there are and where it is', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);

        editing.select(12);
        await nextTick();

        const text = part(host, 'readout')!.title;
        expect(part(host, 'point-number')!.textContent).toBe('Punkt 13 av 401');
        expect(part(host, 'coordinates')!.textContent).toMatch(/\d,\d{5}° · \d+,\d{5}°/);
        expect(part(host, 'insert')!.getAttribute('aria-label')).toBe(nb['gpx.edit.insert']);
        expect(part(host, 'delete')!.getAttribute('aria-label')).toBe(nb['gpx.edit.delete']);
        expect(part(host, 'parts')!.closest('details')!.open).toBe(false);
        await click(host, 'parts');
        expect(part(host, 'split')!.closest('details')!.open).toBe(true);
        // Written the Bokmål way, with a decimal comma, and named so the comma between the two is not read as one.
        const nbFive = (value: number) => value.toFixed(5).replace('.', ',');
        expect(text).toBe(`Punkt 13 av 401: bredde ${nbFive(track().lat[12]!)}, lengde ${nbFive(track().lon[12]!)}`);
    });

    it('write the coordinates with the language’s own decimal mark', async () => {
        const stack = await openForEditing(fixtureText('loop'), en);
        const host = mountVapor(
            EditToolbar,
            { track: stack.track(), editing: stack.editing },
            { messages: en, locale: 'en' },
        );
        await turnOn(stack.editing);

        stack.editing.select(12);
        await nextTick();

        const text = part(host, 'readout')!.title;
        expect(text).toBe(
            `Point 13 of 401: latitude ${stack.track().lat[12]!.toFixed(5)}, longitude ${stack.track().lon[12]!.toFixed(5)}`,
        );
    });

    it('say what was done to the point: moved, added, with its height worked out', async () => {
        const { editing, track, host: first } = await open();
        editing.toggle();
        editing.select(12);
        await editing.nudge('east', 10);
        await editing.insertAfterSelected();
        first.remove();
        const host = mountVapor(EditToolbar, { track: track(), editing });

        expect(host.querySelector('[data-edit="marks"]')!.textContent!.trim()).toBe('lagt til, høyde beregnet');
        editing.select(12);
        await nextTick();
        expect(host.querySelector('[data-edit="marks"]')!.textContent!.trim()).toBe('flyttet');
    });
});

describe('a button for everything the pointer does', () => {
    it('moves all points by button or key, queues rapid nudges and leaves point shortcuts alone', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);
        editing.select(30);
        await click(host, 'tool-translate');
        expect(editing.selected.value).toBeNull();
        expect(part(host, 'delete')).toBeNull();
        const before = track();
        await click(host, 'nudge-north');
        await settled(editing);
        const first = track();
        const press = (key: string) => {
            const event = new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true, cancelable: true });
            part(host, 'point')!.dispatchEvent(event);
            return event.defaultPrevented;
        };
        expect(press('Delete')).toBe(false);
        expect(press('ArrowUp')).toBe(true);
        expect(press('ArrowUp')).toBe(true);
        await settled(editing);
        expect(track().edit.undo).toBe(3);
        expect(track().pointCount).toBe(before.pointCount);
        for (const i of [0, 30, before.pointCount - 1]) {
            const metre = first.lat[i]! - before.lat[i]!;
            expect(metre).toBeGreaterThan(0);
            expect(track().lat[i]!).toBeCloseTo(before.lat[i]! + 21 * metre, 8);
        }
    });

    it('moves the whole route ten metres with a press when that is chosen', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);
        await click(host, 'tool-translate');
        const before = track().lat[0]!;
        await click(host, 'nudge-reach');
        expect(part(host, 'nudge-south')!.getAttribute('aria-label')).toBe('Flytt 10 m sørover');
        await click(host, 'nudge-south');
        await settled(editing);
        expect((before - track().lat[0]!) * 111_195).toBeCloseTo(10, 0);
    });

    it('nudges the point a metre in each direction, with the direction and distance in its name', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);
        editing.select(30);
        await nextTick();
        const start = { lon: track().lon[30]!, lat: track().lat[30]! };

        expect(part(host, 'nudge-north')!.getAttribute('aria-label')).toBe('Flytt 1 m nordover');
        await click(host, 'nudge-north');
        await settled(editing);
        expect(track().lat[30]!).toBeGreaterThan(start.lat);
        await click(host, 'nudge-east');
        await settled(editing);
        expect(track().lon[30]!).toBeGreaterThan(start.lon);
        expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe('Punkt 31 flyttet 1 m øst.');
        // Two nudges of one point are one step.
        expect(track().edit.undo).toBe(1);
    });

    it('selects the previous and the next point', async () => {
        const { host, editing } = await open();
        await turnOn(editing);
        editing.select(5);
        await nextTick();

        await click(host, 'next');
        await click(host, 'next');
        expect(editing.selected.value).toBe(7);
        await click(host, 'previous');
        expect(editing.selected.value).toBe(6);
    });

    it('deletes, adds a point after, and trims at the selected point', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);
        editing.select(100);
        await nextTick();

        await click(host, 'delete');
        await settled(editing);
        expect(track().pointCount).toBe(400);
        await click(host, 'insert');
        await settled(editing);
        expect(track().pointCount).toBe(401);
        await click(host, 'trim-end');
        await settled(editing);
        expect(track().pointCount).toBe(102);
        editing.select(50);
        await click(host, 'trim-start');
        await settled(editing);
        expect(track().pointCount).toBe(52);
        expect(track().edit.undo).toBe(4);
    });

    it('keeps point details and precise moves but leaves the actions to the map while its tools are available', async () => {
        const { host, editing } = await open();
        await turnOn(editing);
        editing.docked.value = true;
        await nextTick();
        expect(part(host, 'group')).toBeNull();
        editing.select(10);
        await nextTick();
        expect(part(host, 'point-number')!.textContent).toContain('Punkt 11');
        for (const id of ['previous', 'next', 'nudge-east', 'undo', 'redo', 'reset'])
            expect(part(host, id), id).not.toBeNull();
        for (const id of ['group', 'curve', 'insert', 'delete', 'trim-start', 'trim-end', 'parts', 'pick-end'])
            expect(part(host, id), id).toBeNull();
        editing.togglePoint(14);
        await nextTick();
        expect(part(host, 'selection-count')!.textContent).toContain('2 valgt');
        expect(part(host, 'clear-selection')).not.toBeNull();
        expect(part(host, 'smooth')).toBeNull();
        expect(part(host, 'delete')).toBeNull();
        editing.docked.value = false;
        await nextTick();
        expect(part(host, 'smooth')).not.toBeNull();
        expect(part(host, 'delete')).not.toBeNull();
    });

    it('chooses what a click on the map does, and shows which is chosen', async () => {
        const { host, editing } = await open();
        await turnOn(editing);
        expect(part(host, 'tool-select')!.getAttribute('aria-pressed')).toBe('true');
        expect(part(host, 'tool-add')!.getAttribute('aria-pressed')).toBe('false');

        await click(host, 'tool-add');

        expect(editing.tool.value).toBe('add');
        expect(part(host, 'tool-add')!.getAttribute('aria-pressed')).toBe('true');
        expect(part(host, 'tool-select')!.getAttribute('aria-pressed')).toBe('false');
    });

    it('switches the active pointer between one and many without losing the primary point', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);
        await click(host, 'tool-add');
        await click(host, 'tool-select');
        expect(part(host, 'tool-select')!.textContent).toContain('Velg punkt');
        editing.select(10);
        editing.curve.value = true;
        await click(host, 'tool-select');
        expect(part(host, 'tool-select')!.textContent).toContain('Velg flere');
        expect(part(host, 'group')!.getAttribute('aria-pressed')).toBe('true');
        expect(editing.curve.value).toBe(false);
        editing.togglePoint(20);
        await nextTick();
        expect(part(host, 'selection-count')!.textContent).toContain('2 valgt');
        await click(host, 'tool-select');
        expect(editing.selected.value).toBe(10);
        expect(editing.group.value).toEqual([]);
        expect(part(host, 'tool-select')!.textContent).toContain('Velg punkt');
        await click(host, 'group');
        expect(part(host, 'tool-select')!.textContent).toContain('Velg flere');
        await click(host, 'tool-pan');
        expect(editing.grouping.value).toBe(false);
        expect(track().edit.undo).toBe(0);
    });

    it('turns the keys of the selected point into the same actions, from the group the focus is in', async () => {
        const { host, editing, track } = await open();
        await turnOn(editing);
        editing.select(30);
        await nextTick();
        const group = part(host, 'point')!;
        expect(group.getAttribute('tabindex')).toBe('0');
        const start = track().lat[30]!;

        const press = (init: KeyboardEventInit & { key: string }) => {
            const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
            group.dispatchEvent(event);
            return event;
        };
        const up = press({ key: 'ArrowUp' });
        await settled(editing);
        expect(up.defaultPrevented).toBe(true);
        expect(track().lat[30]!).toBeGreaterThan(start);
        press({ key: 'Delete' });
        await settled(editing);

        expect(track().pointCount).toBe(400);
        expect(press({ key: 'a' }).defaultPrevented).toBe(false);
    });
});

describe('undo and redo', () => {
    it('are enabled by what there is to undo and redo, and do it', async () => {
        const { host, editing, track } = await open();
        editing.toggle();
        editing.select(5);
        await editing.removeSelected();
        const edited = mountVapor(EditToolbar, { track: track(), editing });

        expect(part(edited, 'undo')!.disabled).toBe(false);
        expect(part(edited, 'redo')!.disabled).toBe(true);
        expect(part(edited, 'reset')!.disabled).toBe(false);
        expect(part(edited, 'undo')!.getAttribute('aria-keyshortcuts')).toContain('Control+Z');
        expect(part(edited, 'redo')!.getAttribute('aria-keyshortcuts')).toContain('Control+Y');

        await click(edited, 'undo');
        await settled(editing);
        expect(track().pointCount).toBe(401);
        expect(host).toBeTruthy();
        expect(edited.querySelector('[data-edit="announcement"]')!.textContent).toBe('Angret. Steg som kan angres: 0.');
    });

    it('go back to the original with one button', async () => {
        const { editing, track } = await open();
        editing.toggle();
        editing.select(5);
        await editing.removeSelected();
        await editing.removeSelected();
        const host = mountVapor(EditToolbar, { track: track(), editing });

        await click(host, 'reset');
        await settled(editing);

        expect(track().pointCount).toBe(401);
        expect(track().edit).toMatchObject({ undo: 0, redo: 2 });
    });
});

describe('the live region', () => {
    /** The text of the region, and the number of times its text node was changed (what a screen reader hears). */
    function watched(host: HTMLElement) {
        const region = host.querySelector('[data-edit="announcement"]')!;
        const seen: string[] = [];
        new MutationObserver(() => seen.push(region.textContent ?? '')).observe(region, {
            childList: true,
            characterData: true,
            subtree: true,
        });
        return { region, seen };
    }
    const flush = async () => {
        await nextTick();
        await nextTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
    };

    it('is emptied and filled again when a sentence comes twice in a row, or the second would not be read', async () => {
        const { host, editing } = await open();
        await turnOn(editing);
        editing.select(30);
        await flush();
        await editing.nudge('north');
        await flush();
        const { region, seen } = watched(host);
        expect(region.textContent).toBe('Punkt 31 flyttet 1 m nord.');

        // The same words again: the editor says the same thing, and the page must still change the text.
        await editing.nudge('north');
        await flush();

        expect(region.textContent).toBe('Punkt 31 flyttet 1 m nord.');
        expect(seen).toContain('');
        expect(seen.at(-1)).toBe('Punkt 31 flyttet 1 m nord.');
    });

    it('shows the sentence the editor said last, however fast they came', async () => {
        const { host, editing } = await open();
        await turnOn(editing);
        editing.select(30);

        void editing.nudge('north');
        void editing.nudge('east');
        await settled(editing);
        await flush();

        expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe('Punkt 31 flyttet 1 m øst.');
    });
});

describe('in each language', () => {
    for (const [code, messages] of [
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ] as const) {
        it(`${code}: names the tools and says what was done in the visitor's language`, async () => {
            const { host, editing } = await open('loop', messages);
            await turnOn(editing);
            editing.select(3);
            await nextTick();

            // (The Edit button's name in each language is checked in StudioToolbar.test.ts, where the button is.)
            expect(host.querySelector('h2')!.textContent).toBe(messages['gpx.edit.heading']);
            expect(part(host, 'finish')!.textContent!.trim()).toBe(messages['gpx.edit.finish']);
            expect(part(host, 'tool-add')!.textContent!.trim()).toBe(messages['gpx.edit.tool.add']);
            expect(part(host, 'tip')).toBeNull();
            expect(part(host, 'undo')!.textContent!.trim()).toBe(messages['gpx.edit.undo']);
            expect(part(host, 'trim-end')!.textContent!.trim()).toBe(messages['gpx.edit.trim_end']);
            expect(part(host, 'nudge-west')!.getAttribute('aria-label')).toBe(
                messages['gpx.edit.nudge.west']!.replace('{metres}', '1'),
            );
            expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe(messages['gpx.edit.on']);
            expect(host.querySelector('[data-edit="point"]')!.getAttribute('aria-label')).toBe(
                messages['gpx.edit.point_group'],
            );
        });
    }
});
