<script setup vapor lang="ts">
// Each Inertia flash or settings save gets its own toast, including repeated messages.
// Add the first one after mount so the live region is ready to announce it.
import { onMounted, watch } from 'vue';
import AppToast from './AppToast.vue';
import { useToasts } from './toast';

const props = defineProps<{ text?: string | null; seconds?: number; occasion?: unknown }>();
const toasts = useToasts();

function announce() {
    if (props.text) toasts.show({ text: props.text }, props.seconds === undefined ? undefined : props.seconds * 1000);
    else toasts.dismiss();
}

onMounted(announce);
watch([() => props.text, () => props.occasion], announce);
</script>

<template>
    <AppToast class="page-toasts" :messages="toasts.messages" />
</template>
