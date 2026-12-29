// The ways in: a labelled file picker that is also the drop zone, then the rows of the "Open GPX" panel: a route to
// draw, the example trip, and whatever the page puts first through the slot.
import { describe, expect, it, vi } from 'vite-plus/test';
import GpxOpener from '../../resources/js/components/GpxOpener.vue';
import en from '../../lang/en.json';
import { mountVapor, nextTick } from './mount';

function mountOpener(props: { dragging: boolean } = { dragging: false }, messages?: Record<string, string>) {
    const onFile = vi.fn();
    const onExample = vi.fn();
    const onDraw = vi.fn();
    const host = mountVapor(GpxOpener, { ...props, onFile, onExample, onDraw }, messages && { messages });
    return {
        host,
        onFile,
        onExample,
        onDraw,
        input: host.querySelector('input')!,
        example: host.querySelector<HTMLButtonElement>('[data-open="example"]')!,
        draw: host.querySelector<HTMLButtonElement>('[data-open="draw"]')!,
    };
}

describe('GpxOpener', () => {
    it('is a label around a real file input, so its name is the zone’s text and Tab and Enter work', () => {
        const { host, input } = mountOpener();

        const label = host.querySelector('label')!;
        expect(label.contains(input)).toBe(true);
        expect(input.type).toBe('file');
        expect(label.querySelector('strong')!.textContent).toBe('Velg GPX-fil');
        expect(label.querySelector('span')!.textContent).toBe('eller slipp filen her');
        // The input's name says what is shown, with a space between the two lines.
        expect(input.getAttribute('aria-label')).toBe('Velg GPX-fil eller slipp filen her');
        // Visually hidden, not removed from the tab order or the accessibility tree.
        expect(input.classList.contains('sr-only')).toBe(true);
        expect(input.tabIndex).toBeGreaterThanOrEqual(0);
        expect(input.hasAttribute('disabled')).toBe(false);
    });

    it('does not filter by type: a phone would grey out files it does not know', () => {
        expect(mountOpener().input.hasAttribute('accept')).toBe(false);
    });

    it('reports the chosen file and forgets the choice, so the same file can be chosen again', () => {
        const { input, onFile } = mountOpener();
        const file = new File(['<gpx/>'], 'trip.gpx');
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        let value = 'C:\\fakepath\\trip.gpx';
        Object.defineProperty(input, 'value', {
            get: () => value,
            set: (next: string) => {
                value = next;
            },
        });

        input.dispatchEvent(new Event('change', { bubbles: true }));

        expect(onFile).toHaveBeenCalledWith(file);
        expect(value).toBe('');
    });

    it('reports nothing when the picker is cancelled', () => {
        const { input, onFile } = mountOpener();
        Object.defineProperty(input, 'files', { value: [], configurable: true });

        input.dispatchEvent(new Event('change', { bubbles: true }));

        expect(onFile).not.toHaveBeenCalled();
    });

    it('has a row for the example trip, with a line about it under its name', () => {
        const { example, onExample, onDraw } = mountOpener();

        expect(example.type).toBe('button');
        expect(example.querySelector('span:not(.thumbnail)')!.firstChild!.textContent).toBe('Prøv eksempelturen');
        expect(example.querySelector('small')!.textContent).toBe('En kort tur på Trollstien');
        example.click();
        expect(onExample).toHaveBeenCalledTimes(1);
        expect(onDraw).not.toHaveBeenCalled();
    });

    it('has a row for a new route, which needs no file', () => {
        const { draw, onDraw, onFile, onExample } = mountOpener();

        expect(draw.type).toBe('button');
        expect(draw.textContent!.trim()).toBe('Lag en ny rute');
        draw.click();
        expect(onDraw).toHaveBeenCalledTimes(1);
        expect(onFile).not.toHaveBeenCalled();
        expect(onExample).not.toHaveBeenCalled();
    });

    it('draws only: the pictures in the rows are hidden from a screen reader', () => {
        const { host } = mountOpener();

        for (const picture of host.querySelectorAll('.open-list svg, .thumbnail, label svg')) {
            expect(picture.getAttribute('aria-hidden')).toBe('true');
        }
    });

    it('says what a drop will do while a file is dragged over the page', async () => {
        const { host } = mountOpener({ dragging: true });
        await nextTick();

        const label = host.querySelector('label')!;
        expect(label.textContent!.trim()).toBe('Slipp filen for å åpne den');
        expect(label.querySelector('input')!.getAttribute('aria-label')).toBe('Slipp filen for å åpne den');
        expect(label.classList.contains('over')).toBe(true);
    });

    it('speaks the language of the page', () => {
        const { host, example, draw } = mountOpener({ dragging: false }, en);

        expect(host.querySelector('label strong')!.textContent).toBe('Choose a GPX file');
        expect(host.querySelector('label span')!.textContent).toBe('or drop the file here');
        expect(host.querySelector('input')!.getAttribute('aria-label')).toBe('Choose a GPX file or drop the file here');
        expect(example.firstElementChild!.nextElementSibling!.firstChild!.textContent).toBe('Try the example trip');
        expect(draw.textContent!.trim()).toBe('Create a new route');
    });
});
