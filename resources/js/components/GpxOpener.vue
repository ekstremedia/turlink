<script setup vapor lang="ts">
// The ways into the tool, the "Open GPX" panel: a drop zone that is also a labelled file picker, then a list of rows: a
// route to draw (no file at all) and the example trip. Whatever else leads into the tool goes first in the list through
// the default slot (the trip kept on this device, `RestoreOffer`), and what is said about it comes under the list
// through the `notes` slot (`RestoreNotes`). The page itself receives dropped files (`useFileDrop`); this component
// only shows when one is on its way (`dragging`) and reports what the visitor chose.
//
// The zone is a `<label>` around a visually hidden `<input type="file">`: the input is the real control, so Tab
// reaches it, Enter and Space open the picker and a screen reader announces the label. The ring follows the input's
// keyboard focus (`.drop-zone:has(:focus-visible)` in studio.css). There is no `accept` filter: phones grey out
// files whose type they do not know, and a file that is not GPX gets its own message. With a trip open the panel is
// hidden but this is still the page's one input: the toolbar's "Open another trip" presses it (`#gpx-file`).
import { useI18n } from '../i18n';
import AppIcon from './ui/AppIcon.vue';

defineProps<{ dragging: boolean }>();
const emit = defineEmits<{ file: [file: File]; example: []; draw: []; walks: [] }>();

const { t } = useI18n();

function chosen(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    // Forget the choice at once, so choosing the same file again opens it again.
    input.value = '';
    if (file) emit('file', file);
}
</script>

<template>
    <label class="drop-zone topo" :class="{ over: dragging }">
        <AppIcon name="file-up" :size="38" />
        <template v-if="dragging">
            <strong>{{ t('gpx.open.zone_dragging') }}</strong>
        </template>
        <template v-else>
            <strong>{{ t('gpx.open.choose') }}</strong>
            <span>{{ t('gpx.open.or_drop') }}</span>
        </template>
        <!-- Its own text: the two lines above are blocks, which a label's text would join without a space. -->
        <input
            type="file"
            class="sr-only"
            id="gpx-file"
            :aria-label="dragging ? t('gpx.open.zone_dragging') : t('gpx.open.zone_name')"
            @change="chosen"
        />
    </label>
    <div class="open-list">
        <slot />
        <!-- No file needed: an empty route to draw on the map (`openDrawing`). -->
        <button type="button" class="open-item" data-open="draw" @click="emit('draw')">
            <AppIcon name="pen-line" :size="22" />{{ t('gpx.open.draw')
            }}<AppIcon class="more" name="chevron-right" :size="18" />
        </button>
        <button type="button" class="open-item" data-open="walks" @click="emit('walks')">
            <AppIcon name="route" :size="22" />{{ t('gpx.open.walks') }}
            <AppIcon class="more" name="chevron-right" :size="18" />
        </button>
        <button type="button" class="open-item" data-open="example" @click="emit('example')">
            <span class="thumbnail" aria-hidden="true"></span>
            <span>{{ t('gpx.open.example') }}<small>{{ t('gpx.open.example_hint') }}</small></span>
            <AppIcon class="more" name="chevron-right" :size="18" />
        </button>
    </div>
    <slot name="notes" />
</template>
