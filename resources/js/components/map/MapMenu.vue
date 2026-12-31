<script setup vapor lang="ts">
// The menu a navbar's menu button opens (`map-menu-dialog`): a small pane that grows out of its button, and a modal dialog all
// the same (`AppDialog`, `pane`), so the focus stays in it and Escape and a press outside close it. For an account: Profile, GPX
// tool, Settings, About TurLink and Log out (R23's logout lives here: it sends what is queued first, and while a walk exists it
// asks the leave question before it ends it). For a guest: Log in, GPX tool, Settings and About. Under a rule are the four
// languages (`map-language-{code}`; the language is the address, so they are links and nothing is stored) and the theme. What is
// one press away already has no row: the brand is Home, the bar has Find routes and the navbar Friends; and a guest registers
// through Log in, which knows whether that is open. While a route is followed its bar has the place of Find routes, and on a
// phone the navbar is away with Friends: each is a row then. A link that leaves the page is asked about first while a walk is
// kept: that is the screen's one handler (`MapScreen.vue`).
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { androidMapIntent } from '../../map-intent';
import { changeLanguage } from '../../language';
import { useI18n, type LanguageLink } from '../../i18n';
import type { Controller } from '../../record/controller';
import AboutDialog from '../ui/AboutDialog.vue';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import ThemeSwitch from '../ui/ThemeSwitch.vue';
import RequestBadge from './RequestBadge.vue';
import { fetchRouteFinderAhead } from './route-finder-source';
import { waitingText, type ScreenUi } from './screen';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    languages: LanguageLink[];
    /** The navbar is away (R27): Friends is a row here. */
    friends: boolean;
    /** The route that is followed has the place of the actions: Find routes is a row here. */
    find: boolean;
}>();
const i18n = useI18n();
const { t, path } = i18n;

const state = props.ctl.state;
const android = /\bAndroid\b/i.test(navigator.userAgent);
const appLink = ref('');
const signedIn = computed(() => state.account.kind === 'account' || state.account.kind === 'offline');
const walking = computed(() => state.recorder.phase !== 'idle');

/** Current URL fragment, refreshed on open and `hashchange` so switching language keeps the map's view. */
const fragment = ref(location.hash);
const syncFragment = () => {
    fragment.value = location.hash;
    if (android) appLink.value = androidMapIntent(location);
};
watch(
    () => props.ui.menuOpen,
    (open) => {
        if (open) syncFragment();
    },
);
onMounted(() => window.addEventListener('hashchange', syncFragment));
onBeforeUnmount(() => window.removeEventListener('hashchange', syncFragment));

const languageHref = (href: string) => (fragment.value ? `${href.split('#')[0]}${fragment.value}` : href);

function close() {
    props.ui.menuOpen = false;
}
function openSettings() {
    close();
    props.ctl.openPanel('settings');
}
function openFinder() {
    close();
    props.ctl.openPanel('finder');
}
function openFriends() {
    close();
    props.ui.friendsOpener = 'map-friends';
    props.ui.friendsOpen = true;
}
function openAbout() {
    close();
    props.ui.aboutOpen = true;
}
/** Logging out ends a walk that exists, so it asks the leave question first, as a link away from the page does (R34). */
async function logout() {
    close();
    if (walking.value) {
        props.ui.returnTo = document.querySelector<HTMLElement>('[data-testid="map-menu"]');
        props.ui.leaving = { kind: 'logout' };
    } else await props.ctl.logout();
}
</script>

<template>
    <AppDialog :open="ui.menuOpen" :title="t('nav.menu')" pane @close="close">
        <nav data-testid="map-menu-dialog" :aria-label="t('nav.menu')">
            <a
                v-if="android && !walking && appLink"
                class="map-menu-row"
                :href="appLink"
                data-testid="map-menu-open-app"
                @click="close"
                ><AppIcon name="map-pin" />{{ t('map.menu.open_app') }}</a
            >
            <a v-if="signedIn" class="map-menu-row" :href="path('/profil')" data-testid="map-menu-profile"
                ><AppIcon name="user-round" />{{ t('nav.profile') }}</a
            >
            <a v-else class="map-menu-row" :href="path('/logg-inn')" data-testid="map-menu-login"
                ><AppIcon name="log-in" />{{ t('nav.login') }}</a
            >
            <button
                v-if="find"
                type="button"
                class="map-menu-row"
                data-testid="map-find"
                @pointerover="fetchRouteFinderAhead(path)"
                @focusin="fetchRouteFinderAhead(path)"
                @click="openFinder"
            >
                <AppIcon name="search" />{{ t('nav.find') }}
            </button>
            <button
                v-if="friends && state.account.kind === 'account'"
                type="button"
                class="map-menu-row"
                data-testid="map-friends"
                aria-haspopup="dialog"
                @click="openFriends"
            >
                <AppIcon name="users" />{{ t('map.menu.friends')
                }}<span v-if="state.account.me.badges.friend_requests" class="sr-only"
                    >, {{ waitingText(i18n, state.account.me.badges.friend_requests) }}</span
                >
                <RequestBadge :key="state.account.owner" :count="state.account.me.badges.friend_requests" />
            </button>
            <a
                v-if="state.account.kind === 'account'"
                class="map-menu-row"
                :href="path('/statistikk')"
                data-testid="map-menu-stats"
                ><AppIcon name="chart-spline" />{{ t('nav.stats') }}</a
            >
            <a class="map-menu-row" :href="path('/rediger-kart')" data-testid="map-menu-gpx"
                ><AppIcon name="route" />{{ t('nav.gpx') }}</a
            >
            <button type="button" class="map-menu-row" data-testid="map-menu-settings" @click="openSettings">
                <AppIcon name="sliders-horizontal" />{{ t('map.menu.settings') }}
            </button>
            <button type="button" class="map-menu-row" data-testid="map-menu-about" @click="openAbout">
                <AppIcon name="info" />{{ t('nav.about') }}
            </button>
            <button
                v-if="signedIn"
                type="button"
                class="map-menu-row"
                data-testid="map-menu-logout"
                :disabled="!ctl.canLogout()"
                @click="logout"
            >
                <AppIcon name="log-out" />{{ t('map.menu.logout') }}
            </button>
            <hr class="map-rule" />
            <div class="map-menu-foot">
                <div class="map-menu-languages" role="group" :aria-label="t('common.language')">
                    <a
                        v-for="language in languages"
                        :key="language.code"
                        :href="languageHref(language.href)"
                        :hreflang="language.code"
                        @click="changeLanguage($event, close)"
                        :lang="language.code"
                        :title="language.name"
                        :data-testid="`map-language-${language.code}`"
                        :aria-current="language.code === i18n.locale ? 'page' : undefined"
                        >{{ language.code.toUpperCase() }}<span class="sr-only">{{ ` ${language.name}` }}</span></a
                    >
                </div>
                <ThemeSwitch testid="map-theme" />
            </div>
        </nav>
    </AppDialog>
    <AboutDialog :example="t('nav.example')" :open="ui.aboutOpen" @close="ui.aboutOpen = false" />
</template>
