<script setup vapor lang="ts">
// Entry to the publication preview. A walk with changes needs a private save first.
import { computed } from 'vue';
import { useI18n } from '../i18n';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ save?: boolean; hint?: string; amending?: boolean }>();
const { t } = useI18n();
const label = computed(() =>
    props.amending ? t('gpx.picture.amend') : props.save ? t('gpx.picture.save_submit') : t('gpx.picture.submit'),
);
</script>

<template>
    <button type="button" class="btn outline publish" :title="hint || label" :aria-label="label" aria-haspopup="dialog">
        <AppIcon name="map-pinned" :size="18" />
        <span class="publish-long">{{ label }}</span>
        <span class="publish-short">{{
            amending
                ? t('gpx.picture.amend_short')
                : save
                  ? t('gpx.picture.save_publish_short')
                  : t('gpx.picture.publish_short')
        }}</span>
    </button>
</template>
