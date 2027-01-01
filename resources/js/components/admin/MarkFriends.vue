<script setup lang="ts">
// Simulated Mark's friends and requests, and a request to an account picked from the users search. Offering his walk
// live with a request is a choice of its own, off until ticked, that names who would see it. What is pressed is sent
// by the page (`pages/admin/Mark.vue`), like every other press there.
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { adminRequest } from '../../admin-requests';
import { useI18n } from '../../i18n';
import SaidLine from '../ui/SaidLine.vue';

/** How long the typing rests before the search is sent, in milliseconds. */
const TYPING = 300;

interface Account {
    id: number;
    username: string;
    name: string;
}

const props = defineProps<{
    friends: { id: number; username: string; state: 'incoming' | 'outgoing' | 'accepted' }[];
    /** The trip of the walk under way, which a request can offer live; none without one. */
    walk: string | null;
    sending: boolean;
}>();
const emit = defineEmits<{ press: [method: 'post' | 'put' | 'delete', url: string, data?: Record<string, unknown>] }>();

const { t, path, number } = useI18n();

const query = ref('');
const searchId = useId();
/** The answer to the search as typed; null until there is one. */
const found = ref<Account[] | null>(null);
const failed = ref(false);
const chosen = ref<Account | null>(null);
const share = ref(false);
const offerable = computed(() => props.walk !== null);
// A choice to share is made for the walk on screen: it must not carry over to the next one.
watch(
    () => props.walk,
    () => (share.value = false),
);
let timer: ReturnType<typeof setTimeout>;
onBeforeUnmount(() => clearTimeout(timer));

async function search() {
    clearTimeout(timer);
    const q = query.value.trim();
    failed.value = false;
    if (!q) {
        found.value = null;
        return;
    }
    const { status, data } = await adminRequest('GET', `${path('/admin/mark/accounts')}?q=${encodeURIComponent(q)}`);
    // An answer to what is no longer in the field is nobody's.
    if (q !== query.value.trim()) return;
    found.value = status === 200 ? data.rows : null;
    failed.value = status !== 200;
}

function typed(event: Event) {
    query.value = (event.target as HTMLInputElement).value;
    clearTimeout(timer);
    timer = setTimeout(search, TYPING);
}

function choose(account: Account) {
    chosen.value = account;
    share.value = false;
}

function send() {
    if (!chosen.value || props.sending) return;
    emit('press', 'post', '/admin/mark/friends', {
        user_id: chosen.value.id,
        share_live: offerable.value && share.value,
    });
    share.value = false;
}
</script>

<template>
    <h2 data-part="friends">{{ t('admin.mark.friends') }}</h2>
    <ul v-if="friends.length" class="admin-sign-ins">
        <li v-for="friend in friends" :key="friend.id" :data-friend="friend.username">
            <strong>@{{ friend.username }}</strong>
            <span>{{ t(`admin.mark.friend.${friend.state}`) }}</span>
            <div v-if="friend.state !== 'accepted'" class="admin-actions">
                <button
                    v-if="friend.state === 'incoming'"
                    type="button"
                    class="btn primary"
                    data-action="accept"
                    :aria-disabled="sending"
                    @click="emit('press', 'put', `/admin/mark/friends/${friend.id}`)"
                >
                    {{ t('admin.mark.accept') }}
                </button>
                <button
                    type="button"
                    class="btn outline"
                    :data-action="friend.state === 'incoming' ? 'decline' : 'cancel'"
                    :aria-disabled="sending"
                    @click="emit('press', 'delete', `/admin/mark/friends/${friend.id}`)"
                >
                    {{ friend.state === 'incoming' ? t('admin.mark.decline') : t('admin.mark.cancel') }}
                </button>
            </div>
        </li>
    </ul>
    <p v-else class="case-note">{{ t('admin.mark.no_friends') }}</p>

    <h2>{{ t('admin.mark.new_request') }}</h2>
    <form class="admin-search" role="search" @submit.prevent="search">
        <label :for="searchId">{{ t('admin.mark.find') }}</label>
        <input
            :id="searchId"
            :value="query"
            type="search"
            name="peer"
            maxlength="100"
            autocomplete="off"
            @input="typed"
        />
    </form>
    <SaidLine :text="failed && t('admin.mark.find_failed')" class="field-error" role="alert" />
    <SaidLine :text="found && !found.length && t('admin.mark.find_none')" class="case-note" role="status" />
    <p class="sr-only" role="status">
        {{ found?.length ? t('admin.mark.find_count', { count: number(found.length) }) : '' }}
    </p>
    <div v-if="found?.length" class="admin-choices" role="group" :aria-label="t('admin.mark.find')">
        <button
            v-for="account in found"
            :key="account.id"
            type="button"
            :data-account="account.username"
            :aria-pressed="chosen?.id === account.id"
            @click="choose(account)"
        >
            {{ account.name }} @{{ account.username }}
        </button>
    </div>
    <div v-if="chosen" class="admin-form">
        <label v-if="offerable" class="check">
            <input
                type="checkbox"
                name="share_live"
                :checked="share"
                @change="share = ($event.target as HTMLInputElement).checked"
            />
            <span>{{ t('admin.mark.share_live', { username: chosen.username }) }}</span>
        </label>
        <button type="button" class="btn primary" data-action="request" :aria-disabled="sending" @click="send">
            {{ t('admin.mark.send', { username: chosen.username }) }}
        </button>
    </div>
</template>
