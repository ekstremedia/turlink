<script setup lang="ts">
// A setting that is on or off, of an account or of the whole site, saved when it is pressed.
import { useAutosave } from '../../admin-requests';
import AutosaveState from './AutosaveState.vue';

const props = defineProps<{
    /** Where the save goes, and the setting's name there. */
    url: string;
    name: 'accept_friend_requests' | 'share_gpx' | 'registration_open' | 'contributed_routes_open';
    label: string;
    value: boolean;
}>();

const { draft, previous, failure, commit, undo } = useAutosave<boolean>(props.url, 'settings', props.name, props.value);

function press(event: Event) {
    draft.value = (event.target as HTMLInputElement).checked;
    void commit();
}
</script>

<template>
    <div class="admin-autosave" :data-field="name">
        <label class="check">
            <input type="checkbox" :name="name" :checked="draft" @change="press" />
            <span>{{ label }}</span>
        </label>
        <AutosaveState :previous="previous" :failure="failure" @undo="undo" />
    </div>
</template>
