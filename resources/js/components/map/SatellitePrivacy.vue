<script setup vapor lang="ts">
// Explain what Satellite shares before the person chooses it. The full paragraph is a single tap target.
import { useI18n } from '../../i18n';

const { t, path } = useI18n();
</script>

<template>
    <p class="text-[0.8125rem]/4 text-muted">
        <a
            class="flex min-h-11 items-center"
            :href="path('/personvern') + '#satellite'"
            target="_blank"
            rel="noopener noreferrer"
        >
            <span>
                {{ t('map.layers.satellite_notice') }}
                <strong class="text-accent underline underline-offset-2">{{
                    t('map.layers.satellite_details')
                }}</strong>
            </span>
        </a>
    </p>
</template>
