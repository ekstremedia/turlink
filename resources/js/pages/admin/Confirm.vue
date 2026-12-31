<script setup lang="ts">
// Open the panel with a password or an approved passkey. Only a password can lead to the optional approval step.
import '../../../css/admin.css';
import { Link, router, useForm, usePage } from '@inertiajs/vue3';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue';
import { errorText, focusFirstInvalid, type AuthProps } from '../../account';
import { PasskeyError, approveAdminPasskey, loginWithPasskey, passkeysSupported } from '../../account/passkeys';
import AccountShell from '../../components/AccountShell.vue';
import ForgotPasswordLink from '../../components/ForgotPasswordLink.vue';
import TextField from '../../components/TextField.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';

/** The same account can have passkeys that already work here and others it can still approve. */
const props = defineProps<
    { languages: LanguageLink[]; passkeys: boolean; canApprove: boolean; canReset: boolean } & AuthProps
>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();
const form = useForm({ password: '', offer_passkey: false });

const notice = computed(() => {
    const key = page.flash?.notice;
    return typeof key === 'string' && i18n.has(key) ? t(key) : null;
});

// Both skipping and approving lead back to the page the server remembered.
const destination = computed(() => {
    const url = page.flash?.admin_continue;
    return typeof url === 'string' ? url : null;
});
const supported = ref(false);
onMounted(() => (supported.value = passkeysSupported()));

const approve = useTemplateRef<HTMLButtonElement>('approve');
const offer = useTemplateRef<HTMLElement>('offer');
const approved = ref(false);
const passkeyError = ref<string | null>(null);
const asking = ref(false);
let controller: AbortController | undefined;
onBeforeUnmount(() => controller?.abort());

async function press() {
    if (asking.value || form.processing) return;
    passkeyError.value = null;
    asking.value = true;
    controller = new AbortController();
    try {
        if (destination.value) {
            await approveAdminPasskey(path, controller.signal);
            approved.value = true;
            await nextTick();
            offer.value?.querySelector('a')?.focus();
        } else {
            router.visit(await loginWithPasskey(path, { at: '/admin/confirm/passkey' }));
        }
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

function submit(event: SubmitEvent) {
    if (asking.value || form.processing) return;
    // A password manager may have filled the field without dispatching an input event.
    form.password = new FormData(event.currentTarget as HTMLFormElement).get('password')?.toString() ?? '';
    form.offer_passkey = supported.value && props.canApprove;
    passkeyError.value = null;
    form.post(path('/admin/confirm'), {
        onSuccess: async () => {
            form.reset('password');
            await nextTick();
            approve.value?.focus();
        },
        onError: () => {
            form.reset('password');
            void focusFirstInvalid();
        },
    });
}
</script>

<template>
    <AccountShell :languages="languages">
        <section v-if="destination" ref="offer" class="admin-door">
            <h1>{{ t('admin.confirm.offer') }}</h1>
            <div role="status">
                <p class="case-note">{{ approved ? t('admin.confirm.approved') : t('admin.confirm.choice') }}</p>
            </div>
            <button
                v-if="!approved"
                ref="approve"
                type="button"
                class="btn primary full"
                :disabled="asking"
                @click="press"
            >
                <AppIcon name="key-round" :size="18" />{{ t('admin.confirm.approve') }}
            </button>
            <SaidLine :text="passkeyError" class="field-error" role="alert" />
            <Link :href="destination" class="btn full" :class="approved ? 'primary' : 'outline'" replace>
                {{ approved ? t('admin.confirm.continue') : t('admin.confirm.skip') }}
            </Link>
        </section>
        <form v-else class="admin-door" novalidate @submit.prevent="submit">
            <h1>{{ t('admin.confirm.title') }}</h1>
            <p class="case-note">{{ t('admin.confirm.intro') }}</p>
            <SaidLine :text="notice" class="field-error" role="alert" />
            <TextField
                :model-value="auth.user?.email"
                name="email"
                type="email"
                :label="t('account.field.email')"
                icon="mail"
                autocomplete="username"
                readonly
            />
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
            <button type="submit" class="btn primary full" :disabled="form.processing || asking">
                {{ t('admin.confirm.submit') }}
            </button>
            <template v-if="supported && passkeys">
                <button type="button" class="btn outline full" :disabled="asking || form.processing" @click="press">
                    <AppIcon name="key-round" :size="18" />{{ t('admin.confirm.passkey') }}
                </button>
                <SaidLine :text="passkeyError" class="field-error" role="alert" />
            </template>
            <p v-if="supported && canApprove" class="case-note">{{ t('admin.confirm.hint') }}</p>
        </form>
    </AccountShell>
</template>
