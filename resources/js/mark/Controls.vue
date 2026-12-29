<script setup vapor lang="ts">
// The selected friend's review hands off to an in-memory replay. Every load uses the viewer's current session.
import type { Map } from 'maplibre-gl';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ACCOUNT_STORAGE_KEYS, accountGeneration, rememberedAccountId } from '../account';
import { createI18n, type Messages } from '../i18n';
import type { Controller } from '../record/controller';
import { recordCore } from '../record/core';
import { channelName } from './access';
import { readPreviewTrip } from './read';
import { observePreview } from '../record/observer';
import { overlay } from './overlay';
import { replay, sameCut, type Selection } from './replay';

const props = defineProps<{ map: Map; ctl: Controller; locale: string; messages: Messages }>();
const { t } = createI18n(() => ({ locale: props.locale, messages: props.messages }));
const { trips, state } = props.ctl;
const graphics = overlay(props.map, t('preview.label'), t('preview.initials'), refuse, () => shareUntil > Date.now());
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const viewer = computed(() => (state.account.kind === 'account' ? state.account.me.user.id : null));
const offered = computed(() => {
    const review = trips.state.review;
    if (!viewer.value || !review?.trip?.shared || !review.trip.preview || review.status !== 'ready') return;
    const selected = trips.state.shared.find((row) => row.uuid === review.uuid)?.preview;
    if (selected?.gpx === review.trip.shared.gpx) return selected;
});
const active = ref(false);
const ready = ref(false);
const paused = ref(false);
const fast = ref(false);
const failed = ref(false);
const control = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="mark-${name}"]`);
let selected: Selection | undefined;
let generation = 0;
let user: number | null = null;
let path: ReturnType<typeof replay>;
let elapsed = 0;
let ticked = 0;
let animation: number | undefined;
let refresh: number | undefined;
let expiry: number | undefined;
let shareUntil = Infinity;
function expire() {
    clearTimeout(expiry);
    if (shareUntil <= Date.now()) return invalidate();
    if (Number.isFinite(shareUntil)) expiry = window.setTimeout(expire, Math.min(2147483647, shareUntil - Date.now()));
}
let pending: AbortController | undefined;
let timeout: number | undefined;

function sameViewer() {
    return (
        user !== null && viewer.value === user && rememberedAccountId() === user && accountGeneration() === generation
    );
}

function tick() {
    if (shareUntil <= Date.now()) return invalidate();
    const now = performance.now();
    elapsed += (now - ticked) * (fast.value ? 5 : 1);
    ticked = now;
    if (path) graphics.draw(path.frame(elapsed));
}

function run() {
    clearInterval(animation);
    if (!ready.value || paused.value) return;
    ticked = performance.now();
    animation = window.setInterval(tick, reduced.matches ? 5000 : 1000);
}

function pause() {
    if (!paused.value) tick();
    paused.value = !paused.value;
    run();
}

function speed() {
    if (!paused.value) tick();
    fast.value = !fast.value;
}

function restart() {
    if (shareUntil <= Date.now()) return invalidate();
    if (!path) return;
    elapsed = 0;
    graphics.draw(path.frame(0));
    run();
}

function suspend() {
    clearTimeout(timeout);
    pending?.abort();
    pending = undefined;
    clearTimeout(refresh);
    clearTimeout(expiry);
    shareUntil = Infinity;
    clearInterval(animation);
    ready.value = false;
    graphics.clear();
}

function stop() {
    suspend();
    path = undefined;
    selected = undefined;
    active.value = false;
}

function refuse() {
    const restore =
        document.activeElement?.closest('.mark-panel, .mark-tools, .map-review, .map-review-controller') ||
        document.activeElement === document.body;
    stop();
    failed.value = true;
    if (restore) void nextTick(() => control('failed')?.focus());
}

// Forget only the affected friend cut. Stopping playback by choice does not revoke a route.
function invalidate() {
    const uuid = selected?.uuid ?? trips.state.review?.uuid;
    if (!uuid || (!selected && !trips.state.shared.some((row) => row.uuid === uuid && row.preview))) return;
    refuse();
    trips.forgetPreview?.(uuid);
}

// Only ending Mark's friendship or the session affects all his cuts. Outgoing share edits are
// scoped to the trip in this window and cannot revoke another viewer's session in this browser.
function localChange(event?: Event) {
    const uuid = event instanceof CustomEvent ? event.detail : undefined;
    for (const row of trips.state.shared) {
        if (!row.preview || (uuid && uuid !== row.uuid)) continue;
        if (row.uuid === selected?.uuid || row.uuid === trips.state.review?.uuid) refuse();
        trips.forgetPreview?.(row.uuid);
    }
}

// The pending controller identifies the one response still allowed to paint, including after a focus change.
async function check() {
    if (!selected || document.hidden) return;
    if (!sameViewer()) return refuse();
    const start = performance.now();
    const controller = new AbortController();
    pending = controller;
    timeout = window.setTimeout(() => {
        if (pending === controller) invalidate();
    }, 5000);
    try {
        const reply = await readPreviewTrip(props.ctl, selected.uuid, controller.signal);
        if (pending !== controller) return;
        if (!sameViewer() || document.hidden || controller.signal.aborted) return refuse();
        if (reply.status !== 200 || shareUntil <= Date.now()) return invalidate();
        shareUntil = reply.shareUntil ?? Infinity;
        expire();
        if (pending !== controller) return;
        if (path) {
            if (!path.matches(reply.body)) return invalidate();
        } else {
            const core = await recordCore();
            if (pending !== controller) return;
            if (!sameViewer() || document.hidden || controller.signal.aborted) return refuse();
            path = replay(reply.body, selected, core.distance);
            if (!path) return invalidate();
        }
        if (shareUntil <= Date.now()) return invalidate();
        if (!ready.value) {
            graphics.draw(path.frame(elapsed), () => {
                if (shareUntil <= Date.now()) return invalidate();
                ready.value = true;
                run();
                if (document.activeElement === control('stop') || document.activeElement === document.body)
                    void nextTick(() => control('pause')?.focus());
            });
        }
        if (pending !== controller) return;
        refresh = window.setTimeout(() => void check(), Math.max(0, 10_000 - (performance.now() - start)));
    } catch {
        if (pending === controller) invalidate();
    } finally {
        if (pending === controller) {
            clearTimeout(timeout);
            pending = undefined;
        }
    }
}

function start() {
    if (!offered.value || document.hidden) return;
    const row = offered.value;
    trips.closeReview();
    selected = row;
    user = viewer.value;
    generation = accountGeneration();
    fast.value = false;
    paused.value = reduced.matches;
    elapsed = 0;
    failed.value = false;
    active.value = true;
    void nextTick(() => control(ready.value ? 'pause' : 'stop')?.focus());
    void check();
}

function resumeVisible() {
    if (!active.value) return;
    suspend();
    if (!document.hidden) void check();
}
function changed(event: StorageEvent) {
    if (event.key === channelName && event.newValue !== null) return localChange();
    if (active.value && (event.key === null || ACCOUNT_STORAGE_KEYS.includes(event.key) || !sameViewer())) refuse();
}
function reduce() {
    if (active.value && reduced.matches) {
        paused.value = true;
        run();
    }
}
function close() {
    stop();
    failed.value = false;
    document.querySelector<HTMLElement>('[data-testid="map-record"], [data-testid="map-pause"]')?.focus();
}

watch(
    viewer,
    () => {
        if (active.value) refuse();
    },
    { flush: 'sync' },
);
watch(
    () => trips.state.review,
    (review) => {
        if (review) {
            if (active.value) stop();
            failed.value = false;
        }
    },
    { flush: 'sync' },
);
watch(
    () => trips.state.shared,
    (rows) => {
        if (!selected) return;
        const current = rows.find((row) => row.uuid === selected?.uuid)?.preview;
        // The model has already evicted the old cut. Leave any fresh, tighter row in the list.
        if (!sameCut(selected, current)) refuse();
    },
    { flush: 'sync' },
);
let channel: BroadcastChannel | undefined;
try {
    if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(channelName);
        channel.addEventListener('message', localChange);
    }
} catch {
    // Same-window invalidation and the permission timer still work without cross-tab messaging.
}
const stopObserving = observePreview(props.ctl, localChange);
window.addEventListener(channelName, localChange);
window.addEventListener('storage', changed);
window.addEventListener('pagehide', stop);
window.addEventListener('focus', resumeVisible);
document.addEventListener('visibilitychange', resumeVisible);
reduced.addEventListener('change', reduce);
onBeforeUnmount(() => {
    stopObserving();
    stop();
    graphics.dispose();
    channel?.close();
    window.removeEventListener(channelName, localChange);
    window.removeEventListener('storage', changed);
    window.removeEventListener('pagehide', stop);
    window.removeEventListener('focus', resumeVisible);
    document.removeEventListener('visibilitychange', resumeVisible);
    reduced.removeEventListener('change', reduce);
});
</script>

<template>
    <div v-if="active" class="mark-tools glass" role="group" :aria-label="t('preview.label')" data-testid="mark-tools">
        <strong>{{ t('preview.label') }}</strong>
        <button type="button" data-testid="mark-pause" :disabled="!ready" @click="pause">
            {{ paused ? t('preview.resume') : t('preview.pause') }}
        </button>
        <button type="button" data-testid="mark-speed" :disabled="!ready" :aria-pressed="fast" @click="speed">
            {{ t('preview.fast') }}
        </button>
        <button
            type="button"
            data-testid="mark-restart"
            :disabled="!ready"
            :title="t('preview.restart')"
            :aria-label="t('preview.restart')"
            @click="restart"
        >
            <svg
                width="20"
                height="20"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
            >
                <path d="M3 2v6h6M3 8a7 7 0 1 1 1 6" />
            </svg>
        </button>
        <button type="button" data-testid="mark-find" :disabled="!ready" @click="graphics.find">
            {{ t('preview.find') }}
        </button>
        <button type="button" data-testid="mark-stop" @click="close">{{ t('preview.stop') }}</button>
    </div>
    <button v-else-if="offered" class="btn primary mark-start" type="button" data-testid="mark-start" @click="start">
        {{ t('preview.start') }}
    </button>
    <div v-else-if="failed" role="alert">
        <button data-testid="mark-failed" class="btn glass" type="button" @click="close">
            {{ t('preview.failed') }}
        </button>
    </div>
</template>

<style>
@import './tokens.css';
.mark-panel:empty {
    display: none;
}
.mark-panel {
    max-width: 100%;
}
.mark-tools {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    padding: 4px 8px;
    border-radius: 18px;
    font-size: 0.875rem;
}
.mark-tools strong {
    padding: 0 10px;
}
.mark-tools button {
    display: grid;
    place-items: center;
    min-height: 44px;
    min-width: 44px;
    padding: 0 8px;
    color: inherit;
    border: 0;
    background: none;
    border-radius: 12px;
    cursor: pointer;
    font: inherit;
    font-weight: 700;
}
.mark-tools button:hover,
.mark-tools button[aria-pressed='true'] {
    background: var(--record-button);
    color: var(--record-button-text);
}
.mark-tools button:disabled {
    opacity: 0.6;
}
.mark-pick {
    pointer-events: none;
    display: grid;
    place-items: center;
    width: 35px;
    height: 41px;
    padding-bottom: 6px;
    color: var(--mark-paper);
    font-size: 12px;
    font-weight: 700;
    line-height: 1;
    filter: drop-shadow(0 2px 3px #0006);
}
.mark-pick::before {
    content: '';
    position: absolute;
    z-index: -1;
    width: 33px;
    height: 33px;
    background: var(--mark-path);
    border: 3px solid var(--mark-paper);
    border-radius: 60% 52% 18% 52%;
    transform: rotate(45deg);
}
/* On a short phone the launch button fits beside the review clock. A separate row would cover the stats. */
@media (max-height: 510px) and (min-width: 520px) {
    .mark-panel:has(.mark-start) {
        position: absolute;
        z-index: 1;
        top: 7px;
        left: max(338px, 50% + 42px);
    }
    .mark-start {
        min-height: 44px;
        padding: 0 12px;
        font-size: 0.875rem;
    }
    .map-terrain:has(.mark-start) .map-review {
        padding-block: 0 4px;
    }
    .map-terrain:has(.mark-start) .map-review .map-stats {
        margin-top: 0;
    }
    .map-terrain:has(.mark-start) .map-review .map-stats dd {
        font-size: 0.9rem;
    }
    .mark-tools {
        font-size: 0.8125rem;
        padding-inline: 4px;
    }
}
@media (max-height: 600px) {
    .map-foot:has(.mark-tools) {
        right: 52px;
        gap: 4px;
    }
    .mark-tools strong {
        padding-inline: 3px;
    }
    .mark-tools button {
        padding-inline: 4px;
    }
}
@media (max-width: 515px) {
    .mark-tools strong {
        width: 100%;
        text-align: center;
    }
    .mark-tools button {
        padding: 0 5px;
    }
    .mark-tools {
        font-size: 0.8125rem;
    }
}
</style>
