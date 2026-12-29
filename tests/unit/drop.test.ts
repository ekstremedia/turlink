// Dragging a file over the page: when the highlight is on, and when it goes off again.
import { createApp, defineComponent, h, nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createDragDepth, useFileDrop } from '../../resources/js/gpx/drop';

describe('createDragDepth', () => {
    it('stays on while the drag moves from one element to the next', () => {
        const depth = createDragDepth();

        // The next element's `dragenter` comes before the previous one's `dragleave`.
        expect(depth.enter()).toBe(true);
        expect(depth.enter()).toBe(true);
        expect(depth.leave()).toBe(true);
        expect(depth.enter()).toBe(true);
        expect(depth.leave()).toBe(true);
    });

    it('goes off when the drag leaves the page', () => {
        const depth = createDragDepth();
        depth.enter();
        depth.enter();

        expect(depth.leave()).toBe(true);
        expect(depth.leave()).toBe(false);
    });

    it('never counts below nothing, so one stray leave cannot break the next drag', () => {
        const depth = createDragDepth();

        expect(depth.leave()).toBe(false);
        expect(depth.enter()).toBe(true);
        expect(depth.leave()).toBe(false);
    });

    it('starts from nothing after a drop', () => {
        const depth = createDragDepth();
        depth.enter();
        depth.enter();

        expect(depth.reset()).toBe(false);
        expect(depth.enter()).toBe(true);
        expect(depth.leave()).toBe(false);
    });
});

describe('useFileDrop', () => {
    let app: ReturnType<typeof createApp> | undefined;
    afterEach(() => {
        app?.unmount();
        app = undefined;
    });

    /** Mounts a component that uses the hook and shows its flag, and returns what the test needs. */
    function mountHook() {
        const onFile = vi.fn();
        const host = document.createElement('div');
        app = createApp(
            defineComponent({
                setup() {
                    const dragging = useFileDrop(onFile);
                    return () => h('p', dragging.value ? 'on' : 'off');
                },
            }),
        );
        app.mount(host);
        return { host, onFile };
    }

    /** A drag event on `target`, carrying files unless told otherwise. WebKit's `relatedTarget` is always null. */
    function drag(type: string, target: EventTarget, types = ['Files'], files: File[] = []) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: { types, files } });
        Object.defineProperty(event, 'relatedTarget', { value: null });
        target.dispatchEvent(event);
        return event;
    }

    it('keeps the highlight while the drag crosses elements, as WebKit reports it, and drops it on leaving', async () => {
        const { host } = mountHook();
        const heading = document.createElement('h1');
        const paragraph = document.createElement('p');
        document.body.append(heading, paragraph);

        drag('dragenter', heading);
        await nextTick();
        expect(host.textContent).toBe('on');

        // Across the boundary: enter the next element, then leave the previous one (relatedTarget null).
        drag('dragenter', paragraph);
        drag('dragleave', heading);
        await nextTick();
        expect(host.textContent).toBe('on');

        drag('dragleave', paragraph);
        await nextTick();
        expect(host.textContent).toBe('off');
        heading.remove();
        paragraph.remove();
    });

    it('turns the highlight off on a drop, and opens the file', async () => {
        const { host, onFile } = mountHook();
        const file = new File(['x'], 'a.gpx');

        drag('dragenter', document.body);
        const event = drag('drop', document.body, ['Files'], [file]);
        await nextTick();

        expect(event.defaultPrevented).toBe(true);
        expect(onFile).toHaveBeenCalledWith(file);
        expect(host.textContent).toBe('off');
    });

    it('ignores a drag that carries text, not files', async () => {
        const { host } = mountHook();

        drag('dragenter', document.body, ['text/plain']);
        const over = drag('dragover', document.body, ['text/plain']);
        await nextTick();

        expect(host.textContent).toBe('off');
        expect(over.defaultPrevented).toBe(false);
    });
});
