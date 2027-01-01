<script setup vapor lang="ts">
// The site header of every Vue page, the same as the landing page's (resources/views/landing.html): the
// brand, the main links, the account's links, and the language and theme, in the order of every other header. Plain links, because the landing page
// is not an Inertia page and a visit to it must load a document; the account pages are few and small.
//
// Which account links show is the document's business (`data-account` on <html>, set by the inline script
// from the hint this device keeps), so this header and the cacheable landing page decide the same way, with
// no flash. A page that knows who is visiting (every page of the `web` group shares `auth`) keeps that hint
// true. Below 1180 px the links are in a menu dialog, and "About TurLink" is a dialog at every width.
import { ref } from 'vue';
import { useAccountHint } from '../account/hint';
import { useI18n, type LanguageLink } from '../i18n';
import { BROWSER_MAP } from '../map-address';
import ReadingTools from './ReadingTools.vue';
import AboutDialog from './ui/AboutDialog.vue';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import BrandMark from './ui/BrandMark.vue';

defineProps<{ languages: LanguageLink[] }>();

const { t, path } = useI18n();
const menuOpen = ref(false);
const aboutOpen = ref(false);

useAccountHint();

/** About is opened from the menu too: one dialog at a time. */
function showAbout() {
    menuOpen.value = false;
    aboutOpen.value = true;
}
</script>

<template>
    <header class="mast wrap">
        <BrandMark :href="path('/')" :label="t('nav.home_label')" />
        <nav class="wide-nav" :aria-label="t('nav.main')">
            <a :href="path('/')">{{ t('nav.home') }}</a>
            <a :href="path(BROWSER_MAP)">{{ t('nav.map') }}</a>
            <a :href="path('/rediger-kart')">{{ t('nav.gpx') }}</a>
            <button type="button" @click="aboutOpen = true">{{ t('nav.about') }}</button>
        </nav>
        <div class="header-end">
            <a class="login when-guest" :href="path('/logg-inn')">{{ t('nav.login') }}</a>
            <a class="btn outline when-guest" :href="path('/opprett-konto')">{{ t('nav.register') }}</a>
            <a class="btn outline when-account" :href="path('/profil')"
                ><AppIcon name="circle-user-round" />{{ t('nav.profile') }}</a
            >
            <span class="divider"></span>
            <ReadingTools :languages="languages" />
            <button type="button" class="square burger" :aria-label="t('nav.open_menu')" @click="menuOpen = true">
                <AppIcon name="menu" :size="25" />
            </button>
        </div>
    </header>

    <AppDialog :open="menuOpen" :title="t('nav.menu')" @close="menuOpen = false">
        <nav class="stack" :aria-label="t('nav.menu')">
            <a :href="path('/')"><AppIcon name="house" />{{ t('nav.home') }}</a>
            <a :href="path(BROWSER_MAP)"><AppIcon name="map-pin" />{{ t('nav.map') }}</a>
            <a :href="path('/rediger-kart')"><AppIcon name="route" />{{ t('nav.gpx') }}</a>
            <button type="button" @click="showAbout"><AppIcon name="info" />{{ t('nav.about') }}</button>
            <a class="when-guest" :href="path('/logg-inn')"><AppIcon name="log-in" />{{ t('nav.login') }}</a>
            <a class="when-guest" :href="path('/opprett-konto')"><AppIcon name="user-plus" />{{ t('nav.register') }}</a>
            <a class="when-account" :href="path('/profil')"><AppIcon name="user-round" />{{ t('nav.profile') }}</a>
        </nav>
    </AppDialog>

    <AboutDialog :example="t('nav.example')" :open="aboutOpen" @close="aboutOpen = false" />
</template>
