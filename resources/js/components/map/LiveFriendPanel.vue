<script setup lang="ts">
// The open walk supplies the identity and metrics. No separate profile lookup or location snapshot.
import { computed, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { liveDistance } from '../../trips/live-distance';
import type { LiveFriends } from '../../trips/live-friends';
import { fixAge, type LiveWalk } from '../../trips/live-walk';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import { closeWeather, focusTestId, type ScreenUi } from './screen';

const props = defineProps<{ live: LiveFriends; ui: ScreenUi; ctl: Controller }>();
const { t, number } = useI18n();
const panel = useTemplateRef<HTMLElement>('panel');
let opener: HTMLElement | null = null;
function back() {
    return opener?.isConnected && !opener.closest('[inert]')
        ? opener
        : document.querySelector<HTMLElement>('[data-testid="map-canvas"]');
}

// Keep only the grant during the exit animation. Revocation takes the details away immediately.
const { shown, leaving } = useLeaving(() => props.live.state.profile, panel, back);
const walk = computed(() => shown.value && props.live.visibleFriend(shown.value));
const nameOf = ({ name, username }: LiveWalk) => name || username;
/** Whose panel it is, kept for when the walk has gone. */
let name = '';
const distance = computed(() => walk.value && liveDistance(props.live.state.trail, walk.value, number));
/** The panel is out of sight while a hint waits for a slow answer, and comes back with the focus it had. */
let focused = false;
watch(
    walk,
    (now) => {
        if (now) name = nameOf(now);
        if (!now) focused = !!panel.value?.contains(document.activeElement);
        else if (focused) {
            focused = false;
            if (document.activeElement === document.body) focusTestId('live-friend-close');
        }
    },
    { immediate: true },
);

// Friends, the finder and the forecast must all give the map back before the panel takes focus.
watch(
    () => props.live.state.profile,
    (grant, before) => {
        if (!grant) {
            // Closed by nobody here: the friend's walk went, and the map shows friends still. In words that say nothing of why.
            const { state, allowed, visibleFriend } = props.live;
            if (before && allowed() && !state.concealed && !visibleFriend(before))
                props.ui.say(t('map.live.gone', { name }));
            return;
        }
        const active = document.activeElement;
        opener =
            active instanceof HTMLElement && active.matches('.friend-pick')
                ? active
                : document.querySelector<HTMLElement>('[data-testid="map-friends"]');
        if (props.ui.friendsOpen) props.ui.friendsOpen = false;
        if (props.ui.weatherOpen) closeWeather(props.ui, false);
        if (props.ctl.state.panel === 'finder') props.ctl.openPanel('none');
        focusTestId('live-friend-close');
    },
    { immediate: true },
);
watch(
    () => props.ui.friendsOpen || props.ui.weatherOpen || props.ctl.state.panel === 'finder',
    (open) => {
        if (open && props.live.state.profile) props.live.dismiss();
    },
);
</script>

<template>
    <aside
        v-if="walk"
        ref="panel"
        class="live-profile comes from-left"
        :inert="leaving"
        :aria-label="t('map.live.profile')"
        data-testid="live-friend-profile"
    >
        <div class="live-identity">
            <span aria-hidden="true">{{ Array.from(walk.name.trim() || walk.username)[0] }}</span>
            <div>
                <h2>{{ nameOf(walk) }}</h2>
                <p>@{{ walk.username }}</p>
            </div>
            <button
                type="button"
                class="square"
                data-testid="live-friend-close"
                :aria-label="t('nav.close')"
                @click="live.dismiss()"
            >
                <AppIcon name="x" />
            </button>
        </div>
        <dl>
            <div v-if="distance">
                <dt><AppIcon name="route" :size="17" />{{ t('map.numbers.distance') }}</dt>
                <dd>{{ distance }}</dd>
            </div>
            <div>
                <dt><AppIcon name="clock-3" :size="17" />{{ t('map.live.last_position') }}</dt>
                <dd v-if="live.state.now && fixAge(walk)! >= 45">
                    {{ t('map.live.stale', { seconds: fixAge(walk)! }) }}
                </dd>
                <dd v-else>{{ t('map.live.age', { seconds: fixAge(walk)! }) }}</dd>
            </div>
        </dl>
        <SaidLine :text="live.state.disconnected && t('map.live.disconnected')" role="status" />
        <button
            type="button"
            class="btn primary"
            data-testid="live-friend-drive"
            :aria-disabled="live.state.rechecking"
            @click="live.drive(walk)"
        >
            <AppIcon name="map-pinned" />{{ t('map.live.drive') }}
        </button>
        <p class="live-destination"><AppIcon name="shield-check" :size="17" />{{ t('map.live.drive_note') }}</p>
    </aside>
</template>
