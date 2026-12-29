// The parts of the page that draw a route: the button that starts one, the drawing tools (with a button for everything a pointer
// can do), the totals with no time in them, and the height graph that shows which heights were computed. Over the REAL core.
import { describe, expect, it, vi } from 'vite-plus/test';
import EditToolbar from '../../resources/js/components/EditToolbar.vue';
import GpxOpener from '../../resources/js/components/GpxOpener.vue';
import TrackTotals from '../../resources/js/components/TrackTotals.vue';
import TripGraph from '../../resources/js/components/TripGraph.vue';
import TripGraphs from '../../resources/js/components/TripGraphs.vue';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { graphSpecs } from '../../resources/js/gpx/series';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { fixtureTrack, openDrawn } from '../unit/support';
import { mountVapor, nextTick, unmountVapor } from './mount';

const part = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-edit="${name}"]`);
const settled = async (editing: { busy: { value: number } }) => {
    await vi.waitFor(() => expect(editing.busy.value).toBe(0));
    await nextTick();
};

/** A map with a height for every place: 1000 m and 10 m for each hundredth of a degree east of 8. */
const slope = {
    heightAt: async (lon: number) => Math.round(1000 + (lon - 8) * 1000),
    centre: () => ({ lon: 8.85, lat: 61.5 }),
};

/**
 * The toolbar over a drawing stack. A root prop of a mounted component does not follow the page's state (the page passes
 * `state.track`, which changes), so `press` clicks a button, waits for the edit and mounts the toolbar again over the trip as it is
 * now: `view.host` is always the toolbar for the latest trip.
 */
async function drawing(messages: Record<string, string> = nb, map: typeof slope | null = slope) {
    const stack = await openDrawn(map, messages);
    const mount = () => mountVapor(EditToolbar, { track: stack.track(), editing: stack.editing }, { messages });
    const view = { host: mount() };
    const press = async (name: string) => {
        part(view.host, name)!.click();
        await settled(stack.editing);
        unmountVapor(view.host);
        view.host = mount();
    };
    const refresh = () => {
        unmountVapor(view.host);
        view.host = mount();
    };
    return { ...stack, view, host: view.host, press, refresh };
}

describe('the button that starts a route', () => {
    it('says what it does in each language and reports a press, with no file chosen', () => {
        for (const [messages, text] of [
            [nb, 'Tegn en ny rute'],
            [nn, 'Teikn ei ny rute'],
            [en, 'Draw a new route'],
            [es, 'Dibujar una ruta nueva'],
        ] as const) {
            const onDraw = vi.fn();
            const onFile = vi.fn();
            const host = mountVapor(GpxOpener, { dragging: false, onDraw, onFile }, { messages });
            const button = host.querySelector<HTMLButtonElement>('[data-open="draw"]')!;

            expect(button.textContent!.trim()).toBe(text);
            expect(button.type).toBe('button');
            button.click();
            expect(onDraw).toHaveBeenCalledTimes(1);
            expect(onFile).not.toHaveBeenCalled();
        }
    });
});

describe('the drawing tools', () => {
    it('are shown with editing on and the draw tool chosen, with every pointer action also a button', async () => {
        const { host, editing } = await drawing();

        expect(part(host, 'tool-draw')!.getAttribute('aria-pressed')).toBe('true');
        expect(part(host, 'draw')).not.toBeNull();
        for (const name of ['draw-centre', 'draw-break', 'draw-north', 'draw-east', 'draw-south', 'draw-west']) {
            expect(part(host, name), name).not.toBeNull();
        }
        expect(editing.tool.value).toBe('draw');
        expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe(nb['gpx.draw.started']);
    });

    it('draw the first point at the middle of the map with the button, and then the steps and the break are there to use', async () => {
        const { view, press, track } = await drawing();
        // Before the first point there is nothing to step from or to break from.
        for (const name of ['draw-break', 'draw-north', 'draw-east', 'draw-south', 'draw-west']) {
            expect(part(view.host, name)!.disabled, name).toBe(true);
        }

        await press('draw-centre');

        expect(track().pointCount).toBe(1);
        expect(track().lon[0]).toBeCloseTo(8.85, 9);
        expect(view.host.querySelector('[data-edit="announcement"]')!.textContent).toMatch(
            /^Punkt 1 lagt til, høyde 1\s850 m\.$/,
        );
        for (const name of ['draw-break', 'draw-north', 'draw-east']) {
            expect(part(view.host, name)!.disabled, name).toBe(false);
        }
    });

    it('draw a point a hundred metres north, east, south and west of the last, each with its own name for a screen reader', async () => {
        const { view, press, track } = await drawing();
        await press('draw-centre');

        for (const name of ['draw-north', 'draw-east', 'draw-south', 'draw-west']) await press(name);

        expect(track().pointCount).toBe(5);
        expect(part(view.host, 'draw-north')!.getAttribute('aria-label')).toBe(
            'Legg til punkt 100 m nord for det siste',
        );
        expect(part(view.host, 'draw-west')!.getAttribute('aria-label')).toBe(
            'Legg til punkt 100 m vest for det siste',
        );
        // 100 m north of the first, then 100 m east of that.
        expect((track().lat[1]! - track().lat[0]!) * 111_320).toBeCloseTo(100, 0);
    });

    it('begin a part of its own with the break button, which stays pressed until the point is drawn', async () => {
        const { view, press, track, editing } = await drawing();
        await press('draw-centre');
        await press('draw-north');

        part(view.host, 'draw-break')!.click();
        await nextTick();
        expect(editing.breakNext.value).toBe(true);
        expect(part(view.host, 'draw-break')!.getAttribute('aria-pressed')).toBe('true');
        await press('draw-east');

        expect(track().starts).toEqual([0, 2]);
        expect(part(view.host, 'draw-break')!.getAttribute('aria-pressed')).toBe('false');
    });

    it('split and merge the track after the selected point, and wait while no point is selected', async () => {
        const { view, press, refresh, track, editing } = await drawing();
        await press('draw-centre');
        for (let i = 0; i < 3; i++) await press('draw-east');
        editing.select(null);
        refresh();
        expect(part(view.host, 'split')!.disabled).toBe(true);
        expect(part(view.host, 'merge')!.disabled).toBe(true);

        editing.select(1);
        refresh();
        await press('split');
        expect(track().starts).toEqual([0, 2]);
        expect(view.host.querySelector('[data-edit="announcement"]')!.textContent).toBe(
            'Sporet er delt etter punkt 2.',
        );

        await press('merge');
        expect(track().starts).toEqual([0]);
    });

    it('are the same kinds of button as every other of the tools, which the stylesheet makes 44 pixels to press', async () => {
        const { host } = await drawing();

        // jsdom has no layout: the sizes are measured in the browser (draw.spec.ts, "are at least 44 pixels"). Here, that each
        // button is one of the sized kinds: a `btn`, a `square`, or a button of the tool segments and the point's actions.
        for (const name of ['draw-centre', 'draw-break', 'draw-north', 'split', 'merge', 'tool-draw']) {
            const button = part(host, name)!;
            const kind = button.matches('.btn, .square') || button.closest('.pills.tools, .inspection') !== null;
            expect(kind, `${name} (${button.className})`).toBe(true);
            expect(button.className, name).not.toMatch(/\bh-\d|\bmin-h-(?!11)/);
        }
    });

    it('tell a visitor with no map yet that it is not ready, instead of drawing nothing without a word', async () => {
        const { host, editing, track } = await drawing(nb, null);

        part(host, 'draw-centre')!.click();
        await settled(editing);

        expect(track().pointCount).toBe(0);
        expect(host.querySelector('[data-edit="announcement"]')!.textContent).toBe(nb['gpx.draw.no_map']);
    });

    for (const [code, messages] of [
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ] as const) {
        it(`${code}: are named in the visitor's language`, async () => {
            const { host } = await drawing(messages);

            expect(part(host, 'tool-draw')!.textContent!.trim()).toBe(messages['gpx.edit.tool.draw']);
            expect(part(host, 'draw-centre')!.textContent!.trim()).toBe(messages['gpx.draw.at_centre']);
            expect(part(host, 'draw-break')!.textContent!.trim()).toBe(messages['gpx.draw.new_segment']);
            expect(part(host, 'split')!.textContent!.trim()).toBe(messages['gpx.edit.split']);
            expect(part(host, 'merge')!.textContent!.trim()).toBe(messages['gpx.edit.merge']);
            expect(host.querySelector('[data-edit="draw"]')!.getAttribute('aria-label')).toBe(
                messages['gpx.draw.group'],
            );
        });
    }
});

describe('the totals of a drawn route', () => {
    async function drawnTotals() {
        const stack = await openDrawn(slope);
        for (let i = 0; i < 3; i++) await stack.editing.drawAt(8.8 + i * 0.005, 61.5);
        return stack.track();
    }

    it('have distance and heights and nothing about time, not even "unknown", and say it is a plan', async () => {
        const track = await drawnTotals();
        const host = mountVapor(TrackTotals, {
            totals: track.totals!,
            planned: false,
            drawn: track.edit.drawn,
            speedStyle: 'speed',
        });

        expect([...host.querySelectorAll('[data-total]')].map((item) => item.getAttribute('data-total'))).toEqual([
            'distance',
            'ascent',
            'descent',
            'highest',
        ]);
        expect(host.querySelector('h2')!.textContent!.trim()).toBe('Tall for den planlagte ruten');
        expect(host.textContent).not.toMatch(/Varighet|Pausetid|fart|Ukjent \(filen har færre/i);
    });

    it('have a dash for the heights when the terrain map had none, and do not say that a file had none', async () => {
        const stack = await openDrawn(null);
        await stack.editing.drawAt(8.8, 61.5);
        await stack.editing.drawAt(8.805, 61.5);
        const track = stack.track();

        const host = mountVapor(TrackTotals, {
            totals: track.totals!,
            planned: false,
            drawn: true,
            speedStyle: 'speed',
        });

        expect(host.querySelector('[data-total="ascent"] dd [aria-hidden="true"]')!.textContent).toBe('–');
        expect(host.textContent).not.toMatch(/filen har/i);
    });
});

describe('the height graph of a drawn route', () => {
    async function drawnTrack(map: typeof slope | null = slope) {
        const stack = await openDrawn(map);
        for (let i = 0; i < 4; i++) await stack.editing.drawAt(8.8 + i * 0.005, 61.5);
        return stack.track();
    }

    it('draws the computed heights over the line, dashed, with a note that they are read from the terrain and not measured', async () => {
        const track = await drawnTrack();
        const cursor = createTripCursor();
        const spec = graphSpecs(track, 'speed').find((candidate) => candidate.id === 'elevation')!;
        const host = mountVapor(TripGraph, { track, cursor, spec, suggestions: [], focusedSuggestion: null });

        expect(host.querySelectorAll('[data-run]')).toHaveLength(1);
        expect(host.querySelectorAll('[data-computed]')).toHaveLength(1);
        expect(host.querySelector('[data-computed]')!.getAttribute('stroke-dasharray')).toBeTruthy();
        expect(host.querySelector('[data-graph="computed-note"]')!.textContent!.trim()).toBe(
            nb['gpx.graph.computed_drawn'],
        );
    });

    it('shows no speed or pace graph, and only the height graph', async () => {
        const track = await drawnTrack();
        const host = mountVapor(TripGraphs, {
            track,
            cursor: createTripCursor(),
            speedStyle: 'speed',
            suggestions: [],
            focusedSuggestion: null,
        });

        expect(
            [...host.querySelectorAll('[data-graph-id]')].map((graph) => graph.getAttribute('data-graph-id')),
        ).toEqual(['elevation']);
    });

    it('says the terrain map has no heights there, and draws no height graph, where it has none', async () => {
        const track = await drawnTrack(null);
        const host = mountVapor(TripGraphs, {
            track,
            cursor: createTripCursor(),
            speedStyle: 'speed',
            suggestions: [],
            focusedSuggestion: null,
        });

        expect(host.querySelector('[data-graph="no-heights"]')!.textContent!.trim()).toBe(
            nb['gpx.graph.no_heights_drawn'],
        );
        expect(host.querySelectorAll('[data-graph-id]')).toHaveLength(0);
    });

    it('has no dashed stretch and no note for a recorded file, whose heights were measured', async () => {
        const track = await fixtureTrack('loop');
        const spec = graphSpecs(track, 'speed').find((candidate) => candidate.id === 'elevation')!;
        const host = mountVapor(TripGraph, {
            track,
            cursor: createTripCursor(),
            spec,
            suggestions: [],
            focusedSuggestion: null,
        });

        expect(host.querySelector('[data-computed]')).toBeNull();
        expect(host.querySelector('[data-graph="computed-note"]')).toBeNull();
    });
});
