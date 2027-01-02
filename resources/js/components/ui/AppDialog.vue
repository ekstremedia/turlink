<script setup vapor lang="ts">
// A modal dialog with a title and a close button: the browser's own <dialog>, so the page behind
// it is inert, focus stays inside, Escape closes it and focus returns to where it was. The parent
// owns `open`; the dialog reports every way of closing (the button, Escape, a click outside) as
// `close` and never closes itself behind the parent's back. As a `pane` it is drawn as a small menu under the button that opened
// it, by the page's own stylesheet: no title bar (the title is its name for a screen reader) and no ground of its own.
import { nextTick, onMounted, useId, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { canMove, settled } from '../../motion';
import AppIcon from './AppIcon.vue';

const props = defineProps<{ open: boolean; title: string; pane?: boolean }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const titleId = useId();
const dialog = useTemplateRef<HTMLDialogElement>('dialog');

/** Whether a closed dialog stays drawn, over the page, until it has faded (`overlay` in base.css). Not in Safari or Firefox. */
const fadesByItself = () => globalThis.CSS?.supports?.('overlay', 'auto') ?? true;
/** Counts the turns, so that a way out that was interrupted does not end a later one. */
let turn = 0;
let pressedOutside: number | null = null;
let releasedOutside = false;

/**
 * The way out where the browser takes a closed dialog away at once: it is closed all the same, so the page behind it answers and
 * the focus is back, and is shown a last time as a popover, which is over the page and holds nothing up. base.css fades it.
 */
async function fade(element: HTMLDialogElement) {
    if (fadesByItself() || !canMove(element)) return;
    const mine = turn;
    element.popover = 'manual';
    element.showPopover();
    await settled(element);
    if (mine === turn) element.popover = null;
}

function sync() {
    const element = dialog.value;
    if (!element) return;
    turn++;
    pressedOutside = null;
    releasedOutside = false;
    // Wanted again while it fades: a popover cannot be made modal.
    if (element.popover) element.popover = null;
    // Closed, it is drawn until it has faded (base.css): out of reach from the first frame. Before `showModal`, which looks for
    // something to focus and finds nothing in an inert dialog.
    element.inert = !props.open && !element.open;
    if (element.open === props.open) return;
    if (props.open) {
        // A button a finger pressed shows no ring, and neither shall the first one here, which Safari gives one for the focus the
        // dialog puts on it. The first key brings it (`onKeydown`).
        element.toggleAttribute('data-pressed', !document.activeElement?.matches(':focus-visible'));
        return element.showModal();
    }
    element.close();
    element.inert = true;
    void fade(element);
}
onMounted(sync);
watch(() => props.open, sync);

/**
 * Escape closes the element by itself; the parent must hear of it, or `open` would stay true. The parent owns `open`: when it
 * answers with a step back inside the same dialog (the map's discard question) and keeps it open, the element is shown again
 * rather than left closed behind a state that says it is open.
 */
function onClose() {
    // A queued close event can arrive after the user has reopened the dialog.
    if (!props.open || dialog.value?.open) return;
    emit('close');
    void nextTick(sync);
}

/**
 * Escape, before the browser closes the element: the parent must hear of it before focus returns to the button behind it,
 * otherwise a quick second press sees `open` still true and is lost. A browser that skips `cancel` after a prevented Escape
 * still closes the element and falls through to `onClose`.
 */
function onCancel(event: Event) {
    if (event.target !== dialog.value) return;
    event.preventDefault();
    emit('close');
}

function onKeydown() {
    dialog.value?.removeAttribute('data-pressed');
}

/** The browser targets the dialog for its padding, its backdrop and a selection that ends outside. */
function outside(event: MouseEvent) {
    const element = dialog.value;
    if (!element || event.target !== element) return false;
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
}

function press(event: PointerEvent) {
    releasedOutside = false;
    pressedOutside = outside(event) ? event.pointerId : null;
}
function release(event: PointerEvent) {
    releasedOutside = pressedOutside === event.pointerId && outside(event);
    pressedOutside = null;
}
function onClick(event: MouseEvent) {
    const dismiss = releasedOutside && event.detail < 2 && outside(event);
    pressedOutside = null;
    releasedOutside = false;
    if (dismiss) emit('close');
}
</script>

<template>
    <dialog
        ref="dialog"
        :class="{ pane }"
        :aria-label="pane ? title : undefined"
        :aria-labelledby="pane ? undefined : titleId"
        @cancel="onCancel"
        @close="onClose"
        @pointerdown="press"
        @pointerup="release"
        @pointercancel="pressedOutside = null"
        @click="onClick"
        @keydown="onKeydown"
    >
        <div v-if="!pane" class="modal-head">
            <h2 :id="titleId">{{ title }}</h2>
            <button type="button" class="square" :aria-label="t('nav.close')" @click="emit('close')">
                <AppIcon name="x" />
            </button>
        </div>
        <slot />
    </dialog>
</template>
