<script setup lang="ts">
// The server chooses both the recipient and the exact words. Open a preview before enabling Send.
import { nextTick, ref, useTemplateRef } from 'vue';
import { useI18n } from '../i18n';
import { useLeavingRows } from '../motion-places';
import type { FriendInvitationApi } from '../record/api';

const props = defineProps<{ api: FriendInvitationApi }>();
const i18n = useI18n();
const { t } = i18n;
type State = 'ready' | 'queued' | 'sending' | 'sent' | 'failed' | 'suppressed' | 'uncertain';
interface Preview {
    to: string;
    subject: string;
    body: string;
    status: State;
}
const open = ref(false);
const busy = ref(false);
const preview = ref<Preview>();
const error = ref('');
// The preview, as a list of one: what stands under it makes room, and closes up when it has gone.
const section = useTemplateRef<HTMLElement>('section');
const drawn = useLeavingRows(
    () => (open.value ? ['preview'] : []),
    (row) => row,
    section,
    () => (section.value?.nextElementSibling ? [section.value.nextElementSibling] : []),
);
// In a `v-for` a named ref is a list, so these are set by hand.
const status = ref<HTMLElement | null>(null);
const action = ref<HTMLElement | null>(null);

async function check(send = false, event?: MouseEvent) {
    if (busy.value || (send && (!preview.value || preview.value.status !== 'ready' || error.value))) return;
    const focused = event?.currentTarget === document.activeElement;
    busy.value = true;
    error.value = '';
    const response = await props.api.friendInvitation(i18n.locale, send);
    busy.value = false;
    if (response.status === 404 || response.status === 503) {
        preview.value = undefined;
        error.value = t('friends_invite.unavailable');
    } else {
        updatePreview(response, send);
    }
    await nextTick();
    if (focused && document.activeElement === document.body) (action.value ?? status.value)?.focus();
}

function updatePreview(response: Awaited<ReturnType<FriendInvitationApi['friendInvitation']>>, send: boolean) {
    const body = response.body;
    if (
        response.status === (send ? 202 : 200) &&
        typeof body?.to === 'string' &&
        typeof body.subject === 'string' &&
        typeof body.body === 'string' &&
        typeof body.status === 'string' &&
        ['ready', 'queued', 'sending', 'sent', 'failed', 'suppressed', 'uncertain'].includes(body.status)
    ) {
        preview.value = { to: body.to, subject: body.subject, body: body.body, status: body.status as State };
    } else {
        error.value = response.status === 429 ? t('account.error.throttled') : t('friends_invite.check_failed');
    }
}

function toggle() {
    open.value = !open.value;
    if (open.value) void check();
}
</script>

<template>
    <section ref="section" class="friends-section friend-invitation" data-testid="friends-invitation">
        <button type="button" class="btn outline" data-testid="friends-invite" :aria-expanded="open" @click="toggle">
            {{ t('friends_invite.open') }}
        </button>
        <div
            v-for="{ row, leaving } in drawn"
            :key="row"
            :data-row="row"
            class="comes from-above"
            :inert="leaving"
            data-testid="friends-invite-preview"
            :aria-busy="busy"
        >
            <p v-if="preview" class="friend-text">
                <small>{{ t('friends_invite.destination', { email: preview.to }) }}</small>
                <strong>{{ preview.subject }}</strong>
                <span class="friends-invite-body">{{ preview.body }}</span>
            </p>
            <p
                :ref="(part) => (status = part as HTMLElement | null)"
                role="status"
                tabindex="-1"
                data-testid="friends-invite-status"
            >
                {{
                    error ||
                    (busy
                        ? t('friends_invite.checking')
                        : preview && preview.status !== 'ready'
                          ? t(`friends_invite.${preview.status}`)
                          : '')
                }}
            </p>
            <button
                v-if="preview?.status === 'ready' && !error"
                type="button"
                class="btn outline"
                :ref="(part) => (action = part as HTMLElement | null)"
                data-testid="friends-invite-send"
                :aria-disabled="busy"
                @click="check(true, $event)"
            >
                {{ t('friends_invite.send') }}
            </button>
            <button
                v-else-if="error || preview?.status === 'queued' || preview?.status === 'sending'"
                type="button"
                class="btn outline"
                :ref="(part) => (action = part as HTMLElement | null)"
                data-testid="friends-invite-check"
                :aria-disabled="busy"
                @click="check(false, $event)"
            >
                {{ t('friends_invite.check') }}
            </button>
        </div>
    </section>
</template>

<style scoped>
.friend-invitation .btn {
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
}
/* Preview the localized plain text and its public link exactly as sent. */
.friends-invite-body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}
</style>
