// The correction of a recorded walk, by keyboard and for a screen reader: the real draft and the real core, and a server that
// answers as the site's does.
import { expect, it, vi } from 'vite-plus/test';
import { h, provide, ref } from 'vue';
import nb from '../../lang/nb.json';
import { walkOwner } from '../../resources/js/components/trip-editor/owner';
import { createWalkDraft, walkDraft } from '../../resources/js/components/trip-editor/walk-draft';
import WalkPanel from '../../resources/js/components/trip-editor/WalkPanel.vue';
import { createI18n } from '../../resources/js/i18n';
import { core, coreParser } from '../unit/support';
import { mountPage, nextTick } from './mount';

vi.mock('../../resources/js/gpx/parser', () => ({ createParser: () => coreParser() }));
vi.mock('../../resources/js/record/store', () => ({ idbStore: async () => ({ zones: async () => [] }) }));
vi.mock('../../resources/js/record/core', async (original) => {
    const actual = await original<typeof import('../../resources/js/record/core')>();
    return { ...actual, recordCore: () => actual.createRecordCore(core) };
});

const count = 6;

/** What the site answers a preview of a cut with. */
function planned(ranges: string) {
    const spans = ranges.split(',').map((range) => [...range.split('-').map(Number), false]);
    const gone = spans.reduce((sum, [first, last]) => sum + (last as number) - (first as number) + 1, 0);
    return { spans, count: count - gone };
}

async function panel() {
    const review = vi.fn(async (method: string, _uuid: string, _path: string, body?: Record<string, any>) => {
        if (method === 'GET')
            return {
                status: 200,
                body: {
                    revision: 'original',
                    trip: { name: 'Walk' },
                    track: {
                        count,
                        lat: Array.from({ length: count }, (_, i) => 60 + i / 100),
                        lon: Array.from({ length: count }, () => 10),
                        t: Array.from({ length: count }, (_, i) => i * 1_000_000),
                    },
                },
            };
        return { status: body?.preview ? 200 : 500, body: body?.preview ? { preview: planned(body.ranges) } : null };
    });
    const owner = {
        id: 5,
        uuid: 'walk',
        hideEndsM: 200,
        current: () => true,
        api: { review },
        draft: ref(false),
        done: vi.fn(),
        editWalk: vi.fn(),
        shown: vi.fn(),
    };
    const draft = createWalkDraft(
        owner as never,
        createI18n(() => ({ locale: 'nb', messages: nb })),
        vi.fn(),
    );
    await draft.load('Walk');
    const host = mountPage({
        setup() {
            provide(walkOwner, owner as never);
            provide(walkDraft, draft);
            return () => {
                const { track, suggestions, moreSuggestions } = draft.ready.value!;
                return h(WalkPanel as never, { editing: draft.editing, track, suggestions, moreSuggestions });
            };
        },
    });
    const by = (name: string) =>
        host.querySelector<HTMLButtonElement>(`[data-testid="${name}"], [data-edit="${name}"]`)!;
    /** Press it as the Enter key does, with the focus on it, and wait until everything it started is over. */
    const press = async (name: string) => {
        by(name).focus();
        by(name).click();
        await draft.editing.settled();
        for (let turn = 0; turn < 6; turn++) await nextTick();
    };
    const on = () => (document.activeElement as HTMLElement).dataset;
    const words = () => by('walk-said').textContent;
    return { draft, editing: draft.editing, host, by, press, on, words };
}

it('moves the chosen point a metre with a button of its own, says so and keeps the focus', async () => {
    const { editing, by, press, on, words, draft } = await panel();
    expect(by('nudge-north')).toBeNull();
    editing.select(2);
    await nextTick();
    expect(by('nudge-north').getAttribute('aria-label')).toBe('Flytt 1 m nordover');
    await press('nudge-north');
    expect(on().edit).toBe('nudge-north');
    expect(draft.ready.value!.track.lat[2]).toBeGreaterThan(60.02);
    expect(words()).toBe('Punkt 3 flyttet 1 m nord.');
});

it('moves it ten metres with a press when that is chosen, and keeps the length for the next point', async () => {
    const { editing, by, press, words, draft } = await panel();
    editing.select(2);
    await nextTick();
    const reach = () => by('nudge-reach');
    expect(reach().textContent!.trim()).toBe('Flytt 1\u00a0m');
    expect(reach().getAttribute('aria-label')).toBe('Flytt 1\u00a0m. Bytt til 10\u00a0m');
    await press('nudge-reach');
    expect(reach().textContent!.trim()).toBe('Flytt 10\u00a0m');
    expect(words()).toBe('Flytt 10\u00a0m');
    const before = draft.ready.value!.track.lat[2]!;
    await press('nudge-north');
    expect(words()).toBe('Punkt 3 flyttet 10 m nord.');
    expect((draft.ready.value!.track.lat[2]! - before) * 111_195).toBeCloseTo(10, 0);
    editing.select(3);
    await nextTick();
    expect(by('nudge-north').getAttribute('aria-label')).toBe('Flytt 10 m nordover');
});

it('names the chosen point and its keys, and stays on it as the keys move and remove it', async () => {
    const { editing, by, on, words, host } = await panel();
    editing.select(2);
    await nextTick();
    const box = by('fix-selection');
    const said = (attribute: string) => host.querySelector('#' + CSS.escape(box.getAttribute(attribute)!))!.textContent;
    expect(box.getAttribute('role')).toBe('group');
    expect(said('aria-labelledby')).toBe('Punkt 3 av 6');
    expect(said('aria-describedby')).toBe(nb['walk.edit.keys']);
    box.focus();
    for (const key of ['ArrowRight', 'Delete']) {
        box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await editing.settled();
        await nextTick();
        expect(on().testid).toBe('fix-selection');
    }
    expect(said('aria-labelledby')).toBe('Punkt 3 av 5');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(words()).toBe('Punkt 2 av 5'));
});

it('gives the focus back to the tool that closes when its cut is made', async () => {
    const { by, press, on, host } = await panel();
    for (const tool of ['trim', 'remove']) {
        await press('fix-' + tool);
        const slider = by('fix-last') as unknown as HTMLInputElement;
        slider.value = String(tool === 'trim' ? 4 : 3);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        // The value of a slider is a place on the walk, as the words beside it say.
        expect(slider.getAttribute('aria-valuetext')).toMatch(/^\d,\d+ km$/);
        expect(slider.closest('label')!.textContent).toContain(slider.getAttribute('aria-valuetext'));
        // Why "Save" is off stands by the tool.
        expect(host.querySelector('#walk-apply-first')!.textContent!.trim()).toBe(nb['walk.edit.apply_first']);
        await press('fix-apply');
        expect(host.querySelector('#walk-apply-first')).toBeNull();
        expect(by('fix-apply')).toBeNull();
        expect(on().testid).toBe('fix-' + tool);
    }
});

it('has the place of its messages on the page before the words', async () => {
    const { press, editing, host } = await panel();
    const regions = [...host.querySelectorAll('[role="status"]')];
    editing.select(2);
    await nextTick();
    await press('nudge-east');
    const now = [...host.querySelectorAll('[role="status"]')];
    expect(now).toEqual(regions);
    expect(now.map((region) => region.textContent)).toContain(nb['walk.edit.preview']);
});
