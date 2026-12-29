<script setup vapor lang="ts">
// One icon as inline SVG, drawn in the current text colour. Decoration only: it is hidden from
// screen readers, so the control it sits in needs a text or an `aria-label` of its own.
import { icons, type IconName } from '../../icons';

const props = withDefaults(defineProps<{ name: IconName; size?: number }>(), { size: 20 });
</script>

<template>
    <!-- The paths are our own file's (resources/icons.json), never a visitor's text. -->
    <svg
        aria-hidden="true"
        :width="props.size"
        :height="props.size"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        v-html="icons[props.name]"
    />
</template>
