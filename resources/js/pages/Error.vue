<script setup lang="ts">
// The Inertia error page: every HTTP error, including unknown URLs, renders through this
// component. The middleware supplies the header and translated errors. A minimal response
// without these props can still display the server's message.
import { Head } from '@inertiajs/vue3';
import { computed } from 'vue';
import WalkContours from '../components/WalkContours.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import SiteHeader from '../components/SiteHeader.vue';
import { useI18n, type LanguageLink } from '../i18n';
import { BROWSER_MAP } from '../map-address';

const props = defineProps<{
    languages?: LanguageLink[];
    error: {
        status: number;
        message: string;
    };
}>();

const { t, has, path } = useI18n();

const text = computed(() => {
    const key = `error.${props.error.status}`;
    if (has(key)) return t(key);
    return has('error.generic') ? t('error.generic') : props.error.message;
});
/** What the tab is called, as app.html wrote it: Inertia's own head has the framework's English reason. */
const title = computed(() => `${text.value.split('.')[0]} · TurLink`);
</script>

<template>
    <Head :title="title" />
    <div class="contour-page">
        <SiteHeader v-if="languages && has('nav.main')" :languages="languages" />
        <main class="flex flex-1 flex-col">
            <WalkContours>
                <span class="status-code">{{ error.status }}</span>
                <h1>{{ text }}</h1>
                <div v-if="has('nav.home')" class="row flex-wrap justify-center">
                    <a :href="path('/')" class="btn primary">
                        <AppIcon name="house" :size="19" />{{ t('nav.home') }}
                    </a>
                    <a v-if="error.status === 404 && has('nav.map')" :href="path(BROWSER_MAP)" class="btn outline">
                        <AppIcon name="map-pinned" :size="19" />{{ t('nav.map') }}
                    </a>
                </div>
            </WalkContours>
        </main>
    </div>
</template>
