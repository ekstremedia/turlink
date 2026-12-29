<script setup vapor lang="ts">
// The frame for the administrator password check: the site header over a photo of the landscape,
// with the screen’s panel (the default slot) placed on it.
import type { LanguageLink } from '../i18n';
import SiteHeader from './SiteHeader.vue';

defineProps<{ languages: LanguageLink[] }>();
</script>

<template>
    <div class="account landscape">
        <SiteHeader :languages="languages" />
        <main class="account-wrap wrap">
            <div class="account-panel">
                <slot />
            </div>
        </main>
    </div>
</template>
