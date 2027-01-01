<script setup lang="ts">
// A setting that is on or off, of an account or of the whole site, saved when it is pressed.
import { nextTick, useId, useTemplateRef } from 'vue';
import { useAutosave } from '../../admin-requests';
import { holdFocus } from '../../focus';
import AutosaveState from './AutosaveState.vue';

const props = defineProps<{
    /** Where the save goes, and the setting's name there. */
    url: string;
    name: 'accept_friend_requests' | 'share_gpx' | 'registration_open' | 'contributed_routes_open';
    label: string;
    value: boolean;
}>();

const errorId = `${useId()}-error`;
const input = useTemplateRef<HTMLInputElement>('input');
const { draft, previous, failure, commit, undo } = useAutosave<boolean>(props.url, 'settings', props.name, props.value);

function press(event: Event) {
    draft.value = (event.target as HTMLInputElement).checked;
    void commit();
}

/** Undo goes as it is pressed, and the switch it changed gets the focus. */
function takeBack() {
    undo();
    void holdFocus(document.activeElement, nextTick(), [() => input.value]);
}
</script>

<template>
    <div class="admin-autosave" :data-field="name">
        <label class="check">
            <input
                ref="input"
                type="checkbox"
                :name="name"
                :checked="draft"
                :aria-describedby="failure ? errorId : undefined"
                @change="press"
            />
            <span>{{ label }}</span>
        </label>
        <AutosaveState :previous="previous" :failure="failure" :error-id="errorId" @undo="takeBack" />
    </div>
</template>
