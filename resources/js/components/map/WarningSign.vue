<script setup vapor lang="ts">
// The danger warnings' sign (R52), on the weather chip and in the forecast panel: a triangle in the level's colour, with a
// "!" or, for several warnings, their number. It is not read by itself: the button it stands in names the warnings and their
// levels. Its style is the chip's (`weather.css`), which is there before either shows it.
const props = withDefaults(defineProps<{ level: number; count?: number }>(), { count: 1 });
</script>

<template>
    <svg class="warning-sign" viewBox="0 0 24 24" :data-level="props.level" aria-hidden="true">
        <path class="warning-sign-shape" d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
        <text v-if="props.count > 1" x="12" y="18.5">{{ props.count }}</text>
        <path v-else class="warning-sign-mark" d="M12 9.5v4.5M12 17.5v.01" />
    </svg>
</template>
