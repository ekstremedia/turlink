<script setup lang="ts">
// Immediate actions for a finished walk. A failed write keeps a draft in the recorder's account-scoped store.
import { inject, onMounted, ref, shallowRef, useTemplateRef, type Component } from 'vue';
import { holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import { storyKey } from '../../trips/story';
import { accountOwner } from '../../record/types';
import { walkOwner } from './owner';
import { useEditorDraft } from './editor-draft';
import { mayFetchAhead } from '../../record/ahead';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import TripTextFields from './TripTextFields.vue';
import WalkPlaces from './WalkPlaces.vue';
import type { Track } from '../../gpx/track';
defineProps<{ track: Track }>();
import '../../../css/walk-editor.css';

const { t } = useI18n();
const owner = inject(walkOwner)!;
const { trip } = inject(storyKey)!;
const open = ref(false);
const files = shallowRef<Component>();
const exporting = ref(false);
const { shown: exportShown } = useLeaving(() => exporting.value, useTemplateRef<HTMLElement>('exported'));
async function exportWalk() {
    try {
        files.value ??= (await import('../RouteFiles.vue')).default;
        exporting.value = true;
    } catch {
        notice.value = t('gpx.picture.failed');
    }
}
function warm() {
    if (mayFetchAhead()) owner.editWalk(true);
}
const fields = useTemplateRef<InstanceType<typeof TripTextFields>>('fields');
const name = ref('');
const description = ref('');
const saving = ref(false);
const notice = ref('');
const failed = ref(false);
interface Draft {
    name: string;
    description: string;
}
const draft = ref<Draft | null>(null);
const key = 'walk-story-' + owner.uuid;
const { shown: shownDraft } = useLeaving(
    () => open.value && draft.value && { stored: owner.draft.value },
    useTemplateRef<HTMLElement>('form'),
);
const text = useEditorDraft<Draft>(() => {
    open.value = false;
    name.value = description.value = '';
    draft.value = null;
    owner.draft.value = false;
});

async function device() {
    const { idbStore, ownerKey } = await import('../../record/store');
    return { store: await idbStore(), key: ownerKey(key, accountOwner(owner.id)) };
}
onMounted(async () => {
    owner.shown();
    try {
        const deviceCopy = await device();
        const saved = await deviceCopy.store.meta<Draft>(deviceCopy.key);
        if (!saved || !owner.current() || typeof saved.name !== 'string' || typeof saved.description !== 'string')
            return;
        if (saved.name === trip.value?.name && saved.description === (trip.value?.description ?? '')) return;
        draft.value = saved;
        owner.draft.value = true;
    } catch {
        /* The sheet can still save online in private browsing. */
    }
});
function edit() {
    if (saving.value || !owner.current()) return;
    const { fields } = text.edit(
        key,
        {
            name: trip.value?.name ?? '',
            description: trip.value?.description ?? '',
        },
        draft.value,
    );
    name.value = fields.name;
    description.value = fields.description;
    failed.value = false;
    notice.value = '';
    open.value = true;
}
function dismiss() {
    if (saving.value || !owner.current()) return;
    text.dismiss({ name: name.value, description: description.value });
    open.value = false;
}
function cancel() {
    if (draft.value) void remember(null);
    open.value = false;
}
async function remember(copy: Draft | null) {
    if (!owner.current()) return;
    draft.value = copy;
    owner.draft.value = !!copy;
    try {
        const d = await device();
        if (!owner.current()) return;
        if (copy) await d.store.putMeta(d.key, copy);
        else await d.store.deleteMeta(d.key);
    } catch {
        if (copy) owner.draft.value = false;
    }
}
/** Sent from the button or from a field. Both are off meanwhile, and a walk that could not be saved leaves the form open. */
function submit() {
    if (!saving.value && fields.value?.check())
        void holdFocus(document.activeElement, save(), ['[data-testid="save-walk"]']);
}
async function save() {
    const old = trip.value;
    if (saving.value || !old || !owner.current() || !name.value.trim()) return;
    const next = { name: name.value.trim(), description: description.value.trim() };
    // An unchanged automatic name must remain automatic.
    const changes = {
        ...(next.name !== old.name ? { name: next.name } : {}),
        ...(next.description !== (old.description ?? '') ? { description: next.description } : {}),
    };
    saving.value = true;
    failed.value = false;
    const saved =
        !Object.keys(changes).length || (await owner.api.review('PATCH', owner.uuid, '', changes)).status === 200;
    if (!owner.current()) return;
    if (!saved) {
        failed.value = true;
        await remember(next);
    } else {
        trip.value = { ...old, ...next };
        open.value = false;
        if (draft.value) await remember(null);
        if (!owner.current()) return;
        notice.value = t('trip.page.saved');
        owner.done();
    }
    saving.value = false;
}
</script>

<template>
    <div class="walk-actions" data-testid="walk-actions">
        <button type="button" class="walk-action" data-testid="write-walk" @click="edit">
            <AppIcon name="pencil" :size="18" />{{ draft ? t('trip.page.draft') : t('trip.page.write') }}
        </button>
        <WalkPlaces :track="track" />
        <button
            type="button"
            class="walk-action"
            data-testid="correct-walk"
            @pointerenter="warm"
            @focus="warm"
            @click="owner.editWalk()"
        >
            <AppIcon name="route" :size="18" />{{ t('trip.page.correct') }}
        </button>
        <button type="button" class="walk-action" data-testid="walk-export" @click="exportWalk">
            <AppIcon name="download" :size="18" />{{ t('gpx.picture.open') }}
        </button>
        <AppDialog v-if="files" :open="exporting" :title="t('gpx.picture.open')" @close="exporting = false">
            <div ref="exported">
                <component v-if="exportShown" :is="files" :track="track" :name="trip?.name || t('trip.page.title')" />
            </div>
        </AppDialog>
        <p v-if="owner.draft.value" class="muted-line">{{ t('trip.page.draft_note') }}</p>
        <SaidLine :text="notice" role="status" class="muted-line" />
    </div>
    <AppDialog :open="open" :title="t('trip.page.write')" @close="dismiss">
        <form ref="form" class="walk-form" data-testid="walk-text" novalidate @submit.prevent="submit">
            <TripTextFields
                ref="fields"
                v-model:name="name"
                v-model:description="description"
                :required="true"
                :disabled="saving"
            />
            <SaidLine :text="text.conflict.value && t('trip.page.draft_changed')" role="alert" />
            <SaidLine :text="failed && t('trip.page.failed_edit')" role="alert" />
            <p v-if="shownDraft?.stored" class="muted-line">{{ t('trip.page.draft_note') }}</p>
            <button v-if="shownDraft" type="button" class="btn outline" :disabled="saving" @click="cancel">
                {{ t('trip.page.discard') }}
            </button>
            <div class="walk-buttons">
                <button type="button" class="btn outline" :disabled="saving" @click="cancel">
                    {{ t('trip.page.cancel') }}
                </button>
                <button class="btn primary" type="submit" data-testid="save-walk" :disabled="saving">
                    {{ t('trip.page.done') }}
                </button>
            </div>
        </form>
    </AppDialog>
</template>
