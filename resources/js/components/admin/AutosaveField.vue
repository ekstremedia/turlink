<script setup lang="ts">
// A text of an account that saves itself on Enter or on leaving the field; Escape puts back what is saved. One that is refused
// stays as it was typed, with the reason under it.
//
// `:value` and `@input`, not `v-model`: the virtual DOM's `v-model` would add its code to the entry every page loads.
import { nextTick, useId, useTemplateRef } from 'vue';
import { useAutosave } from '../../admin-requests';
import { holdFocus } from '../../focus';
import AutosaveState from './AutosaveState.vue';

const props = defineProps<{
    /** Where the save goes, and the field's name there. */
    url: string;
    name: 'name' | 'username' | 'email';
    label: string;
    value: string;
    maxlength: number;
}>();

const id = useId();
const errorId = `${id}-error`;
const input = useTemplateRef<HTMLInputElement>('input');
const { saved, draft, previous, failure, commit, leave, undo, reset } = useAutosave<string>(
    props.url,
    'account',
    props.name,
    props.value,
);

/** Undo goes as it is pressed, and the field it changed gets the focus. */
function takeBack() {
    undo();
    void holdFocus(document.activeElement, nextTick(), [() => input.value]);
}
</script>

<template>
    <form class="admin-autosave" :data-field="name" novalidate @submit.prevent="commit">
        <label :for="id">{{ label }}</label>
        <input
            :id="id"
            ref="input"
            :value="draft"
            :name="name"
            :type="name === 'email' ? 'email' : 'text'"
            :maxlength="maxlength"
            :aria-invalid="failure && draft !== saved ? 'true' : undefined"
            :aria-describedby="failure ? errorId : undefined"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            data-1p-ignore="true"
            data-bwignore="true"
            data-lpignore="true"
            @input="draft = ($event.target as HTMLInputElement).value"
            @blur="leave"
            @keydown.esc="reset"
        />
        <AutosaveState :previous="previous" :failure="failure" :error-id="errorId" @undo="takeBack" />
    </form>
</template>
