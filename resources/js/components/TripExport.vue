<script setup vapor lang="ts">
// Getting the trip out (the page opens this in a dialog from the toolbar): what is being exported, the buttons that
// download the corrected trip as a GPX or a GeoJSON file, and what the page says about keeping the trip on this device
// with the button that removes the kept copy. (Whether the edits are kept, as a sentence, is `TripKeepLine`, at the
// foot of the inspector.)
//
// The file is made in the browser (`gpx/export.ts`) and the keeping is the device's own storage (`gpx/saved.ts`): neither
// makes a request. So the text says what is kept and where, always, next to the buttons that act on it. What was done
// is said in a live region (`role="status"`) that is in the page from the start, so a screen reader reads what appears
// in it. The dialog stays open while the file is made, so that the sentence is on screen and in the accessibility tree.
import { inject, nextTick, shallowRef, watch } from 'vue';
import type { Exporter } from '../gpx/export';
import { holdFocus } from '../gpx/focus';
import type { SavedCopy } from '../gpx/saved';
import { accountPlan } from '../gpx/account-plan';
import { useI18n } from '../i18n';
import { formattersFor } from '../units';
import KeepConfirm from './KeepConfirm.vue';
import AppIcon from './ui/AppIcon.vue';

// `name` and `distanceM` say which trip this is, on the first line ("Besseggen · 14,5 km").
const account = inject(accountPlan, null);
const props = defineProps<{
    keep: SavedCopy;
    exporter: Exporter;
    hasOriginal?: boolean;
    name: string;
    distanceM: number | null;
}>();
// The kept copy is gone: the page closes the dialog, so that what happened is read where the page says it (`RestoreNotes`),
// outside a dialog that would hide the page behind it.
const emit = defineEmits<{ removed: []; more: [] }>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });
const { state, stored, project, removing, tiles } = props.keep;
const { busy, announcement, said } = props.exporter;

// A live region is read when its text changes, so a sentence equal to the last would be silent: each sentence
// said empties the region first and puts the text back on the next tick (as the edit toolbar does).
const heard = shallowRef(announcement.value);
watch(
    said,
    () => {
        heard.value = '';
        void nextTick(() => void (heard.value = announcement.value));
    },
    { flush: 'sync' },
);

// Whether the question of the dialog is up.
const confirming = shallowRef(false);

/**
 * "Remove from this device". With a kept copy the visitor is asked first, as in the welcome panel (`KeepConfirm`: the
 * copy and its edits cannot come back); kept map tiles alone are a cache that comes back by looking at the map, so
 * removing only those asks nothing.
 */
function ask() {
    if (stored.value) confirming.value = true;
    else void remove();
}

/** Removes the kept copy and the kept map tiles, then asks the page to close the dialog the button was in. */
async function remove() {
    confirming.value = false;
    // The question closes first and gives the focus back to the button, so what is removed is not under the focus.
    await nextTick();
    if (project.value) return;
    await props.keep.remove();
    emit('removed');
}
</script>

<template>
    <div data-export="section">
        <p class="case-note" data-export="subject">
            {{ name }}<template v-if="distanceM !== null"> · {{ units.distance(distanceM) }}</template>
        </p>
        <div class="stack file-types">
            <button
                type="button"
                :disabled="busy"
                data-export="button"
                @click="holdFocus($event.target, exporter.run())"
            >
                <AppIcon name="download" />{{ t('gpx.export.button') }}
            </button>
            <button
                type="button"
                :disabled="busy"
                data-export="geojson"
                @click="holdFocus($event.target, exporter.run('geojson'))"
            >
                <AppIcon name="download" />{{ t('gpx.export.geojson') }}
            </button>
            <button type="button" :disabled="busy" data-export="more" @click="emit('more')">
                <AppIcon name="download" />{{
                    hasOriginal ? t('gpx.picture.more') : `${t('gpx.picture.open')} PNG · SVG`
                }}
            </button>
        </div>
        <p class="muted-line fine">{{ t('gpx.export.hint') }}</p>
        <!-- The example never owns a saved trip. Only the tile cache can be cleared from here. -->
        <template v-if="state.kind === 'example'">
            <p class="muted-line fine" data-keep="privacy">{{ t('gpx.keep.example') }}</p>
            <p v-if="tiles && !stored" class="muted-line fine" id="example-tiles">{{ t('gpx.keep.tiles_kept') }}</p>
        </template>
        <!-- Named projects are removed from the library. The automatic draft can belong to another file. -->
        <button
            v-if="!account?.plan.value && !project && (stored ? state.kind !== 'example' : tiles)"
            type="button"
            class="btn outline full"
            :disabled="removing"
            :aria-describedby="state.kind === 'example' ? 'example-tiles' : undefined"
            data-keep="remove"
            @click="ask()"
        >
            <AppIcon name="trash-2" :size="18" />{{ t('gpx.keep.remove') }}
        </button>
        <template v-if="!account?.plan.value && state.kind !== 'example'">
            <KeepConfirm
                v-if="!project"
                :open="confirming"
                :name="stored?.name ?? name"
                @close="confirming = false"
                @confirm="remove()"
            />
            <p class="muted-line fine" data-keep="privacy">{{ t('gpx.keep.privacy') }}</p>
        </template>
        <!-- There from the start, so a screen reader announces what appears in it. -->
        <p role="status" class="muted-line announcement" data-export="announcement">{{ heard }}</p>
    </div>
</template>
