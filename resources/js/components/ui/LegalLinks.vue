<script setup vapor lang="ts">
// Leave forms, unsaved GPX edits and active recordings in place while reading either document.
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
    </div>
</template>
