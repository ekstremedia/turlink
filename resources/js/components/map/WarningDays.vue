<script setup vapor lang="ts">
// The day whose avalanche warnings are drawn and read (R52): today, tomorrow and the day after, one of the three chosen. In
// the layers panel and in the opened warning, which show the same choice. Part of the page: it holds no warnings.
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import { dayNames, look, now } from '../../warnings/now';

const props = defineProps<{ day: 0 | 1 | 2; disabled?: boolean; testid: string }>();
const emit = defineEmits<{ day: [day: 0 | 1 | 2] }>();
const page = useI18n();
const { t } = page;

// The row may be put up with the layer off, when nothing else looks at the clock.
look();
const names = computed(() => dayNames(page, now.value));
</script>

<template>
    <div class="map-days" role="group" :aria-label="t('map.warnings.days')">
        <button
            v-for="(text, at) in names"
            :key="at"
            type="button"
            class="map-day"
            :data-testid="`${props.testid}-${at}`"
            :aria-pressed="props.day === at"
            :disabled="props.disabled"
            @click="emit('day', at as 0 | 1 | 2)"
        >
            {{ text }}
        </button>
    </div>
</template>
