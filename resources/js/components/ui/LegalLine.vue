<script setup vapor lang="ts">
// The two documents as one line of links in a form, from the form's own edge (`LegalLinks` is the pair of buttons of a menu).
// Each opens in a tab beside the form, which keeps what is written in it, and says so.
import { useI18n } from '../../i18n';

const { t, path } = useI18n();
</script>

<template>
    <p class="legal-line">
        <a :href="path('/personvern')" target="_blank" rel="noopener noreferrer"
            >{{ t('nav.about_privacy') }}<span class="sr-only">&nbsp;{{ t('nav.new_tab') }}</span></a
        >
        <a :href="path('/vilkar')" target="_blank" rel="noopener noreferrer"
            >{{ t('nav.about_terms') }}<span class="sr-only">&nbsp;{{ t('nav.new_tab') }}</span></a
        >
    </p>
</template>
