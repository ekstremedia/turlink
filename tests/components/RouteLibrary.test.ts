// The library is opened on intent. Synthetic owner data never goes to an actual account.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { h, nextTick, ref, shallowRef, type Component } from 'vue';
import nb from '../../lang/nb.json';
import { createRecordCore } from '../../resources/js/record/core';
import type { RouteApi } from '../../resources/js/record/api';
import { fromFile, fromWalk, planBytes, type Plan, type RouteData } from '../../resources/js/route-library/route';
import Submission from '../../resources/js/route-library/Submission.vue';
import RouteLibrary from '../../resources/js/route-library/RouteLibrary.vue';
import { core, trackFromGpx, trackOf } from '../unit/support';
import { easing, mountPage } from './mount';
import { dismissDialog } from './dialog';

const api = vi.hoisted(() => vi.fn<RouteApi['routes']>());
const current = vi.hoisted(() => vi.fn(() => true));
const zones = vi.hoisted(() => vi.fn());
const showPlace = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/route-library/PreviewMap.vue', () => ({
    default: {
        name: 'PreviewMap',
        methods: { fit: vi.fn(), focusGap: vi.fn(), showPlace },
        render() {
            return null;
        },
    },
}));
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));
vi.mock('../../resources/js/route-library/account', () => ({
    libraryAccount: async () => ({ id: 4, api: { routes: api }, current }),
}));
vi.mock('../../resources/js/record/updates', () => ({ listen: () => () => {} }));
vi.mock('../../resources/js/record/store', () => ({ idbStore: () => ({ zones }) }));
vi.mock('../../resources/js/record/core', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../resources/js/record/core')>();
    return { ...original, recordCore: () => original.createRecordCore(core) };
});
const engine = await createRecordCore(core);
const route: RouteData = {
    title: 'Coast',
    description: '',
    source: 'gpx',
    segments: [
        [
            [10, 60, 0],
            [10.01, 60, 25],
            [10.02, 60, 44],
        ],
    ],
    places: [],
};
const project: Plan = { id: '00000000-0000-4000-8000-000000000001', revision: 2, route };
const by = (host: HTMLElement, id: string) => host.querySelector<HTMLInputElement>('[data-testid="' + id + '"]')!;
const click = async (button: HTMLElement) => {
    button.click();
    await nextTick();
};
const change = async (node: HTMLInputElement, value: string) => {
    node.value = value;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
};
/** What a field is said to have wrong, read the way a screen reader does. */
const faultOf = (field: HTMLElement) =>
    field.getAttribute('aria-invalid') === 'true'
        ? document.getElementById(field.getAttribute('aria-describedby')!)?.textContent?.trim()
        : undefined;
const viewer = async () => ({
    state: { value: { status: 'ready', track: await trackOf(route.segments), name: 'Coast.gpx' } },
});
/** A file from another service, read by the real GPX engine. */
const opened = async (data: Partial<RouteData>) => ({
    state: {
        value: {
            status: 'ready',
            track: await trackFromGpx(new Uint8Array(planBytes({ ...route, ...data }))),
            name: 'Coast.gpx',
        },
    },
});
const cairn = { kind: 'other', lat: 60, lon: 10.01, name: 'Cairn', note: 'x'.repeat(501) };
const bench = { kind: 'bench', lat: 60, lon: 10.01, name: 'Bench', note: 'x'.repeat(500) };

beforeEach(() => {
    api.mockReset();
    current.mockReturnValue(true);
    zones.mockReset().mockResolvedValue([]);
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});

describe('submitting a route for review', () => {
    it('previews all sections, then explicitly joins only the publication and keeps notes on recorded distances', async () => {
        const source = fromWalk(
            {
                name: 'Path',
                startedAtMs: Date.parse('2025-06-20T22:30:00Z'),
                pointCount: 6,
                gpx: false,
                track: {
                    count: 6,
                    lon: [10, 10.01, 10.02, 10.03, 10.04, 10.05],
                    lat: Array(6).fill(60),
                    ele: [0, 4, 6, 2, 1, 0],
                    t: [10, 20, 30, 40, 50, 60],
                    starts: [2, 4],
                },
                places: [
                    {
                        uuid: 'a',
                        kind: 'parking',
                        lat: 60,
                        lon: 10.04,
                        name: 'Trailhead',
                        note: '',
                        along_m: 2 * engine.distance({ lon: 10, lat: 60 }, { lon: 10.01, lat: 60 }),
                        edge_m: 500,
                        only_for_me: false,
                    },
                ],
            },
            'trip',
            'v1',
            0,
        );
        const original = structuredClone(source.route);
        const send = vi.fn();
        const host = mountPage(Submission, {
            source,
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        expect(by(host, 'publish-end').value).toBe('5');
        expect(by(host, 'route-next').textContent).toContain(nb['community.editor.join']);
        expect(host.textContent).toContain(nb['community.editor.audience']);
        expect(by(host, 'route-walked')).toBeNull();
        await click(by(host, 'publish-step-2'));
        const pin = host.querySelector<HTMLInputElement>('.plan-places input')!;
        expect(pin.checked).toBe(false);
        await click(pin);
        await click(by(host, 'publish-step-0'));
        await change(by(host, 'publish-start'), '3');
        const count = nb['community.editor.place_count'].replace('{count}', '1');
        expect(host.textContent).toContain(count);
        await change(by(host, 'publish-start'), '0');
        // Both sides of the break have equal recorded metres. Cutting either side drops the tied pin.
        await change(by(host, 'publish-end'), '3');
        expect(host.textContent).not.toContain(count);
        await change(by(host, 'publish-end'), '5');
        expect(host.textContent).not.toContain(count);
        await change(by(host, 'publish-start'), '4');
        expect(host.textContent).not.toContain(count);
        await change(by(host, 'publish-start'), '0');
        await click(by(host, 'route-next'));
        expect(by(host, 'submission-title').value).toBe('Path');
        expect(by(host, 'submission-date').value).toBe('');
        expect(host.textContent).toContain(nb['community.editor.date_public']);
        expect(send).not.toHaveBeenCalled();
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({ segments: [original.segments.flat()], places: [] }),
            expect.objectContaining({
                walked_on: null,
                show_author: true,
                join_gaps: true,
                from_index: 0,
                to_index: 5,
                trip_revision: 'v1',
            }),
        );
        expect(source.route).toEqual(original);
    });
    it('keeps joining optional and uses the chosen section’s real offset after a singleton', async () => {
        const source = fromWalk(
            {
                name: 'Path',
                pointCount: 5,
                gpx: false,
                track: {
                    count: 5,
                    lon: [10, 10.001, 10.002, 10.003, 10.004],
                    lat: Array(5).fill(60),
                    ele: [1, 2, 3, 4, 5],
                    t: [1, 2, 3, 4, 5],
                    starts: [2, 3],
                },
            },
            'walk',
            'r1',
            0,
        );
        const send = vi.fn();
        const host = mountPage(Submission, {
            source,
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        const select = by(host, 'route-segment');
        select.value = '2';
        select.dispatchEvent(new Event('change'));
        await nextTick();
        expect(by(host, 'publish-end').value).toBe('1');
        expect(host.textContent).not.toContain(nb['community.editor.join']);
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        const [copy, fields] = send.mock.calls[0]!;
        expect(copy.segments).toEqual([source.route.segments[2]]);
        expect(fields).toMatchObject({ from_index: 3, to_index: 4 });
        expect(fields).not.toHaveProperty('join_gaps');
    });
    it('removes excluded pins from the selection and sends only the checked line, notes and consent', async () => {
        const place = {
            uuid: 'pin',
            kind: 'parking',
            lat: 60,
            lon: 10.01,
            name: 'Car park',
            note: 'Pay here',
            along_m: 556,
            edge_m: 500,
            only_for_me: false,
        };
        const source = fromWalk(
            {
                name: 'Coast',
                pointCount: 5,
                gpx: false,
                track: {
                    count: 5,
                    lon: [10, 10.01, 10.02, 10.03, 10.04],
                    lat: [60, 60, 60, 60, 60],
                    ele: [1, 3, 5, 8, 12],
                    t: [10, 20, 30, 40, 50],
                    starts: [],
                },
                places: [place, { ...place, uuid: 'secret', name: 'Hide', only_for_me: true }],
            },
            'trip',
            'v1',
            0,
        );
        const submit = vi.fn();
        const host = mountPage(Submission, {
            source,
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'terms-1',
            onSubmit: submit,
        });
        const pin = () => host.querySelector<HTMLInputElement>('.plan-places input');
        expect(host.textContent).toContain(nb['community.editor.long_leg']);
        expect(host.querySelector('.plan-height svg')).not.toBeNull();
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        expect(pin()?.checked).toBe(false);
        await click(pin()!);
        expect(host.textContent).not.toContain('Hide');
        expect(by(host, 'route-author').checked).toBe(true);
        await click(by(host, 'route-author'));
        for (let n = 0; n < 2; n++) await click(host.querySelector<HTMLButtonElement>('.publish-actions .outline')!);
        await change(by(host, 'publish-start'), '2');
        await change(by(host, 'publish-start'), '0');
        await change(by(host, 'publish-end'), '3');
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        expect(pin()?.checked).toBe(false);
        expect(by(host, 'route-author').checked).toBe(false);
        await click(pin()!);
        await click(by(host, 'route-next'));
        expect(host.querySelector('.publish-summary')?.textContent).toContain(nb['community.editor.anonymous_label']);
        expect(by(host, 'route-next').disabled).toBe(true);
        expect(by(host, 'route-walked').checked).toBe(false);
        expect(by(host, 'route-accepted').checked).toBe(false);
        await click(by(host, 'route-walked'));
        expect(by(host, 'route-next').disabled).toBe(true);
        await click(by(host, 'route-accepted'));
        expect(submit).not.toHaveBeenCalled();
        await click(by(host, 'route-next'));
        expect(submit).toHaveBeenCalledOnce();
        const [publicRoute, fields] = submit.mock.calls[0]!;
        expect(publicRoute.segments).toEqual([source.route.segments[0]!.slice(0, 4)]);
        expect(publicRoute.places).toEqual([
            { name: 'Car park', kind: 'parking', lat: 60, lon: 10.01, note: 'Pay here' },
        ]);
        expect(fields).toMatchObject({
            from_index: 0,
            to_index: 3,
            trip_id: 'trip',
            trip_revision: 'v1',
            show_author: false,
            walked: true,
            accepted: true,
            terms: 'terms-1',
            licence: 'CC-BY-4.0',
        });
        expect(JSON.stringify(fields)).not.toMatch(/times|along_m|only_for_me/);
    });

    it('uses the calendar by keyboard and keeps a cleared date private through step changes', async () => {
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: { route, startedAtMs: Date.parse('2024-03-01T08:00:00Z') },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        // A file says its own day, and that it does.
        expect(by(host, 'submission-date').value).toBe('2024-03-01');
        expect(host.querySelector('#walk-date-info')!.textContent).toContain(nb['community.editor.date_file']);
        await click(by(host, 'submission-date'));
        const cursor = () => host.querySelector<HTMLButtonElement>('.walk-calendar button[tabindex="0"]')!;
        expect(cursor().value).toBe('2024-03-01');
        cursor().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        await nextTick();
        expect(cursor().value).toBe('2024-02-29');
        await click(cursor());
        expect(by(host, 'submission-date').value).toBe('2024-02-29');
        expect(host.querySelector('#walk-date-info')!.textContent).not.toContain(nb['community.editor.date_file']);
        await click(by(host, 'submission-date-clear'));
        await click(by(host, 'route-next'));
        await click(host.querySelector<HTMLButtonElement>('.publish-actions .outline')!);
        expect(by(host, 'submission-date').value).toBe('');
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        expect(host.querySelector('.publish-summary time')).toBeNull();
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        const fields = send.mock.calls[0]![1];
        expect(fields.walked_on).toBeNull();
        expect(fields).not.toHaveProperty('month');
        expect(fields).not.toHaveProperty('startedAtMs');
    });

    async function shareDrawing(places: RouteData['places']) {
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: { route: { ...route, source: 'drawing', places } },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-2'));
        async function submit() {
            await click(by(host, 'route-next'));
            await click(by(host, 'route-walked'));
            await click(by(host, 'route-accepted'));
            await click(by(host, 'route-next'));
            return send.mock.calls[0]![0].places;
        }
        return { host, submit };
    }

    it('selects places on a new drawing and keeps an unchecked place out when revisiting Sharing', async () => {
        const places = [bench, { ...bench, name: 'Lookout' }, { ...bench, name: 'Camp' }];
        const { host, submit } = await shareDrawing(places);
        const pins = () => [...host.querySelectorAll<HTMLInputElement>('.plan-places input')];
        expect(host.textContent).toContain(nb['community.editor.places_note']);
        expect(host.textContent).not.toContain(nb['community.editor.places_omitted']);
        expect(pins().map((pin) => pin.checked)).toEqual([true, true, true]);
        await click(pins()[1]!);
        await click(by(host, 'publish-step-1'));
        await click(by(host, 'route-next'));
        expect(pins().map((pin) => pin.checked)).toEqual([true, false, true]);
        expect(await submit()).toEqual([places[0], places[2]]);
    });

    it('explains the limit and selects the first fifty publishable places on a drawing', async () => {
        const stops = Array.from({ length: 51 }, (_, i) => ({ ...bench, name: 'Stop ' + i, note: '' }));
        const { host, submit } = await shareDrawing([cairn, ...stops]);
        const first = host.querySelector<HTMLInputElement>('.plan-places input')!;
        expect(first.disabled).toBe(true);
        expect(first.checked).toBe(false);
        expect(first.closest('label')!.textContent).toContain(nb['community.editor.long_place']);
        expect(host.textContent).toContain(nb['community.editor.places_note']);
        expect(host.textContent).toContain(nb['community.editor.places_omitted']);
        expect(await submit()).toEqual(stops.slice(0, 50));
    });

    it('takes the whole file with its places in one list, and can leave out all or bring back what there is room for', async () => {
        const places = Array.from({ length: 51 }, (_, i) => ({
            kind: 'parking',
            lat: 60,
            lon: 10.01,
            name: 'Stop ' + i,
            note: 'Note ' + i,
        }));
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: { route: { ...route, places } },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        // There is nothing to choose about the line, so the dialog begins with what the route is called.
        expect(by(host, 'publish-step-0')).toBeNull();
        expect(by(host, 'submission-title').value).toBe('Coast');
        await click(by(host, 'route-next'));
        const pins = () => [...host.querySelectorAll<HTMLInputElement>('.plan-places input')];
        const chosen = () => pins().filter((pin) => pin.checked).length;
        const said = () => by(host, 'places-chosen').textContent;
        expect(pins()).toHaveLength(51);
        expect([chosen(), said()]).toEqual([50, '50 av 51 steder']);
        expect(host.textContent).toContain(nb['community.editor.places_omitted']);
        expect(pins()[50]!.disabled).toBe(true);
        await click(pins()[0]!);
        expect(pins()[50]!.disabled).toBe(false);
        await click(by(host, 'places-all'));
        expect([chosen(), said()]).toEqual([50, '50 av 51 steder']);
        await click(by(host, 'places-all'));
        expect([chosen(), said()]).toEqual([0, '0 av 51 steder']);
        expect(by(host, 'places-all').textContent!.trim()).toBe(nb['community.editor.places_all']);
        await click(by(host, 'places-all'));
        await click(by(host, 'route-next'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        expect(send.mock.calls[0]![0]).toMatchObject({ places: places.slice(0, 50), segments: route.segments });
    });

    it('shows a place on the map without choosing it', async () => {
        const host = mountPage(Submission, {
            source: { route: { ...route, places: [bench, { ...bench, name: 'Lookout' }] } },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
        });
        await click(by(host, 'publish-step-2'));
        await click(by(host, 'places-all'));
        const show = host.querySelectorAll<HTMLButtonElement>('[data-testid=show-place]')[1]!;
        expect(show.getAttribute('aria-label')).toBe('Lookout ' + nb['community.editor.amend_zoom']);
        await click(show);
        await vi.waitFor(() =>
            expect(showPlace).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Lookout' })),
        );
        expect(host.querySelectorAll('.plan-places input:checked')).toHaveLength(0);
    });

    it('hides the ends of a recorded walk that came by way of the editor, and chooses nothing for its owner', async () => {
        const line = Array.from({ length: 21 }, (_, i): [number, number, number] => [10 + i * 0.001, 60, i]);
        const host = mountPage(Submission, {
            source: {
                route: { ...route, segments: [line], places: [bench] },
                startedAtMs: Date.parse('2024-03-01T08:00:00Z'),
                hide: 200,
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
        });
        expect(Number(by(host, 'publish-start').value)).toBeGreaterThan(2);
        expect(Number(by(host, 'publish-end').value)).toBeLessThan(18);
        await click(by(host, 'route-next'));
        expect(by(host, 'submission-date').value).toBe('');
        await click(by(host, 'route-next'));
        expect(host.querySelector<HTMLInputElement>('.plan-places input')!.checked).toBe(false);
    });

    it('offers to hide the ends before a prepared route is sent', async () => {
        const host = mountPage(Submission, {
            source: { route },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
        });
        await click(by(host, 'publish-step-3'));
        expect(host.textContent).toContain(nb['community.editor.audience']);
        expect(host.textContent).toContain(nb['community.editor.trim_home']);
        await click(by(host, 'trim-home'));
        expect([by(host, 'publish-start').value, by(host, 'publish-end').value]).toEqual(['0', '2']);
        await click(host.querySelector<HTMLButtonElement>('.publish-actions .outline')!);
        expect(by(host, 'submission-title')).toBeTruthy();
    });

    it('retains only the published places, identity and licence when revising a public snapshot', async () => {
        const pin = { kind: 'parking', lat: 60, lon: 10.01, name: 'Trailhead', note: 'Public stop' };
        const previous = {
            ...route,
            author: 'guide',
            places: [pin],
            licence: 'CC0',
            months: [],
            suitable: [],
            walked_on: null,
        };
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: { route: previous, version: { id: 'park', revision: 2, route: previous } },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v2',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-2'));
        expect(by(host, 'route-author').checked).toBe(true);
        expect(host.querySelector<HTMLInputElement>('.plan-places input')!.checked).toBe(true);
        const licence = host.querySelector<HTMLAnchorElement>('.muted-line a')!;
        expect(licence.href).toBe('https://creativecommons.org/publicdomain/zero/1.0/');
        expect(licence.rel).toContain('noreferrer');
        await click(by(host, 'route-next'));
        expect(host.querySelector('.publish-summary a')?.getAttribute('href')).toBe(licence.href);
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({ places: [pin] }),
            expect.objectContaining({ show_author: true, licence: 'CC0', walked_on: null }),
        );
    });

    it('checks loop eligibility again when the cut changes', async () => {
        const host = mountPage(Submission, {
            source: {
                route: {
                    ...route,
                    source: 'drawing',
                    segments: [
                        [
                            [10, 60, 0],
                            [10.01, 60, 2],
                            [10.0001, 60, 4],
                        ],
                    ],
                },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'terms-1',
        });
        const loop = () => host.querySelector<HTMLOptionElement>('option[value=loop]')!;
        const finish = () => loop().parentElement as HTMLSelectElement;
        // The line decides until somebody chooses.
        expect([loop().disabled, finish().value]).toEqual([false, 'loop']);
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-end'), '1');
        await click(by(host, 'route-next'));
        expect(finish().value).toBe('one_way');
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-end'), '2');
        await click(by(host, 'route-next'));
        finish().value = 'loop';
        finish().dispatchEvent(new Event('change'));
        await nextTick();
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-end'), '1');
        await click(by(host, 'route-next'));
        expect(host.querySelector<HTMLOptionElement>('option[value=loop]')!.disabled).toBe(true);
        // The next step stays away, and the choice that stands in its way gets the focus and says why.
        await click(by(host, 'route-next'));
        const chosen = host.querySelector<HTMLElement>('select[aria-invalid="true"]')!;
        await vi.waitFor(() => expect(document.activeElement).toBe(chosen));
        expect(host.querySelector('#' + chosen.getAttribute('aria-describedby'))!.textContent!.trim()).toBe(
            nb['community.editor.loop_gap'],
        );
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-end'), '2');
        await click(by(host, 'route-next'));
        expect(host.querySelector<HTMLOptionElement>('option[value=loop]')!.disabled).toBe(false);
        expect(host.querySelector('[aria-invalid]')).toBeNull();
        await click(by(host, 'route-next'));
        expect(by(host, 'publish-step-2').getAttribute('aria-current')).toBe('step');
    });

    it('requires a change note on a credited copy, locks its licence and requests fresh consent after opting out', async () => {
        const credit = { id: 'a', revision: '5', title: 'Original path', author: 'Guide', licence: 'CC-BY-4.0' };
        const submit = vi.fn();
        const host = mountPage(Submission, {
            source: { route: { ...route, credit, source: 'copy' }, plan: { plan_id: 'mine', plan_revision: 2 } },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'terms-1',
            onSubmit: submit,
        });
        expect(host.textContent).toContain('Original path · Guide · CC-BY-4.0');
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        const note = host.querySelector<HTMLInputElement>('textarea[required]')!;
        await vi.waitFor(() => expect(document.activeElement).toBe(note));
        expect(faultOf(note)).toBe(nb['community.editor.changes_missing']);
        await change(note, 'Moved the parking pin');
        expect(faultOf(note)).toBeUndefined();
        await click(by(host, 'route-next'));
        expect(host.querySelector<HTMLSelectElement>('select')!.disabled).toBe(true);
        expect(host.querySelector('.muted-line a')?.getAttribute('href')).toBe(
            'https://creativecommons.org/licenses/by/4.0/',
        );
        expect(by(host, 'route-author').checked).toBe(true);
        expect(host.textContent).toContain(nb['community.editor.copy_rights']);
        await click(by(host, 'route-next'));
        expect(host.querySelector('.publish-summary')?.textContent).toContain(nb['community.editor.byline']);
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(host.querySelector<HTMLButtonElement>('.publish-actions .outline')!);
        await click(by(host, 'route-author'));
        expect(host.textContent).toContain(nb['community.editor.anonymous']);
        await click(by(host, 'route-next'));
        expect(by(host, 'route-accepted').checked).toBe(false);
        expect(by(host, 'route-walked').checked).toBe(false);
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        const [line, fields] = submit.mock.calls[0]!;
        expect(line).not.toHaveProperty('credit');
        expect(fields).toMatchObject({
            plan_id: 'mine',
            plan_revision: 2,
            show_author: false,
            licence: 'CC-BY-4.0',
            changes: 'Moved the parking pin',
        });
    });
    it('keeps steps reachable without bypassing join consent or letting an empty title through', async () => {
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: {
                route: {
                    ...route,
                    segments: [
                        ...route.segments,
                        [
                            [10.05, 60, null],
                            [10.06, 60, null],
                        ],
                    ],
                },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-1'));
        await change(by(host, 'submission-title'), '');
        await click(by(host, 'publish-step-3'));
        expect(by(host, 'submission-title')).toBeTruthy();
        await change(by(host, 'submission-title'), 'Waterfall');
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        expect(by(host, 'route-next').disabled).toBe(true);
        await click(by(host, 'confirm-joins'));
        expect(by(host, 'route-next').disabled).toBe(false);
        await click(by(host, 'publish-step-0'));
        await change(by(host, 'publish-start'), '1');
        await click(by(host, 'publish-step-3'));
        expect(by(host, 'confirm-joins').checked).toBe(false);
        expect(by(host, 'route-walked').checked).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });

    it('only offers a marker photo with its selected place, even off the line, and forgets it on deselection', async () => {
        const place = {
            uuid: 'private-key',
            name: 'Spring',
            note: null,
            lat: 60.003,
            lon: 10.01,
            kind: 'water',
            only_for_me: false,
            edge_m: 500,
            along_m: 550,
        };
        const source = fromWalk(
            {
                name: 'Stream',
                pointCount: 3,
                gpx: false,
                places: [place],
                track: {
                    count: 3,
                    lon: [10, 10.01, 10.02],
                    lat: [60, 60, 60],
                    ele: [1, 2, 3],
                    t: [10, 20, 30],
                    starts: [],
                },
            },
            'walk',
            'revision',
            0,
        );
        const photo = {
            id: 'spring',
            description: 'Privat om hytta',
            place_id: place.uuid,
            place_kind: place.kind,
            method: 'manual',
            lon: place.lon,
            lat: place.lat,
        };
        const send = vi.fn();
        const host = mountPage(Submission, {
            source,
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
            photos: [
                photo,
                { ...photo, id: 'other', lat: 60, place_id: 'private' },
                { ...photo, id: 'stale', lat: 60 },
            ],
        });
        await click(by(host, 'publish-step-2'));
        const placeBox = host.querySelector<HTMLInputElement>('.plan-places input')!;
        const photos = () => [...host.querySelectorAll<HTMLInputElement>('.publication-photos input')];
        expect(photos()).toHaveLength(0);
        await click(placeBox);
        expect(photos().map((p) => p.value)).toEqual([photo.id]);
        await click(photos()[0]!);
        await click(placeBox);
        expect(photos()).toHaveLength(0);
        await click(placeBox);
        expect(photos()[0]!.checked).toBe(false);
        // The private words of a photo are seen, and can be changed, by whoever publishes it.
        expect(by(host, 'publication-texts')).toBeNull();
        await click(photos()[0]!);
        const words = () => by(host, 'publication-texts')!.querySelector<HTMLInputElement>('input')!;
        expect(words().value).toBe(photo.description);
        expect(words().labels![0]!.textContent).toContain('Beskriv bilde 1');
        await click(by(host, 'publish-step-3'));
        expect(by(host, 'publication-words')!.textContent).toContain(photo.description);
        const sendIt = async () => {
            await click(by(host, 'route-walked'));
            await click(by(host, 'route-accepted'));
            await click(by(host, 'route-next'));
        };
        await sendIt();
        expect(send.mock.lastCall![1].photo_ids).toEqual([photo.id]);
        expect(send.mock.lastCall![1].photo_descriptions).toEqual({ [photo.id]: photo.description });
        for (const [typed, sent, seen] of [
            [' En kilde ', 'En kilde', 'En kilde'],
            ['', null, nb['community.photos.describe_none']],
        ] as const) {
            await click(by(host, 'publish-step-2'));
            await change(words(), typed);
            await click(by(host, 'publish-step-3'));
            expect(by(host, 'publication-words')!.textContent).toContain(seen);
            expect(by(host, 'publication-words')!.textContent).not.toContain(photo.description);
            await sendIt();
            expect(send.mock.lastCall![1].photo_descriptions).toEqual({ [photo.id]: sent });
        }
        expect(JSON.stringify(send.mock.calls[0])).not.toContain(place.uuid);
    });

    it('publishes only chosen photos on the submitted section and rechecks camera GPS before resending', async () => {
        const start = { id: '00000000-0000-4000-8000-000000000002', lat: 60, lon: 10, method: 'manual' };
        const unplaced = {
            id: '00000000-0000-4000-8000-000000000003',
            lat: null,
            lon: null,
            method: null,
            gps: { lat: 60, lon: 10.015 },
        };
        const end = { ...start, id: '00000000-0000-4000-8000-000000000004', lon: 10.02, gps: unplaced.gps };
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } }).mockResolvedValueOnce(
            { status: 200, body: { photos: [start, unplaced, end] } },
        );
        const host = mountPage(RouteLibrary, {
            request: 'submit',
            plan: project,
            viewer: await viewer(),
            tilesUrl: '/tiles',
        });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        expect(api).toHaveBeenLastCalledWith('GET', `route-photos/for/plan/${project.id}`);
        const choices = () => [...host.querySelectorAll<HTMLInputElement>('.publication-photos input')];
        await click(by(host, 'publish-step-2'));
        expect(choices().map((photo) => photo.checked)).toEqual([false, false]);
        await click(choices()[0]!);
        await click(by(host, 'publish-step-1'));
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-start'), '1');
        await click(by(host, 'publish-step-2'));
        expect(choices().map((photo) => photo.value)).toEqual([end.id]);
        expect(choices().every((photo) => !photo.checked)).toBe(true);
        await click(choices()[0]!);
        await click(by(host, 'publish-step-3'));
        expect(host.textContent).toContain(nb['community.photos.confirm_note']);
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        const hidden = [{ id: 4, ...unplaced.gps, radius: 100 }];
        zones.mockResolvedValue(hidden);
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(by(host, 'zone-send-anyway')).toBeTruthy());
        await click(by(host, 'zone-send-anyway'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.photos.zone']));
        expect(api).toHaveBeenCalledTimes(2);
        zones.mockResolvedValue([]);
        api.mockResolvedValueOnce({ status: 200, body: { id: 'submitted' } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api).toHaveBeenLastCalledWith(
            'POST',
            'contributed-routes',
            expect.objectContaining({ photo_ids: [end.id] }),
            expect.any(Function),
        );
        const [, , body, retry] = api.mock.lastCall!;
        expect(JSON.stringify(body)).not.toContain('gps');
        zones.mockResolvedValue(hidden);
        await expect(retry!()).resolves.toBe(false);
    });

    it('can still submit an open plan after another device deletes it and its album', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } })
            .mockResolvedValueOnce({ status: 404 })
            .mockResolvedValueOnce({ status: 200, body: { id: 'submitted' } });
        const host = mountPage(RouteLibrary, {
            request: 'submit',
            plan: project,
            viewer: await viewer(),
            tilesUrl: '/tiles',
        });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api.mock.lastCall![2]).not.toHaveProperty('photo_ids');
    });

    it('explains which submission field the server refused and keeps the draft available', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        api.mockResolvedValueOnce({ status: 422, body: { errors: { places: ['api.error.invalid'] } } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.invalid_places']));
        await click(by(host, 'publish-step-1'));
        expect(by(host, 'submission-title').value).toBe('Coast');
        expect(host.querySelector('[role=alert]')).toBeNull();
    });

    it('says why a place from a file cannot be shared, and sends the others', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const wordy = { ...bench, name: 'ø'.repeat(121) };
        const places = [cairn, bench, wordy];
        const host = mountPage(RouteLibrary, {
            request: 'submit',
            viewer: await opened({ places }),
            tilesUrl: '/tiles',
        });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'publish-step-2'));
        const options = [...host.querySelectorAll<HTMLInputElement>('.plan-places input')];
        const why = nb['community.editor.long_place'];
        expect(options.map((option) => option.disabled)).toEqual([true, false, true]);
        expect(options.map((option) => option.closest('label')!.textContent!.includes(why))).toEqual([
            true,
            false,
            true,
        ]);
        expect(options.map((option) => option.checked)).toEqual([false, true, false]);
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        api.mockResolvedValueOnce({ status: 200, body: { id: 'submitted', revision: 1 } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api).toHaveBeenLastCalledWith(
            'POST',
            'contributed-routes',
            expect.objectContaining({ route: { ...route, places: [bench] } }),
        );
    });

    it('says under the field what is wrong with it, goes there and lets the walker on once it is mended', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        const name = by(host, 'submission-title');
        expect(name.required).toBe(true);
        expect(name.labels![0]!.textContent).toContain(nb['community.editor.required']);
        await change(name, ' ');
        // Nothing is wrong before somebody has tried to go on.
        expect([faultOf(name), by(host, 'route-next').disabled]).toEqual([undefined, false]);
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(document.activeElement).toBe(name));
        expect(faultOf(name)).toBe(nb['community.editor.title_missing']);
        const line = document.getElementById(name.getAttribute('aria-describedby')!)!;
        await click(by(host, 'route-next'));
        // The same refusal again is a new line, which is read again.
        await vi.waitFor(() => expect(line.isConnected).toBe(false));
        expect(faultOf(name)).toBe(nb['community.editor.title_missing']);
        // Enter in the field itself: the focus is there already, so the words have to be an alert.
        await change(name, 'Coast');
        expect(faultOf(name)).toBeUndefined();
        await change(name, '');
        await vi.waitFor(() => expect(host.querySelector('.plan-field [role=alert]')).toBeTruthy());

        // A jump past the step comes back to the first field that is wrong, also one that is folded away.
        await click(by(host, 'optional-trim'));
        await click(by(host, 'publish-step-3'));
        await vi.waitFor(() => expect(document.activeElement).toBe(by(host, 'submission-title')));
        const extra = host.querySelector<HTMLDetailsElement>('.publish-extra')!;
        expect(extra.open).toBe(false);
        await change(by(host, 'submission-title'), 'Coast');
        await change(by(host, 'submission-minutes'), '1.5');
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(document.activeElement).toBe(by(host, 'submission-minutes')));
        expect(extra.open).toBe(true);
        expect(faultOf(by(host, 'submission-minutes'))).toBe(nb['community.editor.time_whole']);
        await change(by(host, 'submission-minutes'), '90');
        await click(by(host, 'route-next'));
        expect(by(host, 'publish-step-2').getAttribute('aria-current')).toBe('step');
    });

    it('calls each step by what it shows, says which are finished and names the groups of boxes', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'route-next'));
        const steps = [...host.querySelectorAll('.publish-steps button')];
        const words = (step: Element) => [...step.children].map((part) => part.textContent!.trim()).filter(Boolean);
        expect(words(steps[0]!)).toEqual([nb['community.editor.details'], nb['community.editor.done']]);
        expect(words(steps[1]!)).toEqual(['2', nb['community.editor.sharing']]);
        expect(steps.some((step) => step.hasAttribute('aria-label'))).toBe(false);
        expect(steps.map((step) => step.getAttribute('aria-current'))).toEqual([null, 'step', null]);
        await click(by(host, 'publish-step-1'));
        const january = host.querySelector('.plan-months')!.closest('fieldset')!;
        expect(january.querySelector('legend')!.textContent).toBe(nb['community.editor.months']);
        expect(host.querySelector('.publish-suitable')!.getAttribute('aria-label')).toBe(
            nb['community.editor.amend_suitable'],
        );
    });

    // The server's half, that the same content is taken once, is in tests/community.rs. This is the page's: nothing in
    // the request may change from one press to the next, or a repeat would be a new suggestion.
    it('sends exactly the same again after a lost answer, which is how the server knows it', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        api.mockResolvedValueOnce({ status: 0 });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.failed']));
        expect(by(host, 'route-accepted').checked).toBe(true);
        api.mockResolvedValueOnce({ status: 200, body: { id: 'submitted', revision: 1 } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api).toHaveBeenCalledTimes(3);
        expect(api.mock.calls[2]).toEqual(api.mock.calls[1]);
    });

    // The keys are those of `RouteData::validate` (`route_plans.rs`). Each names the part that is to be corrected.
    it.each([
        ['title', 'invalid_details'],
        ['description', 'invalid_details'],
        ['places', 'invalid_places'],
        ['route', 'invalid_line'],
    ] as const)('points to the right step when the server refuses the %s', async (key, advice) => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        api.mockResolvedValueOnce({ status: 422, body: { errors: { [key]: ['api.error.invalid'] } } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.querySelector('[role=alert]')).toBeTruthy());
        expect(host.querySelector('[role=alert]')!.textContent!.trim()).toBe(nb[`community.editor.${advice}`]);
    });

    /** Model the page's lazy library, which stays mounted between requests. */
    function dialogs(props: Record<string, unknown> = {}) {
        const request = ref<string>();
        const host = mountPage({
            setup: () => () =>
                h(RouteLibrary as Component, {
                    ...props,
                    request: request.value,
                    tilesUrl: '/tiles',
                    onClose: () => (request.value = undefined),
                }),
        });
        const close = async (way: 'close' | 'escape' | 'backdrop' = 'close') => {
            dismissDialog(host.querySelector('dialog[open]')!, way);
            await nextTick();
        };
        return { host, request, close };
    }

    it('keeps renames separate from other plans, copies and newer saved names', async () => {
        const { host, request, close } = dialogs();
        const forest = { title: 'Forest', id: 'a', revision: 1, distance_m: 1000, updated_at: '2026-01-01' };
        const choose = async (id: string, action: string, first = forest) => {
            const plans = [first, { ...forest, title: 'Coast', id: 'b' }];
            api.mockResolvedValueOnce({ status: 200, body: { plans } });
            request.value = 'library';
            await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(2));
            const row = host.querySelector(`article[aria-label="${id}"]`)!;
            await click([...row.querySelectorAll('button')].find((button) => button.textContent?.trim() === action)!);
            return host.querySelector<HTMLInputElement>('.route-fields input')!;
        };
        const rename = nb['community.editor.rename'];
        await change(await choose('Forest', rename), 'Forest draft');
        await close();
        expect((await choose('Coast', rename)).value).toBe('Coast');
        await close();
        expect((await choose('Forest', nb['community.editor.duplicate'])).value).not.toBe('Forest draft');
        await close();
        expect((await choose('Forest', rename)).value).toBe('Forest draft');
        await close();
        const changed = { ...forest, title: 'New', revision: 2 };
        expect((await choose('New', rename, changed)).value).toBe('Forest draft');
        expect(host.textContent).toContain(nb['trip.page.draft_changed']);
        await close();
        expect((await choose('New', rename, changed)).value).toBe('Forest draft');
        expect(host.textContent).toContain(nb['trip.page.draft_changed']);
        await close();
        expect((await choose('New', nb['community.editor.duplicate'], changed)).value).toContain('New');
        expect(host.textContent).not.toContain(nb['trip.page.draft_changed']);
    });

    it('retains a rejected title only for this command and clears it once the plan is saved', async () => {
        const { host, request, close } = dialogs({ viewer: await viewer() });
        const open = async (action: string) => {
            request.value = action;
            await vi.waitFor(() => expect(by(host, 'plan-title')).toBeTruthy());
            return by(host, 'plan-title');
        };
        await change(await open('save-as'), '  Draft title  ');
        api.mockResolvedValueOnce({ status: 0 });
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.failed']));
        await close('close');
        expect((await open('copy')).value).not.toContain('Draft');
        await close('escape');
        expect((await open('save-as')).value).toBe('  Draft title  ');
        api.mockResolvedValueOnce({ status: 200, body: { ...project } });
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.saved_note']));
        await close('backdrop');
        expect((await open('save-as')).value).toBe('Coast');
    });

    it('restores a rejected submission with its cut, steps and choices until it is accepted', async () => {
        const { host, request, close } = dialogs({ viewer: await viewer() });
        const open = async () => {
            api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
            request.value = 'submit';
            await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        };
        await open();
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-start'), '1');
        await click(by(host, 'publish-step-1'));
        await change(by(host, 'submission-description'), 'my notes');
        await click(by(host, 'publish-step-2'));
        await click(by(host, 'route-author'));
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        api.mockResolvedValueOnce({ status: 0 });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.failed']));
        const rejected = api.mock.lastCall;
        await close('escape');
        await open();
        expect(host.textContent).toContain('my notes');
        expect(by(host, 'route-accepted').checked).toBe(true);
        api.mockResolvedValueOnce({ status: 200, body: { id: 'accepted' } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api.mock.lastCall).toEqual(rejected);
        await close('close');
        await open();
        expect(by(host, 'submission-description').value).toBe('');
        await click(by(host, 'optional-trim'));
        expect(by(host, 'publish-start').value).toBe('0');
    });

    it('rechecks terms and the album, and never puts an old cut on an edited line', async () => {
        const state = shallowRef({ ...(await viewer()).state.value, file: 1 });
        const { host, request, close } = dialogs({ viewer: { state }, plan: project });
        const photo = { id: '00000000-0000-4000-8000-000000000010', lat: 60, lon: 10.02, method: 'manual' };
        const open = async (terms: string, photos: (typeof photo)[]) => {
            api.mockResolvedValueOnce({ status: 200, body: { open: true, terms, routes: [] } }).mockResolvedValueOnce({
                status: 200,
                body: { photos },
            });
            request.value = 'submit';
            await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        };
        await open('v1', [photo]);
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-start'), '1');
        await click(by(host, 'publish-step-1'));
        await change(by(host, 'submission-description'), 'Private draft');
        await click(by(host, 'publish-step-2'));
        await click(host.querySelector<HTMLInputElement>('.publication-photos input')!);
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await close('backdrop');
        await open('v2', [photo]);
        expect(by(host, 'route-accepted').checked).toBe(false);
        expect(host.textContent).toContain(nb['community.photos.confirm_note']);
        await click(by(host, 'route-accepted'));
        await close('backdrop');
        await open('v2', []);
        expect(by(host, 'route-accepted').checked).toBe(false);
        expect(host.textContent).not.toContain(nb['community.photos.confirm_note']);
        await close('backdrop');
        state.value = { ...state.value, track: { ...state.value.track, title: 'After editing' } };
        await open('v2', []);
        expect(by(host, 'submission-title').value).toBe('After editing');
        expect(by(host, 'submission-description').value).toBe('Private draft');
        await click(by(host, 'optional-trim'));
        expect(by(host, 'publish-start').value).toBe('0');
    });

    it('keeps what it shows while its dialog fades, and is empty the next time it opens', async () => {
        const request = ref<string | undefined>('save-as');
        const shown = await viewer();
        const host = mountPage({
            setup: () => () =>
                h(RouteLibrary as Component, { request: request.value, viewer: shown, tilesUrl: '/tiles' }),
        });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        const motion = easing();
        try {
            request.value = undefined;
            await nextTick();
            await nextTick();
            expect(by(host, 'save-plan')).toBeTruthy();
            await motion.end();
            expect(by(host, 'save-plan')).toBeNull();
        } finally {
            motion.stop();
        }
    });

    it('requires a separate decision for each overlapping submission and keeps the zone local', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        expect(api).toHaveBeenCalledWith('GET', 'contributed-routes?for_submission=1');
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        zones.mockResolvedValue([{ id: 4, lat: 60, lon: 10.005, radius: 100, shift: { bearing: 0, fraction: 0.3 } }]);
        const warn = async () => {
            await click(by(host, 'route-next'));
            await vi.waitFor(() => expect(by(host, 'zone-send-anyway')).toBeTruthy());
            expect(by(host, 'route-next')).toBeNull();
        };
        await warn();
        await click(by(host, 'zone-go-back'));
        expect(by(host, 'route-walked').checked).toBe(true);
        await warn();
        await click(by(host, 'publish-step-1'));
        expect(by(host, 'zone-send-anyway')).toBeNull();
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await warn();
        zones.mockRejectedValueOnce(new Error('locked'));
        await click(by(host, 'zone-send-anyway'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.zone_failed']));
        expect(api).toHaveBeenCalledOnce();
        await warn();
        api.mockResolvedValueOnce({ status: 422, body: { errors: { places: ['api.error.invalid'] } } });
        await click(by(host, 'zone-send-anyway'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.invalid_places']));
        await warn();
        expect(api).toHaveBeenCalledTimes(2);
        api.mockResolvedValueOnce({ status: 200, body: { id: 'submitted' } });
        await click(by(host, 'zone-send-anyway'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api).toHaveBeenCalledTimes(3);
        expect(api).toHaveBeenLastCalledWith('POST', 'contributed-routes', expect.objectContaining({ route }));
        expect(JSON.stringify(api.mock.lastCall)).not.toMatch(/zone|shift|bearing|radius/i);
    });

    it('still refuses a private save across a zone', async () => {
        zones.mockResolvedValue([{ id: 4, lat: 60, lon: 10.005, radius: 100 }]);
        const host = mountPage(RouteLibrary, { request: 'save-as', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.zone']));
        expect(by(host, 'zone-send-anyway')).toBeNull();
        expect(api).not.toHaveBeenCalled();
    });

    it('checks zones at the last press and sends nothing if this device cannot verify them', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        await click(by(host, 'route-next'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        zones.mockRejectedValueOnce(new Error('locked'));
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.zone_failed']));
        expect(api).toHaveBeenCalledOnce();
        api.mockResolvedValueOnce({ status: 200, body: { id: 'submitted' } });
        await click(by(host, 'route-next'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
        expect(api).toHaveBeenLastCalledWith(
            'POST',
            'contributed-routes',
            expect.objectContaining({ terms: 'v1', accepted: true, walked: true, route }),
        );
    });
});

describe('proposing changes to a published route', () => {
    const publication = {
        id: 'park',
        version_id: '93',
        revision: 3,
        route: {
            ...route,
            source: 'walk',
            author: 'original',
            activity: 'walking',
            grade: 'medium',
            finish: 'one_way',
            months: [5],
            suitable: ['children'],
            access: 'Public bridge',
            licence: 'CC0',
            walked_on: '2025-07-01',
            // A published time under half a minute rounds to zero. It is never an editable duration here.
            duration_s: 20,
            changes: 'An older edit',
        },
    };
    it('preserves the full precision, missing heights, markers and upstream credit of a published copy', async () => {
        const point = { lat: 60.00123456789123, lon: 10.00987654321234 };
        const credit = { id: 'hill', revision: '31', title: 'Hill', author: 'Guide', licence: 'CC0' };
        const snapshot = {
            ...publication.route,
            source: 'copy',
            credit,
            places: [{ ...point, kind: 'parking', name: 'West', note: 'In summer' }],
            segments: [
                [
                    [10.0001234567891, 60.00543210987654, null],
                    [point.lon, point.lat, 213.1234567890123],
                    [10.0109876543218, 60.0097654321987, -0.12345678901234],
                ],
            ],
        };
        const loaded = vi.fn();
        api.mockResolvedValueOnce({ status: 200, body: { ...publication, route: snapshot } });
        mountPage(RouteLibrary, { request: 'amend=park.93', tilesUrl: '/tiles', onLoad: loaded });
        await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
        const [plan, bytes] = loaded.mock.calls[0]!;
        const track = await trackFromGpx(new Uint8Array(bytes));
        const edited = fromFile(track, 'park.gpx', plan);
        expect(edited.route.segments).toEqual(snapshot.segments);
        expect(edited.route.places).toEqual(snapshot.places);
        expect(edited.route.credit).toMatchObject({ id: 'park', revision: '93', original: credit });
        expect(edited.amendment?.route.credit).toEqual(credit);
        expect(edited.plan).toBeUndefined();
    });
    it('lists changes to the final cut and selected markers without copying their notes or positions', async () => {
        const pin = { lat: 60, lon: 10, name: null, note: null, kind: 'toilet' };
        const parking = { lat: 60, lon: 10.01, name: 'Gate', note: 'Open in summer', kind: 'parking' };
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: {
                amendment: { ...publication, route: { ...publication.route, places: [pin] } },
                route: {
                    ...publication.route,
                    places: [{ ...pin, name: '', note: '' }, parking, { ...parking, name: '', lon: 10.02 }],
                },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        const summary = () => Array.from(by(host, 'amendment-summary').children, (li) => li.textContent);
        await click(by(host, 'publish-step-1'));
        expect(summary()).toEqual(['• La til parkering (Gate).', '• La til parkering.']);
        await click(by(host, 'amendment-place'));
        expect(showPlace).toHaveBeenLastCalledWith(parking);
        await change(by(host, 'amendment-changes'), '  ');
        expect(by(host, 'route-next').disabled).toBe(false);
        await click(by(host, 'publish-step-3'));
        expect(summary()).toEqual(['• La til parkering (Gate).', '• La til parkering.']);
        expect(by(host, 'route-walked')).toBeNull();
        await click(by(host, 'publish-step-2'));
        const boxes = host.querySelectorAll<HTMLInputElement>('.plan-places input');
        expect(boxes).toHaveLength(2);
        expect([...boxes].every((box) => box.checked)).toBe(true);
        await click(boxes[0]!);
        await click(boxes[1]!);
        await click(by(host, 'publish-step-3'));
        expect(summary()).toEqual(['• Ingen endringer.']);
        await click(by(host, 'publish-step-1'));
        await click(by(host, 'optional-trim'));
        await change(by(host, 'publish-start'), '1');
        await click(by(host, 'publish-step-1'));
        await change(by(host, 'submission-title'), 'Shorter route');
        expect(summary()).toEqual(['• Endret rutetrasé.', '• Endret tittel.']);
        await click(by(host, 'publish-step-2'));
        await click(host.querySelector('.plan-places input')!);
        await click(by(host, 'publish-step-3'));
        const lines = ['• La til parkering (Gate).', '• Endret rutetrasé.', '• Endret tittel.'];
        expect(summary()).toEqual(lines);
        expect(by(host, 'amendment-summary').querySelectorAll('button')).toHaveLength(1);
        await click(by(host, 'route-accepted'));
        expect(by(host, 'route-next').disabled).toBe(true);
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-next'));
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({
                places: [{ ...pin, name: '', note: '' }, parking],
                segments: [route.segments[0]!.slice(1)],
            }),
            expect.objectContaining({ changes: lines.join('\n') }),
        );
    });
    it('restores deselected edits and lets the reviewer locate a removed pin without putting it back', async () => {
        const gate = { lat: 60, lon: 10, name: 'Gate', note: '', kind: 'parking' };
        const hut = { ...gate, kind: 'hut', name: 'Lake', lon: 10.01 };
        const moved = { ...gate, lat: 60.01 };
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: {
                amendment: { ...publication, route: { ...publication.route, places: [gate, hut] } },
                route: { ...publication.route, places: [moved] },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-1'));
        await click(by(host, 'amendment-place'));
        expect(showPlace).toHaveBeenLastCalledWith(moved);
        await click(by(host, 'publish-step-2'));
        await click(host.querySelector<HTMLInputElement>('.plan-places input')!);
        await click(by(host, 'publish-step-3'));
        expect(by(host, 'amendment-summary').querySelectorAll('button')).toHaveLength(1);
        await click(by(host, 'amendment-place'));
        expect(showPlace).toHaveBeenLastCalledWith(hut);
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        expect(send.mock.calls[0]![0].places).toEqual([gate]);
    });
    it('keeps a published place when its edit is too long and selects only valid additions', async () => {
        const gate = { lat: 60, lon: 10, name: 'Gate', note: '', kind: 'parking' };
        const stop = { ...gate, kind: 'bus', name: 'Village', lon: 10.01 };
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: {
                amendment: { ...publication, route: { ...publication.route, places: [gate] } },
                route: {
                    ...publication.route,
                    places: [{ ...gate, note: 'x'.repeat(501) }, { ...stop, lat: 60.002, name: 'x'.repeat(121) }, stop],
                },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-2'));
        const boxes = [...host.querySelectorAll<HTMLInputElement>('.plan-places input')];
        expect(boxes.map((box) => box.disabled)).toEqual([true, true, false]);
        expect(boxes.map((box) => box.checked)).toEqual([false, false, true]);
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        expect(send.mock.calls[0]![0].places).toEqual([gate, stop]);
    });
    it('reserves all existing places before selecting additions at the fifty-place limit', async () => {
        const gate = { lat: 60, lon: 10, name: 'Gate', note: '', kind: 'parking' };
        const old = Array.from({ length: 50 }, (_, i) => ({ ...gate, lon: 10 + i / 1000 }));
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: {
                amendment: { ...publication, route: { ...publication.route, places: old } },
                route: { ...publication.route, title: 'Revised', places: [{ ...gate, lon: 11 }, ...old] },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-2'));
        const boxes = host.querySelectorAll<HTMLInputElement>('.plan-places input');
        expect(boxes).toHaveLength(1);
        expect(boxes[0]!.disabled).toBe(true);
        expect(boxes[0]!.checked).toBe(false);
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        expect(send.mock.calls[0]![0].places).toEqual(old);
    });
    it('shows renamed and moved markers, preserving a long note and whole history lines under the limit', async () => {
        const gate = { lat: 60, lon: 10, kind: 'parking', name: 'Gate', note: null };
        const stop = { lat: 60, lon: 10.01, kind: 'bus', name: 'Village', note: null };
        const extras = Array.from({ length: 6 }, (_, i) => ({ ...gate, lon: 10.02 + i / 100, name: 'A'.repeat(120) }));
        const send = vi.fn();
        const host = mountPage(Submission, {
            source: {
                amendment: { ...publication, route: { ...publication.route, places: [gate, stop] } },
                route: {
                    ...publication.route,
                    places: [{ ...gate, name: 'Bridge' }, { ...stop, lat: 60.001 }, ...extras],
                },
            },
            core: engine,
            tilesUrl: '/tiles',
            busy: false,
            terms: 'v1',
            onSubmit: send,
        });
        await click(by(host, 'publish-step-1'));
        const note = 'x'.repeat(by(host, 'amendment-changes').maxLength);
        await change(by(host, 'amendment-changes'), note);
        await click(by(host, 'publish-step-3'));
        const lines = Array.from(
            by(host, 'amendment-summary').children,
            (li) => (li.querySelector('summary') ?? li).textContent,
        );
        const remaining = by(host, 'amendment-remaining');
        expect(remaining.children).toHaveLength(5);
        await click(remaining.closest('details')!.querySelector('summary')!);
        expect(remaining.closest('details')!.open).toBe(true);
        await click(remaining.querySelectorAll('button')[4]!);
        expect(showPlace).toHaveBeenLastCalledWith(extras[5]);
        expect(lines).toEqual([
            '• Endret parkering (Gate) → parkering (Bridge).',
            '• Flyttet busstopp (Village).',
            '• La til parkering (' + 'A'.repeat(120) + ').',
            '… og 5 til',
        ]);
        expect(by(host, 'route-walked')).toBeNull();
        await click(by(host, 'route-accepted'));
        await click(by(host, 'route-next'));
        const { changes } = send.mock.calls[0]![1];
        expect(changes).toBe(lines.join('\n') + '\n\n' + note);
        expect(changes.length).toBeLessThanOrEqual(1000);
    });
    it.each([null, 'original'])(
        'opens the full published line and submits a marker on that route (author %s)',
        async (author) => {
            const loaded = vi.fn();
            const amended = vi.fn();
            api.mockResolvedValueOnce({
                status: 200,
                body: { ...publication, route: { ...publication.route, author } },
            });
            mountPage(RouteLibrary, { request: 'amend=park.93', tilesUrl: '/tiles', onLoad: loaded });
            await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
            expect(api).toHaveBeenCalledWith('GET', 'contributed-routes/park/edit');
            const [plan, bytes] = loaded.mock.calls[0]!;
            expect(plan.amendment).toMatchObject({ id: 'park', revision: 3 });
            expect(plan.route.credit).toMatchObject({ id: 'park', author, licence: 'CC0' });
            expect(new TextDecoder().decode(bytes)).toContain('<name>Coast</name>');
            const file = await viewer();
            const track = file.state.value.track;
            const pin = { kind: 'toilet', lat: 60, lon: 10.01, name: 'Facilities', note: 'Open in summer' };
            file.state.value.track = { ...track, waypoints: [{ ...pin, sym: pin.kind, desc: pin.note, ele: null }] };
            api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v3', routes: [] } });
            const host = mountPage(RouteLibrary, {
                request: 'submit',
                plan,
                viewer: file,
                tilesUrl: '/tiles',
                onAmended: amended,
            });
            await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
            expect(by(host, 'publish-start')).toBeNull();
            expect(host.querySelector('.publish-steps [aria-current="step"]')?.textContent).toContain(
                nb['community.editor.details'],
            );
            expect(host.querySelectorAll('.publish-steps li')).toHaveLength(3);
            expect(by(host, 'amendment-changes').value).toBe('');
            expect(by(host, 'amendment-changes').required).toBe(false);
            expect(by(host, 'submission-date')).toBeNull();
            expect(host.querySelector('input[type=number]')).toBeNull();
            expect(by(host, 'route-next').disabled).toBe(false);
            expect(host.textContent).not.toContain(nb['community.editor.invalid_details']);
            const automatic = '• La til toalett (Facilities).';
            const changes = author ? automatic + '\n\nOpen daily' : automatic;
            expect(by(host, 'amendment-summary').textContent).toBe(automatic);
            if (author) await change(by(host, 'amendment-changes'), '  Open daily  ');
            await click(by(host, 'route-next'));
            expect(by(host, 'route-author')).toBeNull();
            expect(host.querySelector('select')).toBeNull();
            expect(host.textContent).toContain(
                nb['community.editor.amend_credit'].replace(
                    '{author}',
                    author ?? nb['community.editor.anonymous_label'],
                ),
            );
            expect(host.querySelector<HTMLInputElement>('.plan-places input')!.checked).toBe(true);
            await click(by(host, 'route-next'));
            expect(by(host, 'amendment-summary').textContent).toBe(automatic);
            if (author) expect(host.textContent).toContain('Open daily');
            expect(host.textContent).toContain(nb['community.editor.amend_places_terms'].replace('{licence}', 'CC0'));
            expect(by(host, 'route-next').disabled).toBe(true);
            expect(by(host, 'route-walked')).toBeNull();
            await click(by(host, 'route-accepted'));
            api.mockResolvedValueOnce({ status: 409 });
            await click(by(host, 'route-next'));
            await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.amend_conflict']));
            expect(amended).not.toHaveBeenCalled();
            api.mockResolvedValueOnce({ status: 200, body: { id: 'park' } });
            await click(by(host, 'route-next'));
            await vi.waitFor(() => expect(amended).toHaveBeenCalledOnce());
            const data = api.mock.lastCall![2] as Record<string, unknown>;
            expect(data).toMatchObject({ accepted: true, walked: false });
            expect(api).toHaveBeenLastCalledWith(
                'POST',
                'contributed-routes/park/revisions',
                expect.objectContaining({
                    revision: 3,
                    changes,
                    show_author: true,
                    licence: 'CC0',
                    grade: 'medium',
                    months: [5],
                    suitable: ['children'],
                    route: { ...route, source: 'walk', places: [pin] },
                }),
            );
            for (const key of ['plan_id', 'trip_id', 'from_index', 'to_index', 'walked_on', 'duration_s', 'month'])
                expect(data).not.toHaveProperty(key);
            expect(host.querySelector('a')?.getAttribute('href')).toBe('/kart/?r=park');
        },
    );
    it.each([
        [409, 'community.editor.amend_pending'],
        [403, 'community.editor.closed'],
        [200, 'community.editor.stale'],
    ] as const)('never opens a stale, busy or disabled route as a private copy (%s)', async (status, key) => {
        const loaded = vi.fn();
        api.mockResolvedValueOnce({ status, body: publication });
        const host = mountPage(RouteLibrary, { request: 'amend=park.92', tilesUrl: '/tiles', onLoad: loaded });
        await vi.waitFor(() => expect(host.textContent).toContain(nb[key]));
        expect(loaded).not.toHaveBeenCalled();
        expect(api).toHaveBeenCalledOnce();
    });
});

describe('the submission inbox', () => {
    const entry = {
        id: 'park',
        title: 'Park',
        revision: 4,
        status: 'rejected',
        published: true,
        reason: 'The footbridge is closed.',
        updated_at: '2026-11-01T12:00:00Z',
    };
    const inbox = { open: true, terms: 'terms-v2', routes: [entry] };
    const action = (host: HTMLElement, text: string) =>
        Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === text)!;
    it.each([{ month: '2024-10' }, { walked_on: '2024-10-09' }, { walked_on: null }])(
        'keeps the public date precision and link when revising a rejected submission (%o)',
        async (dateFields) => {
            api.mockResolvedValueOnce({ status: 200, body: inbox });
            const host = mountPage(RouteLibrary, { request: 'submissions', tilesUrl: '/tiles' });
            await vi.waitFor(() => expect(host.textContent).toContain(entry.reason));
            expect(host.textContent).toContain(nb['community.editor.live']);
            expect(host.querySelector('a')?.getAttribute('href')).toBe('/kart/?r=park');
            api.mockResolvedValueOnce({
                status: 200,
                body: {
                    ...entry,
                    route: {
                        ...route,
                        author: null,
                        ...dateFields,
                        months: [10],
                        suitable: ['children'],
                        activity: 'walking',
                        grade: 'medium',
                        finish: 'one_way',
                        places: [],
                    },
                },
            });
            await click(action(host, nb['community.editor.edit']));
            await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
            await click(by(host, 'optional-trim'));
            await change(by(host, 'publish-end'), '1');
            await click(by(host, 'route-next'));
            const day = dateFields.walked_on ?? dateFields.month ?? '';
            expect(by(host, 'submission-date').value).toBe(day);
            await click(by(host, 'route-next'));
            expect(by(host, 'route-author').checked).toBe(false);
            await click(by(host, 'route-next'));
            expect(host.querySelector('.publish-summary time')?.getAttribute('datetime') ?? '').toBe(day);
            await click(by(host, 'route-walked'));
            await click(by(host, 'route-accepted'));
            api.mockResolvedValueOnce({ status: 200, body: { id: 'park', revision: 5 } });
            await click(by(host, 'route-next'));
            await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.sent_note']));
            expect(api).toHaveBeenLastCalledWith(
                'PUT',
                'contributed-routes/park',
                expect.objectContaining({
                    revision: 4,
                    terms: 'terms-v2',
                    show_author: false,
                    grade: 'medium',
                    ...dateFields,
                    months: [10],
                    from_index: 0,
                    to_index: 1,
                    route: { ...route, segments: [route.segments[0]!.slice(0, 2)] },
                }),
            );
        },
    );
    it('confirms a withdrawal before taking a route down, even while new submissions are closed', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { ...inbox, open: false } });
        const host = mountPage(RouteLibrary, { request: 'submit', tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.closed']));
        expect(action(host, nb['community.editor.edit'])).toBeUndefined();
        await click(by(host, 'suggestion-actions'));
        await click(action(host, nb['community.editor.withdraw']));
        expect(host.textContent).toContain(nb['community.editor.withdraw_note']);
        expect(api).toHaveBeenCalledOnce();
        api.mockResolvedValueOnce({ status: 200, body: { id: 'park', revision: 4 } }).mockResolvedValueOnce({
            status: 200,
            body: { ...inbox, routes: [{ ...entry, status: 'withdrawn', published: false }] },
        });
        await click(action(host, nb['community.editor.withdraw']));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.status.withdrawn']));
        expect(api).toHaveBeenNthCalledWith(2, 'POST', 'contributed-routes/park/withdraw', { revision: 4 });
        expect(host.querySelector('a')).toBeNull();
    });
});

/**
 * The server of `route_plans.rs`: it knows the save it has already taken, and refuses one that started from an older version.
 * `lose` says what becomes of the next request on a weak network.
 */
function weakServer() {
    const stored: Plan = structuredClone(project);
    const server = { stored, lose: '' as '' | 'request' | 'answer' };
    api.mockImplementation(async (method, path, body) => {
        if (path === 'contributed-routes?for_submission=1')
            return { status: 200, body: { open: true, terms: 'v1', routes: [] } };
        if (method === 'GET' && path === `route-photos/for/plan/${stored.id}`)
            return { status: 200, body: { photos: [] } };
        if (path === 'contributed-routes' && method === 'POST') {
            return (body as { plan_revision: number }).plan_revision === stored.revision
                ? { status: 200, body: { id: 'published', revision: 1 } }
                : { status: 412 };
        }
        expect(path).toBe(`route-plans/${stored.id}`);
        const { lose } = server;
        server.lose = '';
        if (lose === 'request') return { status: 0 };
        const { revision, route: sent } = (body ?? {}) as { revision: number; route: RouteData };
        const repeated = revision === stored.revision - 1 && JSON.stringify(sent) === JSON.stringify(stored.route);
        let status = 200;
        if (method === 'PUT' && revision === stored.revision) {
            stored.route = structuredClone(sent);
            stored.revision++;
        } else if (method === 'PUT' && !repeated) status = 412;
        if (lose === 'answer') return { status: 0 };
        return status === 200 ? { status, body: structuredClone(stored) as never } : { status };
    });
    return server;
}

describe('saving on a weak network', () => {
    /** The page around the dialog. The person closes it, goes on drawing and opens it again. */
    async function editor() {
        const request = ref<string | undefined>();
        const shown = await viewer();
        const saved = vi.fn();
        const host = mountPage({
            setup: () => () =>
                h(RouteLibrary as Component, {
                    request: request.value,
                    viewer: shown,
                    plan: project,
                    tilesUrl: '/tiles',
                    onSaved: saved,
                }),
        });
        const says = (text: keyof typeof nb) => vi.waitFor(() => expect(host.textContent).toContain(nb[text]));
        return {
            host,
            saved,
            says,
            draw: async (last: number) => {
                const line = [...route.segments[0]!, [last, 60, 50] as [number, number, number]];
                shown.state.value = { ...shown.state.value, track: await trackOf([line]) };
            },
            publish: async () => {
                request.value = undefined;
                await nextTick();
                request.value = 'submit';
                await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
                await click(by(host, 'publish-step-3'));
                await click(by(host, 'route-walked'));
                await click(by(host, 'route-accepted'));
                await click(by(host, 'route-next'));
            },
            save: async () => {
                request.value = undefined;
                await nextTick();
                request.value = 'save';
                await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
                await click(by(host, 'save-plan'));
            },
        };
    }
    const requests = () => api.mock.calls.map(([method, , body]) => [method, (body as Plan | undefined)?.revision]);

    it.each([false, true])(
        'publishes after a lost save only if that save is still current (other edit %s)',
        async (other) => {
            const server = weakServer();
            const page = await editor();
            await page.draw(10.03);
            server.lose = 'answer';
            await page.save();
            await page.says('community.editor.failed');
            if (other) {
                server.stored.route.title = 'Another device';
                server.stored.revision++;
            }
            await page.draw(10.04);
            await page.publish();
            await page.says(other ? 'community.editor.stale' : 'community.editor.sent_note');
            const submissions = api.mock.calls.filter(([method]) => method === 'POST');
            expect(submissions).toHaveLength(1);
            expect(submissions[0]![2]).toMatchObject({ plan_id: project.id, plan_revision: other ? 2 : 3 });
            // What was drawn is what is published, to the last point.
            const sent = submissions[0]![2] as { route: RouteData };
            expect(sent.route.segments[0]!.at(-1)![0]).toBe(10.04);
        },
    );

    it('saves what was drawn after a save whose answer was lost, without blaming another device', async () => {
        const server = weakServer();
        const page = await editor();
        await page.draw(10.03);
        server.lose = 'answer';
        await page.save();
        await page.says('community.editor.failed');
        // The next try does not even get there.
        await page.draw(10.04);
        server.lose = 'request';
        await page.save();
        await page.says('community.editor.failed');
        await page.draw(10.05);
        await page.save();
        await page.says('community.editor.saved_note');
        expect(page.host.textContent).not.toContain(nb['community.editor.conflict_note']);
        expect(server.stored.revision).toBe(4);
        expect(server.stored.route.segments[0]!.at(-1)).toEqual([10.05, 60, 50]);
        expect(page.saved).toHaveBeenCalledExactlyOnceWith(server.stored);
        expect(requests()).toEqual([
            ['PUT', 2],
            ['PUT', 2],
            ['PUT', 2],
            ['GET', undefined],
            ['PUT', 3],
        ]);
    });
    it('presses Save again after a lost answer and has one new version', async () => {
        const server = weakServer();
        const page = await editor();
        await page.draw(10.03);
        server.lose = 'answer';
        await page.save();
        await page.says('community.editor.failed');
        await click(by(page.host, 'save-plan'));
        await page.says('community.editor.saved_note');
        expect(server.stored.revision).toBe(3);
        expect(api.mock.calls[1]).toEqual(api.mock.calls[0]);
        expect(page.saved).toHaveBeenCalledExactlyOnceWith(server.stored);
    });
    it('still stops for another device that saved in the meantime', async () => {
        const server = weakServer();
        const page = await editor();
        await page.draw(10.03);
        server.lose = 'answer';
        await page.save();
        await page.says('community.editor.failed');
        server.stored.revision++;
        server.stored.route = { ...route, title: 'From the phone' };
        await page.draw(10.04);
        await page.save();
        await page.says('community.editor.conflict_note');
        expect(server.stored.route.title).toBe('From the phone');
        expect(page.saved).not.toHaveBeenCalled();
    });
    it('asks to try again, and does not call it a conflict, when the look at the newer version is lost too', async () => {
        const server = weakServer();
        const page = await editor();
        await page.draw(10.03);
        server.lose = 'answer';
        await page.save();
        await page.says('community.editor.failed');
        await page.draw(10.04);
        const answer = api.getMockImplementation()!;
        api.mockImplementation(async (method, path, body) =>
            method === 'GET' ? { status: 0 } : answer(method, path, body),
        );
        await page.save();
        await page.says('community.editor.failed');
        expect(page.host.textContent).not.toContain(nb['community.editor.conflict_note']);
        expect(server.stored.revision).toBe(3);
    });
});

describe('the private route library', () => {
    /** My routes after another device deleted the open plan. `route_plans.rs` still takes the whole route as a new plan. */
    const deletedElsewhere = (saved = vi.fn()) =>
        api.mockImplementation(async (method, _path, body) => {
            const { route: sent } = body as { route: RouteData };
            if (method === 'PUT' || sent.source === 'copy') return { status: 404 };
            saved(body);
            return { status: 200, body: { id: 'rescued', revision: 1, route: sent } };
        });
    it('saves the work as a new route when the open one was deleted elsewhere, and goes on from it', async () => {
        const load = vi.fn();
        const saved = vi.fn();
        const host = mountPage(RouteLibrary, {
            request: 'save',
            viewer: await viewer(),
            plan: project,
            tilesUrl: '/tiles',
            onLoad: load,
        });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        deletedElsewhere(saved);
        await change(by(host, 'plan-title'), 'Estuary');
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.gone_note']));
        expect(host.textContent).toContain(nb['community.editor.gone']);
        expect(host.textContent).not.toContain(nb['community.editor.reload']);
        expect(by(host, 'plan-title').value).toBe('Estuary');
        expect(saved).not.toHaveBeenCalled();
        await click(by(host, 'save-plan'));
        // The editor holds the new plan from here. Kept on the deleted one, each later save would make another.
        const renamed = { ...route, title: 'Estuary' };
        await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
        expect(load.mock.calls[0]![0]).toEqual({ id: 'rescued', revision: 1, route: renamed });
        expect(saved).toHaveBeenCalledExactlyOnceWith({ plan_id: project.id, plan_revision: 2, route: renamed });
    });
    it('says at the field that a title is missing, and sends nothing', async () => {
        const host = mountPage(RouteLibrary, { request: 'save', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        const sent = api.mock.calls.length;
        await change(by(host, 'plan-title'), '  ');
        await click(by(host, 'save-plan'));
        const field = by(host, 'plan-title');
        await vi.waitFor(() => expect(document.activeElement).toBe(field));
        expect(field.getAttribute('aria-invalid')).toBe('true');
        const fault = document.getElementById(field.getAttribute('aria-describedby')!)!;
        expect(fault.textContent!.trim()).toBe(nb['community.editor.title_missing']);
        // The same refusal again is a new line, which is read again.
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(fault.isConnected).toBe(false));
        expect(document.getElementById(fault.id)!.textContent!.trim()).toBe(nb['community.editor.title_missing']);
        expect(api.mock.calls.length).toBe(sent);
        await change(field, 'Estuary');
        expect(field.hasAttribute('aria-invalid')).toBe(false);
    });
    it('still opens the other route after the work was saved as a new one', async () => {
        const close = vi.fn();
        const load = vi.fn();
        const host = mountPage(RouteLibrary, {
            request: 'leave',
            viewer: await viewer(),
            plan: project,
            tilesUrl: '/tiles',
            onClose: close,
            onLoad: load,
        });
        const save = () => host.querySelector<HTMLButtonElement>('.plan-actions .primary')!;
        await vi.waitFor(() => expect(save()).toBeTruthy());
        deletedElsewhere();
        await click(save());
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.gone_note']));
        expect(close).not.toHaveBeenCalled();
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(true));
        expect(load).not.toHaveBeenCalled();
    });
    const credit = { id: 'a', revision: '5', title: 'Original path', author: 'Guide', licence: 'CC-BY-4.0' };
    const copy: Plan = { ...project, route: { ...route, source: 'copy', credit } };
    it.each(['save', 'save-as', 'submit'] as const)(
        'points to the GPX file when a credited copy was deleted elsewhere (%s)',
        async (request) => {
            const terms = { open: true, terms: 'v1', routes: [] };
            if (request === 'submit')
                api.mockResolvedValueOnce({ status: 200, body: terms }).mockResolvedValueOnce({
                    status: 200,
                    body: { photos: [] },
                });
            const host = mountPage(RouteLibrary, { request, viewer: await viewer(), plan: copy, tilesUrl: '/tiles' });
            if (request === 'submit') {
                await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
                await click(by(host, 'publish-step-1'));
                await change(host.querySelector('textarea[required]')!, 'Moved the start');
                await click(by(host, 'publish-step-3'));
                await click(by(host, 'route-walked'));
                await click(by(host, 'route-accepted'));
            } else await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
            deletedElsewhere();
            await click(by(host, request === 'submit' ? 'route-next' : 'save-plan'));
            await vi.waitFor(() => expect(host.querySelector('[role=alert]')).toBeTruthy());
            // Only the plan knew whom to credit. Saved without it, the route would lose its author and licence.
            expect(host.querySelector('[role=alert]')!.textContent!.trim()).toBe(nb['community.editor.gone_credit']);
        },
    );
    it('speaks of a lost credit only for the copy that is open, not for another route that is gone', async () => {
        const host = mountPage(RouteLibrary, {
            request: 'save',
            viewer: await viewer(),
            plan: copy,
            tilesUrl: '/tiles',
        });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        api.mockResolvedValueOnce({ status: 200, body: { ...copy, revision: 3 } as never });
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.saved_note']));
        const ridge = { id: 'ridge', title: 'Ridge', revision: 1, distance_m: 900, updated_at: '2026-11-27T12:00:00Z' };
        api.mockResolvedValueOnce({ status: 200, body: { plans: [ridge] } });
        await click(host.querySelector<HTMLElement>('.plan-actions .outline')!);
        await vi.waitFor(() => expect(by(host, 'open-plan')).toBeTruthy());
        api.mockResolvedValueOnce({ status: 404 });
        await click(by(host, 'open-plan'));
        await vi.waitFor(() => expect(host.querySelector('[role=alert]')).toBeTruthy());
        expect(host.querySelector('[role=alert]')!.textContent!.trim()).toBe(nb['community.editor.missing']);
    });
    it('names the places that are too long to save, and sends nothing before they are shorter', async () => {
        const unnamed = { ...cairn, name: null, kind: 'water' };
        const shown = await opened({ places: [cairn, bench, unnamed] });
        const host = mountPage(RouteLibrary, { request: 'save', viewer: shown, tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.querySelector('[role=alert]')).toBeTruthy());
        expect(host.querySelector('[role=alert]')!.textContent!.trim()).toBe(
            `Cairn, ${nb['trip.story.water']}: ${nb['community.editor.long_place']}`,
        );
        expect(api).not.toHaveBeenCalled();
        // The places are read again from the editor when the dialog opens the next time.
        const short = mountPage(RouteLibrary, {
            request: 'save',
            viewer: await opened({ places: [bench] }),
            tilesUrl: '/tiles',
        });
        await vi.waitFor(() => expect(by(short, 'save-plan')).toBeTruthy());
        api.mockResolvedValueOnce({ status: 200, body: { ...project, revision: 1 } });
        await click(by(short, 'save-plan'));
        await vi.waitFor(() => expect(short.textContent).toContain(nb['community.editor.saved_note']));
        expect(api).toHaveBeenLastCalledWith('POST', 'route-plans', { route: { ...route, places: [bench] } });
    });
    it('loads summaries first, searches by title and never opens a result for a retired account', async () => {
        api.mockResolvedValueOnce({
            status: 200,
            body: {
                plans: [
                    {
                        id: project.id,
                        title: 'Långøy',
                        revision: 2,
                        distance_m: 4500,
                        updated_at: '2026-11-27T12:00:00Z',
                    },
                ],
            },
        });
        const load = vi.fn(),
            retire = vi.fn();
        const host = mountPage(RouteLibrary, {
            request: 'library',
            tilesUrl: '/tiles',
            onLoad: load,
            onRetire: retire,
        });
        await vi.waitFor(() => expect(by(host, 'open-plan')).toBeTruthy());
        const search = host.querySelector<HTMLInputElement>('input[type=search]')!;
        await change(search, 'missing');
        expect(by(host, 'open-plan')).toBeNull();
        await change(search, 'langoy');
        expect(by(host, 'open-plan')).toBeTruthy();
        expect(api).toHaveBeenCalledOnce();
        api.mockImplementationOnce(async () => {
            current.mockReturnValue(false);
            return { status: 200, body: { ...project } };
        });
        await click(by(host, 'open-plan'));
        window.dispatchEvent(new Event('storage'));
        expect(load).not.toHaveBeenCalled();
        expect(retire).toHaveBeenCalledOnce();
        await nextTick();
        expect(host.textContent).not.toContain('Långøy');
    });
    it('keeps the open title in sync when saving over an account plan', async () => {
        const edit = vi.fn().mockResolvedValue({ ok: true });
        const saved = vi.fn();
        const renamed = { ...project, revision: 3, route: { ...route, title: 'Estuary' } };
        const host = mountPage(RouteLibrary, {
            request: 'save',
            viewer: { ...(await viewer()), edit },
            plan: project,
            tilesUrl: '/tiles',
            onSaved: saved,
        });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        await change(by(host, 'plan-title'), 'Estuary');
        api.mockResolvedValueOnce({ status: 200, body: renamed });
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(renamed));
        expect(edit).toHaveBeenCalledWith({ op: 'details', title: 'Estuary', description: '' });
        expect(api).toHaveBeenCalledWith('PUT', `route-plans/${project.id}`, { revision: 2, route: renamed.route });
    });
    it('offers a separate copy on a stale write and never overwrites the newer plan', async () => {
        const load = vi.fn();
        const host = mountPage(RouteLibrary, {
            onLoad: load,
            request: 'save',
            viewer: await viewer(),
            plan: project,
            tilesUrl: '/tiles',
        });
        await vi.waitFor(() => expect(by(host, 'save-plan')).toBeTruthy());
        api.mockResolvedValueOnce({ status: 412 });
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['community.editor.conflict_note']));
        expect(api).toHaveBeenNthCalledWith(1, 'PUT', `route-plans/${project.id}`, { revision: 2, route });
        const copy = { ...project, id: 'duplicate', revision: 1 };
        api.mockResolvedValueOnce({ status: 200, body: copy });
        await click(by(host, 'save-plan'));
        await vi.waitFor(() => expect(load).toHaveBeenCalledWith(copy, planBytes(route), expect.any(Function)));
        expect(api).toHaveBeenNthCalledWith(2, 'POST', 'route-plans', { plan_id: project.id, plan_revision: 2, route });
    });
});

describe('the focus from one view of the library to the next', () => {
    const forest = { title: 'Forest', id: 'a', revision: 1, distance_m: 1000, updated_at: '2026-01-01' };
    const coast = { ...forest, title: 'Coast', id: 'b' };
    const focused = () => document.activeElement as HTMLElement;
    /** Press it as the keyboard does: the button has the focus, and is gone with the view it stood in. */
    const press = (host: HTMLElement, words: string, row?: string) => {
        const from = row ? host.querySelector(`[data-row="${row}"]`)! : host;
        const button = [...from.querySelectorAll('button')].find(({ textContent }) => textContent?.trim() === words)!;
        button.focus();
        button.click();
    };

    it('follows a private route into each question and back to its row', async () => {
        api.mockResolvedValue({ status: 200, body: { plans: [forest, coast] } });
        const host = mountPage(RouteLibrary, { request: 'library', tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(2));
        press(host, nb['community.editor.rename'], 'b');
        await vi.waitFor(() => expect(focused().matches('input[required]')).toBe(true));
        press(host, nb['community.editor.back']);
        const row = (id: string) => host.querySelector(`[data-row="${id}"] .plan-entry`);
        await vi.waitFor(() => expect(focused()).toBe(row('b')));
        press(host, nb['community.editor.delete'], 'b');
        await vi.waitFor(() => expect(focused().textContent).toBe('Coast'));
        // The button that deletes says what, and what follows.
        const button = host.querySelector('form .primary')!;
        const described = button.getAttribute('aria-describedby')!.split(' ');
        expect(described.map((id) => document.getElementById(id)!.textContent!.trim())).toEqual([
            'Coast',
            nb['community.editor.delete_private'],
        ]);
        api.mockResolvedValue({ status: 200, body: { plans: [forest] } });
        press(host, nb['community.editor.delete']);
        // The row is gone, so the list itself has the focus.
        await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(1));
        await vi.waitFor(() => expect(focused().textContent!.trim()).toBe(nb['community.editor.plans']));
        expect(focused().getAttribute('aria-pressed')).toBe('true');
    });

    it('stays on the chosen list, and on an arrow that reaches the end of it', async () => {
        const suggestion = { ...forest, preview: [], status: 'accepted', published: true, reason: null };
        const routes = ['a', 'b', 'c', 'd'].map((id) => ({ ...suggestion, id, title: 'Route ' + id }));
        api.mockResolvedValue({ status: 200, body: { open: true, terms: 'v1', routes, plans: [forest] } });
        const host = mountPage(RouteLibrary, { request: 'library', tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(1));
        press(host, nb['community.editor.submissions']);
        await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(3));
        await vi.waitFor(() => expect(focused().getAttribute('aria-pressed')).toBe('true'));
        const older = by(host, 'suggestion-older');
        older.focus();
        await click(older);
        expect(host.querySelectorAll('article')).toHaveLength(1);
        expect([focused(), older.getAttribute('aria-disabled')]).toEqual([older, 'true']);
        await click(older);
        expect(host.querySelectorAll('article')).toHaveLength(1);
        api.mockResolvedValue({ status: 200, body: { plans: [forest] } });
        press(host, nb['community.editor.plans']);
        await vi.waitFor(() => expect(focused().textContent!.trim()).toBe(nb['community.editor.plans']));
    });

    it('reads the thanks when a route has been sent', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'publish-step-3'));
        await click(by(host, 'route-walked'));
        await click(by(host, 'route-accepted'));
        api.mockResolvedValueOnce({ status: 200, body: { id: 'submitted', revision: 1 } });
        by(host, 'route-next').focus();
        by(host, 'route-next').click();
        await vi.waitFor(() => expect(focused().textContent!.trim()).toBe(nb['community.editor.sent_note']));
    });

    it('stays by the date when it is taken away, and on a month arrow that has come to the end', async () => {
        api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes: [] } });
        const host = mountPage(RouteLibrary, { request: 'submit', viewer: await viewer(), tilesUrl: '/tiles' });
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy());
        await click(by(host, 'submission-date'));
        const arrow = (key: 'prev' | 'next') =>
            host.querySelector<HTMLButtonElement>(`[aria-label="${nb[`community.editor.${key}_month`]}"]`)!;
        const shown = () => host.querySelector('[role=grid]')!.getAttribute('aria-label');
        const month = shown();
        await click(arrow('prev'));
        arrow('next').focus();
        await click(arrow('next'));
        expect([shown(), focused(), arrow('next').getAttribute('aria-disabled')]).toEqual([
            month,
            arrow('next'),
            'true',
        ]);
        await click(arrow('next'));
        expect(shown()).toBe(month);
        await click(by(host, 'walk-today'));
        const clear = by(host, 'submission-date-clear');
        clear.focus();
        await click(clear);
        await vi.waitFor(() => expect(focused()).toBe(by(host, 'submission-date')));
    });
});
