<script setup lang="ts">
// The Inertia error page: every HTTP error, including unknown URLs, renders through this
// component (`HandleInertiaRequests::error_page`). The text is the `error.<status>` key, then
// `error.generic`; a page that did not send the error texts (a failure on a public page) shows
// the server's own message, with no header and no way home, because it has no text to name them with.
import { computed } from 'vue';
import WalkContours from '../components/WalkContours.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import SiteHeader from '../components/SiteHeader.vue';
import { useI18n } from '../i18n';

const props = defineProps<{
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
</script>

<template>
    <div class="contour-page">
        <SiteHeader v-if="has('nav.main')" />
        <main class="flex flex-1 flex-col">
            <WalkContours>
                <span class="status-code">{{ error.status }}</span>
                <h1>{{ text }}</h1>
                <div v-if="has('nav.home')" class="row flex-wrap justify-center">
                    <a :href="path('/')" class="btn primary">
                        <AppIcon name="house" :size="19" />{{ t('nav.home') }}
                    </a>
                    <a v-if="error.status === 404 && has('nav.map')" :href="path('/map')" class="btn outline">
                        <AppIcon name="map-pinned" :size="19" />{{ t('nav.map') }}
                    </a>
                </div>
            </WalkContours>
        </main>
    </div>
</template>
