<script setup lang="ts">
// Choose a new password from an emailed link (`password_resets::edit` and `update`). A link that no longer works says
// so before anything is typed, with the way to a new one. `account` is whose password the link changes, `null` for a
// dead link; `signedInAs` names the browser's own account when that is another one, which stays signed in.
//
// Every link out is a plain link, never Inertia's: the address holds the token, so the page's document sends no
// `Referer`, and an Inertia visit keeps the document. A form refused after it would be sent "back" to this page.
import '../../../css/login.css';
import { useForm } from '@inertiajs/vue3';
import { computed } from 'vue';
import { errorText, focusFirstInvalid, rememberAccountId, useLostConnection, type AuthProps } from '../../account';
import FieldRow from '../../components/FieldRow.vue';
import QuietShell from '../../components/QuietShell.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import SaidLine from '../../components/ui/SaidLine.vue';

const props = defineProps<
    {
        languages: LanguageLink[];
        token: string;
        email: string;
        account: string | null;
        signedInAs: string | null;
    } & AuthProps
>();

const i18n = useI18n();
const { t, path } = i18n;
const form = useForm({ token: props.token, email: props.email, password: '' });
// The reset signs this browser in, maybe as another than the map page remembers (as on Log in). Not when the link
// is dead, which changes nothing, or when the browser stays on the account it has.
if (props.account && !props.signedInAs) rememberAccountId(null);

const error = (field: keyof typeof form.errors) => errorText(i18n, form.errors[field]);
// The link may also die while the page is open: the server says so on the form.
const dead = computed(() => !props.account || form.errors.email === 'account.error.reset_link');

const { lost, offline } = useLostConnection(form);
function submit() {
    form.post(path('/reset-password'), { ...offline, onError: focusFirstInvalid });
}
</script>

<template>
    <QuietShell summit class="enter" :languages="languages">
        <template #link>
            <a v-if="auth.user" class="quiet-link" :href="path('/profil')">{{ t('nav.profile') }}</a>
            <a v-else class="quiet-link" :href="path('/logg-inn')">{{ t('nav.login') }}</a>
        </template>
        <div v-if="dead" class="enter-dead comes from-above">
            <h1>{{ t('account.reset.title') }}</h1>
            <p class="enter-intro" role="alert">{{ t('account.error.reset_link') }}</p>
            <a class="btn primary big full" :href="path('/glemt-passord')">{{ t('account.reset.again') }}</a>
        </div>
        <form v-else novalidate @submit.prevent="submit">
            <h1>{{ t('account.reset.title') }}</h1>
            <p v-if="signedInAs" class="enter-intro">
                {{ t('account.reset.other_account', { current: signedInAs, account: account ?? '' }) }}
            </p>
            <div class="field-group">
                <!-- Both fields name their `autocomplete`, unlike the forms outside Log in: without it a password
                     manager keeps the old password and fills that in at the next login. -->
                <FieldRow
                    v-model="form.email"
                    name="email"
                    type="email"
                    :label="t('account.field.email')"
                    autocomplete="username"
                    readonly
                    :error="error('email')"
                />
                <FieldRow
                    v-model="form.password"
                    name="password"
                    type="password"
                    :label="t('account.reset.password')"
                    autocomplete="new-password"
                    :hint="t('account.placeholder.new_password')"
                    :error="error('password')"
                />
            </div>
            <button type="submit" class="btn primary big full" :disabled="form.processing">
                {{ t('account.reset.submit') }}
            </button>
            <SaidLine :text="lost && t('error.generic')" class="field-error" role="alert" />
        </form>
    </QuietShell>
</template>
