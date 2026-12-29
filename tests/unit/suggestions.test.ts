// Suggested fixes for GPS spikes as the page's editor handles them, over the REAL core: the suggestions that come with
// a file and with every edit, what accepting, turning down and accepting all do (and say), and the words for a run
// of points in four languages. The detection itself is tested in `crates/turlink-core/tests/spikes.rs`.
import { describe, expect, it } from 'vite-plus/test';
import { pointsOf } from '../../resources/js/gpx/suggestions';
import { createI18n } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { fixtureText, manifest, openForEditing } from './support';

/** The state of the open trip, which must be a ready one. */
function ready(viewer: Awaited<ReturnType<typeof openForEditing>>['viewer']) {
    const state = viewer.state.value;
    if (state.status !== 'ready') throw new Error('no trip is open');
    return state;
}

const spikes = manifest['spikes-timed']!.facts as {
    spikes: Array<{ index: number; count: number; offsetM: number }>;
    distanceM: number;
    distanceWithoutSpikesM: number;
};

describe('what a file comes with', () => {
    it('offers each planted spike, with the effect the core measured for exactly its removal', async () => {
        const { viewer } = await openForEditing(fixtureText('spikes-timed'));

        const found = ready(viewer).suggestions;
        expect(found.map((s) => [s.first, s.count])).toEqual(spikes.spikes.map((s) => [s.index, s.count]));
        for (const suggestion of found) {
            expect(suggestion.basis).toBe('speed');
            // Each spike adds a leg out and a leg back: removing it can only shorten the trip.
            expect(suggestion.distanceChangeM).toBeLessThan(-100);
        }
    });

    it('offers nothing for a clean trip', async () => {
        const { viewer } = await openForEditing(fixtureText('loop'));

        expect(ready(viewer).suggestions).toEqual([]);
    });

    it('finds the spikes of a file with no times by their shape alone', async () => {
        const { viewer } = await openForEditing(fixtureText('spikes-no-times'));

        const found = ready(viewer).suggestions;
        expect(found.map((s) => s.basis)).toEqual(['distance', 'distance']);
        expect(found).toHaveLength(2);
    });
});

describe('accepting', () => {
    it('removes the points in one step, says which, and the distance is what the suggestion promised', async () => {
        const { viewer, editing, track } = await openForEditing(fixtureText('spikes-timed'));
        const before = track().totals!.distanceM;
        const [first, ...others] = ready(viewer).suggestions;

        expect(await editing.acceptSuggestion(first!)).toBe(true);

        expect(track().edit.undo).toBe(1);
        expect(track().pointCount).toBe(400 - first!.count);
        expect(track().totals!.distanceM).toBeCloseTo(before + first!.distanceChangeM, 6);
        expect(editing.announcement.value).toBe('Fjernet: punkt 101.');
        // The others are still offered: they did not move, and they are the same runs.
        expect(ready(viewer).suggestions.map((s) => s.count)).toEqual(others.map((s) => s.count));
    });

    it('offers the run again when the removal is undone', async () => {
        const { viewer, editing } = await openForEditing(fixtureText('spikes-timed'));
        const all = ready(viewer).suggestions;

        await editing.acceptSuggestion(all[0]!);
        await editing.undo();

        expect(ready(viewer).suggestions.map((s) => [s.first, s.count])).toEqual(all.map((s) => [s.first, s.count]));
    });

    it('removes every suggestion in ONE step, to the distance the fixture says the walk really has', async () => {
        const { viewer, editing, track } = await openForEditing(fixtureText('spikes-timed'));

        expect(await editing.acceptAllSuggestions()).toBe(true);

        expect(track().edit.undo).toBe(1);
        expect(ready(viewer).suggestions).toEqual([]);
        expect(Math.abs(track().totals!.distanceM - spikes.distanceWithoutSpikesM)).toBeLessThan(6);
        expect(editing.announcement.value).toBe('Fjernet alle forslag. Punkter fjernet: 7.');

        await editing.undo();
        expect(track().pointCount).toBe(400);
        expect(ready(viewer).suggestions).toHaveLength(3);
    });

    it('refuses a suggestion that is no longer there and leaves the trip alone', async () => {
        const { viewer, editing, track } = await openForEditing(fixtureText('spikes-timed'));
        const stale = { ...ready(viewer).suggestions[0]!, first: 55 };

        expect(await editing.acceptSuggestion(stale)).toBe(false);

        expect(track().pointCount).toBe(400);
        expect(editing.announcement.value).toBe(nb['gpx.edit.refused.no_such_suggestion']);
    });
});

describe('turning one down', () => {
    it('hides it with no step of undo, keeps the same track, and says so', async () => {
        const { viewer, editing, track } = await openForEditing(fixtureText('spikes-timed'));
        const before = track();
        const [first, ...others] = ready(viewer).suggestions;

        expect(await editing.rejectSuggestion(first!)).toBe(true);

        expect(ready(viewer).suggestions.map((s) => s.first)).toEqual(others.map((s) => s.first));
        expect(track()).toBe(before);
        expect(track().edit.undo).toBe(0);
        expect(editing.announcement.value).toBe('Beholder punkt 101. Forslaget er skjult.');
    });

    it('stays hidden through an undo of other edits, and is offered again when the file is opened again', async () => {
        const { viewer, editing } = await openForEditing(fixtureText('spikes-timed'));
        const [first, second] = ready(viewer).suggestions;
        await editing.rejectSuggestion(first!);
        await editing.acceptSuggestion(second!);
        await editing.undo();

        expect(ready(viewer).suggestions.some((s) => s.first === first!.first)).toBe(false);

        await viewer.openFile(new File([fixtureText('spikes-timed')], 'again.gpx'));
        expect(ready(viewer).suggestions).toHaveLength(3);
    });
});

describe('the one in focus', () => {
    it('is set by the list, cleared by any edit and by a new file', async () => {
        const { viewer, editing } = await openForEditing(fixtureText('spikes-timed'));
        const [first, second] = ready(viewer).suggestions;

        editing.focusSuggestion(first!.first);
        expect(editing.focusedSuggestion.value).toBe(first!.first);
        editing.focusSuggestion(null);
        expect(editing.focusedSuggestion.value).toBeNull();

        editing.focusSuggestion(second!.first);
        await editing.acceptSuggestion(first!);
        expect(editing.focusedSuggestion.value).toBeNull();

        editing.focusSuggestion(second!.first);
        await viewer.openFile(new File([fixtureText('loop')], 'loop.gpx'));
        expect(editing.focusedSuggestion.value).toBeNull();
    });
});

describe('the words for a run of points', () => {
    const suggestion = (first: number, count: number) => ({
        first,
        count,
        offsetM: 100,
        basis: 'speed' as const,
        distanceChangeM: -200,
        ascentChangeM: null,
        descentChangeM: null,
    });
    const words = (locale: string, messages: Record<string, string>, first: number, count: number) =>
        pointsOf(
            suggestion(first, count),
            createI18n(() => ({ locale, messages })),
        );

    it('count points from 1, name one point or a range, and group long numbers the language’s way', () => {
        expect(words('nb', nb, 0, 1)).toBe('punkt 1');
        expect(words('nb', nb, 1100, 1)).toBe('punkt 1\u00a0101');
        expect(words('nb', nb, 1100, 4)).toBe('punktene 1\u00a0101–1\u00a0104');
        expect(words('nn', nn, 9, 3)).toBe('punkta 10–12');
        expect(words('en', en, 1100, 1)).toBe('point 1,101');
        expect(words('en', en, 9, 2)).toBe('points 10–11');
        expect(words('es', es, 0, 1)).toBe('punto 1');
        expect(words('es', es, 9, 2)).toBe('puntos 10–11');
    });
});
