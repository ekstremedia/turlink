// Only synthetic public snapshots enter this comparison. No editor, account or live map is involved.
import { describe, expect, it, vi } from 'vite-plus/test';
import { h } from 'vue';
import nb from '../../lang/nb.json';
import type { Proposal } from '../../resources/js/route-library/revision-diff';
import ReviewSnapshot from '../../resources/js/components/admin/ReviewSnapshot.vue';
import { changedLine, changedPlaces } from '../../resources/js/route-library/revision-diff';
import type { Place, Point } from '../../resources/js/route-library/route';
import { mountPage, nextTick } from './mount';

const focus = vi.hoisted(() => vi.fn());
const zoomMove = vi.hoisted(() => vi.fn());
const zoomPlace = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/components/admin/ReviewMap.vue', () => ({
    default: {
        name: 'ReviewMap',
        props: ['route', 'place', 'comparison', 'previous', 'tilesUrl', 'moves'],
        methods: { showChanges: focus, showMove: zoomMove, showPlace: zoomPlace },
        render(this: { route: Proposal; place: number | null; comparison: unknown }) {
            return h('div', {
                'data-overlay': !!this.comparison,
                'data-place': this.place === null ? '' : this.route.places[this.place]?.name,
            });
        },
    },
}));

const old: Point[] = [
    [10, 60, 17],
    [10.001, 60.002, 15],
    [10.002, 60.003, 19],
    [10.003, 60.004, null],
];
const bend: Point = [10.0011, 60.0022, 16];
const parking: Place = { kind: 'parking', lat: 60, lon: 10, name: 'West', note: 'By the gate' };
const toilet: Place = { kind: 'toilet', lat: 60.003, lon: 10.002, name: 'Hut', note: '' };
const base: Proposal = {
    source: 'drawing',
    title: 'Lake trail',
    description: 'A short walk',
    segments: [old],
    places: [parking],
    activity: 'walking',
    grade: 'easy',
    finish: 'one_way',
    months: [8],
    suitable: [],
    access: '',
    author: 'walker',
    duration_s: null,
    licence: 'CC0',
    changes: '',
    distance_m: 480,
    ascent_m: null,
    checks: [],
};

describe('comparing two approved or proposed lines', () => {
    it('keeps a neighbour on each side of a new bend and handles truncation at either end', () => {
        expect(changedLine(old, [...old])).toBeNull();
        expect(changedLine(old, [old[0]!, old[1]!, bend, ...old.slice(2)])).toEqual({
            before: [old[1], old[2]],
            after: [old[1], bend, old[2]],
        });
        expect(changedLine(old, old.slice(1))).toEqual({ before: old.slice(0, 2), after: old.slice(1, 3) });
        expect(changedLine(old, old.slice(0, -1))).toEqual({ before: old.slice(-2), after: old.slice(1, 3) });
    });

    it('distinguishes a moved named pin from edits and ignores ordering or exact duplicates', () => {
        const moved = { ...toilet, lon: 10.12 };
        const edited = { ...parking, note: 'New sign' };
        expect(changedPlaces([parking, toilet], [toilet, parking])).toEqual([]);
        expect(changedPlaces([parking, toilet], [moved, edited])).toEqual([
            { before: { index: 0, place: parking }, after: { index: 1, place: edited } },
            { before: { index: 1, place: toilet }, after: { index: 0, place: moved } },
        ]);
        expect(changedPlaces([parking, parking], [parking])).toEqual([{ before: { index: 1, place: parking } }]);
        expect(changedPlaces([toilet], [parking])).toEqual([
            { after: { index: 0, place: parking } },
            { before: { index: 0, place: toilet } },
        ]);
    });

    it('does not offer a comparison on a first submission or call an unchanged version a correction', () => {
        const fresh = mountPage(ReviewSnapshot, { previous: null, proposed: base, tilesUrl: '/tiles' });
        expect(fresh.querySelector('.admin-choices')).toBeNull();
        const unchanged = mountPage(ReviewSnapshot, { previous: base, proposed: { ...base }, tilesUrl: '/tiles' });
        expect(unchanged.querySelector('details')).toBeNull();
        expect(unchanged.textContent).toContain(nb['admin.reviews.identical']);
    });

    it('shows a version copied from the public routes, which comes without the private checks', () => {
        const { checks: _, ...copied } = base;
        const proposed = { ...copied, places: [parking, toilet] };
        const host = mountPage(ReviewSnapshot, { previous: copied, proposed, tilesUrl: '/tiles' });
        expect(host.querySelector('[data-testid="review-new-place"]')).toBeTruthy();
        expect(host.querySelector('.review-totals')).toBeTruthy();
        expect(host.querySelector('.review-checks')).toBeNull();
        const checked = mountPage(ReviewSnapshot, {
            previous: null,
            proposed: { ...base, checks: ['no_height'] },
            tilesUrl: '/tiles',
        });
        expect(checked.querySelector('.review-checks')?.textContent).toContain(nb['admin.reviews.check.no_height']);
    });

    it('links each addition in the summary, keeps the note and groups the unchanged pin separately', () => {
        const shelter: Place = { ...toilet, kind: 'shelter', name: 'Gapahuk', note: 'River view' };
        const cabin: Place = { ...toilet, lon: 10.003, kind: 'hut', name: null };
        const proposed = {
            ...base,
            places: [shelter, parking, cabin],
            description: 'An easy walk',
            changes: '• La til gapahuk.\n• La til hytte.\n• Endret beskrivelse.\n\nOpen in summer.',
        };
        const host = mountPage(ReviewSnapshot, { previous: base, proposed, tilesUrl: '/tiles' });
        expect(Array.from(host.querySelectorAll('.review-places h3'), (heading) => heading.textContent)).toEqual([
            nb['admin.reviews.new_places'],
            nb['admin.reviews.existing_places'],
        ]);
        const added = host.querySelectorAll<HTMLButtonElement>('[data-testid="review-new-place"]');
        expect(added).toHaveLength(2);
        expect(added[0]?.textContent).toContain('La til gapahuk.');
        expect(added[0]?.textContent).toContain('River view');
        expect(added[1]?.textContent).toContain('La til hytte.');
        expect(host.textContent?.match(/La til gapahuk\./g)).toHaveLength(1);
        expect(host.textContent).toContain('• Endret beskrivelse.');
        expect(host.textContent).toContain('Open in summer.');
        const existing = host.querySelectorAll<HTMLButtonElement>('[data-testid="review-place"]');
        expect(existing).toHaveLength(1);
        expect(existing[0]?.textContent).toContain('West');
        expect(host.querySelector('details')?.open).toBe(false);
        added[0]!.click();
        expect(zoomPlace).toHaveBeenLastCalledWith(0);
        added[1]!.click();
        expect(zoomPlace).toHaveBeenLastCalledWith(2);
        existing[0]!.click();
        expect(zoomPlace).toHaveBeenLastCalledWith(1);
    });

    it('uses the submitted pin indices across versions and leaves unfamiliar editor text alone', async () => {
        const previous = { ...base, places: [parking, toilet] };
        const proposed = {
            ...base,
            places: [
                { ...toilet, note: 'Closed in winter' },
                { ...parking, name: 'East', lon: 10.018 },
            ],
            changes: '• La til gapahuk.\n\nI checked the opening hours.',
        };
        const host = mountPage(ReviewSnapshot, { previous, proposed, tilesUrl: '/tiles' });
        expect(Array.from(host.querySelectorAll('.review-places h3'), (heading) => heading.textContent)).toEqual([
            nb['admin.reviews.new_places'],
            nb['admin.reviews.changed_places'],
            nb['admin.reviews.removed_places'],
        ]);
        expect(host.textContent).toContain(proposed.changes);
        expect(host.querySelector('[data-testid="review-place"]')).toBeNull();
        host.querySelector<HTMLButtonElement>('[data-testid="review-edited-place"]')!.click();
        expect(zoomPlace).toHaveBeenLastCalledWith(0);
        host.querySelector<HTMLButtonElement>('[data-testid="review-removed-place"]')!.click();
        await nextTick();
        expect(host.querySelector('[data-place="West"]')).toBeTruthy();
        host.querySelector<HTMLButtonElement>('[data-testid="review-new-place"]')!.click();
        await nextTick();
        expect(host.querySelector('[data-place="East"]')).toBeTruthy();
    });

    it('puts a small move in reach before expanding the comparison, without switching versions', async () => {
        const pin = { ...parking, lon: parking.lon + 0.00004 };
        const host = mountPage(ReviewSnapshot, {
            previous: base,
            proposed: { ...base, places: [pin] },
            tilesUrl: '/tiles',
        });
        const action = host.querySelector<HTMLButtonElement>('[data-testid="review-move"]');
        expect(action?.textContent).toContain(parking.name);
        expect(host.querySelector('[data-place="West"]')).toBeTruthy();
        expect(host.querySelector('details')?.open).toBe(false);
        action!.click();
        expect(zoomMove).toHaveBeenCalledWith(0);
        expect(host.querySelector('.admin-choices button')?.getAttribute('aria-pressed')).toBe('true');
        const note = mountPage(ReviewSnapshot, {
            previous: base,
            proposed: { ...base, places: [{ ...parking, note: 'Updated' }] },
            tilesUrl: '/tiles',
        });
        expect(note.querySelector('[data-testid="review-move"]')).toBeNull();
    });

    it('does not guess between identical markers when comparing moves', () => {
        const unnamed = { ...parking, name: null };
        const next = { ...unnamed, lon: 10.00002 };
        expect(changedPlaces([unnamed], [next])).toEqual([
            { before: { index: 0, place: unnamed }, after: { index: 0, place: next } },
        ]);
        expect(changedPlaces([unnamed, { ...unnamed, lon: 10.0005 }], [next])).toHaveLength(3);
    });

    it('shows matching versions, changed fields, places and the line overlay only while open', async () => {
        const proposed = {
            ...base,
            editor: 'helper',
            changes: 'Moved a bend and updated places.',
            segments: [[...old.slice(0, 2), bend, ...old.slice(2)]],
            places: [toilet],
            description: '<b>New description</b>',
        };
        const host = mountPage(ReviewSnapshot, { previous: base, proposed, baseRevision: 2, tilesUrl: '/tiles' });
        expect(host.textContent).toContain('@walker');
        expect(host.textContent).toContain('@helper');
        expect(host.textContent).toContain(proposed.changes);
        expect(host.querySelector('[data-overlay="false"]')).toBeTruthy();
        const details = host.querySelector('details')!;
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
        await nextTick();
        const diff = host.querySelector('.review-diff')!;
        expect(diff.textContent).toContain(base.description);
        expect(diff.textContent).toContain(proposed.description);
        expect(diff.querySelector('b')).toBeNull();
        expect(host.querySelector('[data-overlay="true"]')).toBeTruthy();
        expect(diff.querySelectorAll('.review-place')).toHaveLength(2);
        diff.querySelector<HTMLButtonElement>('[data-testid="review-focus-change"]')!.click();
        expect(focus).toHaveBeenCalledOnce();
        // Selecting a removed pin restores the correct version, even if another pin now has its index.
        diff.querySelectorAll<HTMLButtonElement>('.review-place')[1]!.click();
        await nextTick();
        expect(host.querySelector('[data-place="West"]')).toBeTruthy();
        diff.querySelectorAll<HTMLButtonElement>('.review-place')[0]!.click();
        await nextTick();
        expect(host.querySelector('[data-place="Hut"]')).toBeTruthy();
        details.open = false;
        details.dispatchEvent(new Event('toggle'));
        await nextTick();
        expect(host.querySelector('.review-diff')).toBeNull();
        expect(host.querySelector('[data-overlay="false"]')).toBeTruthy();
    });
});
