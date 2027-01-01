<script setup vapor lang="ts">
// Each Inertia flash or settings save gets its own toast, including repeated messages.
// The first one waits until the page has faded in: a screen reader reads only what changes in a live region it already knows.
import { onBeforeUnmount, onMounted, watch } from 'vue';
import { SCREEN_MS } from '../../motion';
import AppToast from './AppToast.vue';
import { useToasts } from './toast';

const props = defineProps<{ text?: string | null; seconds?: number; occasion?: unknown }>();
const toasts = useToasts();

function announce() {
    if (props.text) toasts.show({ text: props.text }, props.seconds === undefined ? undefined : props.seconds * 1000);
    else toasts.dismiss();
}

let first: ReturnType<typeof setTimeout>;
onMounted(() => (first = setTimeout(announce, SCREEN_MS)));
watch([() => props.text, () => props.occasion], () => {
    clearTimeout(first);
    announce();
});
onBeforeUnmount(() => clearTimeout(first));
</script>

<template>
    <AppToast class="page-toasts" :messages="toasts.messages" />
</template>
