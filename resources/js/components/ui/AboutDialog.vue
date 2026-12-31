<script setup vapor lang="ts">
// Help for the map and the GPX tool. The editor opens the example in place and keeps unsaved work
// in its tab when a visitor follows a link. Elsewhere the example is a link into the editor.
import { useI18n } from '../../i18n';
import AppDialog from './AppDialog.vue';
import AppIcon from './AppIcon.vue';
import LegalLinks from './LegalLinks.vue';

defineProps<{ open: boolean; example?: string }>();
defineEmits<{ close: [] }>();

const { t, path } = useI18n();
</script>

<template>
    <AppDialog :open="open" :title="t('nav.about')" @close="$emit('close')">
        <div class="tool-help">
            <div class="prose">
                <p>{{ t('nav.about_intro') }}</p>
                <h3>{{ t('nav.about_tool.title') }}</h3>
                <p>{{ t('nav.about_tool.text') }}</p>
            </div>
            <div class="prose">
                <a v-if="example" class="btn primary full" :href="`${path('/rediger-kart')}#example`">
                    <AppIcon name="circle-play" />{{ example }}
                </a>
                <slot />
                <a class="btn plain" :href="path('/om')" target="_blank" rel="noopener noreferrer">
                    {{ t('nav.about_questions') }}
                </a>
                <LegalLinks />
            </div>
        </div>
    </AppDialog>
</template>
