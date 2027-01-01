<script setup lang="ts">
// Ask for a link to a new password (`password_resets::create` and `store`). The server answers the same whether the
// address has an account or not, so the page only says what happens if it has one. The address typed on Log in comes
// along (`carryEmail` in `account.ts`), never in the web address.
import '../../../css/login.css';
import { Link, useForm, usePage } from '@inertiajs/vue3';
import { ref } from 'vue';
import { errorText, focusFirstInvalid, takeEmail, useLostConnection, type AuthProps } from '../../account';
import FieldRow from '../../components/FieldRow.vue';
import QuietShell from '../../components/QuietShell.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import SaidLine from '../../components/ui/SaidLine.vue';

defineProps<{ languages: LanguageLink[] } & AuthProps>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();
const form = useForm({ email: takeEmail() });
const answered = () => page.flash?.notice === 'account.forgot.sent';
const sent = ref(answered());

const { lost, offline } = useLostConnection(form);
function submit() {
    // The last answer goes before the new try: a live region reads a change, not a text that was already there.
    sent.value = false;
    form.post(path('/forgot-password'), {
        ...offline,
        preserveScroll: true,
        onSuccess: () => void (sent.value = answered()),
        onError: focusFirstInvalid,
    });
}
</script>

<template>
    <QuietShell summit class="enter" :languages="languages">
        <template #link>
            <Link v-if="auth.user" class="quiet-link" :href="path('/profil')">{{ t('nav.profile') }}</Link>
            <Link v-else class="quiet-link" :href="path('/logg-inn')">{{ t('nav.login') }}</Link>
        </template>
        <form novalidate @submit.prevent="submit">
            <h1>{{ t('account.forgot.title') }}</h1>
            <p class="enter-intro">{{ t('account.forgot.intro') }}</p>
            <div class="field-group">
                <FieldRow
                    v-model="form.email"
                    name="email"
                    type="email"
                    :label="t('account.field.email')"
                    autocomplete="email"
                    :error="errorText(i18n, form.errors.email)"
                />
            </div>
            <button type="submit" class="btn primary big full" :disabled="form.processing">
                {{ t('account.forgot.submit') }}
            </button>
            <SaidLine :text="lost && t('error.generic')" class="field-error" role="alert" />
            <!-- The region is there from the start: a screen reader announces a change in it, not its arrival. -->
            <div role="status">
                <p v-if="sent" class="enter-note comes from-above">{{ t('account.forgot.sent') }}</p>
            </div>
        </form>
    </QuietShell>
</template>
