<script setup vapor lang="ts">
// One weather symbol (`weather/symbol.ts`) at `size` px, or nothing for a code we have no drawing for. A mouse that rests on it
// is told what it means, as a tooltip. It is hidden from screen readers, so what it stands in says the weather in words. Its
// styles are in `weather.css`, which comes with the chip.
//
// Where the weather it shows becomes another, as when the map is moved, the old drawing goes out to the left and the new one
// comes in from the right (`weather.css`). A symbol that is new itself is just there.
import { shallowRef, useId, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { canMove } from '../../motion';
import { symbolWords } from '../../weather/model';
import { drawSymbol } from '../../weather/symbol';

const props = defineProps<{ code: string | undefined; size: number }>();
const i18n = useI18n();
const id = useId();
// A mask of each drawing's own: one shared by name with a hidden drawing would leave the others uncut or empty.
const draw = (turn: number) => ({ turn, shapes: drawSymbol(props.code, `wx-cut-${id}-${turn}`) });
const drawing = shallowRef(draw(0));
/** The drawing on its way out. */
const gone = shallowRef<string | null>(null);
/** The drawing came in place of another. */
const came = shallowRef(false);
const symbol = useTemplateRef<SVGElement>('symbol');

watch(
    () => props.code,
    () => {
        const { turn, shapes } = drawing.value;
        // Two codes can have one drawing: nothing is seen to change.
        if (draw(turn).shapes === shapes) return;
        const next = draw(turn + 1);
        came.value = !!shapes && !!next.shapes && canMove(symbol.value);
        gone.value = came.value ? shapes : null;
        drawing.value = next;
    },
);
</script>

<template>
    <span
        v-if="drawing.shapes"
        class="wx-symbol"
        :title="symbolWords(i18n, props.code) ?? undefined"
        aria-hidden="true"
    >
        <!-- Our own shapes (`weather/symbol.ts`), never the answer's text. -->
        <svg ref="symbol" viewBox="0 0 32 32" :width="props.size" :height="props.size">
            <g v-if="gone" :key="drawing.turn" class="wx-gone" @transitionend="gone = null" v-html="gone"></g>
            <g :key="drawing.turn" :class="{ 'wx-came': came }" v-html="drawing.shapes"></g>
        </svg>
    </span>
</template>
