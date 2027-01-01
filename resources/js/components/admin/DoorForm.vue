<script setup lang="ts">
// The two ways through the door of `/admin`: a passkey first, when the account has one and the browser can use it, and the
// password under it. The confirm page (`pages/admin/Confirm.vue`) draws it, and the dialog over a page whose two hours are over
// (`DoorDialog.vue`). The passkey is checked here; the password is handed to `send`, which the two do differently, and is
// kept nowhere but in the field.
import { usePage } from '@inertiajs/vue3';
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef } from 'vue';
import { errorText } from '../../account';
import { PasskeyError, loginWithPasskey, passkeysSupported } from '../../account/passkeys';
import { useI18n } from '../../i18n';
import TextField from '../TextField.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';

const props = defineProps<{
    /** Whether the account has a passkey. */
    passkeys: boolean;
    /** Sends the password. Answers why it was refused, a text key, or nothing. */
    send: (password: string) => Promise<string | null | undefined>;
}>();
const emit = defineEmits<{
    /** A passkey opened the door. The server says which page it led to. */
    opened: [page: string];
}>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage<{ auth?: { user: { email: string } | null } }>();

const showPasskey = computed(() => props.passkeys && passkeysSupported());
const password = ref('');
const refused = ref<string | null>(null);
const passkeyError = ref<string | null>(null);
/** One of the two is being checked. The buttons rest and keep the focus: never `disabled`, which would drop it. */
const busy = ref(false);
const form = useTemplateRef<HTMLFormElement>('form');

let controller: AbortController | undefined;
onBeforeUnmount(() => controller?.abort());

async function usePasskey() {
    if (busy.value) return;
    passkeyError.value = null;
    busy.value = true;
    controller = new AbortController();
    try {
        emit('opened', await loginWithPasskey(path, { at: '/admin/confirm/passkey', signal: controller.signal }));
    } catch (error) {
        const reason = error instanceof PasskeyError ? error.reason : null;
        if (reason === 'aborted') return;
        passkeyError.value =
            reason === 'throttled'
                ? t('account.error.throttled')
                : reason === 'offline'
                  ? t('error.generic')
                  : t('account.error.passkey');
    } finally {
        busy.value = false;
    }
}

async function submit() {
    if (busy.value) return;
    // A password manager may have filled the field without dispatching an input event.
    // The model is told, so that emptying it empties the field.
    const typed = (password.value = new FormData(form.value!).get('password')?.toString() ?? '');
    passkeyError.value = null;
    refused.value = null;
    busy.value = true;
    const why = await props.send(typed);
    busy.value = false;
    password.value = '';
    refused.value = why ?? null;
    if (!why) return;
    await nextTick();
    form.value?.querySelector<HTMLElement>('input[name="password"]')?.focus();
}
</script>

<template>
    <form ref="form" novalidate @submit.prevent="submit">
        <div v-if="showPasskey" class="admin-door-passkey">
            <button type="button" class="btn primary full" :aria-disabled="busy" @click="usePasskey">
                <AppIcon name="key-round" :size="18" />{{ t('admin.confirm.passkey') }}
            </button>
            <SaidLine :text="passkeyError" class="field-error" role="alert" />
        </div>
        <!-- Kept off screen for password managers that look for a username beside current-password. -->
        <input
            type="email"
            name="email"
            :value="page.props.auth?.user?.email"
            autocomplete="username"
            tabindex="-1"
            aria-hidden="true"
            class="sr-only"
        />
        <TextField
            v-model="password"
            name="password"
            type="password"
            :label="t('account.field.password')"
            icon="lock-keyhole"
            autocomplete="current-password"
            :error="errorText(i18n, refused ?? undefined)"
        />
        <slot />
        <button type="submit" class="btn full" :class="showPasskey ? 'outline' : 'primary'" :aria-disabled="busy">
            {{ t('admin.confirm.submit') }}
        </button>
    </form>
</template>
