<script setup vapor lang="ts">
// The offer to carry on with a trip kept on this device, shown before a trip is open. In the "Open GPX" panel it is the
// first row of the list ("Continue editing", the file's name under it, and a button to remove the copy); `GpxOpener`
// gives it that place through its default slot. What happened to the copy (restored, removed, why it could not be
// opened) is said by `RestoreNotes`, under the list.
//
// The copy holds its own file (`gpx/storage.ts`), so there is nothing to find: "continue" opens it with its edits and
// undo history. "Remove from this device" deletes it, and the map tiles kept for use with no network with it, so it asks
// first: a dialog that says what goes and that it cannot be undone. When only tiles are kept there is a smaller row of
// its own that says so and has a button without the question: tiles are a cache that comes back by looking at the map.
//
// The root takes no box of its own (`display: contents` in studio.css): its rows are rows of the list around it.
import { nextTick, ref, useTemplateRef } from 'vue';
import type { SavedCopy } from '../gpx/saved';
import { useI18n } from '../i18n';
import { useLeaving } from '../motion';
import KeepConfirm from './KeepConfirm.vue';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ keep: SavedCopy; open: boolean }>();
const emit = defineEmits<{ projects: []; restored: [] }>();

const { t } = useI18n();

const { stored, tiles, restoring, removing, projects } = props.keep;

// Whether the question of the dialog is up.
const confirming = ref(false);

// The focus of a row that goes: where `act` puts it, or it would go with the row.
const announcement = () => document.querySelector<HTMLElement>('[data-keep="announcement"]');
const { shown: offer, leaving: offerLeaves } = useLeaving(
    () => !props.open && stored.value,
    useTemplateRef<HTMLElement>('offerRow'),
    announcement,
);
const { shown: library, leaving: libraryLeaves } = useLeaving(
    () => !props.open && projects.value.length > 0,
    useTemplateRef<HTMLElement>('projectRow'),
    announcement,
);
const { shown: tilesOffer, leaving: tilesLeave } = useLeaving(
    () => !props.open && !stored.value && tiles.value,
    useTemplateRef<HTMLElement>('tilesRow'),
    announcement,
);

/**
 * Runs what a button does and, when the button went with the offer it was in (the offer is withdrawn once its copy is
 * restored or removed), puts the keyboard focus on the status line that says what happened (`RestoreNotes`), so it is
 * not dropped to the top of the page. The line takes focus (`tabindex="-1"`) without being a stop of the Tab key.
 */
async function act(action: Promise<boolean>, onSuccess?: () => void) {
    if (await action) onSuccess?.();
    await nextTick();
    if (document.activeElement && document.activeElement !== document.body) return;
    announcement()?.focus();
}

/**
 * The answer "Remove": the dialog closes first (and gives the focus back to the row's button), and then the copy goes,
 * so that the button that is withdrawn with the offer is the one that has the focus and `act` can move it.
 */
async function confirmed() {
    confirming.value = false;
    await nextTick();
    await act(props.keep.remove());
}
</script>

<template>
    <div class="keep" data-keep="area">
        <button
            v-if="library"
            ref="projectRow"
            class="open-item comes"
            :inert="libraryLeaves"
            type="button"
            aria-haspopup="dialog"
            data-open="projects"
            :disabled="restoring || removing"
            @click="emit('projects')"
        >
            <AppIcon name="history" :size="22" />{{ t('gpx.menu.open') }}
            <AppIcon class="more" name="chevron-right" :size="18" />
        </button>
        <div v-if="offer" ref="offerRow" class="open-item draft comes" :inert="offerLeaves" data-keep="offer">
            <button
                type="button"
                class="resume"
                :disabled="restoring || removing"
                data-keep="restore"
                @click="act(keep.restore(), () => emit('restored'))"
            >
                <AppIcon name="history" :size="22" />
                <span
                    >{{ restoring ? t('gpx.keep.offer.restoring') : t('gpx.keep.offer.restore')
                    }}<small>{{ offer.name }}</small></span
                >
            </button>
            <!-- An icon alone: its name is the text a screen reader reads and a pointer shows. -->
            <button
                type="button"
                class="square remove"
                :aria-label="t('gpx.keep.remove')"
                :title="t('gpx.keep.remove')"
                :disabled="restoring || removing"
                data-keep="remove-offer"
                @click="confirming = true"
            >
                <AppIcon name="trash-2" :size="18" />
            </button>
        </div>

        <!-- No trip to continue, but the map has kept tiles for use with no network: the visitor can remove them from here,
             without opening a trip first. (With a copy kept, the offer above removes both; with a trip open, the export
             section does.) -->
        <div v-if="tilesOffer" ref="tilesRow" class="open-item tiles comes" :inert="tilesLeave" data-keep="tiles-offer">
            <p>{{ t('gpx.keep.tiles_kept') }}</p>
            <button
                type="button"
                class="square remove"
                :aria-label="t('gpx.keep.remove')"
                :title="t('gpx.keep.remove')"
                :disabled="removing"
                data-keep="remove-tiles"
                @click="act(keep.remove())"
            >
                <AppIcon name="trash-2" :size="18" />
            </button>
        </div>

        <KeepConfirm :open="confirming" :name="stored?.name ?? ''" @close="confirming = false" @confirm="confirmed" />
    </div>
</template>
