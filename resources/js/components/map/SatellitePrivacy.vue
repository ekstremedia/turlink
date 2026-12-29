<script setup vapor lang="ts">
// Reading about Esri leaves the consent prompt and the map open on either viewer.
import { useI18n } from '../../i18n';

const { t, path } = useI18n();
</script>

<template>
    <p>{{ t('map.layers.satellite_notice') }}</p>
    <a
        class="flex min-h-11 items-center font-bold text-accent underline underline-offset-4"
        :href="path('/privacy') + '#satellite'"
        target="_blank"
        rel="noopener noreferrer"
        >{{ t('map.layers.satellite_details') }}</a
    >
</template>
