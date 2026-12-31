<script setup vapor lang="ts">
// One field of a form: a label over a bordered control that holds an icon and the input, and under it the error
// the server gave for the field. The error is tied to the input with `aria-describedby` and `aria-invalid`, so
// a screen reader reads it when the field is reached. A password field gets a button that shows or hides what
// is typed. The value is the component's `v-model`; the text of the error is already in the page's language.
import { computed, ref, useId } from 'vue';
import { useI18n } from '../i18n';
import type { IconName } from '../icons';
import AppIcon from './ui/AppIcon.vue';

const props = withDefaults(
    defineProps<{
        name: string;
        label: string;
        icon: IconName;
        type?: 'text' | 'email' | 'password';
        placeholder?: string;
        readonly?: boolean;
        autocomplete?: 'username' | 'username webauthn' | 'current-password' | 'one-time-code';
        maxlength?: number;
        /** `words` for a name; the rest (a handle, an address, a password) are not capitalised by the keyboard. */
        autocapitalize?: 'none' | 'words';
        error?: string;
    }>(),
    {
        type: 'text',
        placeholder: undefined,
        autocomplete: undefined,
        maxlength: undefined,
        autocapitalize: 'none',
        error: undefined,
    },
);
const value = defineModel<string>({ default: '' });

const { t } = useI18n();
const id = useId();
const errorId = `${id}-error`;
const revealed = ref(false);
// Only a page that wants the browser's own filling in supplies an autocomplete token. The attributes that tell password managers
// to stay away are left out there, even when the password is revealed.
const ignore = computed(() => (props.autocomplete ? undefined : 'true'));
const inputType = computed(() => (props.type === 'password' && revealed.value ? 'text' : props.type));
</script>

<template>
    <div class="field" :class="{ invalid: error }">
        <label :for="id">{{ label }}</label>
        <span class="control">
            <AppIcon :name="icon" :size="19" />
            <input
                :id="id"
                v-model="value"
                :name="name"
                :type="inputType"
                :placeholder="placeholder"
                :autocomplete="autocomplete ?? 'off'"
                :class="{ 'keeper-ignore': !autocomplete }"
                :data-1p-ignore="ignore"
                :data-bwignore="ignore"
                :data-lpignore="ignore"
                :maxlength="maxlength"
                :aria-invalid="error ? 'true' : undefined"
                :aria-describedby="error ? errorId : undefined"
                :autocapitalize="autocapitalize"
                spellcheck="false"
                :readonly="readonly"
                :required="!readonly"
            />
            <button
                v-if="type === 'password'"
                type="button"
                class="square"
                :aria-label="revealed ? t('account.password.hide') : t('account.password.show')"
                @click="revealed = !revealed"
            >
                <AppIcon :name="revealed ? 'eye-off' : 'eye'" :size="19" />
            </button>
        </span>
        <span v-if="error" :id="errorId" class="field-error comes from-above">{{ error }}</span>
    </div>
</template>
