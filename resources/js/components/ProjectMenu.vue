<script setup vapor lang="ts">
// Named files are local to this browser. Save As switches projects, a copy stays in the library,
// and the automatic draft has its own restore/remove controls. This dialog loads on first use.
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useDialogDraft } from '../dialog-draft';
import type { SavedCopy } from '../gpx/saved';
import type { StoredInfo } from '../gpx/storage';
import { useI18n } from '../i18n';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import SaidLine from './ui/SaidLine.vue';

/** A file menu command, or the question asked before a dirty project is replaced. */
export type ProjectAction = 'open' | 'save' | 'save-as' | 'copy' | 'leave';

const props = defineProps<{ action: ProjectAction | null; keep: SavedCopy; name: string }>();
const emit = defineEmits<{ close: [proceed?: boolean]; open: [id: string]; pick: [] }>();
const { t, date } = useI18n();
const { projects, project, projectDirty, saving, removing, restoring, problem } = props.keep;
const busy = computed(() => saving.value || removing.value || restoring.value);
const field = useTemplateRef<HTMLInputElement>('field');
const name = ref('');
// The page gives each open file its own menu, even when the names of two files match.
const drafts = useDialogDraft<string>(() => {
    name.value = '';
    if (props.action) emit('close');
});
let key = '';
let suggested = '';
const deleting = shallowRef<StoredInfo | null>(null);
const failed = ref(false);
// Keep the outgoing dialog's contents intact through its fade.
const view = ref<ProjectAction>('open');
const title = computed(() => {
    if (deleting.value) return t('gpx.menu.remove');
    switch (view.value) {
        case 'open':
            return t('gpx.menu.open');
        case 'leave':
            return t('gpx.menu.leave');
        case 'save-as':
            return t('gpx.menu.save_as');
        case 'copy':
            return t('gpx.menu.copy');
        default:
            return t('gpx.menu.save');
    }
});

const exists = (value: string) => projects.value.some((item) => item.name === value);
const taken = computed(() => exists(name.value.trim()));

/** A suggestion that can be accepted immediately, even if there are already several copies. */
function suggestedName(action: ProjectAction) {
    const current = project.value?.name || props.name.replace(/\.gpx$/i, '');
    const base = (action === 'copy' ? t('gpx.menu.copy_name', { name: current }) : current).slice(0, 120).trim();
    let candidate = base;
    for (let n = 2; exists(candidate); n++) {
        const suffix = ` (${n})`;
        candidate = base.slice(0, 120 - suffix.length) + suffix;
    }
    return candidate;
}

watch(
    () => props.action,
    async (action) => {
        if (!action) return;
        view.value = action;
        deleting.value = null;
        failed.value = false;
        if (action === 'open') {
            // Another tab may have added or removed a project since this page opened.
            await props.keep.check();
        } else if (action !== 'leave') {
            key = action + '/' + (project.value?.id ?? '');
            suggested = suggestedName(action);
            name.value = drafts.get(key) ?? suggested;
            await nextTick();
            field.value?.focus();
            field.value?.select();
        }
    },
    { immediate: true },
);

async function submit() {
    const value = name.value.trim();
    if (!value || taken.value || busy.value) return;
    const save =
        view.value === 'copy' ? props.keep.duplicate : view.value === 'save-as' ? props.keep.saveAs : props.keep.save;
    failed.value = !(await save(value));
    if (!failed.value) {
        drafts.clear(key);
        emit('close');
    }
}

async function saveAndContinue() {
    failed.value = !(await props.keep.save());
    if (!failed.value && !projectDirty.value) emit('close', true);
}

async function remove() {
    if (!deleting.value) return;
    failed.value = !(await props.keep.deleteProject(deleting.value.id, deleting.value.savedAt));
    if (!failed.value) deleting.value = null;
}

function close(cancel = false) {
    if (busy.value) return;
    if (deleting.value) {
        deleting.value = null;
        failed.value = false;
    } else {
        if (view.value !== 'open' && view.value !== 'leave') {
            if (cancel || name.value === suggested) drafts.clear(key);
            else drafts.keep(key, name.value);
        }
        emit('close');
    }
}
</script>

<template>
    <AppDialog :open="!!action" :title="title" @close="close()">
        <div v-if="deleting" class="project-dialog comes from-right">
            <p class="case-note">{{ t('gpx.menu.confirm_remove', { name: deleting.name }) }}</p>
            <div class="row confirm">
                <button type="button" class="btn outline" :disabled="busy" data-project="cancel" @click="close(true)">
                    {{ t('gpx.edit.cancel') }}
                </button>
                <button type="button" class="btn danger" :disabled="busy" data-project="confirm-remove" @click="remove">
                    {{ t('gpx.menu.remove') }}
                </button>
            </div>
        </div>
        <div v-else-if="view === 'open'" class="project-dialog comes">
            <p class="case-note">{{ projects.length ? t('gpx.menu.local') : t('gpx.menu.empty') }}</p>
            <div v-for="item in projects" :key="item.id" class="project-row">
                <button
                    type="button"
                    class="open-item"
                    data-project="open"
                    :disabled="busy"
                    @click="
                        emit('close');
                        emit('open', item.id);
                    "
                >
                    <span
                        >{{ item.name
                        }}<small>{{ date(item.savedAt, { dateStyle: 'medium', timeStyle: 'short' }) }}</small></span
                    >
                    <AppIcon v-if="item.id === project?.id" class="more" name="check" />
                </button>
                <button
                    type="button"
                    class="square remove"
                    :disabled="busy || (projectDirty && item.id === project?.id)"
                    :aria-label="t('gpx.menu.remove_named', { name: item.name })"
                    :title="t('gpx.menu.remove')"
                    data-project="remove"
                    @click="deleting = item"
                >
                    <AppIcon name="trash-2" :size="18" />
                </button>
            </div>
            <button
                v-if="!projects.length"
                type="button"
                class="btn outline full"
                data-project="pick"
                @click="
                    emit('close');
                    emit('pick');
                "
            >
                <AppIcon name="file-up" />{{ t('gpx.menu.open_other') }}
            </button>
        </div>
        <div v-else-if="view === 'leave'" class="project-dialog comes">
            <p class="case-note">{{ t('gpx.menu.unsaved', { name: project?.name ?? '' }) }}</p>
            <div class="row confirm">
                <button type="button" class="btn plain" :disabled="busy" data-project="cancel" @click="close(true)">
                    {{ t('gpx.edit.cancel') }}
                </button>
                <button
                    type="button"
                    class="btn outline"
                    :disabled="busy"
                    data-project="discard"
                    @click="emit('close', true)"
                >
                    {{ t('gpx.menu.discard') }}
                </button>
                <button type="button" class="btn primary" :disabled="busy" data-project="save" @click="saveAndContinue">
                    {{ t('gpx.menu.save') }}
                </button>
            </div>
        </div>
        <form v-else class="project-dialog comes" @submit.prevent="submit">
            <p class="case-note">{{ view === 'copy' ? t('gpx.menu.copy_hint') : t('gpx.menu.local') }}</p>
            <label class="field">
                {{ t('gpx.menu.name') }}
                <span class="control">
                    <input
                        ref="field"
                        v-model="name"
                        type="text"
                        autocomplete="off"
                        required
                        maxlength="120"
                        data-project="name"
                        :readonly="busy"
                    />
                </span>
            </label>
            <SaidLine :text="taken && t('gpx.menu.taken')" class="field-error" role="alert" />
            <div class="row confirm">
                <button type="button" class="btn outline" :disabled="busy" data-project="cancel" @click="close(true)">
                    {{ t('gpx.edit.cancel') }}
                </button>
                <button
                    type="submit"
                    class="btn primary"
                    :disabled="!name.trim() || taken || busy"
                    data-project="submit"
                >
                    {{ view === 'copy' ? t('gpx.menu.copy') : t('gpx.menu.save') }}
                </button>
            </div>
        </form>
        <SaidLine :text="failed && problem" role="alert" class="field-error" />
    </AppDialog>
</template>

<style scoped>
.project-dialog {
    overflow-wrap: anywhere;
}
.project-dialog .btn {
    white-space: normal;
}
.project-dialog > .full {
    margin-top: 16px;
}
.project-row {
    display: flex;
    align-items: center;
    gap: 6px;
    border-bottom: 1px solid var(--line);
}
.project-row .open-item {
    min-width: 0;
    border: 0;
}
</style>
