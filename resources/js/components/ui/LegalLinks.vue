<script setup vapor lang="ts">
// Leave forms, unsaved GPX edits and active recordings in place while reading the documents. Accessibility is among them, because the
// map and the GPX tool have no footer where somebody could find it.
import { useI18n } from '../../i18n';

const { t, path } = useI18n();
</script>

<template>
    <div class="row flex-wrap justify-center">
        <a class="btn plain" :href="path('/personvern')" target="_blank" rel="noopener noreferrer">
            {{ t('nav.about_privacy') }}
        </a>
        <a class="btn plain" :href="path('/vilkar')" target="_blank" rel="noopener noreferrer">
            {{ t('nav.about_terms') }}
        </a>
        <a class="btn plain" :href="path('/tilgjengelighet')" target="_blank" rel="noopener noreferrer">
            {{ t('nav.about_accessibility') }}
        </a>
    </div>
</template>
