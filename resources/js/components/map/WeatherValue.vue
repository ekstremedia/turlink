<script setup vapor lang="ts">
// One value of the forecast panel, or that it is unknown: a dash to see and a word to hear, never a 0.
import { useI18n } from '../../i18n';

const props = defineProps<{ value: string | null }>();
const { t } = useI18n();
</script>

<template>
    <template v-if="props.value !== null">{{ props.value }}</template>
    <template v-else>
        <span aria-hidden="true">–</span>
        <span class="sr-only">{{ t('weather.box.unknown') }}</span>
    </template>
</template>
