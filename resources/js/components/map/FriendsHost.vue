<script setup lang="ts">
// Keep the dialog inside MapScreen for its keyboard and recording leave protections. Fetch the view and words together.
import { watch, nextTick, onMounted, onBeforeUnmount, useTemplateRef, ref, shallowRef, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { Controller } from '../../record/controller';
import AppDialog from '../ui/AppDialog.vue';
import { shareSheetSource } from './share-sheet-source';
import { focusTestId, useSlowMapLoad } from './screen';

const props = defineProps<{
    ctl: Controller;
    open: boolean;
    viewerId: number;
    friendDraft?: string;
    focusRequests?: boolean;
}>();
const emit = defineEmits<{ close: []; stale: []; retryLive: []; accepted: [text: string] }>();
const page = useI18n();
const { t } = page;
const { source } = usePanelTexts(page);
let friendsView: typeof import('../FriendsView.vue');
const loadTexts = source(async () => {
    const [view, own] = await Promise.all([
        friendsView ?? import('../FriendsView.vue'),
        shareSheetSource.texts(page.path('/map/friends-texts')),
    ]);
    if (!view.validFriendsTexts(own)) throw new Error();
    friendsView = view;
    return own;
});
const View = shallowRef<Component | null>(null);
const LiveView = shallowRef<typeof import('../LiveWalks.vue')>();
const failed = ref(false);
/** Said only when it takes time, in a region that was there before its words: many screen readers pass over one that was not. */
const slow = useSlowMapLoad(() => !View.value && !failed.value);
const liveFailed = ref(false);
let controlsTimer: ReturnType<typeof setTimeout> | undefined;
/** Close Friends before opening a second dialog so the upload control gets keyboard focus. */
async function openUploadSettings() {
    if (!props.open) return;
    const { ctl, viewerId } = props;
    emit('close');
    await nextTick();
    const { account } = ctl.state;
    if (account.kind !== 'account' || account.me.user.id !== viewerId) return;
    ctl.openPanel('settings');
    focusTestId('map-setting-upload');
}

// A missing renderer or control sheet must never block the ordinary friendship form.
function retryLive() {
    panel.value?.querySelector<HTMLElement>('[data-testid="friends-add-field"], .friends-view button')?.focus();
    if (liveFailed.value) void loadControls();
    if (props.ctl.state.liveUnavailable) emit('retryLive');
}
async function loadControls() {
    liveFailed.value = false;
    try {
        const limit = new Promise<never>((_, reject) => {
            controlsTimer = setTimeout(reject, 15_000);
        });
        LiveView.value = await Promise.race([import('../LiveWalks.vue'), limit]);
    } catch {
        liveFailed.value = true;
    } finally {
        clearTimeout(controlsTimer);
    }
}

const panel = useTemplateRef<HTMLElement>('panel');
// The module may still finish loading for a new opening. Only the opening that requested a retry owns its focus.
let opening = 0;
watch(
    () => props.open,
    (open) => {
        opening++;
        // Before the view mounts, its module and translations already count against the permission deadline.
        const { ctl } = props;
        if (!open || View.value || !ctl.trips.checkingSharedFollow()) return;
        const account = ctl.state.account;
        ctl.trips.sharedHint(() => ctl.state.account === account);
    },
    { immediate: true },
);
let timer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => {
    clearTimeout(timer);
    clearTimeout(controlsTimer);
});

/** A stalled chunk or text request must leave a way to try again. A late result loses the race permanently. */
async function load(retry = false) {
    const requested = opening;
    failed.value = false;
    try {
        const limit = new Promise<never>((_, reject) => {
            timer = setTimeout(reject, 15_000);
        });
        await Promise.race([limit, loadTexts()]);
        View.value = friendsView.default;
    } catch {
        failed.value = true;
    } finally {
        clearTimeout(timer);
    }
    if (retry) {
        await nextTick();
        if (props.open && requested === opening) panel.value?.querySelector<HTMLElement>('input, button')?.focus();
    }
}
onMounted(() => {
    void load();
    void loadControls();
});
</script>

<template>
    <AppDialog :open="open" :title="t('map.menu.friends')" @close="emit('close')">
        <div ref="panel" class="map-friends-panel" data-testid="map-friends-panel">
            <template v-if="View && (liveFailed || ctl.state.liveUnavailable)">
                <p role="alert">{{ t('map.trips.share_failed') }}</p>
                <button type="button" class="btn outline" data-testid="map-live-retry" @click="retryLive">
                    {{ t('map.note.tiles_retry') }}
                </button>
            </template>
            <component
                :is="View"
                v-if="View"
                :live-view="LiveView"
                :ctl="ctl"
                :viewer-id="viewerId"
                :friend-draft="friendDraft"
                :focus-requests="focusRequests"
                :open="open"
                @accepted="emit('accepted', $event)"
                @stale="emit('stale')"
                @upload-settings="openUploadSettings"
                @close="emit('close')"
            />
            <template v-else-if="failed">
                <p role="alert">{{ t('map.menu.friends_failed') }}</p>
                <button type="button" class="btn outline" data-testid="map-friends-retry" @click="load(true)">
                    {{ t('map.note.tiles_retry') }}
                </button>
            </template>
            <p v-else>{{ t('map.menu.friends_loading') }}</p>
            <div class="sr-only" role="status">{{ slow ? t('map.menu.friends_loading') : '' }}</div>
        </div>
    </AppDialog>
</template>
