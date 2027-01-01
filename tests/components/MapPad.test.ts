// The buttons that do what a drag and two fingers do on the map (WCAG 2.5.1 and 2.5.7): each has a name and says what was
// pressed, and one that has nothing more to do stays and keeps the focus.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import MapPad from '../../resources/js/components/map/MapPad.vue';
import nb from '../../lang/nb.json';
import { mountVapor, unmountPages } from './mount';

afterEach(unmountPages);

function pad(more: Record<string, unknown> = {}) {
    const [onPan, onZoom, onTurn] = [vi.fn(), vi.fn(), vi.fn()];
    const host = mountVapor(MapPad, { bearing: 0, onPan, onZoom, onTurn, ...more }, { locale: 'nb', messages: nb });
    const press = (name: string) => {
        const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
        button.focus();
        button.click();
        return button;
    };
    return { host, press, onPan, onZoom, onTurn };
}

it('moves the map the way each button points, zooms, turns and puts north up', () => {
    const { host, press, onPan, onZoom, onTurn } = pad();
    expect(host.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('Flytt kartet');
    for (const name of ['Flytt opp', 'Flytt ned', 'Flytt til venstre', 'Flytt til høyre']) press(name);
    expect(onPan.mock.calls).toEqual([
        [0, -1],
        [0, 1],
        [-1, 0],
        [1, 0],
    ]);
    press('Zoom inn');
    press('Zoom ut');
    expect(onZoom.mock.calls).toEqual([[1], [-1]]);
    press('Drei mot venstre');
    press('Drei mot høyre');
    press('Nord opp');
    expect(onTurn.mock.calls).toEqual([[1], [-1], [0]]);
});

it('keeps the focus on a zoom button that has reached the end, and says that it has', () => {
    const { press, onZoom } = pad({ atMaxZoom: true });
    const zoom = press('Zoom inn');
    expect(onZoom).not.toHaveBeenCalled();
    expect(zoom.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(zoom);
});

it('only offers tilt in 3D and keeps focus at the limit', () => {
    expect(pad().host.querySelector('[data-testid=map-tilt-up]')).toBeNull();
    const onTilt = vi.fn();
    const { host } = pad({ pitch: 0, onTilt });
    const down = host.querySelector<HTMLButtonElement>('[data-testid=map-tilt-down]')!;
    down.focus();
    down.click();
    expect(document.activeElement).toBe(down);
    expect(down.ariaDisabled).toBe('true');
    expect(onTilt).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>('[data-testid=map-tilt-up]')!.click();
    expect(onTilt).toHaveBeenCalledWith(1);
});

it('points its needle to the north', () => {
    const { host } = pad({ bearing: 45 });
    expect(host.querySelector<HTMLElement>('.map-needle')!.style.rotate).toBe('-45deg');
});
