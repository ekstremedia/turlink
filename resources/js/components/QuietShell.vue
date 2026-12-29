<script setup vapor lang="ts">
// The account pages share the brand, a page-specific link and reading tools. Each page sets its own photo and veil.
import '../../css/quiet.css';
import { useAccountHint } from '../account/hint';
import { useI18n, type LanguageLink } from '../i18n';
import ReadingTools from './ReadingTools.vue';
import BrandMark from './ui/BrandMark.vue';

defineProps<{ languages: LanguageLink[]; summit?: boolean }>();
const { t, path } = useI18n();
useAccountHint();
</script>

<template>
    <div class="quiet" :class="{ summit }">
        <template v-if="summit">
            <div class="ridge sunset" aria-hidden="true"></div>
            <div class="ridge daylight" aria-hidden="true"></div>
            <div class="sun" aria-hidden="true"></div>
        </template>
        <header class="quiet-head wrap">
            <BrandMark :href="path('/')" :label="t('nav.home_label')" />
            <slot name="link" />
            <ReadingTools :languages="languages" />
        </header>
        <main class="quiet-main wrap">
            <slot />
        </main>
        <footer v-if="$slots.foot" class="quiet-foot wrap">
            <slot name="foot" />
        </footer>
    </div>
</template>
