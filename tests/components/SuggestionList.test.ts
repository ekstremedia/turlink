// The suggestions panel, over the REAL core and editor: what each item says in four languages, that every action is
// a button with a label that names the points, what hovering and focusing do to the highlight, and what is disabled
// while an edit is waiting.
import { describe, expect, it } from 'vite-plus/test';
import SuggestionList from '../../resources/js/components/SuggestionList.vue';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { fixtureText, openForEditing } from '../unit/support';
import { mountVapor, nextTick } from './mount';

/** Waits until no edit is waiting, then lets the page draw. */
const settled = async (editing: { busy: { value: number } }) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 100 && editing.busy.value > 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await nextTick();
};

async function open(fixture = 'spikes-timed', messages: Record<string, string> = nb) {
    const stack = await openForEditing(fixtureText(fixture), messages);
    const state = stack.viewer.state.value;
    if (state.status !== 'ready') throw new Error('not ready');
    const host = mountVapor(
        SuggestionList,
        { suggestions: state.suggestions, more: state.moreSuggestions, editing: stack.editing },
        { messages },
    );
    return { ...stack, host, suggestions: state.suggestions };
}

const items = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-suggest="item"]')];
const within = (item: HTMLElement, name: string) => item.querySelector<HTMLButtonElement>(`[data-suggest="${name}"]`)!;

describe('what it shows', () => {
    it('has a heading with the count, and an item for each suggestion that says where it is and what removing it does', async () => {
        const { host, suggestions } = await open();

        expect(host.querySelector('h2')!.textContent!.trim()).toBe('Mulige GPS-hopp: 3');
        expect(items(host)).toHaveLength(3);
        expect(items(host).map((item) => item.getAttribute('data-first'))).toEqual(
            suggestions.map((s) => String(s.first)),
        );
        expect(within(items(host)[0]!, 'what').textContent).toBe('Punkt 101 ligger 1,2 km fra sporet');
        // The distance is the one the core measured from the track (about the 300 m the fixture planted).
        expect(within(items(host)[1]!, 'what').textContent).toMatch(/^Punktene 231–232 ligger 29\d m fra sporet$/);
        // The effect is written with the page's own formatters: a true minus, a unit, the climb with it.
        expect(within(items(host)[0]!, 'effect').textContent).toMatch(/^Hvis det fjernes: distanse −\d/);
        expect(within(items(host)[0]!, 'effect').textContent).toContain('stigning');
    });

    it('writes the effect of a trip with no heights as the distance alone', async () => {
        const { editing, suggestions } = await open('spikes-no-times');
        const flat = suggestions.map((s) => ({ ...s, ascentChangeM: null, descentChangeM: null }));

        const host = mountVapor(SuggestionList, { suggestions: flat, more: false, editing }, { messages: nb });

        const effect = within(items(host)[0]!, 'effect').textContent!;
        expect(effect).toMatch(/^Hvis det fjernes: distanse −/);
        expect(effect).not.toContain('stigning');
    });

    it('offers “remove all” only when there is more than one suggestion', async () => {
        const { host, editing, viewer } = await open();
        expect(host.querySelector('[data-suggest="accept-all"]')).not.toBeNull();

        const state = viewer.state.value;
        if (state.status !== 'ready') throw new Error('not ready');
        const single = mountVapor(
            SuggestionList,
            { suggestions: state.suggestions.slice(0, 1), more: false, editing },
            { messages: nb },
        );
        expect(single.querySelector('[data-suggest="accept-all"]')).toBeNull();
    });

    it.each([
        ['nb', nb, 'Det finnes flere forslag. De vises når du har fjernet eller beholdt disse.'],
        ['nn', nn, 'Det finst fleire framlegg. Dei kjem fram når du har fjerna eller behalde desse.'],
        ['en', en, 'There are more suggestions. They appear when you have removed or kept these.'],
        ['es', es, 'Hay más sugerencias. Aparecen cuando hayas quitado o conservado estas.'],
    ])(
        'says in %s when there are more suggestions than are shown, and says nothing otherwise',
        async (_l, messages, text) => {
            const { editing, suggestions } = await open('spikes-timed', messages);
            const mounted = (more: boolean) =>
                mountVapor(SuggestionList, { suggestions, more, editing }, { messages }).querySelector(
                    '[data-suggest="more"]',
                );

            expect(mounted(true)!.textContent!.trim()).toBe(text);
            expect(mounted(false)).toBeNull();
        },
    );

    it('names the points in the label of each button, for a screen reader that reads a button alone', async () => {
        const { host } = await open();

        const [one, many] = items(host);
        expect(within(one!, 'accept').getAttribute('aria-label')).toBe('Fjern punkt 101');
        expect(within(one!, 'reject').getAttribute('aria-label')).toBe('Behold punkt 101');
        expect(within(many!, 'accept').getAttribute('aria-label')).toBe('Fjern punktene 231–232');
    });

    it.each([
        ['nn', nn, 'Moglege GPS-hopp: 3'],
        ['en', en, 'Possible GPS jumps: 3'],
        ['es', es, 'Posibles saltos de GPS: 3'],
    ])('speaks %s', async (_locale, messages, heading) => {
        const { host } = await open('spikes-timed', messages);

        expect(host.querySelector('h2')!.textContent!.trim()).toBe(heading);
        for (const name of ['accept', 'reject']) {
            expect(within(items(host)[0]!, name).textContent!.trim()).toBe(
                (messages as Record<string, string>)[`gpx.suggest.${name}`],
            );
        }
    });
});

describe('the highlight', () => {
    it('follows the pointer and the keyboard focus, and is cleared when they leave', async () => {
        const { host, editing, suggestions } = await open();
        const [, second] = items(host);

        second!.dispatchEvent(new MouseEvent('mouseenter'));
        expect(editing.focusedSuggestion.value).toBe(suggestions[1]!.first);
        second!.dispatchEvent(new MouseEvent('mouseleave'));
        expect(editing.focusedSuggestion.value).toBeNull();

        within(second!, 'accept').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        expect(editing.focusedSuggestion.value).toBe(suggestions[1]!.first);
        within(second!, 'accept').dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        expect(editing.focusedSuggestion.value).toBeNull();
    });

    it('falls back to the item the keyboard is on when the pointer leaves another, and does not blank it', async () => {
        const { host, editing, suggestions } = await open();
        const [first, second] = items(host);

        within(first!, 'accept').focus();
        expect(editing.focusedSuggestion.value).toBe(suggestions[0]!.first);

        // The pointer passes over another item: that one is drawn stronger while it is over it ...
        second!.dispatchEvent(new MouseEvent('mouseenter'));
        expect(editing.focusedSuggestion.value).toBe(suggestions[1]!.first);
        // ... and leaving it goes back to the item the keyboard holds, not to nothing.
        second!.dispatchEvent(new MouseEvent('mouseleave'));
        expect(editing.focusedSuggestion.value).toBe(suggestions[0]!.first);

        // Focus moving away while the pointer is still over an item leaves that item drawn.
        second!.dispatchEvent(new MouseEvent('mouseenter'));
        within(first!, 'accept').blur();
        expect(editing.focusedSuggestion.value).toBe(suggestions[1]!.first);
        second!.dispatchEvent(new MouseEvent('mouseleave'));
        expect(editing.focusedSuggestion.value).toBeNull();
    });

    it('marks the item in focus with its own border', async () => {
        const { host, editing, suggestions } = await open();

        editing.focusSuggestion(suggestions[0]!.first);
        await nextTick();

        expect(items(host)[0]!.className).toContain('border-accent');
        expect(items(host)[1]!.className).not.toContain('border-accent');
    });
});

describe('the buttons', () => {
    it('remove one run in one step, and say so in the live region the toolbar owns', async () => {
        const { host, editing, track } = await open();

        within(items(host)[0]!, 'accept').click();
        await settled(editing);

        expect(track().edit.undo).toBe(1);
        expect(editing.announcement.value).toBe('Fjernet: punkt 101.');
    });

    it('turn one down with no step of undo', async () => {
        const { host, editing, track } = await open();

        within(items(host)[0]!, 'reject').click();
        await settled(editing);

        expect(track().edit.undo).toBe(0);
        expect(editing.announcement.value).toBe('Beholder punkt 101. Forslaget er skjult.');
    });

    it('remove all in one step', async () => {
        const { host, editing, track } = await open();

        host.querySelector<HTMLButtonElement>('[data-suggest="accept-all"]')!.click();
        await settled(editing);

        expect(track().edit.undo).toBe(1);
        expect(track().pointCount).toBe(393);
    });

    it('are disabled while an edit is waiting, so a second press cannot make a second edit', async () => {
        const { host, editing } = await open();

        editing.busy.value = 1;
        await nextTick();

        for (const button of host.querySelectorAll<HTMLButtonElement>('button')) expect(button.disabled).toBe(true);
        editing.busy.value = 0;
        await nextTick();
        for (const button of host.querySelectorAll<HTMLButtonElement>('button')) expect(button.disabled).toBe(false);
    });
});
