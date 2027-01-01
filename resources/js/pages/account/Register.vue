<script setup lang="ts">
// Create an account, on the quiet page as Log in is. The form posts to `registrations::store`, which logs the new account in and
// goes to its profile; a refusal comes back as text keys in `errors.<field>` (`account.error.*`) that the page puts in its own
// language. While registration is closed (`features::registration_open`) the page says so and has no form. The two documents are
// offered before anything is asked for.
import '../../../css/login.css';
import { useForm } from '@inertiajs/vue3';
import { onBeforeUnmount, ref, shallowRef } from 'vue';
import { errorText, focusFirstInvalid, rememberAccountId, useLostConnection, type AuthProps } from '../../account';
import { availableUsername, registrationProof } from '../../account/registration';
import { holdFocus } from '../../focus';
import FieldRow from '../../components/FieldRow.vue';
import QuietShell from '../../components/QuietShell.vue';
import AuthSwitch from '../../components/ui/AuthSwitch.vue';
import LegalLine from '../../components/ui/LegalLine.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';

const props = defineProps<
    { languages: LanguageLink[]; open: boolean; termsVersion: string | null; altchaRequired: boolean } & AuthProps
>();

const i18n = useI18n();
const { t, path } = i18n;
const form = useForm({ name: '', username: '', email: '', password: '', terms_version: '', altcha: '' });
// A new account is about to be signed in: nobody the map page remembered is this browser's account any more.
rememberAccountId(null);

const error = (field: keyof typeof form.errors) => errorText(i18n, form.errors[field]);

const { lost, offline } = useLostConnection(form);
const checking = shallowRef<AbortController>();
const checkFailed = ref(false);
let usernameEdited = false;
let lookup: AbortController | undefined;

function cancelLookup() {
    lookup?.abort();
    lookup = undefined;
}

function editUsername() {
    usernameEdited = true;
    cancelLookup();
}

/** Suggest the full name once, then leave a deliberate choice or deletion alone. */
async function suggestUsername() {
    if (!props.open || form.username || usernameEdited || checking.value || form.processing) return;
    const suggestion = form.name
        .normalize('NFC')
        .toLowerCase()
        .replaceAll('å', 'aa')
        .replaceAll('æ', 'ae')
        .replaceAll('ø', 'o')
        .replaceAll('ß', 'ss')
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 24);
    if (suggestion.length < 3) return;
    form.username = suggestion;
    form.clearErrors('username');
    if (!props.altchaRequired) return;
    const attempt = new AbortController();
    lookup = attempt;
    try {
        const available = await availableUsername(suggestion, attempt);
        if (lookup === attempt && form.username === suggestion) form.username = available;
    } catch {
        // Keep the local suggestion. Registration always checks uniqueness again.
    } finally {
        if (lookup === attempt) lookup = undefined;
    }
}

onBeforeUnmount(() => {
    cancelLookup();
    checking.value?.abort();
});

/** Answers once the check and the request are over: the button is off until then, and has the focus again afterwards. */
async function submit() {
    if (checking.value || form.processing || !props.open) return;
    cancelLookup();
    if (props.altchaRequired) {
        const attempt = new AbortController();
        checking.value = attempt;
        checkFailed.value = lost.value = false;
        form.clearErrors('altcha');
        try {
            const proof = await registrationProof(attempt);
            if (attempt.signal.aborted || !props.open) return;
            form.altcha = proof;
        } catch {
            checkFailed.value = true;
            return;
        } finally {
            checking.value = undefined;
        }
    }
    await new Promise<void>((over) =>
        form.post(path('/register'), {
            ...offline,
            onError: focusFirstInvalid,
            onFinish: () => {
                form.reset('altcha');
                over();
            },
        }),
    );
}
</script>

<template>
    <QuietShell summit class="enter enter-register" :class="{ 'enter-long': open }" :languages="languages">
        <!-- No browser validation: its bubbles speak the browser's language, and the page has its own texts. -->
        <form v-if="open" novalidate @submit.prevent="holdFocus(($event as SubmitEvent).submitter, submit())">
            <h1>{{ t('account.register.title') }}</h1>
            <AuthSwitch to="login">{{ t('account.register.has_account') }}</AuthSwitch>
            <LegalLine />
            <!-- The server has the rules (`src/rules.rs`): the lengths only stop the typing where it would refuse. -->
            <div class="field-group">
                <FieldRow
                    v-model="form.name"
                    name="name"
                    type="text"
                    :label="t('account.field.name')"
                    autocomplete="name"
                    autocapitalize="words"
                    :maxlength="95"
                    :error="error('name')"
                    @input="cancelLookup"
                    @focusout="suggestUsername"
                />
                <FieldRow
                    v-model="form.username"
                    name="username"
                    type="text"
                    :label="t('account.field.username')"
                    autocomplete="username"
                    :maxlength="24"
                    :error="error('username')"
                    @input="editUsername"
                />
                <FieldRow
                    v-model="form.email"
                    name="email"
                    type="email"
                    :label="t('account.field.email')"
                    autocomplete="email"
                    :error="error('email')"
                />
                <FieldRow
                    v-model="form.password"
                    name="password"
                    type="password"
                    :label="t('account.field.password')"
                    autocomplete="new-password"
                    :hint="t('account.placeholder.new_password')"
                    :error="error('password')"
                />
            </div>
            <p class="enter-note">{{ t('account.register.private') }}</p>
            <label v-if="termsVersion" class="enter-terms">
                <input
                    v-model="form.terms_version"
                    name="terms_version"
                    type="checkbox"
                    :true-value="termsVersion"
                    false-value=""
                    required
                    :aria-invalid="!!error('terms_version')"
                    :aria-describedby="error('terms_version') ? 'terms-error' : undefined"
                />
                {{ t('legal.accept', { version: termsVersion }) }}
            </label>
            <SaidLine :text="error('terms_version')" id="terms-error" class="field-error" role="alert" />
            <SaidLine
                :text="checkFailed ? t('account.error.altcha') : error('altcha')"
                class="field-error"
                role="alert"
            />
            <SaidLine :text="lost && t('error.generic')" class="field-error" role="alert" />
            <button type="submit" class="btn primary big full" :disabled="form.processing || !!checking">
                {{ checking ? t('account.register.checking') : t('account.register.submit') }}
            </button>
            <p class="sr-only" role="status">{{ checking ? t('account.register.checking') : '' }}</p>
        </form>
        <div v-else class="enter-dead">
            <h1>{{ t('account.register.title') }}</h1>
            <AuthSwitch to="login">{{ t('account.register.has_account') }}</AuthSwitch>
            <p class="enter-intro">{{ t('account.error.registration_closed') }}</p>
            <LegalLine />
        </div>
    </QuietShell>
</template>
