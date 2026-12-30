<script setup vapor lang="ts">
// The map's navbar (`map-header`), the compact variant of the site's: the brand (a link to the landing page), My position,
// Friends for an account, reviews for admins, language, theme and menu. From 744 px the action or recording bar stands between the brand and the
// rest (`map.css` puts it there; in the document it is the element after this one). Friends counts visible walkers separately
// from requests waiting (R7). Trips shared with the person are counted on Find routes (`MapDock.vue`), so the menu's button
// carries nothing. In full screen the navbar has slid out over the top and is `inert`. The site's
// other pages keep `SiteHeader.vue`.
//
// While a route is followed on a phone (`bare`, R27) the map has the navbar's place too, and the menu's button stands alone on it
// at the top right: My position is one of the tools then, and Friends is a row of the menu.
import { computed, useTemplateRef, watch } from 'vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import ReadingTools from '../ReadingTools.vue';
import AppIcon from '../ui/AppIcon.vue';
import BrandMark from '../ui/BrandMark.vue';
import LocateButton from './LocateButton.vue';
import RequestBadge from './RequestBadge.vue';
import { waitingText, type ScreenUi } from './screen';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    reviewing: boolean;
    bare: boolean;
    languages: LanguageLink[];
}>();
const away = computed(() => props.ui.fullscreen || props.bare);
const alone = useTemplateRef<HTMLElement>('alone');
const { shown: menu, leaving } = useLeaving(() => props.bare && !props.ui.fullscreen, alone);
const i18n = useI18n();
const { t, path } = i18n;

const walking = computed(() => props.ctl.state.live?.positions?.size ?? 0);
const liveLabel = computed(() => t('map.menu.friends_live', { count: i18n.number(walking.value) }));
const reviews = computed(() => {
    const account = props.ctl.state.account;
    return account.kind === 'account' && account.me.admin === true ? (account.me.badges.pending_reviews ?? 0) : null;
});
const reviewLabel = computed(
    () => t('map.menu.admin_reviews') + (reviews.value ? ' (' + i18n.number(reviews.value) + ')' : ''),
);
const requests = computed(() => {
    const account = props.ctl.state.account;
    return account.kind === 'account' ? account.me.badges.friend_requests : 0;
});

// A count carries no sender identity. Open the verified list and let the recipient choose.
function openRequests() {
    props.ui.fullscreen = false;
    props.ui.friendsOpener = 'friend-request-toast';
    props.ui.friendsOpen = true;
}

// The closed panel needs only the verified count. An open one announces new activity itself.
watch(
    [() => props.ctl.state.account, requests, () => props.ui.friendsOpen],
    ([account, count, open], [previous, before]) => {
        if (account !== previous) return;
        const added = count - before;
        if (open || added < 0) {
            props.ui.toasts.dismiss((message) => message.testid === 'friend-request-toast');
        } else if (added > 0) {
            props.ui.say(
                added === 1 ? t('map.menu.request_one') : t('map.menu.requests', { count: i18n.number(added) }),
                'friend-request-toast',
                { icon: 'users', openDialog: openRequests },
            );
        }
    },
);
</script>

<template>
    <header class="map-header" :class="{ moderator: reviews !== null }" data-testid="map-header" :inert="away">
        <BrandMark :href="path('/')" :label="t('nav.home_label')" data-testid="map-home" />
        <div class="map-header-end">
            <LocateButton v-if="!reviewing" :ctl="ctl" :away="away" />
            <button
                v-if="ctl.state.account.kind === 'account'"
                type="button"
                class="ctl"
                :data-testid="away ? undefined : 'map-friends'"
                aria-haspopup="dialog"
                @click="
                    ui.friendsOpener = 'map-friends';
                    ui.friendsOpen = true;
                "
            >
                <AppIcon name="users" :size="22" />
                <RequestBadge :key="ctl.state.account.owner" :count="requests" data-testid="map-friends-badge" />
                <span
                    v-if="walking"
                    class="map-badge map-live-count comes"
                    data-testid="map-friends-live"
                    aria-hidden="true"
                    :title="liveLabel"
                    >{{ i18n.number(walking) }}</span
                >
                <!-- The name is in the content, not an `aria-label`, which would replace the
                     count a screen reader should hear. -->
                <span class="sr-only"
                    >{{ t('map.menu.friends') }}<template v-if="walking">, {{ liveLabel }}</template
                    ><template v-if="requests">, {{ waitingText(i18n, requests) }}</template>
                </span>
            </button>
            <a
                v-if="reviews !== null && ctl.state.account.kind === 'account'"
                class="ctl row map-admin"
                :href="path('/admin/turforslag')"
                data-testid="map-admin"
                :title="reviewLabel"
                :aria-label="reviewLabel"
            >
                <AppIcon name="shield-check" :size="22" />
                <RequestBadge :key="ctl.state.account.owner" :count="reviews" data-testid="map-admin-badge" />
            </a>
            <ReadingTools :languages="languages" />
            <button
                type="button"
                class="ctl"
                :data-testid="bare ? undefined : 'map-menu'"
                aria-haspopup="dialog"
                :title="t('nav.open_menu')"
                @click="ui.menuOpen = true"
            >
                <AppIcon name="menu" :size="24" />
                <span class="sr-only">{{ t('nav.open_menu') }}</span>
            </button>
        </div>
    </header>
    <button
        v-if="menu"
        ref="alone"
        type="button"
        class="map-menu-alone glass comes from-above"
        :inert="leaving"
        :data-testid="bare ? 'map-menu' : undefined"
        aria-haspopup="dialog"
        :title="t('nav.open_menu')"
        @click="ui.menuOpen = true"
    >
        <AppIcon name="menu" :size="22" />
        <RequestBadge v-if="ctl.state.account.kind === 'account'" :key="ctl.state.account.owner" :count="requests" />
        <span class="sr-only"
            >{{ t('nav.open_menu') }}<template v-if="requests">, {{ waitingText(i18n, requests) }}</template></span
        >
    </button>
</template>
