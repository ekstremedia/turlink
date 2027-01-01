<script setup vapor lang="ts">
// What the opened warning says while its text is fetched, what it says where there is none (`instead`), and, for a screen reader
// alone, that the text has come after a wait: who does not see it turn up would go on waiting for a danger warning. The box is
// there before its words and stays, or they would not be read out (`ui/SaidLine.vue`). In `WarningSheet.vue` and its parts.
import { ref, watch } from 'vue';
import { useI18n } from '../../i18n';

const props = defineProps<{
    waiting: boolean;
    /** Why there is no text, and in what words: it could not be had, the warning is called off, or nothing is known. */
    instead?: readonly [why: 'no-text' | 'gone' | 'unknown', words: string] | false;
}>();
const { t } = useI18n();

const waited = ref(false);
watch(
    () => props.waiting,
    (waiting) => waiting && (waited.value = true),
    { immediate: true },
);
</script>

<template>
    <div role="status">
        <p
            v-if="props.instead"
            :class="{ 'warning-change': props.instead[0] === 'gone' }"
            :data-testid="`map-warning-${props.instead[0]}`"
        >
            {{ props.instead[1] }}
        </p>
        <p v-else-if="props.waiting" class="warning-quiet">{{ t('warnings.loading') }}</p>
        <p v-else-if="waited" class="sr-only">{{ t('warnings.loaded') }}</p>
    </div>
</template>
