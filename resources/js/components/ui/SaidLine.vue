<script setup vapor lang="ts">
// A line that says what happened or what is wrong ("Copied", "No connection", a save that failed). `text` is what it says, and
// with nothing to say there is no line. It eases in and out (R43 of docs/map-screen.md) and keeps its words until it is gone.
// What else it is given, a role, a class or a test id, stands on its paragraph.
import { useTemplateRef } from 'vue';
import { useLeaving } from '../../motion';

const props = defineProps<{ text?: string | false | null }>();
const { shown, leaving } = useLeaving(() => props.text, useTemplateRef<HTMLElement>('line'));
</script>

<template>
    <p v-if="shown" ref="line" class="comes from-above" :inert="leaving">{{ shown }}</p>
</template>
