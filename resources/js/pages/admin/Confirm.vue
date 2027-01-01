<script setup lang="ts">
// Open the panel with any passkey on the account, or with the password below it (`DoorForm.vue`). When the account has no
// passkey yet and the browser supports WebAuthn, confirming with the password can offer to add one.
import '../../../css/admin.css';
import { Link, router, usePage } from '@inertiajs/vue3';
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import type { AuthProps } from '../../account';
import { PasskeyError, addPasskey, passkeysSupported } from '../../account/passkeys';
import AccountShell from '../../components/AccountShell.vue';
import DoorForm from '../../components/admin/DoorForm.vue';
import ForgotPasswordLink from '../../components/ForgotPasswordLink.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';

const props = defineProps<{ languages: LanguageLink[]; passkeys: boolean; canReset: boolean } & AuthProps>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();

const notice = computed(() => {
    const key = page.flash?.notice;
    return typeof key === 'string' && i18n.has(key) ? t(key) : null;
});

// Both skipping and adding a passkey lead back to the page the server remembered.
const destination = computed(() => {
    const url = page.flash?.admin_continue;
    return typeof url === 'string' ? url : null;
});

const addButton = useTemplateRef<HTMLButtonElement>('addButton');
const offer = useTemplateRef<HTMLElement>('offer');
const added = ref(false);
const problem = ref<string | null>(null);
const adding = ref(false);

async function add() {
    if (adding.value) return;
    problem.value = null;
    adding.value = true;
    try {
        await addPasskey(path);
        added.value = true;
        await nextTick();
        offer.value?.querySelector('a')?.focus();
    } catch (error) {
        const reason = error instanceof PasskeyError ? error.reason : null;
        problem.value =
            reason === 'throttled'
                ? t('account.error.throttled')
                : reason === 'offline'
                  ? t('error.generic')
                  : reason === 'registered'
                    ? t('account.error.passkey_exists')
                    : t('admin.confirm.not_added');
    } finally {
        adding.value = false;
    }
}

/** Sends the password as a visit: the answer is the page that was asked for, or this one with the offer. */
const send = (password: string) =>
    new Promise<string | null>((resolve) =>
        router.post(
            path('/admin/confirm'),
            { password, offer_passkey: passkeysSupported() && !props.passkeys },
            {
                onSuccess: async () => {
                    await nextTick();
                    addButton.value?.focus();
                },
                onError: (errors) => resolve(errors.password ?? 'error.generic'),
                onNetworkError: () => {
                    resolve('error.generic');
                    return false;
                },
                onFinish: () => resolve(null),
            },
        ),
    );
</script>

<template>
    <AccountShell :languages="languages">
        <section v-if="destination" ref="offer" class="admin-door">
            <h1>{{ t('admin.confirm.offer') }}</h1>
            <div role="status">
                <p class="case-note">{{ added ? t('admin.confirm.added') : t('admin.confirm.add_choice') }}</p>
            </div>
            <button
                v-if="!added"
                ref="addButton"
                type="button"
                class="btn primary full"
                :aria-disabled="adding"
                @click="add"
            >
                <AppIcon name="key-round" :size="18" />{{ t('admin.confirm.add') }}
            </button>
            <SaidLine :text="problem" class="field-error" role="alert" />
            <Link :href="destination" class="btn full" :class="added ? 'primary' : 'outline'" replace>
                {{ added ? t('admin.confirm.continue') : t('admin.confirm.skip') }}
            </Link>
        </section>
        <section v-else class="admin-door">
            <h1>{{ t('admin.confirm.title') }}</h1>
            <p class="case-note">{{ t('admin.confirm.intro') }}</p>
            <SaidLine :text="notice" class="field-error" role="alert" />
            <DoorForm :passkeys="passkeys" :send="send" @opened="router.visit($event)">
                <ForgotPasswordLink v-if="canReset" />
            </DoorForm>
        </section>
    </AccountShell>
</template>
