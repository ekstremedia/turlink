// The warnings along a route in the trip panel (R52): what stands over "Follow", how loud it is, and what is said where there are none
// or where that is not known. `said` is made by `WarningsOnMap.vue`, whose own tests hold what it finds.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import RouteWarnings from '../../resources/js/components/routes/RouteWarnings.vue';
import type { Along } from '../../resources/js/warnings/applies';
import nb from '../../lang/nb.json';
import { mountVapor, nextTick, unmountPages } from './mount';

afterEach(() => {
    unmountPages();
    document.body.replaceChildren();
});

type Row = Along['rows'][number];
const id = (host: HTMLElement, testid: string) => host.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const text = (host: HTMLElement, testid: string) => id(host, testid)?.textContent?.replace(/\s+/g, ' ').trim();
const press = async (element: HTMLElement | null) => {
    element!.click();
    await nextTick();
};
const row = (more: Partial<Row>): Row => ({
    key: 'a',
    level: 3,
    title: 'Snøskredfare 3: Betydelig',
    place: 'Jotunheimen',
    days: 'I dag: 3',
    loud: true,
    open: () => {},
    ...more,
});
const FOOT = { safe: nb['warnings.safe'], credits: [{ text: 'Varsom.no', href: 'https://www.varsom.no/' }] };
const said = (more: Partial<Along>): Along => ({
    title: 'Varsler langs ruta',
    rows: [],
    notes: [],
    foot: FOOT,
    ...more,
});
const show = (along: Along, strip = false) => mountVapor(RouteWarnings, { said: along, strip });

describe('the warnings along a route', () => {
    it('name each place to look by what it is for, once', () => {
        const varsom = (kind: string, href: string) => ({ text: `${kind} mangler`, href, kind });
        const flood = 'https://www.varsom.no/flom';
        const host = show(
            said({
                notes: [
                    varsom('Snøskred', 'https://www.varsom.no/snoskred'),
                    varsom('Flom', flood),
                    varsom('Jordskred', flood),
                    { text: 'Været mangler', href: 'https://www.met.no/', site: 'met.no' },
                ],
            }),
        );
        const links = [...id(host, 'route-warnings')!.querySelectorAll('a')].map((link) => link.textContent!.trim());
        expect(links).toEqual(['Snøskred: Varsom.no', 'Flom, Jordskred: Varsom.no', 'met.no']);
    });

    it('are a strip with the first of them, its days and how many more there are', () => {
        const host = show(said({ rows: [row({}), row({ key: 'b' }), row({ key: 'c' })] }), true);
        expect(text(host, 'route-warned-toggle')).toContain('Snøskredfare 3: Betydelig');
        expect(text(host, 'route-warned-toggle')).toContain(
            'I dag: 3 · ' + nb['routes.preview.warned_more'].replace('{count}', '2'),
        );
        expect(host.querySelectorAll('[data-testid="route-warning"]')).toHaveLength(3);
        expect(id(host, 'route-warned')!.textContent).toContain(nb['warnings.safe']);
        expect(id(host, 'route-warned')!.classList).not.toContain('is-quiet');
    });

    it('put what gives a sign on the map before a level that does not, and are quiet where none does', () => {
        const low = row({ key: 'low', level: 2, title: 'Snøskredfare 2: Moderat', loud: false });
        const flood = row({ key: 'flood', level: 1, title: 'Flomfare 1', loud: true });
        const both = show(said({ rows: [low, flood] }), true);
        expect(text(both, 'route-warned-toggle')).toContain('Flomfare 1');
        expect(id(both, 'route-warned')!.classList).not.toContain('is-quiet');
        const quiet = show(said({ rows: [low] }), true);
        expect(text(quiet, 'route-warned-toggle')).toContain('Snøskredfare 2: Moderat');
        expect(id(quiet, 'route-warned')!.classList).toContain('is-quiet');
    });

    it('open the whole warning from its row', async () => {
        const open = vi.fn();
        const host = show(said({ rows: [row({ open })] }), true);
        await press(id(host, 'route-warned-toggle'));
        await press(id(host, 'route-warning'));
        expect(open).toHaveBeenCalledOnce();
    });

    it('never say that there are none without that it does not mean safe', () => {
        const host = show(said({ none: 'Ingen varsler i dag, i morgen eller tir. 29.' }));
        expect(text(host, 'route-warnings-toggle')).toContain(nb['routes.preview.no_warnings']);
        expect(text(host, 'route-warnings-toggle')).toContain(nb['routes.preview.not_safe']);
    });

    it('say what is not known in the closed row, and never that there are none', () => {
        const note = { text: 'Snøskred: Vi vet ikke.', href: 'https://www.varsom.no/' };
        const host = show(said({ notes: [note, { ...note, text: 'Flom: Vi vet ikke.' }] }));
        expect(text(host, 'route-warnings-toggle')).toContain('Snøskred: Vi vet ikke. Flom: Vi vet ikke.');
        expect(host.textContent).not.toContain(nb['routes.preview.no_warnings']);
        // Where one can look instead stands once for both.
        expect(host.querySelectorAll('a[href="https://www.varsom.no/"]')).toHaveLength(1);
    });

    it('are no button while they are on their way, for there is nothing to open', () => {
        const host = show(said({ notes: [{ text: 'Henter varsler …' }], foot: null }));
        expect(id(host, 'route-warnings')!.textContent).toContain('Henter varsler …');
        expect(host.querySelector('button')).toBeNull();
    });
});
