<script setup lang="ts">
// What can be done to an account besides editing it: a new password, signing out everywhere, banning (with an optional
// internal note; unbanning is one press) and deleting. This is the dialogs and the requests; the account's own page has
// a button for each action and the users table a menu on each row, and both start one with `run`. The server refuses a
// protected account on its own too, and sends the administrator back to the page they were on.
import { router, useForm, usePage } from '@inertiajs/vue3';
import { computed, ref, shallowRef, useId, useTemplateRef } from 'vue';
import { errorText, focusFirstInvalid, heldVisit } from '../../account';
import type { Account, AccountAction } from '../../admin';
import { adminRequest, behindTheDoor } from '../../admin-requests';
import { useI18n } from '../../i18n';
import { useDialogDraft } from '../../dialog-draft';
import { useLeaving } from '../../motion';
import TextField from '../TextField.vue';
import AppDialog from '../ui/AppDialog.vue';
import SaidLine from '../ui/SaidLine.vue';
import NewPassword from './NewPassword.vue';

const emit = defineEmits<{
    /** The account has a new password, and its sign-ins are gone. */
    replaced: [];
}>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();

/** The account the dialogs are about: the one the last action was started on. */
const account = shallowRef<Account | null>(null);
const url = computed(() => path(`/admin/users/${account.value?.id}`));
const asking = ref<'password' | 'ban' | 'delete' | null>(null);
/**
 * The action whose request is out. No other starts until it is answered, so that an answer is never shown for another account.
 */
const waiting = ref<AccountAction | null>(null);

const password = ref<string | null>(null);
/** The password as it is drawn: gone with the dialog that showed it, when that has faded. */
const { shown: shownPassword } = useLeaving(() => password.value, useTemplateRef<HTMLElement>('whom'));
/** Why the last try gave no password, in words. */
const failed = ref<string | null>(null);
const ban = useForm({ note: '' });
const noteId = useId();
const noteErrorId = `${noteId}-error`;
const deletion = useForm({ username: '' });
let signIn = 0;
const notes = useDialogDraft<string>(() => {
    signIn++;
    if (waiting.value === 'password') waiting.value = null;
    close();
    shownPassword.value = null;
    ban.note = deletion.username = '';
});

function dismissBan() {
    if (account.value) notes.keep(String(account.value.id), ban.note);
    close();
}
function discardBan() {
    if (account.value) notes.clear(String(account.value.id));
    close();
}

function run(action: AccountAction, on: Account) {
    if (waiting.value) return;
    account.value = on;
    if (action === 'sign-out') return send(action, '/sessions');
    if (action === 'unban') return send(action, '/ban');
    // A quick reopening must not show the password that is still fading away.
    password.value = shownPassword.value = null;
    failed.value = null;
    ban.note = action === 'ban' ? (notes.get(String(on.id)) ?? '') : '';
    ban.clearErrors();
    deletion.username = '';
    deletion.clearErrors();
    asking.value = action;
}

/** The two that need no question: each takes something away that can be given again. */
function send(action: AccountAction, what: string) {
    waiting.value = action;
    router.delete(url.value + what, {
        preserveScroll: true,
        onFinish: () => (waiting.value = null),
        ...behindTheDoor(() => send(action, what)),
    });
}

async function replacePassword() {
    if (waiting.value) return;
    const mine = signIn;
    waiting.value = 'password';
    failed.value = null;
    const { status, data } = await adminRequest('POST', `${url.value}/password`);
    if (mine !== signIn) return;
    waiting.value = null;
    // Open again if it was closed while the request was out: the old password may be gone, and this is where the
    // new one is shown.
    asking.value = 'password';
    if (status !== 200) {
        // With no answer, or a server that failed, it may have been changed all the same.
        failed.value = status === 0 || status >= 500 ? t('admin.user.password_unknown') : t('admin.user.failed');
        return;
    }
    password.value = data.password;
    emit('replaced');
}

function close() {
    asking.value = null;
    password.value = null;
}

/**
 * What the two forms share: they close when the server took it, and stay where the page is scrolled to unless it is left. A
 * deleted account takes its row along, and the focus then goes to the line over the list.
 */
function visit(action: AccountAction, again: () => void) {
    const here = page.component;
    const held = heldVisit(['[data-list-start]']);
    waiting.value = action;
    return {
        ...behindTheDoor(again),
        onStart: () => {
            // The same refusal twice is said twice.
            ban.clearErrors();
            deletion.clearErrors();
            held.onStart();
        },
        preserveScroll: (next: { component: string }) => next.component === here,
        onSuccess: action === 'ban' ? discardBan : close,
        onError: focusFirstInvalid,
        onFinish: () => {
            waiting.value = null;
            held.onFinish();
        },
    };
}

function banAccount() {
    if (!waiting.value) ban.post(`${url.value}/ban`, visit('ban', banAccount));
}
function deleteAccount() {
    if (!waiting.value) deletion.delete(url.value, visit('delete', deleteAccount));
}

defineExpose({ run, waiting });
</script>

<template>
    <template v-if="account">
        <AppDialog :open="asking === 'password'" :title="t('admin.user.new_password')" @close="close">
            <p ref="whom" class="admin-whom">@{{ account.username }}</p>
            <template v-if="shownPassword">
                <NewPassword :password="shownPassword" />
                <button type="button" class="btn primary full" @click="close">
                    {{ t('admin.user.close') }}
                </button>
            </template>
            <template v-else>
                <p class="case-note">{{ t('admin.user.new_password_text') }}</p>
                <SaidLine :text="failed" class="field-error" role="alert" />
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="close">{{ t('admin.user.cancel') }}</button>
                    <button
                        type="button"
                        class="btn primary"
                        :aria-disabled="waiting !== null"
                        @click="replacePassword"
                    >
                        {{ t('admin.user.new_password_confirm') }}
                    </button>
                </div>
            </template>
        </AppDialog>

        <AppDialog :open="asking === 'ban'" :title="t('admin.user.ban')" @close="dismissBan">
            <form novalidate @submit.prevent="banAccount">
                <p class="admin-whom">@{{ account.username }}</p>
                <p class="case-note">{{ t('admin.user.ban_text') }}</p>
                <div class="field" :class="{ invalid: ban.errors.note }">
                    <label :for="noteId">{{ t('admin.user.ban_note') }}</label>
                    <span class="control">
                        <!-- Bound by hand: `v-model` here would add Vue's directive to the runtime every page loads. -->
                        <textarea
                            :id="noteId"
                            :value="ban.note"
                            name="note"
                            rows="4"
                            maxlength="500"
                            @input="ban.note = ($event.target as HTMLTextAreaElement).value"
                            :aria-invalid="ban.errors.note ? 'true' : undefined"
                            :aria-describedby="ban.errors.note ? noteErrorId : undefined"
                        ></textarea>
                    </span>
                    <span v-if="ban.errors.note" :id="noteErrorId" class="field-error comes from-above">
                        {{ errorText(i18n, ban.errors.note) }}
                    </span>
                </div>
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="discardBan">{{ t('admin.user.cancel') }}</button>
                    <button type="submit" class="btn danger" :aria-disabled="ban.processing">
                        {{ t('admin.user.ban') }}
                    </button>
                </div>
            </form>
        </AppDialog>

        <AppDialog :open="asking === 'delete'" :title="t('admin.user.delete')" @close="close">
            <form novalidate @submit.prevent="deleteAccount">
                <p class="case-note">
                    {{ account.status === 'banned' ? t('admin.user.delete_banned_text') : t('admin.user.delete_text') }}
                </p>
                <p class="case-note">{{ t('admin.user.delete_confirm', { username: account.username }) }}</p>
                <TextField
                    v-model="deletion.username"
                    name="username"
                    :label="t('account.field.username')"
                    icon="at-sign"
                    :error="errorText(i18n, deletion.errors.username)"
                />
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="close">{{ t('admin.user.cancel') }}</button>
                    <button type="submit" class="btn danger" :aria-disabled="deletion.processing">
                        {{ t('admin.user.delete') }}
                    </button>
                </div>
            </form>
        </AppDialog>
    </template>
</template>
