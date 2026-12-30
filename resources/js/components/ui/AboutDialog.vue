<script setup vapor lang="ts">
// The "About TurLink" dialog: what the site is, and a way into the GPX tool's example. The site's header (`SiteHeader.vue`) and
// the map's menu (`components/map/MapMenu.vue`) both open it; the parent owns `open` and hears every way of closing as `close`.
import { useI18n } from '../../i18n';
import AppDialog from './AppDialog.vue';
import AppIcon from './AppIcon.vue';
import LegalLinks from './LegalLinks.vue';

defineProps<{ open: boolean }>();
defineEmits<{ close: [] }>();

const { t, path } = useI18n();
</script>

<template>
    <AppDialog :open="open" :title="t('nav.about')" @close="$emit('close')">
        <div class="prose">
            <p>{{ t('nav.about_intro') }}</p>
            <h3>{{ t('nav.about_tool.title') }}</h3>
            <p>{{ t('nav.about_tool.text') }}</p>
            <a class="btn primary full" :href="`${path('/rediger-kart')}#example`"
                ><AppIcon name="circle-play" />{{ t('nav.example') }}</a
            >
            <LegalLinks />
        </div>
    </AppDialog>
</template>
