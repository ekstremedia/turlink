<script setup vapor lang="ts">
// The quiet page (`quiet.css`), the frame of Log in, Register and My profile: one photograph, a header with the brand and at most
// one link (the `link` slot), the page itself, and a footer line with what the page puts at its start (the `foot` slot), the
// languages and the theme. The page's own class says where the photograph and its veil lie (`login.css`, `profile.css`). The
// landing page is the same page as a plain view (resources/views/landing.html); the other account
// screens stand in `AccountShell`.
import '../../css/quiet.css';
import '../../css/flags.css';
import { useAccountHint } from '../account/hint';
import { useI18n, type LanguageLink } from '../i18n';
import LanguageDisclosure from './LanguageDisclosure.vue';
import BrandMark from './ui/BrandMark.vue';
import ThemeSwitch from './ui/ThemeSwitch.vue';

defineProps<{ languages: LanguageLink[] }>();
const { t, path } = useI18n();
useAccountHint();
</script>

<template>
    <div class="quiet">
        <header class="quiet-head wrap">
            <BrandMark :href="path('/')" :label="t('nav.home_label')" />
            <slot name="link" />
        </header>
        <main class="quiet-main wrap">
            <slot />
        </main>
        <footer class="quiet-foot wrap">
            <slot name="foot" />
            <div class="quiet-foot-end">
                <LanguageDisclosure :languages="languages" />
                <ThemeSwitch />
            </div>
        </footer>
    </div>
</template>
