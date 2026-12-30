<script setup vapor lang="ts">
// The two documents as one line of links in a form, from the form's own edge (`LegalLinks` is the pair of buttons of a menu).
// Each opens beside the form, which keeps what is written in it.
import { useI18n } from '../../i18n';

const { t, path } = useI18n();
</script>

<template>
    <p class="legal-line">
        <a :href="path('/personvern')" target="_blank" rel="noopener noreferrer">{{ t('nav.about_privacy') }}</a>
        <a :href="path('/vilkar')" target="_blank" rel="noopener noreferrer">{{ t('nav.about_terms') }}</a>
    </p>
</template>
