<script setup vapor lang="ts">
// A single slider keeps even the smallest sections reachable with the keyboard and by sliding a finger.
import { computed, onBeforeUnmount } from 'vue';
import { useI18n } from '../../i18n';
import type { Part } from '../../routes/parts';

const props = defineProps<{ parts: Part[]; current: Part; reading: string; pointed?: number | null }>();
const emit = defineEmits<{ point: [id: number | null]; choose: [id: number] }>();
const { t } = useI18n();
const at = computed(() => props.parts.indexOf(props.current));

function key(e: KeyboardEvent) {
    const last = props.parts.length - 1;
    let index = at.value;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') index++;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') index--;
    else if (e.key === 'Home') index = 0;
    else if (e.key === 'End') index = last;
    else return;
    e.preventDefault();
    clear();
    emit('choose', props.parts[Math.max(0, Math.min(index, last))]!.section);
}

// Read the actual unequal widths. Each gap belongs to the nearer mark, across the full height of the control.
function section(e: PointerEvent) {
    const marks = (e.currentTarget as HTMLElement).children;
    const gap = props.parts.length > 24 ? 0 : 3;
    let low = 0;
    let high = props.parts.length - 1;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (e.clientX <= marks[mid]!.getBoundingClientRect().right + gap / 2) high = mid;
        else low = mid + 1;
    }
    return props.parts[low]!.section;
}
let pointed: number | null = null;
function clear() {
    if (pointed !== null) emit('point', null);
    pointed = null;
}
onBeforeUnmount(clear);
function point(e: PointerEvent) {
    if (!e.isPrimary || (e.type === 'pointerdown' && e.button !== 0)) return;
    if (e.type === 'pointerdown') (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const id = section(e);
    if (id !== pointed) emit('point', id);
    pointed = id;
}
function choose(e: PointerEvent) {
    if (!(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) return;
    clear();
    emit('choose', section(e));
}
</script>

<template>
    <div
        class="route-strip"
        :class="{ continuous: parts.length > 24 }"
        :style="{ '--part-count': parts.length }"
        data-testid="route-part-strip"
        role="slider"
        tabindex="0"
        :aria-label="t('routes.parts.label')"
        aria-valuemin="1"
        :aria-valuemax="parts.length"
        :aria-valuenow="at + 1"
        :aria-valuetext="reading"
        @keydown="key"
        @pointerdown.stop="point"
        @pointermove="point"
        @pointerup.stop="choose"
        @pointercancel.stop="clear"
        @pointerleave="clear"
        @blur="clear"
    >
        <span
            v-for="part in parts"
            :key="part.section"
            :class="{ current: part.section === current.section, pointed: part.section === props.pointed }"
            :style="{ flexGrow: Math.pow(part.length_m, 0.7) }"
        ></span>
    </div>
</template>
