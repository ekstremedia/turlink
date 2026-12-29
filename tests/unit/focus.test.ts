// Keeping the keyboard on the button that was pressed when that button turns itself off while its work is done
// (`resources/js/gpx/focus.ts`): put back where it was, sent on where it cannot be, and left alone where it went somewhere
// on purpose or never was on the button.
import { nextTick } from 'vue';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { holdFocus } from '../../resources/js/gpx/focus';

afterEach(() => void (document.body.innerHTML = ''));

/** A page of three buttons, `a` focused: pressing `a` turns it (and `b`) off until `work` ends, as the editor's buttons do. */
function page(focus: 'a' | 'b' | null = 'a') {
    document.body.innerHTML =
        '<button id="a"><span>A</span></button><button id="b">B</button><button id="c">C</button>';
    const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
    if (focus) button(focus).focus();
    return button;
}

/** A job that ends when `end` is called. */
function job() {
    let end!: () => void;
    const work = new Promise<void>((resolve) => (end = resolve));
    return { work, end };
}

describe('holdFocus', () => {
    it('gives the focus back to the button that turned itself off for the work, once it is on again', async () => {
        const button = page();
        const { work, end } = job();
        const held = holdFocus(button('a').querySelector('span'), work);
        button('a').disabled = true;
        // A browser drops the focus of a button that is disabled.
        button('a').blur();

        button('a').disabled = false;
        end();
        await held;

        expect(document.activeElement).toBe(button('a'));
    });

    it('sends the focus on to the first of the others that can have it, when the button stays off', async () => {
        const button = page();
        const { work, end } = job();
        const held = holdFocus(button('a'), work, ['#missing', '#b', '#c']);
        button('a').disabled = true;
        button('b').disabled = true;
        end();
        await held;

        // The first is not there, the second is off: the third.
        expect(document.activeElement).toBe(button('c'));
    });

    it('does not wait for the browser to move the focus off a button that is off: that happens a frame later', async () => {
        const button = page();
        const { work, end } = job();
        const held = holdFocus(button('a'), work, ['#c']);
        button('a').disabled = true;
        end();
        await held;

        // The browser still lists the disabled button as the focused one; the focus is taken from it all the same.
        expect(document.activeElement).toBe(button('c'));
    });

    it('leaves the focus where the page put it', async () => {
        const button = page();
        const { work, end } = job();
        const held = holdFocus(button('a'), work, ['#c']);
        button('b').focus();
        end();
        await held;

        expect(document.activeElement).toBe(button('b'));
    });

    it('does nothing for a button that never had the focus (a tap on a touch screen in Safari does not focus it)', async () => {
        const button = page(null);
        const { work, end } = job();
        const held = holdFocus(button('a'), work, ['#c']);
        end();
        await held;
        await nextTick();

        expect(document.activeElement).toBe(document.body);
    });

    it('does nothing when the target is not a button, or there is none', async () => {
        const button = page();
        await holdFocus(null, Promise.resolve(), ['#c']);
        await holdFocus(document.body, Promise.resolve(), ['#c']);

        expect(document.activeElement).toBe(button('a'));
    });

    it('still looks after the focus when the work fails, and passes the failure on', async () => {
        const button = page();
        let fail!: (error: Error) => void;
        const failing = new Promise<void>((_, reject) => (fail = reject));
        const held = holdFocus(button('a'), failing, ['#c']);
        button('a').disabled = true;
        fail(new Error('refused'));

        await expect(held).rejects.toThrow('refused');
        expect(document.activeElement).toBe(button('c'));
    });
});
