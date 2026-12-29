<script setup vapor lang="ts">
// What is true about keeping the trip on this device, in one sentence, at the foot of the inspector: that changes are
// being kept, need an explicit Save (named projects and the example), or could not be. It is always in view beside the
// trip, because a failure to keep an edit is something to know while editing and not something to find in a dialog.
//
// It is not a live region: the state changes every time an edit is kept, and a screen reader would read each one. What
// was done to a kept copy (removed, restored) is said by the page's status regions (`RestoreNotes`).
import { computed } from 'vue';
import type { SavedCopy } from '../gpx/saved';
import { useI18n } from '../i18n';

const props = defineProps<{ keep: SavedCopy }>();

const { t } = useI18n();
const { state, stored, project, projectDirty, saving } = props.keep;

/** What is true about keeping the trip, in one sentence. */
const line = computed(() => {
    if (saving.value) return t('gpx.keep.saving');
    if (project.value) {
        const name = project.value.name;
        return projectDirty.value ? t('gpx.menu.unsaved', { name }) : t('gpx.keep.saved', { name });
    }
    const now = state.value;
    switch (now.kind) {
        case 'saving':
            return t('gpx.keep.saving');
        case 'failed':
            return t('gpx.keep.failed', { reason: t(`gpx.keep.reason.${now.reason}`) });
        case 'example':
            return t('gpx.keep.example');
        case 'removed':
            return t('gpx.keep.removed_state');
        case 'gone':
            return t('gpx.keep.gone');
        case 'unedited':
            // What is kept is another trip's: it is not "saved" for this one, and the first change replaces it.
            return stored.value ? t('gpx.keep.replaces', { name: stored.value.name }) : t('gpx.keep.unedited');
        default:
            return stored.value ? t('gpx.keep.saved', { name: stored.value.name }) : t('gpx.keep.unedited');
    }
});
</script>

<template>
    <p :class="state.kind === 'failed' ? 'keep-line fault' : 'keep-line'" data-keep="state">{{ line }}</p>
</template>
