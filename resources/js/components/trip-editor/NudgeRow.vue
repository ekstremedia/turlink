<script setup vapor lang="ts">
// The four buttons that move what is chosen with single presses, for whoever cannot drag it, and before them how far a press
// moves it: a metre, or ten for a longer way. A file, a drawing and a recorded walk share the row and the length.
import { computed } from 'vue';
import { holdFocus, type Focusable } from '../../focus';
import { NUDGE_LARGE_M, NUDGE_M, type Direction, type Editing } from '../../gpx/editing';
import { useI18n } from '../../i18n';

const props = defineProps<{
    editing: Editing;
    disabled: boolean;
    /** Where the keyboard goes on when the buttons are off after a move (`focus.ts`). */
    instead: Focusable[];
    /** The names as the browser's own tooltips, where the panel draws none (`tips.ts`). */
    titled?: boolean;
}>();
const { t, number } = useI18n();
const { reach } = props.editing;

/** In the order of a compass, with the glyph each is written with. */
const ways: Array<{ direction: Direction; glyph: string }> = [
    { direction: 'west', glyph: '←' },
    { direction: 'north', glyph: '↑' },
    { direction: 'south', glyph: '↓' },
    { direction: 'east', glyph: '→' },
];
const other = computed(() => (reach.value === NUDGE_M ? NUDGE_LARGE_M : NUDGE_M));
const metres = computed(() => number(reach.value));
/** Begins with the words on the button, and says what a press does. */
const change = computed(() => t('gpx.edit.step_change', { metres: metres.value, next: number(other.value) }));

function lengthen() {
    reach.value = other.value;
    props.editing.say(t('gpx.edit.step', { metres: metres.value }), true);
}
</script>

<template>
    <div class="nudge-row">
        <button
            type="button"
            class="nudge-reach"
            data-edit="nudge-reach"
            :aria-label="change"
            :title="titled ? change : undefined"
            @click="lengthen"
        >
            {{ t('gpx.edit.step', { metres }) }}
        </button>
        <div class="nudge-ways">
            <button
                v-for="way in ways"
                :key="way.direction"
                type="button"
                class="square"
                :disabled="disabled"
                :aria-label="t(`gpx.edit.nudge.${way.direction}`, { metres })"
                :title="titled ? t(`gpx.edit.nudge.${way.direction}`, { metres }) : undefined"
                :data-edit="`nudge-${way.direction}`"
                @click="holdFocus($event.target, editing.nudge(way.direction, reach), instead)"
            >
                <span aria-hidden="true">{{ way.glyph }}</span>
            </button>
        </div>
    </div>
</template>
