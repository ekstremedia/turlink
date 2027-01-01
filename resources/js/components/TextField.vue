<script setup vapor lang="ts">
// One field of a form: a label over a bordered control that holds an icon and the input, and under it the error
// the server gave for the field. The error is tied to the input with `aria-describedby` and `aria-invalid`, so
// a screen reader reads it when the field is reached. A `hint` of what the value must be stands there until then: unlike a
// placeholder it is still there while the field is filled in. A password field gets a button that shows or hides what
// is typed. The value is the component's `v-model`; the text of the error is already in the page's language.
import { computed, ref, useId, useTemplateRef, watch } from 'vue';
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
        /** What a browser fills in: for every field about the person who fills it in (WCAG 1.3.5), and for no other. */
        autocomplete?: 'username' | 'current-password' | 'new-password' | 'one-time-code' | 'name' | 'email';
        /** A confirmation that is to start empty: password managers keep away from it in spite of its `autocomplete`. */
        byHand?: boolean;
        maxlength?: number;
        /** `words` for a name; the rest (a handle, an address, a password) are not capitalised by the keyboard. */
        autocapitalize?: 'none' | 'words';
        hint?: string;
        error?: string;
    }>(),
    {
        type: 'text',
        placeholder: undefined,
        autocomplete: undefined,
        maxlength: undefined,
        autocapitalize: 'none',
        hint: undefined,
        error: undefined,
    },
);
const value = defineModel<string>({ default: '' });

const { t } = useI18n();
const id = useId();
const noteId = `${id}-note`;
const revealed = ref(false);
// The attributes that tell password managers to stay away. They are left out of a field that names what it is, even when the
// password is revealed.
const alone = computed(() => !props.autocomplete || props.byHand);
const ignore = computed(() => (alone.value ? 'true' : undefined));
const inputType = computed(() => (props.type === 'password' && revealed.value ? 'text' : props.type));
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
    <div class="field" :class="{ invalid: error }">
        <label :for="id">{{ label }}</label>
        <span class="control">
            <AppIcon :name="icon" :size="19" />
            <input
                :id="id"
                ref="input"
                v-model="value"
                :name="name"
                :type="inputType"
                :placeholder="placeholder"
                :autocomplete="autocomplete ?? 'off'"
                :class="{ 'keeper-ignore': alone }"
                :data-1p-ignore="ignore"
                :data-bwignore="ignore"
                :data-lpignore="ignore"
                :maxlength="maxlength"
                :aria-invalid="error ? 'true' : undefined"
                :aria-describedby="error || hint ? noteId : undefined"
                :autocapitalize="autocapitalize"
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
                <AppIcon :name="revealed ? 'eye-off' : 'eye'" :size="19" />
            </button>
        </span>
        <span v-if="error" :id="noteId" :role="heard ? 'alert' : undefined" class="field-error comes from-above">{{
            error
        }}</span>
        <span v-else-if="hint" :id="noteId" class="field-note">{{ hint }}</span>
    </div>
</template>
