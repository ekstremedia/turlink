<script setup lang="ts">
// One owner, one revision. The read-only page and its sharing controls stay out of reach until the draft closes.
import { computed, inject, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue';
import { I18N_KEY, useI18n, withMessages, type LanguageLink, type Messages } from '../../i18n';
import '../../edit-icons';
import { createTripViewLoader } from '../../gpx/trip-view';
import '../../../css/point-tools.css';
import PublishRoute from '../PublishRoute.vue';
import TripPageBar from '../TripPageBar.vue';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import { walkOwner } from './owner';
import { createWalkDraft, walkDraft } from './walk-draft';
import { useWalkPreview } from './walk-preview';
import WalkPanel from './WalkPanel.vue';
import '../../../css/walk-correction.css';

const props = defineProps<{ name: string | null; tilesUrl: string; languages: LanguageLink[] }>();
const emit = defineEmits<{ close: []; contribute: [] }>();
const page = useI18n();
const words = shallowRef<Messages>();
const i18n = withMessages(page, () => words.value ?? {});
const { t } = i18n;
provide(I18N_KEY, i18n);
const draft = createWalkDraft(inject(walkOwner)!, i18n, (submit) => (submit ? emit('contribute') : emit('close')));
provide(walkDraft, draft);
useWalkPreview(draft);
const { viewer, cursor, editing, saving, ready, notice, stale, dirty, range, pendingCut } = draft;
const { busy, placing } = editing;
const { component: TripView, failed, ensure } = createTripViewLoader();
const error = ref(false);
const loaded = ref(false);
const discard = ref(false);
const active = computed(() => loaded.value && !!words.value && !error.value && !failed.value);

// A separate, cacheable dictionary keeps the editing labels off the trip and reader pages.
async function editorWords(): Promise<Messages> {
    const response = await fetch(page.path('/map/walk-edit-texts'), { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('walk texts');
    return response.json();
}

// Keep the draft and its undo history mounted while a new language arrives.
watch(
    () => page.locale,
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
    editing.shortcut(event);
}
function protect(event: BeforeUnloadEvent) {
    if (!dirty.value) return;
    event.preventDefault();
    event.returnValue = true;
}

onMounted(async () => {
    window.addEventListener('keydown', shortcut);
    window.addEventListener('beforeunload', protect);
    try {
        await Promise.all([draft.load(props.name || t('trip.page.title')), ensure()]);
        loaded.value = true;
    } catch {
        error.value = true;
    }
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
                @click="editing[key]()"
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
            @click="draft.contribute()"
        />
        <button
            v-if="active"
            type="button"
            class="btn primary"
            data-testid="fix-save"
            :disabled="placing || !!busy || stale || !dirty || pendingCut"
            :title="pendingCut ? t('walk.edit.apply_first') : undefined"
            @click="draft.save()"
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
        <p v-if="error || failed" class="walk-load" role="alert">{{ t('trip.page.failed') }}</p>
        <p v-else-if="!active" class="walk-load" role="status">{{ t('trip.page.loading') }}</p>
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
