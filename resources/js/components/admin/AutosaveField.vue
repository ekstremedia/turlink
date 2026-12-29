<script setup lang="ts">
// A text of an account that saves itself on Enter or on leaving the field; Escape puts back what is saved.
//
// `:value` and `@input`, not `v-model`: the virtual DOM's `v-model` would add its code to the entry every page loads.
import { useId } from 'vue';
import { useAutosave } from '../../admin-requests';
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
const { saved, draft, previous, failure, commit, undo } = useAutosave<string>(
    props.url,
    'account',
    props.name,
    props.value,
);
</script>

<template>
    <form class="admin-autosave" :data-field="name" novalidate @submit.prevent="commit">
        <label :for="id">{{ label }}</label>
        <input
            :id="id"
            :value="draft"
            :name="name"
            :type="name === 'email' ? 'email' : 'text'"
            :maxlength="maxlength"
            :aria-invalid="failure ? 'true' : undefined"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            data-1p-ignore="true"
            data-bwignore="true"
            data-lpignore="true"
            @input="draft = ($event.target as HTMLInputElement).value"
            @blur="commit"
            @keydown.esc="draft = saved"
        />
        <AutosaveState :previous="previous" :failure="failure" @undo="undo" />
    </form>
</template>
