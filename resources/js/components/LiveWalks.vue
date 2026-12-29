<script lang="ts">
// Keep the live rows and their map helpers out of the standalone Friends page.
import type { Follow } from '../trips/types';
import type { LiveFriends } from '../trips/live-friends';
import type { Friendship } from '../trips/friends';
import type { LiveWalk } from '../trips/live-walk';
export { default as FriendWalk } from './FriendWalk.vue';

/** Keep the rows in place when a slow check conceals every position. Only FriendWalk reads a visible fix. */
export function friendWalks(model?: LiveFriends) {
    if (!model?.allowed?.()) return;
    const { walks, hidden } = model.state;
    const active = new Map<number, LiveWalk>();
    for (const walk of walks) if (!hidden.has(walk.source)) active.set(walk.friendship_id, walk);
    const choices = new Map<number, string>();
    for (const grant of hidden.values())
        if (!active.has(grant.friendship_id)) choices.set(grant.friendship_id, grant.source);

    // Preserve the order within each group and avoid remeasuring rows on every GPS fix.
    function liveFirst(rows: Friendship[], previous?: Friendship[]) {
        if (!active.size) return rows;
        const first: Friendship[] = [];
        const rest: Friendship[] = [];
        for (const row of rows) (active.get(row.id)?.position ? first : rest).push(row);
        const ordered = first.concat(rest);
        return previous?.length === ordered.length && ordered.every((row, i) => row === previous[i])
            ? previous
            : ordered;
    }
    return { active, choices, liveFirst };
}
</script>

<script setup lang="ts">
// The private Friends panel borrows the map's model. An audience change discards any unconfirmed selection.
import { computed, nextTick, onBeforeUpdate, ref, watch } from 'vue';
import { useI18n } from '../i18n';
import PublicWalkShare from './PublicWalkShare.vue';
import AppIcon from './ui/AppIcon.vue';
import SaidLine from './ui/SaidLine.vue';

const props = defineProps<{
    live: LiveFriends;
    follow?: Follow | null;
    friendships: Friendship[];
    recording: boolean;
    disabled: boolean;
}>();
const emit = defineEmits<{ emptyFocus: []; copied: []; clearCopied: []; uploadSettings: [] }>();
const i18n = useI18n();
const { t } = i18n;
const state = computed(() => props.live.state);
const uploading = ref(false);
const uploadFailed = ref<string>();
const heading = ref<HTMLElement>();
async function upload(uuid: string) {
    if (props.disabled || uploading.value) return;
    // Keep keyboard focus above the choices that replace this button.
    heading.value?.focus({ preventScroll: true });
    uploading.value = true;
    uploadFailed.value = undefined;
    const accepted = await props.live.uploadThisWalk(uuid).catch(() => false);
    if (!accepted) uploadFailed.value = uuid;
    uploading.value = false;
}
const audience = ref<HTMLElement>();
onBeforeUpdate(() => {
    if (!audience.value?.contains(document.activeElement)) return;
    void nextTick(() => {
        if (document.activeElement === document.body) emit('emptyFocus');
    });
});
const all = ref(false);
const invalidated = ref(false);
let dirty = false;
let revision = 0;
function edited() {
    revision++;
    failed.value = false;
    dirty = true;
    invalidated.value = false;
}
const selected = ref<number[]>([]);
const failed = ref(false);
const names = computed(() => new Map(props.friendships.map((row) => [row.id, row])));
const recipients = computed(() => props.friendships.filter((row) => row.state === 'accepted'));
const ids = computed(() => recipients.value.map((row) => row.id));
const complete = computed(
    () =>
        selected.value.length > 0 &&
        selected.value.every((id) => ids.value.includes(id)) &&
        new Set(ids.value).size === ids.value.length &&
        (!all.value || ids.value.length === selected.value.length),
);
watch(
    [() => state.value.owner?.generation, () => state.value.owner?.version, () => ids.value.join(',')],
    () => {
        all.value = false;
        // Once edited, a draft may never silently fall back to renewing the old audience.
        invalidated.value ||= dirty;
        selected.value =
            !invalidated.value && state.value.owner?.active
                ? state.value.owner.audience
                      .filter((row) => row.state === 'accepted' && ids.value.includes(row.id))
                      .map((row) => row.id)
                : [];
    },
    { immediate: true },
);
async function confirm() {
    const owner = state.value.owner;
    if (!owner || props.disabled || !complete.value || !props.live.eligible()) return;
    const submitted = ++revision;
    const visible = ids.value.join(',');
    const mode = all.value ? 'all' : 'selected';
    const reply = await props.live.share(owner, { mode, friends: [...selected.value] }, () => {
        if (submitted !== revision || invalidated.value || ids.value.join(',') !== visible) return;
        dirty = false;
        invalidated.value = false;
    });
    if (submitted === revision) failed.value = reply.status !== 200;
}
</script>

<template>
    <section ref="audience" v-if="recording" class="friends-section live-audience" data-testid="live-audience">
        <h2 ref="heading" tabindex="-1">
            <AppIcon name="share-2" :size="18" />
            {{ state.owner?.active ? t('map.live.sharing') : t('map.live.share') }}
        </h2>
        <p v-if="state.stopping" role="status">{{ t('map.live.stopping') }}</p>
        <p v-else-if="state.offline" role="status">{{ t('friends.offline') }}</p>
        <p v-else-if="state.sharing && !state.owner" role="status">{{ t('map.live.unverified') }}</p>
        <template
            v-else-if="
                live.uploadCandidate && i18n.has('friends.live_upload_setting') && i18n.has('friends.live_upload_once')
            "
        >
            <p role="status">{{ t('friends.live_upload_setting') }}</p>
            <button
                type="button"
                class="btn primary"
                data-testid="live-upload-once"
                :disabled="disabled || uploading"
                @click="upload(live.uploadCandidate)"
            >
                {{ t('friends.live_upload_once') }}
            </button>
            <SaidLine role="alert" :text="uploadFailed === live.uploadCandidate && t('friends.live_upload_failed')" />
            <button
                type="button"
                class="btn plain"
                data-testid="live-upload-settings"
                :disabled="uploading"
                @click="emit('uploadSettings')"
            >
                <AppIcon name="sliders-horizontal" :size="16" />{{ t('friends.live_upload_settings') }}
            </button>
        </template>
        <p v-else-if="live.checkingOwner && i18n.has('friends.live_checking')" role="status">
            {{ t('friends.live_checking') }}
        </p>
        <template v-else-if="live.waitingForUpload && i18n.has('friends.live_waiting')">
            <p v-if="live.prepareFailed" role="alert">{{ t('friends.live_upload_failed') }}</p>
            <p v-else role="status">{{ t('friends.live_waiting') }}</p>
            <button
                type="button"
                class="btn primary"
                data-testid="live-prepare"
                :disabled="disabled"
                @click="
                    heading?.focus({ preventScroll: true });
                    live.prepareWalk();
                "
            >
                {{ t('map.live.share') }}
            </button>
        </template>
        <p v-else-if="!live.eligible() && !state.ownerFailed" role="status">{{ t('friends.live_unavailable') }}</p>
        <p v-else-if="live.eligible() && !state.owner?.active && !recipients.length" class="case-note">
            {{ i18n.has('friends.live_no_friends') ? t('friends.live_no_friends') : t('friends.empty') }}
        </p>
        <PublicWalkShare
            v-if="live.eligible() && state.owner && !state.offline && !state.stopping"
            :live="live"
            :follow="follow"
            @clear-copied="emit('clearCopied')"
            :disabled="disabled || !!state.working"
            @copied="emit('copied')"
        />
        <template v-if="state.owner?.active && !state.offline && !state.stopping">
            <p v-if="state.owner.grant_until_ms">
                {{
                    t('friends.live_until', {
                        time: i18n.date(state.owner.grant_until_ms, { dateStyle: 'short', timeStyle: 'short' }),
                    })
                }}
            </p>
            <ul>
                <li v-for="person in state.owner.audience" :key="person.id">
                    <template v-if="names.has(person.id)"
                        >{{ names.get(person.id)?.name }} @{{ names.get(person.id)?.username }}</template
                    >
                    <span v-else>{{ t('friends.live_failed') }}</span>
                    <span v-if="person.state === 'pending'">{{ t('friends.live_pending') }}</span>
                </li>
            </ul>
        </template>
        <SaidLine :text="invalidated && t('friends.changed')" role="alert" />
        <details v-if="live.eligible() && recipients.length" :open="!state.owner?.active">
            <summary>
                <template v-if="state.owner?.active && i18n.has('friends.live_edit')">{{
                    t('friends.live_edit')
                }}</template>
                <template v-else>{{
                    i18n.has('friends.live_choose') ? t('friends.live_choose') : t('friends.list')
                }}</template>
                <AppIcon name="chevron-down" :size="16" />
            </summary>
            <form class="comes from-above" @change="edited" @submit.prevent="confirm">
                <p v-if="state.owner?.active" class="case-note">{{ t('friends.live_replace') }}</p>
                <label v-if="recipients.length > 1" class="row live-choice">
                    <input
                        v-model="all"
                        type="checkbox"
                        data-testid="live-all"
                        :disabled="disabled"
                        @change="selected = all ? [...ids] : []"
                    />
                    {{ t('friends.live_all') }}
                </label>
                <label v-for="person in recipients" :key="person.id" class="row live-choice">
                    <input
                        v-model="selected"
                        type="checkbox"
                        :data-testid="`live-recipient-${person.id}`"
                        :value="person.id"
                        :disabled="disabled || all"
                    />
                    <span class="friend-text"
                        ><strong>{{ person.name }}</strong><small>@{{ person.username }}</small></span
                    >
                </label>
                <p class="friends-privacy"><AppIcon name="shield-check" :size="16" />{{ t('friends.live_consent') }}</p>
                <button type="submit" class="btn primary" data-testid="live-confirm" :disabled="disabled || !complete">
                    {{
                        !state.owner?.active && i18n.has('friends.live_start')
                            ? t('friends.live_start')
                            : t('friends.live_confirm')
                    }}
                </button>
            </form>
        </details>
        <SaidLine :text="(failed || state.ownerFailed) && t('friends.live_failed')" role="alert" />
        <button
            v-if="state.sharing || state.working || state.stopping"
            type="button"
            class="btn danger comes"
            @click="live.stop()"
        >
            {{ t('map.live.stop') }}
        </button>
    </section>
    <SaidLine
        :text="(state.deferred || state.walks.length > 0) && !live.canShow() && t('friends.live_deferred')"
        role="status"
    />
    <button v-if="state.rendererFailed" type="button" class="btn outline" @click="live.retryRenderer()">
        {{ t('friends.retry') }}
    </button>
    <SaidLine :text="(state.failed || state.rendererFailed) && t('friends.live_failed')" role="status" />
    <p v-if="state.disconnected && state.walks.length">{{ t('map.live.disconnected') }}</p>
</template>
