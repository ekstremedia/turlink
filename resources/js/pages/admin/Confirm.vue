<script setup lang="ts">
// The door of `/admin`: the password, or a passkey of this account, before the panel opens. The confirmation is the
// server's and holds for two hours on this device; a change sent after that is not made, and lands here with a notice.
import '../../../css/admin.css';
import { router, useForm, usePage } from '@inertiajs/vue3';
import { computed, onMounted, ref } from 'vue';
import { errorText, focusFirstInvalid, type AuthProps } from '../../account';
import { PasskeyError, loginWithPasskey, passkeysSupported } from '../../account/passkeys';
import AccountShell from '../../components/AccountShell.vue';
import ForgotPasswordLink from '../../components/ForgotPasswordLink.vue';
import TextField from '../../components/TextField.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';

/**
 * `passkeys`: whether the account has one that may open the door. `reenrol`: it has passkeys, but every one was added
 * without the door open, so none may. `canReset`: the site can send the link for a forgotten password.
 */
const props = defineProps<
    { languages: LanguageLink[]; passkeys: boolean; reenrol: boolean; canReset: boolean } & AuthProps
>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();
const form = useForm({ password: '' });

// The server flashes the key of a text (`admin.confirm.again`) when it stopped a change.
const notice = computed(() => {
    const key = page.flash?.notice;
    return typeof key === 'string' && i18n.has(key) ? t(key) : null;
});

const supported = ref(false);
onMounted(() => (supported.value = props.passkeys && passkeysSupported()));

const passkeyError = ref<string | null>(null);
const asking = ref(false);

async function press() {
    // The last message goes first, so that the same failure twice is announced twice.
    passkeyError.value = null;
    asking.value = true;
    try {
        router.visit(await loginWithPasskey(path, { at: '/admin/confirm/passkey' }));
    } catch (error) {
        const reason = error instanceof PasskeyError ? error.reason : null;
        passkeyError.value =
            reason === 'throttled'
                ? t('account.error.throttled')
                : reason === 'offline'
                  ? t('error.generic')
                  : t('account.error.passkey');
    } finally {
        asking.value = false;
    }
}

function submit() {
    form.post(path('/admin/confirm'), {
        onError: () => {
            form.reset('password');
            void focusFirstInvalid();
        },
    });
}
</script>

<template>
    <AccountShell :languages="languages">
        <form class="admin-door" novalidate @submit.prevent="submit">
            <h1>{{ t('admin.confirm.title') }}</h1>
            <p class="case-note">{{ t('admin.confirm.intro') }}</p>
            <SaidLine :text="notice" class="field-error" role="alert" />
            <TextField
                v-model="form.password"
                name="password"
                type="password"
                :label="t('account.field.password')"
                icon="lock-keyhole"
                :placeholder="t('account.placeholder.password')"
                autocomplete="current-password"
                :error="errorText(i18n, form.errors.password)"
            />
            <ForgotPasswordLink v-if="canReset" />
            <button type="submit" class="btn primary full" :disabled="form.processing">
                {{ t('admin.confirm.submit') }}
            </button>
            <template v-if="supported">
                <button type="button" class="btn outline full" :disabled="asking" @click="press">
                    <AppIcon name="key-round" :size="18" />{{ t('admin.confirm.passkey') }}
                </button>
                <SaidLine :text="passkeyError" class="field-error" role="alert" />
            </template>
            <p v-if="reenrol" class="case-note">{{ t('admin.confirm.reenrol') }}</p>
        </form>
    </AccountShell>
</template>
