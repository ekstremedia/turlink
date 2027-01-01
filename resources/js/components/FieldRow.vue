<script setup vapor lang="ts">
// One field of a quiet page's form: a row the input fills, with its label drawn on top of it, so that the whole row is the
// target, the ring is the input's own and a browser's autofill colour covers the row. Rows stand together in a `.field-group`.
// The error the server gave is under the value, inside the row, and tied to the input (`aria-describedby`, `aria-invalid`); a
// `hint` of what the value must be stands there until then. A password gets the button that shows what is typed. A form a
// password manager fills names its `autocomplete`, and so does every field about the person who fills it in (WCAG 1.3.5); without
// one the field asks every manager to leave it alone, as `TextField.vue`, the other forms' field, does.
import { computed, ref, useId, useTemplateRef, watch } from 'vue';
import { useI18n } from '../i18n';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{
    name: string;
    label: string;
    type: 'text' | 'email' | 'password';
    autocomplete?: 'username webauthn' | 'username' | 'current-password' | 'new-password' | 'name' | 'email';
    /** A value the form sends but the person does not change: the address a reset link is for. */
    readonly?: boolean;
    maxlength?: number;
    /** `words` for a name; the rest (a handle, an address, a password) are not capitalised by the keyboard. */
    autocapitalize?: 'words';
    hint?: string;
    error?: string;
}>();
const value = defineModel<string>({ default: '' });

const { t } = useI18n();
const id = useId();
const noteId = `${id}-note`;
const revealed = ref(false);
const inputType = computed(() => (props.type === 'password' && revealed.value ? 'text' : props.type));
const ignore = computed(() => (props.autocomplete ? undefined : 'true'));
const input = useTemplateRef<HTMLInputElement>('input');
// Said at once only where the focus already is (Enter in the field). Elsewhere it is read as the focus comes to the field
// (`focusFirstInvalid`), and a form with several errors would otherwise say them all.
const heard = ref(false);
watch(
    () => props.error,
    (error) => (heard.value = !!error && document.activeElement === input.value),
);
</script>

<template>
    <div class="field-row" :class="{ invalid: error, 'has-eye': type === 'password' }">
        <label :for="id">{{ label }}</label>
        <input
            :id="id"
            ref="input"
            v-model="value"
            :name="name"
            :type="inputType"
            :autocomplete="autocomplete ?? 'off'"
            :class="{ 'keeper-ignore': !autocomplete }"
            :data-1p-ignore="ignore"
            :data-bwignore="ignore"
            :data-lpignore="ignore"
            :readonly="readonly"
            :maxlength="maxlength"
            :aria-invalid="error ? 'true' : undefined"
            :aria-describedby="error || hint ? noteId : undefined"
            :autocapitalize="autocapitalize ?? 'none'"
            spellcheck="false"
            required
        />
        <button
            v-if="type === 'password'"
            type="button"
            class="square"
            :aria-label="revealed ? t('account.password.hide') : t('account.password.show')"
            @click="revealed = !revealed"
        >
            <AppIcon :name="revealed ? 'eye-off' : 'eye'" :size="21" />
        </button>
        <span v-if="error" :id="noteId" :role="heard ? 'alert' : undefined" class="field-error comes from-above">{{
            error
        }}</span>
        <span v-else-if="hint" :id="noteId" class="field-hint">{{ hint }}</span>
    </div>
</template>
