<script setup lang="ts">
// One owner, one revision. The read-only page and its sharing controls stay out of reach until the draft closes.
import { computed, inject, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue';
import { I18N_KEY, useI18n, withMessages, type LanguageLink, type Messages } from '../../i18n';
import '../../edit-icons';
import { holdFocus } from '../../focus';
import { createTripViewLoader } from '../../gpx/trip-view';
import '../../../css/point-tools.css';
import PublishRoute from '../PublishRoute.vue';
import TripPageBar from '../TripPageBar.vue';
import WalkContours from '../WalkContours.vue';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import { walkOwner } from './owner';
import { createWalkDraft, walkDraft } from './walk-draft';
import { useWalkPreview } from './walk-preview';
import WalkPanel from './WalkPanel.vue';
import '../../../css/walk-correction.css';

const props = defineProps<{ name: string | null; tilesUrl: string; languages: LanguageLink[] }>();
/** `loading` as it begins again and as it ends, with the walk or without it: the page around it says so (`Trip.vue`). */
const emit = defineEmits<{ close: [saved?: boolean]; contribute: []; loading: [now: boolean] }>();
const page = useI18n();
const words = shallowRef<Messages>();
const i18n = withMessages(page, () => words.value ?? {});
const { t } = i18n;
provide(I18N_KEY, i18n);
const draft = createWalkDraft(inject(walkOwner)!, i18n, (submit) =>
    submit ? emit('contribute') : emit('close', true),
);
provide(walkDraft, draft);
useWalkPreview(draft);
const { viewer, cursor, editing, saving, ready, notice, stale, dirty, range, pendingCut } = draft;
const { busy, placing } = editing;
const { component: TripView, failed, again } = createTripViewLoader();
const error = ref(false);
const loaded = ref(false);
const discard = ref(false);
const broken = computed(() => error.value || failed.value);
const active = computed(() => loaded.value && !!words.value && !broken.value);
watch([active, broken], ([there, lost]) => emit('loading', !there && !lost), { flush: 'post' });

// A separate, cacheable dictionary keeps the editing labels off the trip and reader pages.
async function editorWords(): Promise<Messages> {
    const response = await fetch(page.path('/map/walk-edit-texts'), { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('walk texts');
    return response.json();
}

// Keep the draft and its undo history mounted while a new language arrives.
const tries = ref(0);
watch(
    [() => page.locale, tries],
    async (_, __, onCleanup) => {
        let current = true;
        onCleanup(() => (current = false));
        try {
            const messages = await editorWords().catch(editorWords);
            if (current) words.value = messages;
        } catch {
            if (current && !words.value) error.value = true;
        }
    },
    { immediate: true },
);

function leave() {
    if (saving.value) return;
    if (dirty.value && !stale.value) discard.value = true;
    else emit('close');
}
function shortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || !active.value || document.querySelector('dialog[open]')) return;
    const at = document.activeElement;
    if (editing.shortcut(event)) void press(at, editing.settled());
}
/** The buttons are off while the line is worked out or saved, and "Undo" stays off when there is nothing left to undo. */
const press = (at: EventTarget | null, work: Promise<unknown>) =>
    holdFocus(at, work, ['[data-edit="undo"]', '[data-edit="redo"]', '[data-testid="fix-close"]']);
function protect(event: BeforeUnloadEvent) {
    if (!dirty.value) return;
    event.preventDefault();
    event.returnValue = true;
}

/** Reads the walk and fetches what shows it, or what is missing of them when somebody tries again. */
async function start() {
    error.value = false;
    try {
        await Promise.all([loaded.value || draft.load(props.name || t('trip.page.title')), again()]);
        loaded.value = true;
    } catch {
        error.value = true;
    }
}
function retry() {
    if (!words.value) tries.value++;
    void start();
}
onMounted(() => {
    window.addEventListener('keydown', shortcut);
    window.addEventListener('beforeunload', protect);
    void start();
});
onBeforeUnmount(() => {
    window.removeEventListener('keydown', shortcut);
    window.removeEventListener('beforeunload', protect);
    draft.dispose();
});
</script>

<template>
    <TripPageBar :languages="languages" :title="t('trip.page.correct')">
        <div v-if="active && ready" class="walk-history">
            <button
                v-for="key in ['undo', 'redo'] as const"
                :key="key"
                type="button"
                class="square"
                :data-edit="key"
                :aria-label="t(`gpx.edit.${key}`)"
                :title="t(`gpx.edit.${key}`)"
                :disabled="placing || busy > 0 || stale || !ready.track.edit[key]"
                @click="press($event.target, editing[key]())"
            >
                <AppIcon :name="key === 'undo' ? 'undo-2' : 'redo-2'" :size="18" />
            </button>
        </div>
        <button
            type="button"
            class="btn outline walk-close"
            data-testid="fix-close"
            :aria-label="t('trip.page.cancel')"
            :title="t('trip.page.cancel')"
            :disabled="saving"
            @click="leave"
        >
            <AppIcon name="x" :size="18" /><span>{{ t('trip.page.cancel') }}</span>
        </button>
        <PublishRoute
            v-if="active && ready"
            data-testid="fix-contribute"
            :save="dirty"
            :disabled="placing || !!busy || saving || stale || pendingCut"
            :hint="pendingCut ? t('walk.edit.apply_first') : undefined"
            :aria-describedby="pendingCut ? 'walk-apply-first' : undefined"
            @click="press($event.target, draft.contribute())"
        />
        <button
            v-if="active"
            type="button"
            class="btn primary"
            data-testid="fix-save"
            :disabled="placing || !!busy || stale || !dirty || pendingCut"
            :title="pendingCut ? t('walk.edit.apply_first') : undefined"
            :aria-describedby="pendingCut ? 'walk-apply-first' : undefined"
            @click="press($event.target, draft.save())"
        >
            {{ saving ? t('walk.edit.saving') : t('walk.edit.save') }}
        </button>
    </TripPageBar>
    <main
        class="stage"
        data-testid="walk-correction"
        :data-cut="range ? (range.trim ? 'ends' : 'middle') : undefined"
        :style="range ? { '--cut-start': range.start, '--cut-end': range.end } : undefined"
    >
        <!-- Until the walk is here, with its name as the heading. -->
        <h1 v-if="!active" class="sr-only">{{ t('trip.page.correct') }}</h1>
        <WalkContours v-if="broken">
            <p role="alert">{{ t('trip.page.failed') }}</p>
            <button type="button" class="btn primary" data-testid="fix-retry" @click="retry">
                {{ t('trip.page.retry') }}
            </button>
        </WalkContours>
        <p v-else-if="!active" class="walk-load">{{ t('trip.page.loading') }}</p>
        <template v-else>
            <SaidLine :text="notice" class="walk-issue" role="alert" />
            <component
                :is="TripView"
                :viewer="viewer"
                :cursor="cursor"
                :tiles-url="tilesUrl"
                :editing="editing"
                :panel="WalkPanel"
            />
        </template>
    </main>
    <AppDialog v-if="active" :open="discard" :title="t('walk.edit.discard_question')" @close="discard = false">
        <p>{{ t('walk.edit.discard_detail') }}</p>
        <div class="walk-buttons">
            <button class="btn outline" type="button" @click="discard = false">{{ t('walk.edit.stay') }}</button>
            <button class="btn danger" type="button" data-testid="fix-discard" @click="emit('close')">
                {{ t('walk.edit.discard') }}
            </button>
        </div>
    </AppDialog>
</template>
