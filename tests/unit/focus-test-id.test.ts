// Where the focus goes when what had it is gone (`focusTestId`, `resources/js/components/map/screen.ts`).
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { focusTestId } from '../../resources/js/components/map/screen';

const frame = () => new Promise((done) => requestAnimationFrame(done));

/** Two buttons, the first of which cannot take the focus yet, as in a bar that has not had its first frame. */
function buttons() {
    document.body.innerHTML = '<button data-testid="late"></button><button data-testid="other"></button>';
    const [late, other] = [...document.querySelectorAll('button')] as [HTMLButtonElement, HTMLButtonElement];
    const shown = vi.spyOn(late, 'focus').mockImplementation(() => {});
    return { late, other, show: () => shown.mockRestore() };
}

afterEach(() => {
    document.body.innerHTML = '';
});

it('gives the focus to a control that can take it only after a frame', async () => {
    const { late, show } = buttons();
    focusTestId('late');
    await Promise.resolve();
    await Promise.resolve();
    show();
    await frame();
    await frame();
    expect(document.activeElement).toBe(late);
});

it('leaves the focus with a control that took it meanwhile', async () => {
    const { other, show } = buttons();
    focusTestId('late');
    await Promise.resolve();
    await Promise.resolve();
    show();
    other.focus();
    await frame();
    await frame();
    expect(document.activeElement).toBe(other);
});
