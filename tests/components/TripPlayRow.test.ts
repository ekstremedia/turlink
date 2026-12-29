// The play row under a trip's map on a phone (R49 of docs/map-screen.md): what it shows of the flyover, what its controls
// press, their names for a screen reader, and where the focus goes when "Follow" leaves. The map is a stand-in that writes
// the state; that the row is shown only below 920 px, and works with the real map, is tests/browser/trip-phone.spec.ts.
import { describe, expect, it, vi } from 'vite-plus/test';
import TripPlayRow from '../../resources/js/components/TripPlayRow.vue';
import { createPlayback, type PlayState } from '../../resources/js/gpx/playback';
import { kartStrings } from '../../resources/js/map/strings';
import { mountVapor, nextTick } from './mount';

const presses = () => ({ toggle: vi.fn(), stop: vi.fn(), follow: vi.fn(), setSpeed: vi.fn() });

const idle = (locale = 'nb', pressed = presses()): PlayState => ({
    words: kartStrings(locale),
    ready: true,
    playing: false,
    detached: false,
    speed: 1,
    ...pressed,
});

async function mount(state: PlayState | null = idle()) {
    const playback = createPlayback();
    playback.state.value = state;
    const host = mountVapor(TripPlayRow, { playback });
    await nextTick();
    const row = host.querySelector<HTMLElement>('[data-testid="trip-play-row"]')!;
    const of = <T extends HTMLElement = HTMLButtonElement>(id: string) => row.querySelector<T>(`[data-testid="${id}"]`);
    const say = async (next: Partial<PlayState> | null) => {
        playback.state.value = next && { ...playback.state.value!, ...next };
        await nextTick();
    };
    return { row, of, say };
}

describe('the play row', () => {
    it('is empty, and keeps its place, until there is a map', async () => {
        const { row } = await mount(null);
        expect(row.children).toHaveLength(0);
    });

    it('presses play, stop and the speed, and says what play will do', async () => {
        const pressed = presses();
        const { row, of, say } = await mount(idle('nb', pressed));
        expect(row.getAttribute('role')).toBe('group');
        expect(row.getAttribute('aria-label')).toBe('Flyvning');
        expect(of('trip-play')!.dataset.state).toBe('idle');
        expect(of('trip-play')!.getAttribute('aria-label')).toBe('Spill av');
        expect(of('trip-stop')!.getAttribute('aria-label')).toBe('Stopp');
        of('trip-play')!.click();
        of('trip-stop')!.click();
        expect(pressed.toggle).toHaveBeenCalledOnce();
        expect(pressed.stop).toHaveBeenCalledOnce();

        const speed = of<HTMLSelectElement>('trip-speed')!;
        expect(speed.getAttribute('aria-label')).toBe('Hastighet');
        expect([...speed.options].map((option) => option.textContent!.trim())).toEqual([
            '0,5×',
            '1×',
            '2×',
            '4×',
            '8×',
        ]);
        expect(speed.value).toBe('1');
        speed.value = '0.5';
        speed.dispatchEvent(new Event('change'));
        expect(pressed.setSpeed).toHaveBeenCalledWith(0.5);

        await say({ playing: true, speed: 4 });
        expect(of('trip-play')!.dataset.state).toBe('playing');
        expect(of('trip-play')!.getAttribute('aria-label')).toBe('Pause');
        expect(speed.value).toBe('4');
    });

    it('offers "Follow" only while the camera is let go, and hands its focus to play', async () => {
        const pressed = presses();
        const { of, say } = await mount(idle('nb', pressed));
        expect(of('trip-follow')).toBeNull();
        await say({ playing: true, detached: true });
        const follow = of('trip-follow')!;
        expect(follow.textContent!.trim()).toBe('Følg');
        follow.focus();
        follow.click();
        expect(pressed.follow).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(of('trip-play'));
        await say({ detached: false });
        expect(of('trip-follow')).toBeNull();
    });

    it('can be pressed only where there is a flyover, and writes the speed in the page’s way', async () => {
        const { of, say } = await mount({ ...idle('en'), ready: false });
        for (const id of ['trip-play', 'trip-stop']) expect(of(id)!.disabled).toBe(true);
        expect(of<HTMLSelectElement>('trip-speed')!.disabled).toBe(true);
        expect(of<HTMLSelectElement>('trip-speed')!.options[0]!.textContent!.trim()).toBe('0.5×');
        await say({ ready: true });
        expect(of('trip-play')!.disabled).toBe(false);
    });
});
