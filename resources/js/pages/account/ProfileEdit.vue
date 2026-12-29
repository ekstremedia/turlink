<script setup lang="ts">
// Edit the profile: name, username and email, and in a form of its own the password. The server saves them and goes back to the
// profile with a notice (`profile::update`); a refusal comes back as text keys in `errors.<field>`. The rules are the server's
// and the app's too (`profile::UpdateProfile`). The account's settings are changed on the profile itself.
//
// A new email address also asks for the password, in a field that is there only while the address differs from the
// account's. The server decides: its refusal shows the field whatever the page took the address to be.
import { Link, useForm } from '@inertiajs/vue3';
import { computed, ref, watch } from 'vue';
import { errorText, focusFirstInvalid, useLostConnection, type AuthProps } from '../../account';
import AccountFields from '../../components/AccountFields.vue';
import AccountShell from '../../components/AccountShell.vue';
import ForgotPasswordLink from '../../components/ForgotPasswordLink.vue';
import TextField from '../../components/TextField.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeaving } from '../../motion';
import SaidLine from '../../components/ui/SaidLine.vue';

/** `canReset`: the site can send the link for a forgotten password (`reset_by_email_offered`). */
const props = defineProps<{ languages: LanguageLink[]; canReset: boolean } & AuthProps>();

const i18n = useI18n();
const { t, path } = i18n;
// The router only sends a signed-in visitor here; an empty form is what a missing account would show.
const form = useForm({
    name: props.auth.user?.name ?? '',
    username: props.auth.user?.username ?? '',
    email: props.auth.user?.email ?? '',
    current_password: '',
});

/** Whether the address is another than the account's, as the server compares them: trimmed and lower-cased. */
const newAddress = computed(() => form.email.trim().toLowerCase() !== (props.auth.user?.email ?? ''));
const asked = computed(() => newAddress.value || !!form.errors.current_password);
const passwordPart = ref<HTMLElement | null>(null);
const { shown: passwordShown, leaving: passwordLeaving } = useLeaving(() => asked.value, passwordPart);
// A refusal is about the address it was given for.
watch(
    () => form.email,
    () => form.clearErrors('current_password'),
);

const error = (field: keyof typeof form.errors) => errorText(i18n, form.errors[field]);

const { lost, offline } = useLostConnection();
function submit() {
    // A password typed for an address that was then put back is not sent.
    if (!asked.value) form.current_password = '';
    form.put(path('/profile'), {
        ...offline,
        onError: () => {
            form.reset('current_password');
            void focusFirstInvalid();
        },
    });
}

// The password has a form of its own (`password::update`): the profile is saved without it, and it asks for today's.
const passwords = useForm({ current_password: '', password: '' });

const { lost: passwordLost, offline: passwordOffline } = useLostConnection();
function changePassword() {
    passwords.put(path('/profile/password'), {
        ...passwordOffline,
        onError: () => {
            passwords.reset();
            void focusFirstInvalid();
        },
    });
}
</script>

<template>
    <AccountShell :languages="languages">
        <!-- No browser validation: its bubbles speak the browser's language, and the page has its own texts. -->
        <form novalidate @submit.prevent="submit">
            <h1>{{ t('account.edit.title') }}</h1>
            <p class="case-note">{{ t('account.edit.intro') }}</p>
            <AccountFields
                v-model:name="form.name"
                v-model:username="form.username"
                v-model:email="form.email"
                :error="error"
            />
            <div v-if="passwordShown" ref="passwordPart" class="comes from-above" :inert="passwordLeaving">
                <TextField
                    v-model="form.current_password"
                    name="current_password"
                    type="password"
                    :label="t('account.edit.password')"
                    icon="lock-keyhole"
                    :placeholder="t('account.placeholder.password')"
                    :error="error('current_password')"
                />
                <ForgotPasswordLink v-if="canReset" />
            </div>

            <button type="submit" class="btn primary full" :disabled="form.processing">
                {{ t('account.edit.submit') }}
            </button>
            <SaidLine :text="lost && t('error.generic')" class="field-error" role="alert" />
            <p class="account-links">
                <Link :href="path('/profile')">{{ t('account.edit.cancel') }}</Link>
            </p>
        </form>

        <!-- `settings-view`: the rule and the heading of a section of its own, under the profile's form. -->
        <form class="settings-view" data-form="password" novalidate @submit.prevent="changePassword">
            <h2>{{ t('account.change_password.title') }}</h2>
            <p class="case-note">{{ t('account.change_password.text') }}</p>
            <TextField
                v-model="passwords.current_password"
                name="current_password"
                type="password"
                :label="t('account.change_password.current')"
                icon="lock-keyhole"
                :placeholder="t('account.placeholder.password')"
                :error="errorText(i18n, passwords.errors.current_password)"
            />
            <ForgotPasswordLink v-if="canReset" />
            <TextField
                v-model="passwords.password"
                name="password"
                type="password"
                :label="t('account.change_password.new')"
                icon="lock-keyhole"
                :placeholder="t('account.placeholder.new_password')"
                :error="errorText(i18n, passwords.errors.password)"
            />
            <button type="submit" class="btn outline full" :disabled="passwords.processing">
                {{ t('account.change_password.submit') }}
            </button>
            <SaidLine :text="passwordLost && t('error.generic')" class="field-error" role="alert" />
        </form>
    </AccountShell>
</template>
