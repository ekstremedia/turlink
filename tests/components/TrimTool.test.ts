// The editor's Trim tool with the REAL core: the slider of saved trips over the open route, what Use, Cancel and Escape do, and
// what it makes of a route without times and in several parts. The map is looked at in `tests/browser/trim-tool.spec.ts`.
import { expect, it, vi } from 'vite-plus/test';
import TrimTool from '../../resources/js/components/TrimTool.vue';
import { createTrimmer, openTrimmer } from '../../resources/js/record/trim';
import { core, fixtureText, openForEditing } from '../unit/support';
import { mountVapor, nextTick } from './mount';

vi.mock('../../resources/js/record/trim', async (original) => ({
    ...(await original<typeof import('../../resources/js/record/trim')>()),
    openTrimmer: vi.fn(),
}));

async function open(text = fixtureText('loop')) {
    vi.mocked(openTrimmer).mockImplementation((fixes) => createTrimmer(core, fixes));
    const stack = await openForEditing(text);
    stack.editing.setOn(true);
    stack.editing.startTrim();
    const host = mountVapor(TrimTool, { track: stack.track(), editing: stack.editing });
    const id = (name: string) => host.querySelector<HTMLInputElement>(`[data-testid="${name}"]`)!;
    const button = (name: string) => host.querySelector<HTMLButtonElement>(`[data-edit="${name}"]`)!;
    await vi.waitFor(() => expect(id('trim-kept-distance').textContent).not.toBe('–'));
    const key = async (handle: 'from' | 'to', name: string) => {
        id(`trim-handle-${handle}`).dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
        await nextTick();
    };
    return { ...stack, host, id, button, key };
}

/** Three points in each of two parts, a long way apart. */
const PARTS = `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>${[60, 61]
    .map((lat) => `<trkseg>${[0, 1, 2].map((i) => `<trkpt lat="${lat + i / 1000}" lon="10"/>`).join('')}</trkseg>`)
    .join('')}</trk></gpx>`;

it('starts at the new start, offers Use once an end is cut, and makes both cuts at once', async () => {
    const { id, button, key, editing, track } = await open();
    const count = track().pointCount;
    expect(document.activeElement).toBe(id('trim-handle-from'));
    expect(button('trim-use').disabled).toBe(true);
    await key('from', 'ArrowRight');
    await key('to', 'ArrowLeft');
    await key('to', 'ArrowLeft');
    expect(button('trim-use').disabled).toBe(false);
    button('trim-use').click();
    await editing.settled();
    expect(track().pointCount).toBe(count - 3);
    expect(track().edit.undo).toBe(1);
    expect(editing.trimming.value).toBe(false);
});

it.each(['Cancel', 'Escape'])('changes nothing at %s', async (way) => {
    const { button, key, editing, track } = await open();
    const before = track();
    await key('from', 'PageUp');
    if (way === 'Cancel') button('trim-cancel').click();
    else document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(editing.trimming.value).toBe(false);
    expect(track()).toBe(before);
});

it('runs over distance without times, and counts nothing for the gap between two parts', async () => {
    const { id, key } = await open(PARTS);
    expect(id('trim-kept-time').textContent).toBe('–');
    // Two parts of 222 m, 111 km apart.
    expect(Number(id('trim-handle-from').max)).toBeCloseTo(445, 0);
    await key('from', 'End');
    expect(id('trim-handle-from').dataset.index).toBe('4');
    expect(id('trim-lost-from').textContent).toContain('0,33');
});
