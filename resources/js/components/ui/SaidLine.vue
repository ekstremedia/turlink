<script setup vapor lang="ts">
// A line that says what happened or what is wrong ("Copied", "No connection", a save that failed). `text` is what it says, and
// with nothing to say there is no line. It eases in and out (R43 of docs/map-screen.md) and keeps its words until it is gone.
// What else it is given, a class or a test id, stands on its paragraph.
//
// Use it for every sentence a screen reader should read as it comes, instead of `<p v-if="…" role="status">`:
//
//     <SaidLine :text="copied && words" role="status" class="case-note" />
//
// Many screen readers pass over a live region that is born with its words. So `role="status"` stands on a box that is there from
// the start, and takes no room while it is empty. Keep the line itself out of a `v-if` that turns with its words, and its
// buttons beside it. An `alert` is read as it is added, and needs no box. Words that are never seen need no `SaidLine`, only a
// paragraph that stays: `<p class="sr-only" role="status">{{ … }}</p>`.
//
// The same words said twice are heard twice, also when the second come while the first still ease out: words that were away are
// a new paragraph, since a screen reader passes over an old one that turns round. So a form takes its message away before each
// try, and one that has its answer at once waits for `nextTick()` in between: words set again in the same turn were never away.
import { ref, useTemplateRef, watch } from 'vue';
import { useLeaving } from '../../motion';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ text?: string | false | null; role?: 'status' | 'alert' }>();
const { shown, leaving } = useLeaving(() => props.text, useTemplateRef<HTMLElement>('line'));
/** Counts the times there was something to say after nothing. */
const time = ref(0);
watch(
    () => props.text,
    (now, before) => {
        if (now && !before) time.value++;
    },
);
</script>

<template>
    <div v-if="role === 'status'" role="status" class="empty:absolute">
        <p v-if="shown" :key="time" ref="line" v-bind="$attrs" class="comes from-above" :inert="leaving">{{ shown }}</p>
    </div>
    <p v-else-if="shown" :key="time" ref="line" v-bind="$attrs" :role="role" class="comes from-above" :inert="leaving">
        {{ shown }}
    </p>
</template>
