<script setup vapor lang="ts">
// A reader never needs the editing commands, GPS corrections or comparison of the working copy to its file.
import type { Editing } from '../gpx/editing';
import type { Suggestion, Track } from '../gpx/track';
import EditCompare from './EditCompare.vue';
import EditToolbar from './EditToolbar.vue';
import SuggestionList from './SuggestionList.vue';

defineProps<{ editing: Editing; track: Track; suggestions: Suggestion[]; moreSuggestions: boolean }>();
</script>
<template>
    <EditToolbar :track="track" :editing="editing">
        <EditCompare
            v-if="track.edit.undo > 0 && track.edit.original && track.totals"
            :original="track.edit.original"
            :edited="track.totals"
        />
        <SuggestionList
            v-if="editing.on.value && suggestions.length > 0"
            :suggestions="suggestions"
            :more="moreSuggestions"
            :editing="editing"
        />
    </EditToolbar>
</template>
