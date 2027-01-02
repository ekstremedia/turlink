// Component tests for the design system's small parts: the icon, the brand link, the theme switch,
// the notice and the dialog. What the theme switch DOES is the document's inline script, not the
// component's, and is tested in a real browser (tests/browser/theme.spec.ts).
import { backdrop } from './dialog';
import { h, reactive, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import AppDialog from '../../resources/js/components/ui/AppDialog.vue';
import AppIcon from '../../resources/js/components/ui/AppIcon.vue';
import AppNotice from '../../resources/js/components/ui/AppNotice.vue';
import BrandMark from '../../resources/js/components/ui/BrandMark.vue';
import ThemeSwitch from '../../resources/js/components/ui/ThemeSwitch.vue';
import { icons } from '../../resources/js/icons';
import { SCREEN_MS } from '../../resources/js/motion';
import { easing, mountPage, mountVapor, nextTick } from './mount';
import SaidLine from '../../resources/js/components/ui/SaidLine.vue';

describe('AppIcon', () => {
    it('draws the named icon at the size asked for, hidden from screen readers', () => {
        const svg = mountVapor(AppIcon, { name: 'route', size: 22 }).querySelector('svg')!;

        expect(svg.getAttribute('aria-hidden')).toBe('true');
        expect(svg.getAttribute('width')).toBe('22');
        expect(svg.getAttribute('height')).toBe('22');
        // The route icon: two circles joined by a path.
        expect([...svg.children].map((shape) => shape.tagName)).toEqual(['circle', 'path', 'circle']);
        expect(svg.querySelector('path')?.getAttribute('d')).toBe(/<path d="([^"]+)"/.exec(icons.route)?.[1]);
    });

    it('is 20 px unless told otherwise', () => {
        expect(mountVapor(AppIcon, { name: 'x' }).querySelector('svg')!.getAttribute('width')).toBe('20');
    });

    it('has a drawing for every name in the registry, and no markup that could run', () => {
        for (const [name, paths] of Object.entries(icons)) {
            expect(paths, name).toMatch(/^<(path|circle|rect|line|polygon)/);
            expect(paths, name).not.toMatch(/<script|<svg|on[a-z]+=/i);
        }
    });
});

describe('BrandMark', () => {
    it('is a plain link home with the name a screen reader reads', () => {
        const link = mountVapor(BrandMark, { href: '/en', label: 'TurLink, home' }).querySelector('a')!;

        expect(link.getAttribute('href')).toBe('/en');
        expect(link.getAttribute('aria-label')).toBe('TurLink, home');
        expect(link.textContent?.trim()).toBe('TurLink');
        expect(link.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    });
});

describe('ThemeSwitch', () => {
    it('is one button the document script finds, with a name for each theme it can lead to', () => {
        const host = mountVapor(ThemeSwitch);
        const button = host.querySelector('button')!;

        expect(host.querySelectorAll('button')).toHaveLength(1);
        expect(button.hasAttribute('data-theme-switch')).toBe(true);
        expect(button.getAttribute('type')).toBe('button');
        // In the dark the button leads to the light theme, and the other way round (base.css hides one pair).
        expect(button.querySelector('.when-dark')?.textContent?.trim()).toBe('Bruk lyst tema');
        expect(button.querySelector('.when-light')?.textContent?.trim()).toBe('Bruk mørkt tema');
        expect(button.querySelectorAll('svg')).toHaveLength(2);
    });
});

describe('AppNotice', () => {
    afterEach(() => vi.useRealTimers());

    it('has its empty status region in the page for a moment before it announces the first flash', async () => {
        vi.useFakeTimers();
        const notice = mountVapor(AppNotice, { text: 'Kontoen din er opprettet.' }).querySelector('.page-toasts')!;
        expect(notice.getAttribute('role')).toBe('status');
        // The same task is not enough: the region and its words would reach a screen reader as one.
        await nextTick();
        expect(notice.textContent).toBe('');
        await vi.advanceTimersByTimeAsync(SCREEN_MS);
        expect(notice.querySelector('.app-toast')?.textContent).toBe('Kontoen din er opprettet.');
    });

    it('shows each occurrence for five seconds, even when the words repeat', async () => {
        vi.useFakeTimers();
        const occasion = ref(0);
        const host = mountPage({
            render: () => h(AppNotice as never, { text: 'Lagret', occasion: occasion.value }),
        });
        const rows = () => [...host.querySelectorAll('.page-toasts .app-toast')];
        await vi.advanceTimersByTimeAsync(SCREEN_MS);
        const first = rows()[0]!;
        expect(first.textContent).toBe('Lagret');
        vi.advanceTimersByTime(1000);
        occasion.value++;
        await nextTick();
        expect(rows()).toHaveLength(2);
        expect(rows()[1]).toBe(first);
        vi.advanceTimersByTime(3999);
        await nextTick();
        expect(rows()).toHaveLength(2);
        vi.advanceTimersByTime(1);
        await nextTick();
        expect(rows()).toHaveLength(1);
        expect(rows()[0]).not.toBe(first);
        vi.advanceTimersByTime(1000);
        await nextTick();
        expect(rows()).toHaveLength(0);
    });

    it('keeps the text of a longer notice until its fade ends', async () => {
        vi.useFakeTimers();
        const notice = mountVapor(AppNotice, { text: 'Hei', seconds: 12 }).querySelector('.page-toasts')!;
        await vi.advanceTimersByTimeAsync(SCREEN_MS);
        const motion = easing();
        try {
            vi.advanceTimersByTime(11_999);
            await nextTick();
            expect(notice.querySelector('.app-toast:not([inert])')?.textContent).toBe('Hei');
            await vi.advanceTimersByTimeAsync(1);
            expect(notice.querySelector('.app-toast[inert]')?.textContent).toBe('Hei');
            await motion.end();
            expect(notice.textContent).toBe('');
        } finally {
            motion.stop();
        }
    });
});

describe('AppDialog', () => {
    /** jsdom has the element but not its modal behaviour: stand in for the two methods the component calls. */
    function stubDialog() {
        const show = vi.fn(function (this: HTMLDialogElement) {
            this.setAttribute('open', '');
        });
        const close = vi.fn(function (this: HTMLDialogElement) {
            this.removeAttribute('open');
            this.dispatchEvent(new Event('close'));
        });
        HTMLDialogElement.prototype.showModal = show;
        HTMLDialogElement.prototype.close = close;
        return { show, close };
    }

    it('stays closed until asked, then opens as a modal named by its title', async () => {
        const { show } = stubDialog();
        const closed = mountVapor(AppDialog, { open: false, title: 'Slett profilen din?' });
        expect(show).not.toHaveBeenCalled();
        expect(closed.querySelector('dialog')!.hasAttribute('open')).toBe(false);

        const dialog = mountVapor(AppDialog, { open: true, title: 'Slett profilen din?' }).querySelector('dialog')!;
        await nextTick();

        expect(show).toHaveBeenCalledTimes(1);
        const heading = dialog.querySelector('h2')!;
        expect(heading.textContent).toBe('Slett profilen din?');
        expect(dialog.getAttribute('aria-labelledby')).toBe(heading.id);
    });

    it('ignores a queued close event after the dialog has reopened', async () => {
        stubDialog();
        const onClose = vi.fn();
        const dialog = mountVapor(AppDialog, { open: true, title: 'Meny', onClose }).querySelector('dialog')!;
        await nextTick();

        // The browser can deliver the close event after the dialog has been shown again.
        dialog.removeAttribute('open');
        dialog.showModal();
        dialog.dispatchEvent(new Event('close'));

        expect(onClose).not.toHaveBeenCalled();
        expect(dialog.open).toBe(true);
    });

    function borderedDialog() {
        stubDialog();
        const onClose = vi.fn();
        const dialog = mountVapor(AppDialog, { open: true, title: 'Meny', onClose }).querySelector('dialog')!;
        vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 100));
        return { dialog, onClose };
    }

    it('keeps the dialog open when a text selection ends on the backdrop', () => {
        const { dialog, onClose } = borderedDialog();
        const field = dialog.appendChild(document.createElement('input'));
        field.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 65, clientY: 55 }));
        for (const type of ['pointerup', 'click'])
            dialog.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 55 }));
        expect(onClose).not.toHaveBeenCalled();
    });

    it('counts the padded edge as inside, on either end of a press', () => {
        const { dialog, onClose } = borderedDialog();
        backdrop(dialog, 25);
        dialog.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 50 }));
        dialog.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 215, clientY: 50 }));
        dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 215, clientY: 50 }));
        expect(onClose).not.toHaveBeenCalled();
        backdrop(dialog, 5);
        backdrop(dialog, 5, 2);
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('requires a matching release outside, and forgets a cancelled press', () => {
        const { dialog, onClose } = borderedDialog();
        const pointer = (type: string, x = 5) =>
            dialog.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 50 }));
        pointer('pointerdown');
        pointer('pointerup', 60);
        pointer('click');
        pointer('pointerdown');
        pointer('pointercancel');
        pointer('click');
        expect(onClose).not.toHaveBeenCalled();
    });

    it('reports the close button, Escape and a click outside, and leaves closing to its parent', async () => {
        stubDialog();
        const onClose = vi.fn();
        const dialog = mountVapor(AppDialog, { open: true, title: 'Meny', onClose }).querySelector('dialog')!;
        await nextTick();

        dialog.querySelector<HTMLButtonElement>('button[aria-label="Lukk"]')!.click();
        expect(onClose).toHaveBeenCalledTimes(1);
        // The parent has not changed `open`, so the dialog is still shown.
        expect(dialog.hasAttribute('open')).toBe(true);

        // Escape: the browser closes the element and fires `close`.
        dialog.close();
        expect(onClose).toHaveBeenCalledTimes(2);

        await nextTick();
        backdrop(dialog);
        expect(onClose).toHaveBeenCalledTimes(3);
        dialog.querySelector('h2')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onClose).toHaveBeenCalledTimes(3);
    });

    describe('in a browser that takes a closed dialog away at once (Safari, Firefox)', () => {
        const proto = HTMLElement.prototype as { popover?: string | null; showPopover?: () => void };
        const shown = vi.fn();
        let motion: ReturnType<typeof easing>;

        /** `overlay` is what the component asks for, and a popover what it uses instead; jsdom has neither. */
        beforeEach(() => {
            stubDialog();
            motion = easing();
            vi.stubGlobal('CSS', { supports: (property: string) => property !== 'overlay' });
            vi.stubGlobal('matchMedia', () => ({ matches: false }));
            Object.defineProperty(proto, 'popover', {
                configurable: true,
                get(this: HTMLElement) {
                    return this.getAttribute('popover');
                },
                set(this: HTMLElement, value: string | null) {
                    if (value === null) this.removeAttribute('popover');
                    else this.setAttribute('popover', value);
                },
            });
            proto.showPopover = shown;
        });
        afterEach(() => {
            motion.stop();
            vi.unstubAllGlobals();
            shown.mockReset();
            delete proto.popover;
            delete proto.showPopover;
        });

        function mountOpen(onClose = vi.fn()) {
            const state = reactive({ open: true });
            // A parent that owns `open`, as every user of the dialog is.
            const host = mountPage({
                render: () => h(AppDialog as never, { open: state.open, title: 'Meny', onClose }),
            });
            return { state, onClose, dialog: host.querySelector('dialog')! };
        }

        it('is closed at once and drawn a last time as an inert popover, until it has faded', async () => {
            const { state, dialog } = mountOpen();
            await nextTick();
            state.open = false;
            await nextTick();

            // Closed: the page behind it answers and the focus is back.
            expect(dialog.open).toBe(false);
            expect(shown).toHaveBeenCalledTimes(1);
            expect(dialog.popover).toBe('manual');
            expect(dialog.inert).toBe(true);

            await motion.end();
            expect(dialog.popover).toBeNull();
        });

        it('is a modal again when it is wanted while it fades, and the way out that was cut short ends nothing', async () => {
            const { state, dialog } = mountOpen();
            await nextTick();
            state.open = false;
            await nextTick();
            state.open = true;
            await nextTick();
            expect(dialog.open).toBe(true);
            expect(dialog.popover).toBeNull();
            expect(dialog.inert).toBe(false);

            await motion.end();
            expect(dialog.open).toBe(true);
        });

        it('goes at once for a person who wants no motion', async () => {
            vi.stubGlobal('matchMedia', () => ({ matches: true }));
            const { state, dialog } = mountOpen();
            await nextTick();
            state.open = false;
            await nextTick();
            expect(dialog.open).toBe(false);
            expect(shown).not.toHaveBeenCalled();
            expect(dialog.popover).toBeNull();
        });

        it('answers Escape before the browser closes it, and leaves a file field’s own cancel alone', async () => {
            const { onClose, dialog } = mountOpen();
            await nextTick();
            const escape = new Event('cancel', { cancelable: true });
            dialog.dispatchEvent(escape);
            expect(escape.defaultPrevented).toBe(true);
            expect(onClose).toHaveBeenCalledTimes(1);
            expect(dialog.open).toBe(true);

            const field = new Event('cancel', { bubbles: true, cancelable: true });
            dialog.querySelector('h2')!.dispatchEvent(field);
            expect(field.defaultPrevented).toBe(false);
            expect(onClose).toHaveBeenCalledTimes(1);
        });
    });

    it('tells the parent on Escape before the browser closes the element, and leaves the fade to Chrome', async () => {
        const { close } = stubDialog();
        vi.stubGlobal('CSS', { supports: () => true });
        try {
            const state = reactive({ open: true });
            const onClose = vi.fn(() => {
                state.open = false;
            });
            const host = mountPage({
                render: () => h(AppDialog as never, { open: state.open, title: 'Meny', onClose }),
            });
            const dialog = host.querySelector('dialog')!;
            await nextTick();

            const escape = new Event('cancel', { cancelable: true });
            dialog.dispatchEvent(escape);
            expect(escape.defaultPrevented).toBe(true);
            expect(onClose).toHaveBeenCalledTimes(1);
            expect(state.open).toBe(false);
            await nextTick();
            expect(close).toHaveBeenCalledTimes(1);
            expect(dialog.inert).toBe(true);
            expect(dialog.getAttribute('popover')).toBeNull();

            // Reopening immediately after Escape keeps the dialog open even if an earlier close event arrives later.
            state.open = true;
            await nextTick();
            expect(dialog.open).toBe(true);
            expect(dialog.inert).toBe(false);
            dialog.dispatchEvent(new Event('close'));
            expect(onClose).toHaveBeenCalledTimes(1);
            expect(dialog.open).toBe(true);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('SaidLine', () => {
    it('is there while there is something to say, with the role and the class it is given, and keeps its words until it is gone', async () => {
        const said = ref<string | false>(false);
        const host = mountPage({
            render: () => h(SaidLine as never, { text: said.value, role: 'alert', class: 'field-error' }),
        });
        const line = () => host.querySelector('p');
        expect(line()).toBeNull();
        said.value = 'Kunne ikke lagre';
        await nextTick();
        expect([line()!.textContent, line()!.getAttribute('role')]).toEqual(['Kunne ikke lagre', 'alert']);
        expect([...line()!.classList].sort()).toEqual(['comes', 'field-error', 'from-above']);

        const motion = easing();
        try {
            said.value = false;
            await nextTick();
            await nextTick();
            expect([line()!.textContent, line()!.hasAttribute('inert')]).toEqual(['Kunne ikke lagre', true]);
            await motion.end();
            expect(line()).toBeNull();
        } finally {
            motion.stop();
        }
    });

    it('keeps the region of a status in the page before its words come, and takes no room without them', async () => {
        // A region that comes together with its words is passed over by many screen readers (WCAG 4.1.3).
        const said = ref<string | false>(false);
        const host = mountPage({
            render: () =>
                h(SaidLine as never, { text: said.value, role: 'status', class: 'map-ask', 'data-testid': 'note' }),
        });
        const region = host.querySelector('[role="status"]')!;
        expect([region.textContent, region.childElementCount]).toEqual(['', 0]);
        expect([...region.classList]).toEqual(['empty:absolute']);

        said.value = 'Kopiert';
        await nextTick();
        expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(region.isConnected).toBe(true);
        // What else it is given stands on the words, as it does on a line that is no region.
        const line = host.querySelector('[data-testid="note"]')!;
        expect([line.parentElement === region, line.textContent]).toEqual([true, 'Kopiert']);
        expect([...line.classList].sort()).toEqual(['comes', 'from-above', 'map-ask']);

        said.value = false;
        await nextTick();
        expect([region.isConnected, region.textContent]).toEqual([true, '']);
    });

    it.each(['alert', 'status'])(
        'is a new line when the same words come again before the last have gone (%s)',
        async (role) => {
            // A refusal that comes at once finds the last one on its way out. Turned round, the same paragraph is not read again.
            const said = ref<string | false>('Skriv et navn.');
            const tick = ref(0);
            const host = mountPage({
                render: () => h(SaidLine as never, { text: said.value, role, 'data-tick': tick.value }),
            });
            const lines = () => [...host.querySelectorAll('p')];
            const first = lines()[0]!;
            const motion = easing();
            try {
                for (let time = 0, last = first; time < 2; time++, last = lines()[0]!) {
                    said.value = false;
                    await nextTick();
                    await nextTick();
                    expect(lines()).toEqual([last]);
                    said.value = 'Skriv et navn.';
                    await nextTick();
                    expect(lines()).toHaveLength(1);
                    expect(lines()[0]).not.toBe(last);
                    expect([lines()[0]!.textContent, lines()[0]!.hasAttribute('inert')]).toEqual([
                        'Skriv et navn.',
                        false,
                    ]);
                }
                // The end of the old way out takes nothing with it, and a page drawn anew says nothing anew.
                const line = lines()[0]!;
                await motion.end();
                tick.value++;
                await nextTick();
                expect(lines()).toHaveLength(1);
                expect(lines()[0]).toBe(line);
            } finally {
                motion.stop();
            }
        },
    );
});
