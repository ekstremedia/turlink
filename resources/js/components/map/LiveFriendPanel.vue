<script setup lang="ts">
// The open walk supplies the identity and metrics. No separate profile lookup or location snapshot. Open or not, it tells who
// cannot see the map that a friend's walk has come to it or gone from it.
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { PANE_MS, useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { wayText } from '../../record/format';
import { liveDistance } from '../../trips/live-distance';
import type { LiveFriends } from '../../trips/live-friends';
import { fixAge, visibleWalks, type LiveWalk } from '../../trips/live-walk';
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
        : (document.querySelector<HTMLElement>('[data-testid="map-canvas"] canvas') ??
              document.querySelector<HTMLElement>('[data-testid="map-canvas"]'));
}

// Keep only the grant during the exit animation. Revocation takes the details away immediately.
const { shown, leaving } = useLeaving(() => props.live.state.profile, panel, back);
const walk = computed(() => shown.value && props.live.visibleFriend(shown.value));
const nameOf = ({ name, username }: LiveWalk) => name || username;
const distance = computed(() => walk.value && liveDistance(props.live.state.trail, walk.value, number));
/** The panel is out of sight while a hint waits for a slow answer, and comes back with the focus it had. */
let focused = false;
watch(
    walk,
    (now) => {
        if (!now) focused = !!panel.value?.contains(document.activeElement);
        else if (focused) {
            focused = false;
            if (document.activeElement === document.body) focusTestId('live-friend-close');
        }
    },
    { immediate: true },
);

// The walk can end while the panel waits out of sight. Then there is no panel left to hand its focus on.
watch(
    () => props.live.state.profile,
    (grant) => {
        if (grant || !focused) return;
        focused = false;
        if (document.activeElement === document.body) back()?.focus();
    },
);

// Friends, the finder and the forecast must all give the map back before the panel takes focus.
watch(
    () => props.live.state.profile,
    (grant) => {
        if (!grant) return;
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

/** The friends the map has shown, by friendship. One the person has hidden here is known, and not told of. */
const known = new Map<number, { name: string; hidden: boolean }>();
/** Who has come, heard and not shown: the marker is what is seen. */
const came = ref('');
/** Compares what the map shows with what it showed. Only after an answer: with none on its way out of a wait nothing is known. */
function compare() {
    const { live } = props;
    const { concealed, rendererFailed, hidden } = live.state;
    if (!live.allowed() || concealed || rendererFailed) return;
    const shown = new Map(
        visibleWalks(live)
            .filter((one) => one.position)
            .map((one) => [one.friendship_id, nameOf(one)]),
    );
    const away = new Set([...hidden.values()].map((grant) => grant.friendship_id));
    for (const [id, friend] of known) {
        if (shown.has(id)) continue;
        if (away.has(id)) friend.hidden = true;
        else {
            known.delete(id);
            // In words that say nothing of why.
            if (!friend.hidden) props.ui.say(t('map.live.gone', { name: friend.name }));
            came.value = '';
        }
    }
    const fresh = [...shown].filter(([id]) => !known.has(id)).map(([, name]) => name);
    for (const [id, name] of shown) known.set(id, { name, hidden: false });
    for (const id of away) if (!known.has(id)) known.set(id, { name: '', hidden: true });
    if (fresh.length) came.value = t('map.live.came', { name: fresh.join(', ') });
}
// This comes with the first friend: its region has to stand there a moment before it has words.
let first: ReturnType<typeof setTimeout> | undefined;
onMounted(() => (first = setTimeout(compare, PANE_MS)));
onBeforeUnmount(() => clearTimeout(first));
watch(
    () => [props.live, props.live.state.answered] as const,
    ([live], [before]) => {
        // Another viewer's friends are not these.
        if (live !== before) known.clear();
        compare();
    },
    { flush: 'post' },
);

/** Where the friend is, for who cannot see it: the nearest name on the map, or the coordinates. */
const where = computed(() => {
    const { place } = props.live.state;
    if (!place || place.source !== walk.value?.source) return '';
    const degrees = (value: number) => number(value, { maximumFractionDigits: 3 });
    return place.near
        ? t('map.live.place.near', { distance: wayText(place.near.awayM, number), place: place.near.name })
        : t('map.live.place.at', { lat: degrees(place.at[1]), lon: degrees(place.at[0]) });
});
</script>

<template>
    <p class="sr-only" role="status" data-testid="live-friend-came">{{ came }}</p>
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
        <p v-if="where" class="sr-only" data-testid="live-friend-place">{{ where }}</p>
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
