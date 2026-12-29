<script setup vapor lang="ts">
// The header's language and theme choices, in the same order as the plain views' partials/reading_tools.html.
import type { LanguageLink } from '../i18n';
import LanguageDisclosure from './LanguageDisclosure.vue';
import ThemeSwitch from './ui/ThemeSwitch.vue';

defineProps<{ languages: LanguageLink[] }>();
</script>

<template>
    <div class="reading-tools">
        <LanguageDisclosure :languages="languages" />
        <ThemeSwitch />
    </div>
</template>
