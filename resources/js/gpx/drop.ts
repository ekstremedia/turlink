// Dropping a file anywhere on the page opens it.
//
// The listeners are on the window, not on the drop zone: a file dropped a few pixels beside the
// zone would otherwise make the browser leave the page and show (or download) the file, and the
// visitor would lose whatever was open. Only drags that carry files are taken; text or a link
// dragged across the page behaves as it always did.
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;

/**
 * Counts how many elements a drag is inside. `dragenter` on the next element fires before
 * `dragleave` on the previous one, so the count is above zero for as long as the drag is over the
 * page and reaches zero only when it leaves. This does not lean on `relatedTarget`, which WebKit
 * leaves null on every boundary between elements, and which would make the highlight flicker off.
 */
export function createDragDepth() {
    let depth = 0;
    return {
        /** A drag entered an element; true while the drag is over the page. */
        enter: () => ++depth > 0,
        /** A drag left an element; true while the drag is still over the page. */
        leave: () => (depth = Math.max(0, depth - 1)) > 0,
        /** The drag ended (a drop): start counting from nothing. */
        reset: () => (depth = 0) > 0,
    };
}

/** Calls `onFile` with the first file dropped on the page. The returned flag is true while a file is dragged over it. */
export function useFileDrop(onFile: (file: File) => void): Ref<boolean> {
    const dragging = ref(false);
    const depth = createDragDepth();

    function enter(event: DragEvent) {
        if (carriesFiles(event)) dragging.value = depth.enter();
    }

    function over(event: DragEvent) {
        // Without this the browser refuses the drop and opens the file itself.
        if (carriesFiles(event)) event.preventDefault();
    }

    function leave(event: DragEvent) {
        if (carriesFiles(event)) dragging.value = depth.leave();
    }

    function drop(event: DragEvent) {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        dragging.value = depth.reset();
        const file = event.dataTransfer?.files[0];
        if (file) onFile(file);
    }

    onMounted(() => {
        window.addEventListener('dragenter', enter);
        window.addEventListener('dragover', over);
        window.addEventListener('dragleave', leave);
        window.addEventListener('drop', drop);
    });
    onBeforeUnmount(() => {
        window.removeEventListener('dragenter', enter);
        window.removeEventListener('dragover', over);
        window.removeEventListener('dragleave', leave);
        window.removeEventListener('drop', drop);
    });

    return dragging;
}
