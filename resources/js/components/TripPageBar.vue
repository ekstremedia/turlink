<script setup vapor lang="ts">
// Trips and live walks use the GPX toolbar. Each page supplies the actions for its viewer.
import { useI18n, type LanguageLink } from '../i18n';
import ReadingTools from './ReadingTools.vue';
import BrandMark from './ui/BrandMark.vue';

defineProps<{ title: string; languages: LanguageLink[] }>();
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
            <ReadingTools :languages="languages" />
        </div>
    </header>
</template>
