<script setup lang="ts">
// The map authorizes a position independently of the friendship and of the selected trail.
import { computed } from 'vue';
import { useI18n } from '../i18n';
import { liveDistance } from '../trips/live-distance';
import type { LiveFriends } from '../trips/live-friends';
import { fixAge, type LiveWalk } from '../trips/live-walk';
import type { Friendship } from '../trips/friends';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ live: LiveFriends; walk: LiveWalk; friend: Friendship; disabled: boolean }>();
const emit = defineEmits<{ show: [source: string] }>();
const i18n = useI18n();
const { t } = i18n;
const state = computed(() => props.live.state);
const initial = computed(() => Array.from(props.friend.name.trim() || props.friend.username)[0]);
const located = computed(() => props.live.positions?.get(props.friend.id) === props.walk.source);
const checking = computed(() => state.value.rechecking && !state.value.failed);
const showLabel = computed(() =>
    state.value.focused?.source === props.walk.source ? t('friends.live_recenter') : t('friends.live_show'),
);
const age = computed(() => state.value.now && fixAge(props.walk));
const label = (action: string) => [action, props.friend.name, '@' + props.friend.username].join(' ');
</script>

<template>
    <div class="friend-walk">
        <button
            v-if="located"
            type="button"
            class="friend-text friend-profile"
            :data-initial="initial"
            :data-testid="`friend-profile-${friend.id}`"
            :disabled="disabled"
            @click="live.pick(walk)"
        >
            <strong>{{ friend.name }}</strong>
            <small>@{{ friend.username }}</small>
        </button>
        <div v-else class="friend-text" :data-initial="initial">
            <strong>{{ friend.name }}</strong>
            <small>@{{ friend.username }}</small>
        </div>
        <!-- The fix and distance disappear on a slow check. The controls stay put but cannot use an old grant. -->
        <div class="friend-fix" :data-testid="located ? `friend-online-${friend.id}` : undefined">
            <template v-if="located">
                <span class="friend-online">
                    {{ i18n.has('friends.live_online') ? t('friends.live_online') : t('friends.live_walks') }}
                </span>
                <span class="friend-metrics">
                    <span class="live-distance">{{ liveDistance(state.trail, walk, i18n.number) }}</span>
                    <span v-if="age != null">{{
                        age >= 45 ? t('map.live.stale', { seconds: age }) : t('map.live.age', { seconds: age })
                    }}</span>
                </span>
            </template>
            <span v-else>{{ checking ? t('friends.loading') : t('friends.live_missing') }}</span>
        </div>
        <div v-if="located || (checking && walk.position)" class="friend-directions">
            <button
                type="button"
                class="btn plain friend-map"
                :data-testid="`friend-show-${friend.id}`"
                :aria-label="label(showLabel)"
                :disabled="disabled || !live.canShow()"
                :aria-disabled="checking"
                @click="checking || emit('show', walk.source)"
            >
                <AppIcon name="locate" :size="17" />{{ showLabel }}
            </button>
            <button
                type="button"
                class="btn outline"
                data-testid="live-drive"
                :aria-label="label(t('map.live.drive'))"
                :aria-disabled="state.rechecking"
                :disabled="disabled"
                @click="!state.rechecking && live.drive(walk)"
            >
                <AppIcon name="map-pinned" :size="17" />{{ t('map.live.drive') }}
            </button>
        </div>
    </div>
</template>
