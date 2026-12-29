<script setup vapor lang="ts">
// The frame of every account screen: the site header over a photo of the landscape,
// the screen's panel (the default slot) placed on it, and the language links.
import type { LanguageLink } from '../i18n';
import LanguageSwitcher from './LanguageSwitcher.vue';
import SiteHeader from './SiteHeader.vue';

defineProps<{ languages: LanguageLink[] }>();
</script>

<template>
    <div class="account landscape">
        <SiteHeader />
        <main class="account-wrap wrap">
            <div class="account-panel">
                <slot />
            </div>
        </main>
        <footer class="wrap">
            <LanguageSwitcher :languages="languages" />
        </footer>
    </div>
</template>
