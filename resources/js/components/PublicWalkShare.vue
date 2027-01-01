<script setup lang="ts">
// The current address stays outside the settings so editing a draft never hides the active link.
import { computed, nextTick, ref, watch } from 'vue';
import { holdFocus } from '../focus';
import { useI18n } from '../i18n';
import { canShareRoute, PUBLIC_PARTS, PUBLIC_WALK_PARTS } from '../record/public-route';
import type { LiveFriends } from '../trips/live-friends';
import type { Follow } from '../trips/types';
import AppIcon from './ui/AppIcon.vue';
import SaidLine from './ui/SaidLine.vue';
import { useClipboardFeedback } from './ui/clipboard';

const props = defineProps<{ live: LiveFriends; disabled: boolean; follow?: Follow | null }>();
const emit = defineEmits<{ copied: []; clearCopied: [] }>();
const { t, path, number } = useI18n();
const owner = computed(() => props.live.state.owner);
const active = computed(() => (owner.value?.active ? (owner.value.public_mask ?? 0) : 0));
const options = [
    { key: 'path', bit: PUBLIC_PARTS.TRAIL, label: t('friends.public_path') },
    { key: 'position', bit: PUBLIC_PARTS.POSITION, label: t('friends.public_position') },
    { key: 'stats', bit: PUBLIC_PARTS.SUMMARY, label: t('friends.public_stats') },
    { key: 'graphs', bit: PUBLIC_PARTS.GRAPHS, label: t('friends.public_graphs') },
    { key: 'name', bit: PUBLIC_PARTS.NAME, label: t('friends.public_name') },
    { key: 'username', bit: PUBLIC_PARTS.USERNAME, label: t('friends.public_username') },
    { key: 'card', bit: PUBLIC_PARTS.PICTURE, label: t('friends.public_card') },
];
const selected = ref<number[]>([]);
const settings = ref<HTMLDetailsElement>();
const copyButton = ref<HTMLButtonElement>();
const notice = ref('');
const followRoute = computed(() => (canShareRoute(props.follow) ? props.follow.segments : undefined));
const includeRoute = ref(false);
watch(
    [active, () => owner.value?.generation, () => owner.value?.consent_epoch],
    () => {
        // Each new link starts empty. Only a currently active link has choices to restore.
        selected.value = options.filter((o) => active.value & o.bit).map((o) => o.bit);
        notice.value = '';
    },
    { immediate: true },
);
// A new route never inherits permission, even when its name matches.
watch(
    [
        followRoute,
        active,
        () => owner.value?.generation,
        () => owner.value?.consent_epoch,
        () => owner.value?.public_has_route,
    ],
    () => {
        includeRoute.value = !!active.value && !!followRoute.value && followRoute.value === props.live.publicRoute?.();
    },
    { immediate: true },
);
const mask = computed(() => selected.value.reduce((a, b) => a | b, 0));
// Choosing a trail again must not silently restore consent to a cached social image.
watch(
    () => mask.value & PUBLIC_PARTS.TRAIL,
    (trail) => {
        if (!trail) selected.value = selected.value.filter((bit) => bit !== PUBLIC_PARTS.PICTURE);
    },
);
const address = computed(() => {
    const code = active.value && props.live.publicCode?.();
    const card = owner.value?.public_preview;
    const suffix = active.value & PUBLIC_PARTS.PICTURE && card && /^[A-Za-z0-9]{24}$/.test(card) ? '/' + card : '';
    return code ? location.origin + path('/w') + suffix + '#' + code : '';
});
const canShare = typeof navigator.share === 'function';
const { copy, manualCopy, resetCopy } = useClipboardFeedback(
    () => emit('copied'),
    () => emit('clearCopied'),
);
watch(address, resetCopy);

async function change(bits: number) {
    const before = owner.value;
    if (!before || props.disabled || props.live.state.working) return;
    notice.value = '';
    if (!bits && !before.audience.length) return props.live.stop();
    const route = bits && includeRoute.value ? followRoute.value : undefined;
    const result = await props.live.share(before, { public_mask: bits, ...(route && { route }) });
    if (result.status !== 200) {
        notice.value = route && result.status === 412 ? t('friends.public_route_failed') : t('friends.public_error');
        return;
    }
    await nextTick();
    if (!settings.value) return;
    settings.value.open = false;
    const target = copyButton.value ?? settings.value.querySelector('summary');
    target?.focus({ preventScroll: true });
    target?.closest('.live-link')?.scrollIntoView({ block: 'nearest' });
}
/** The buttons are off while the server is asked, and a stopped link can take all of this away: the keyboard stays near. */
const hold = (work: Promise<unknown>) =>
    void holdFocus(document.activeElement, work, [() => settings.value?.querySelector('summary'), '.live-audience h2']);
async function send() {
    const url = address.value;
    if (!url) return;
    notice.value = '';
    try {
        await navigator.share({ url });
    } catch (error) {
        if (url === address.value && !(error instanceof DOMException && error.name === 'AbortError'))
            notice.value = t('friends.public_error');
    }
}
</script>
<template>
    <div class="live-link" data-testid="live-public">
        <div v-if="active" class="live-link-current comes from-above">
            <div class="live-link-status">
                <strong>{{ t('friends.public_active') }}</strong>
                <span v-if="owner?.public_viewers != null" data-testid="live-public-viewers">
                    <AppIcon name="eye" :size="16" />{{
                        t('friends.public_viewers', { count: number(owner.public_viewers) })
                    }}
                </span>
            </div>
            <p v-if="owner?.public_has_route" class="case-note">{{ t('friends.public_route_active') }}</p>
            <template v-if="address">
                <p class="live-link-address" data-testid="live-public-url" dir="ltr">{{ address }}</p>
                <div class="live-link-actions">
                    <button
                        ref="copyButton"
                        type="button"
                        class="btn outline"
                        data-testid="live-public-copy"
                        @click="
                            notice = '';
                            copy(address);
                        "
                    >
                        {{ t('friends.public_copy') }}
                    </button>
                    <a
                        class="btn outline"
                        target="_blank"
                        rel="noopener noreferrer"
                        :href="address"
                        data-testid="live-public-open"
                    >
                        {{ t('friends.public_open') }}
                    </a>
                    <button
                        v-if="canShare"
                        type="button"
                        class="btn outline"
                        data-testid="live-public-share"
                        :aria-label="t('friends.public_share')"
                        :title="t('friends.public_share')"
                        @click="send"
                    >
                        <AppIcon name="share-2" :size="18" />
                    </button>
                </div>
                <SaidLine role="alert" :text="manualCopy && t('friends.public_manual')" />
            </template>
            <p v-else class="case-note">{{ t('friends.public_recover') }}</p>
        </div>
        <details ref="settings">
            <summary>
                {{ active ? t('friends.public_settings') : t('friends.public_title') }}
                <AppIcon name="chevron-down" :size="16" />
            </summary>
            <form class="comes from-above" @submit.prevent="hold(change(mask))">
                <p class="case-note">{{ t('friends.public_info') }}</p>
                <fieldset class="live-choices">
                    <legend class="sr-only">{{ t('friends.public_show') }}</legend>
                    <label v-for="choice in options" :key="choice.key" class="row live-choice">
                        <input
                            type="checkbox"
                            v-model="selected"
                            :value="choice.bit"
                            :data-testid="'live-public-' + choice.key"
                            :disabled="
                                disabled || (choice.bit === PUBLIC_PARTS.PICTURE && !(mask & PUBLIC_PARTS.TRAIL))
                            "
                        />
                        {{ choice.label }}
                    </label>
                    <p v-if="mask & PUBLIC_PARTS.PICTURE" class="case-note">{{ t('friends.public_card_note') }}</p>
                    <label v-if="followRoute" class="row live-choice">
                        <input
                            type="checkbox"
                            v-model="includeRoute"
                            data-testid="live-public-route"
                            :disabled="disabled"
                        />
                        {{ t('friends.public_route') }}
                    </label>
                </fieldset>
                <p v-if="includeRoute" class="case-note">{{ t('friends.public_route_info') }}</p>
                <p v-else-if="owner?.public_has_route" class="case-note">{{ t('friends.public_route_remove') }}</p>
                <div data-testid="live-public-preview" aria-live="polite">
                    <strong>{{ t('friends.public_preview') }}</strong>
                    <p>
                        {{
                            options
                                .filter((o) => mask & o.bit)
                                .map((o) => o.label)
                                .concat(includeRoute ? [t('friends.public_route')] : [])
                                .join(' · ')
                        }}
                    </p>
                </div>
                <button
                    class="btn primary"
                    type="submit"
                    data-testid="live-public-confirm"
                    :disabled="disabled || !(mask & PUBLIC_WALK_PARTS)"
                >
                    {{ active ? t('friends.public_save') : t('friends.public_create') }}
                </button>
                <button
                    v-if="active"
                    type="button"
                    class="btn outline"
                    data-testid="live-public-revoke"
                    :disabled="disabled"
                    @click="hold(change(0))"
                >
                    {{ t('friends.public_revoke') }}
                </button>
            </form>
        </details>
        <SaidLine role="alert" :text="notice" />
    </div>
</template>
