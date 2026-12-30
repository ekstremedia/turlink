<script setup lang="ts">
// The link grants no account access. Only a verified visitor can ask the public username to be a friend.
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from '../i18n';
import { ACCOUNT_STORAGE_KEYS, hasAccountHint } from '../account';
import type { Friendship } from '../trips/friends';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ username: string }>();
const { t, path } = useI18n();
const guest = ref(!hasAccountHint());
const viewer = shallowRef<Awaited<ReturnType<typeof signedInVisitor>>>();
const open = ref(false);
const busy = ref(false);
const message = ref('');
const incoming = shallowRef<Friendship>();
let lifetime: AbortController | undefined;

function retire() {
    lifetime?.abort();
    viewer.value = undefined;
    open.value = false;
    incoming.value = undefined;
    busy.value = false;
    message.value = '';
}

/** Do not load the account client or ask about relationships for a guest. */
async function signedInVisitor(signal: AbortSignal) {
    const [{ libraryAccount }, friends] = await Promise.all([
        import('../route-library/account'),
        import('../trips/friends'),
    ]);
    if (signal.aborted) return;
    const session = await libraryAccount(signal, () => {
        if (!signal.aborted) retire();
    });
    if (session?.current() && session.username && session.username !== props.username) return { ...session, friends };
}

function check(event: StorageEvent) {
    if (event.key !== null && !ACCOUNT_STORAGE_KEYS.includes(event.key)) return;
    if (viewer.value && !viewer.value.current()) retire();
    guest.value = !hasAccountHint();
}

watch(
    [() => props.username, guest],
    async () => {
        retire();
        if (guest.value) return;
        const controller = new AbortController();
        lifetime = controller;
        const session = await signedInVisitor(controller.signal).catch(() => undefined);
        if (session?.current()) viewer.value = session;
    },
    { immediate: true },
);
window.addEventListener('storage', check);
onBeforeUnmount(() => {
    retire();
    window.removeEventListener('storage', check);
});

/** The public page never needs a list of friends until the visitor chooses to add the walker. */
async function review() {
    if (guest.value) {
        open.value = true;
        return;
    }
    const session = viewer.value;
    if (!session?.current() || busy.value) return;
    open.value = true;
    busy.value = true;
    incoming.value = undefined;
    message.value = t('friends.loading');
    const reply = await session.api.friends();
    if (!session.current()) return;
    busy.value = false;
    if (reply.status !== 200 || !Array.isArray(reply.body?.friendships)) {
        message.value = t(reply.status === 429 ? 'account.error.throttled' : 'friends.failed');
        return;
    }
    const pair = session.friends
        .parseFriendships(reply.body.friendships)
        .find((row) => row.username === props.username);
    message.value = '';
    if (!pair) return;
    if (pair.state === 'pending' && pair.direction === 'incoming') incoming.value = pair;
    else
        message.value = t(pair.state === 'accepted' ? 'friends.already' : 'friends.request_sent', {
            name: '@' + props.username,
        });
}

/** A second, explicit press uses the normal Friends rules, including its single unavailable refusal. */
async function confirm() {
    const session = viewer.value;
    if (!session?.current() || !open.value || busy.value || message.value) return;
    busy.value = true;
    const pair = incoming.value;
    const friends = session.friends.createFriends({ api: session.api, friendships: pair ? [pair] : [], blocks: [] });
    const result = await (pair ? friends.accept(pair) : friends.ask(props.username));
    if (!session.current()) return;
    busy.value = false;
    const { notice, error } = friends.state;
    const name = '@' + props.username;
    if (result === 'signed-out') return retire();
    if (notice?.kind === 'request_sent') message.value = t('friends.request_sent', { name });
    else if (notice?.kind === 'now_friends') message.value = t('friends.now_friends', { name });
    else if (notice?.kind === 'already') message.value = t('friends.already', { name });
    else if (notice?.kind === 'changed') message.value = t('friends.changed');
    else if (error === 'api.error.friend_unavailable') message.value = t('api.error.friend_unavailable');
    else if (error === 'account.error.throttled') message.value = t('account.error.throttled');
    else message.value = t('friends.failed');
}
</script>

<template>
    <template v-if="guest || viewer">
        <button
            type="button"
            class="square comes"
            data-testid="walk-friend"
            aria-haspopup="dialog"
            :title="t('routes.community.add_friend')"
            :aria-label="t('routes.community.add_friend')"
            :disabled="busy && !open"
            @click="review"
        >
            <AppIcon name="user-plus" :size="19" />
        </button>
        <AppDialog :open="open" :title="t('routes.community.add_friend')" @close="open = false">
            <div class="prose" role="status">
                <p v-if="guest">{{ t('walk.register', { name: '@' + username }) }}</p>
                <p v-else-if="message">{{ message }}</p>
                <template v-else>
                    <strong v-if="incoming">{{ t('walk.incoming', { name: '@' + username }) }}</strong>
                    <strong v-else>@{{ username }}</strong>
                    <p>{{ t('friends.explain') }}</p>
                </template>
            </div>
            <div v-if="guest" class="row confirm">
                <a class="btn outline" :href="path('/logg-inn')" target="_blank" rel="noopener noreferrer">{{
                    t('nav.login')
                }}</a>
                <a class="btn primary" :href="path('/opprett-konto')" target="_blank" rel="noopener noreferrer">{{
                    t('nav.register')
                }}</a>
            </div>
            <div v-else class="row confirm">
                <button type="button" class="btn outline" @click="open = false">
                    {{ message ? t('nav.close') : t('friends.confirm_no') }}
                </button>
                <button
                    v-if="!message"
                    class="btn primary"
                    type="button"
                    data-testid="walk-friend-confirm"
                    :disabled="busy"
                    @click="confirm"
                >
                    {{ incoming ? t('walk.befriend') : t('walk.invite') }}
                </button>
            </div>
        </AppDialog>
    </template>
</template>
