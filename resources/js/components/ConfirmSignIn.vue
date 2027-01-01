<script setup lang="ts">
// "Confirm it's you" before a passkey is added, when the last sign-in is more than ten minutes old. The password
// comes first, then "Forgot your password?" and, for an account with a passkey, "Use a passkey". The press that sends
// the password also goes on to the new passkey (`add`). A passkey check uses that press up, and a browser wants one
// right before it makes a passkey (Safari), so the dialog then asks for one more. The page owns `open` and makes the
// passkey; a dialog that was closed while something was under way does nothing with the answer, and takes the
// device's own question away.
import { nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import { errorText } from '../account';
import { confirmPassword } from '../account/confirm';
import { PasskeyError, confirmWithPasskey } from '../account/passkeys';
import { useI18n } from '../i18n';
import ForgotPasswordLink from './ForgotPasswordLink.vue';
import TextField from './TextField.vue';
import AppDialog from './ui/AppDialog.vue';
import SaidLine from './ui/SaidLine.vue';

const props = defineProps<{
    open: boolean;
    /** The account has a passkey that can say who this is. */
    passkey: boolean;
    canReset: boolean;
}>();
const emit = defineEmits<{ close: []; add: [] }>();

const i18n = useI18n();
const { t, path } = i18n;

const password = ref('');
/** Why the password was not taken, or why the passkey was not: a text key. */
const refused = ref<string | null>(null);
const failed = ref<'account.error.passkey' | 'account.error.throttled' | 'error.generic' | null>(null);
const busy = ref(false);
/** A passkey has said who this is: what is left is the press that makes the new one. */
const confirmed = ref(false);
/** Counts the openings. Nothing is drawn before the first, and an answer to an earlier one is not acted on. */
const turn = ref(0);
const body = useTemplateRef<HTMLElement>('body');

async function focusOn(selector: string) {
    await nextTick();
    body.value?.querySelector<HTMLElement>(selector)?.focus();
}

/** Ends the passkey check that is waiting for the device. */
let asking: AbortController | undefined;
onBeforeUnmount(() => asking?.abort());

// What was said is taken away when the dialog is opened again, not when it closes: it must not change while it fades.
watch(
    () => props.open,
    (open) => {
        if (!open) {
            // Whatever is under way belongs to a dialog that is gone.
            busy.value = false;
            asking?.abort();
            return;
        }
        turn.value++;
        password.value = '';
        refused.value = null;
        failed.value = null;
        confirmed.value = false;
        void focusOn('input');
    },
);

/** Whether an answer still belongs to the dialog that asked for it. */
const stillAsked = (asked: number) => props.open && asked === turn.value;

async function submit() {
    if (busy.value) return;
    busy.value = true;
    refused.value = null;
    failed.value = null;
    const asked = turn.value;
    const why = await confirmPassword(path, password.value);
    if (!stillAsked(asked)) return;
    if (why === null) return emit('add');
    busy.value = false;
    refused.value = why;
    password.value = '';
    void focusOn('input');
}

async function usePasskey() {
    if (busy.value) return;
    busy.value = true;
    refused.value = null;
    failed.value = null;
    const asked = turn.value;
    asking = new AbortController();
    try {
        await confirmWithPasskey(path, asking.signal);
    } catch (error) {
        if (!stillAsked(asked)) return;
        busy.value = false;
        const reason = error instanceof PasskeyError ? error.reason : null;
        failed.value =
            reason === 'throttled'
                ? 'account.error.throttled'
                : reason === 'offline'
                  ? 'error.generic'
                  : 'account.error.passkey';
        void focusOn('[data-action="confirm-passkey"]');
        return;
    }
    if (!stillAsked(asked)) return;
    busy.value = false;
    confirmed.value = true;
    void focusOn('[data-action="add-confirmed"]');
}
</script>

<template>
    <AppDialog :open="open" :title="t('account.confirm.title')" @close="emit('close')">
        <div v-if="turn" ref="body" data-dialog="confirm">
            <!-- The region is there from the start: a screen reader announces a change in it, not its arrival. -->
            <div role="status">
                <p v-if="confirmed" class="case-note comes from-above">{{ t('account.confirm.done') }}</p>
            </div>
            <div v-if="confirmed" class="row confirm comes">
                <button type="button" class="btn outline" @click="emit('close')">
                    {{ t('account.passkey.cancel') }}
                </button>
                <button type="button" class="btn primary" data-action="add-confirmed" @click="emit('add')">
                    {{ t('account.passkey.add') }}
                </button>
            </div>
            <form v-else novalidate @submit.prevent="submit">
                <p class="case-note">{{ t('account.confirm.text') }}</p>
                <TextField
                    v-model="password"
                    name="confirm_password"
                    type="password"
                    :label="t('account.field.password')"
                    icon="lock-keyhole"
                    :placeholder="t('account.placeholder.password')"
                    autocomplete="current-password"
                    by-hand
                    :error="errorText(i18n, refused ?? undefined)"
                />
                <!-- A new one each time, so that "we have sent a link" is not said before it is pressed. -->
                <ForgotPasswordLink v-if="canReset" :key="turn" />
                <button
                    v-if="passkey"
                    type="button"
                    class="btn outline full"
                    data-action="confirm-passkey"
                    :disabled="busy"
                    @click="usePasskey"
                >
                    {{ t('account.confirm.passkey') }}
                </button>
                <SaidLine :text="failed && t(failed)" class="field-error" role="alert" />
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="emit('close')">
                        {{ t('account.passkey.cancel') }}
                    </button>
                    <button type="submit" class="btn primary" :disabled="busy">
                        {{ t('account.confirm.submit') }}
                    </button>
                </div>
            </form>
        </div>
    </AppDialog>
</template>
