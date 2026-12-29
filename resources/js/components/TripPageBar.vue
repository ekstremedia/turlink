<script setup vapor lang="ts">
// The bar of the two trip pages (`/trips/{uuid}`, `/t/{code}`): the studio's toolbar with the brand, a divider, the page's name
// and, at the end, what the page offers (the slot: share, GPX, the map) and the theme switch. The same frame as the GPX tool's
// (`.toolbar` in studio.css) so that a trip looks the same wherever it is opened. No link to the profile: `/t/{code}` is a page
// for anyone, and `/trips/{uuid}` is the signed-in owner's.
import { useI18n } from '../i18n';
import BrandMark from './ui/BrandMark.vue';
import ThemeSwitch from './ui/ThemeSwitch.vue';

defineProps<{ title: string }>();
const { t, path } = useI18n();
</script>

<template>
    <header class="toolbar">
        <div class="bar-start">
            <BrandMark :href="path('/')" :label="t('nav.home_label')" />
            <span class="divider"></span>
            <strong>{{ title }}</strong>
        </div>
        <div class="bar-end">
            <slot />
            <ThemeSwitch />
        </div>
    </header>
</template>
