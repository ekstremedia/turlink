// Keeping the keyboard in its place when the control that was pressed turns itself off or goes away
// (`resources/js/focus.ts`): put back where it was, sent on where it cannot be, and left alone where it went somewhere
// on purpose or never was on the control.
import { nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { giveFocus, holdFocus } from '../../resources/js/focus';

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

    it('does nothing when the target is not a control, or there is none', async () => {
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

    it('sends the focus on when the control is taken out of the page with its row', async () => {
        const button = page();
        const { work, end } = job();
        const held = holdFocus(button('a'), work, [() => button('a'), () => null, () => button('b')]);
        button('a').remove();
        end();
        await held;

        // The ref of a row that is gone is empty, or still holds what is no longer in the page.
        expect(document.activeElement).toBe(button('b'));
    });

    it('takes the focus off a part that is on its way out', async () => {
        document.body.innerHTML = '<div id="part"><a id="link" href="#x">x</a></div><button id="c">C</button>';
        const link = document.getElementById('link')!;
        link.focus();
        const { work, end } = job();
        const held = holdFocus(link, work, ['#link', '#c']);
        document.getElementById('part')!.setAttribute('inert', '');
        end();
        await held;

        expect(document.activeElement).toBe(document.getElementById('c'));
    });
});

describe('giveFocus', () => {
    it('gives a dropped focus to a heading, which only a script may do', () => {
        document.body.innerHTML = '<h2 id="title">Steder</h2>';
        giveFocus(['#missing', '#title']);

        const title = document.getElementById('title')!;
        expect([document.activeElement === title, title.tabIndex]).toEqual([true, -1]);
    });

    it('leaves the stops of the Tab key as they are', () => {
        const button = page(null);
        giveFocus(['#b']);

        expect([document.activeElement === button('b'), button('b').hasAttribute('tabindex')]).toEqual([true, false]);
    });

    it('leaves somebody who is elsewhere alone', () => {
        const button = page('b');
        giveFocus(['#c']);

        expect(document.activeElement).toBe(button('b'));
    });
});

describe('keepInSight', () => {
    /** Gives `#b` the focus and answers whether the page scrolled to it. */
    async function scrolled(options?: FocusOptions, meanwhile = () => {}) {
        const button = page(null);
        const scroll = (button('b').scrollIntoView = vi.fn<() => void>());
        giveFocus(['#b'], options);
        meanwhile();
        await new Promise((done) => setTimeout(done, 50));
        return scroll.mock.calls.length > 0;
    }

    it('scrolls to what got the focus once the page has come to rest, unless the page is to stand still', async () => {
        expect(await scrolled()).toBe(true);
        expect(await scrolled({ preventScroll: true })).toBe(false);
    });

    it('leaves the page alone when the visitor has moved on meanwhile', async () => {
        expect(await scrolled(undefined, () => document.getElementById('c')!.focus())).toBe(false);
    });
});
