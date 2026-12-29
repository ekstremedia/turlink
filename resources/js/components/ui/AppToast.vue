<script setup vapor lang="ts">
// Keep the live region mounted between messages. Mark a message silent where another region already announces
// the same change. The host places the stack and owns its messages through useToasts.
import { useTemplateRef } from 'vue';
import { useLeavingRows } from '../../motion-places';
import AppIcon from './AppIcon.vue';
import type { ToastMessage } from './toast';
import '../../../css/toast.css';

const props = defineProps<{ messages: readonly ToastMessage[] }>();
const drawn = useLeavingRows(
    () => props.messages,
    (message) => message.id,
    useTemplateRef<HTMLElement>('stack'),
);
</script>

<template>
    <div ref="stack" class="app-toasts" role="status" aria-atomic="false">
        <template v-for="{ row, leaving } in drawn" :key="row.id">
            <button
                v-if="row.openDialog"
                type="button"
                aria-haspopup="dialog"
                :data-row="row.id"
                class="app-toast comes"
                :inert="leaving"
                :data-testid="row.testid"
                @click="row.openDialog"
            >
                <span v-if="row.icon" class="app-toast-icon"><AppIcon :name="row.icon" :size="18" /></span>
                <span>{{ row.text }}</span>
                <AppIcon name="chevron-right" :size="18" />
            </button>
            <p
                v-else
                :aria-hidden="row.silent || undefined"
                :data-row="row.id"
                class="app-toast comes"
                :inert="leaving"
                :data-testid="row.testid"
            >
                <span v-if="row.icon" class="app-toast-icon"><AppIcon :name="row.icon" :size="18" /></span>
                <span>{{ row.text }}</span>
            </p>
        </template>
    </div>
</template>
