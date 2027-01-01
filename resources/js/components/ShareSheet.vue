<script setup vapor lang="ts">
// The share sheet of one trip (`docs/map-screen.md`, R22 and R28): a dialog on the trip's page and on the map's review.
// It makes a link (how long it works, how much of each end it hides, whether the GPX may be downloaded), shows the
// address to copy, lists the links the trip has and withdraws one once a question is answered (which kills it at once:
// the server asks the share table on every read). Under them is the part for friends: share with chosen friends or with every friend (the same
// two settings, no end), change what a friend's share hides and allows, and withdraw it. The friends to choose from are
// the accepted ones of the friends page.
//
// The requests go through the site's session (`/account/...`, `record/api.ts`); a test hands in fakes. The sheet loads when it is
// opened. Only unsent choices survive closing. Addresses, links and eligible friends are read afresh.
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch, onBeforeUnmount } from 'vue';
import { useDialogDraft } from '../dialog-draft';
import { useI18n } from '../i18n';
import { useLeaving } from '../motion';
import { useLeavingRows } from '../motion-places';
import { createAccountApi } from '../record/api';
import {
    createShares,
    observedGrants,
    EXPIRY_CHOICES,
    HIDE_CHOICES,
    type Share,
    type ShareApi,
    type ShareNotice,
} from '../trips/shares';
import AppDialog from './ui/AppDialog.vue';
import AppToast from './ui/AppToast.vue';
import { useSlowMapLoad } from './map/screen';
import { useClipboardFeedback } from './ui/clipboard';
import { useToasts } from './ui/toast';

// `api` is for tests; the page's own is the account's.
const props = defineProps<{
    uuid: string;
    open: boolean;
    api?: ShareApi;
    review?: boolean;
    suspended?: boolean;
    draft?: boolean;
}>();
const emit = defineEmits<{ close: []; improve: []; preview: [metres: number, gpx: boolean] }>();

const { t, number, date, path } = useI18n();
let walk = props.uuid;
const shares = createShares({ api: props.api ?? createAccountApi(), uuid: walk });
const { state } = shares;
/** Said only when it takes time, in a region that was there before its words: many screen readers pass over one that was not. */
const slow = useSlowMapLoad(() => state.status === 'loading');

// The link's form. It starts from the account's settings once they are read, and keeps what the
// person chose after a link is made.
const hideEndsM = ref(200);
const gpx = ref(false);
/**
 * The expiry as the select holds it: the days as text, or `never`. Text and not `null`: an option without a value is
 * not a choice a select can report.
 */
const expiry = ref('30');
const days = computed(() => (expiry.value === 'never' ? null : Number(expiry.value)));
/** The link just made, shown with its address; the list below holds it too. */
const made = shallowRef<Share | null>(null);
const toasts = useToasts();
const { copy, manualCopy, resetCopy } = useClipboardFeedback(
    () => toasts.show({ text: t('share.sheet.copied'), icon: 'check', testid: 'share-copied-toast' }),
    toasts.dismiss,
);
watch([made, () => props.open, () => props.suspended], resetCopy);
/** The heading of the links' list, which takes the focus when a withdrawn link's button is gone. */
const linksTitle = ref<HTMLElement | null>(null);

// The friends' form: the same two settings, and whom.
const who = ref<'chosen' | 'every'>('chosen');
/** The friendships (`Friendship.id`) ticked in the picker. */
const picked = ref<number[]>([]);
const friendsHide = ref(200);
const friendsGpx = ref(false);
// A recovered account read may supply safer defaults. Keep each deliberate choice.
let touched: Partial<Record<'hide' | 'friendsHide' | 'gpx' | 'friendsGpx' | 'expiry', boolean>> = {};
/** The share of a friend being changed, with what its form holds. */
const editing = ref<string | null>(null);
const editHide = ref(200);
const editGpx = ref(false);
/** The heading of the friends' part, which takes the focus when a withdrawn share's button is gone. */
const friendsTitle = ref<HTMLElement | null>(null);

// A share that is withdrawn eases out of its list, and the others close up after it.
const links = useLeavingRows(
    () => state.links,
    (link) => link.id,
    useTemplateRef<HTMLElement>('linkList'),
);
const friendShares = useLeavingRows(
    () => state.friends,
    (share) => share.id,
    useTemplateRef<HTMLElement>('friendList'),
);

function reconcile() {
    if (props.open) void shares.load(true);
}
window.addEventListener('turlink:shares', reconcile);
onBeforeUnmount(() => window.removeEventListener('turlink:shares', reconcile));
watch(
    () => state.candidates,
    (rows) => {
        // An unavailable picker cannot be used. Revalidate the choices when its next read succeeds.
        if (!rows) return;
        if (!rows.length) who.value = 'chosen';
        picked.value = picked.value.filter((id) => rows.some((row) => row.id === id));
    },
);
watch(
    () => state.links,
    (links) => {
        if (made.value && !links.some((row) => row.id === made.value?.id)) made.value = null;
    },
);
watch(
    () => state.friends,
    (friends, previous) => {
        // An automatic refresh must never silently retarget an already prepared replacement.
        if (observedGrants(previous, who.value, picked.value) !== observedGrants(friends, who.value, picked.value)) {
            who.value = 'chosen';
            picked.value = [];
        }
        if (!editing.value) return;
        const before = previous.find((row) => row.id === editing.value);
        const after = friends.find((row) => row.id === editing.value);
        if (!after || before?.hideEndsM !== after.hideEndsM || before.gpx !== after.gpx) editing.value = null;
    },
);

// Keep only choices and the grant fingerprints against which they were made, never the server rows.
interface Choices {
    touched: typeof touched;
    hide: number;
    expiry: string;
    gpx: boolean;
    friendsHide: number;
    friendsGpx: boolean;
    picked: number[];
    who: 'chosen' | 'every';
    grants: string;
    edit?: { id: string; wasHide: number; wasGpx: boolean; hide: number; gpx: boolean };
}
const choices = useDialogDraft<Choices>(() => {
    forget();
    if (props.open) emit('close');
});
function remember() {
    const row = state.friends.find((friend) => friend.id === editing.value);
    choices.keep(walk, {
        touched,
        hide: hideEndsM.value,
        expiry: expiry.value,
        gpx: gpx.value,
        friendsHide: friendsHide.value,
        friendsGpx: friendsGpx.value,
        picked: picked.value,
        who: who.value,
        grants: observedGrants(state.friends, who.value, picked.value),
        edit: row && { id: row.id, wasHide: row.hideEndsM, wasGpx: row.gpx, hide: editHide.value, gpx: editGpx.value },
    });
}
// An uncertain write reloads the lists, which can itself fail. Capture the observed grants before they go.
watch(
    () => state.status,
    (status, was) => {
        if (was === 'ready' && status !== 'idle') remember();
    },
    { flush: 'sync' },
);
function restore() {
    const saved = choices.take(walk);
    if (!saved) return;
    touched = saved.touched;
    hideEndsM.value = saved.hide;
    gpx.value = saved.gpx;
    expiry.value = saved.expiry;
    friendsHide.value = saved.friendsHide;
    friendsGpx.value = saved.friendsGpx;
    const candidates = state.candidates;
    if (candidates?.length !== 0 && saved.grants === observedGrants(state.friends, saved.who, saved.picked)) {
        who.value = saved.who;
        picked.value = candidates ? saved.picked.filter((id) => candidates.some((row) => row.id === id)) : saved.picked;
    }
    const edit = saved.edit;
    const row = state.friends.find((friend) => friend.id === edit?.id);
    if (edit && row && row.hideEndsM === edit.wasHide && row.gpx === edit.wasGpx) {
        editing.value = row.id;
        editHide.value = edit.hide;
        editGpx.value = edit.gpx;
    }
}
function forget() {
    walk = props.uuid;
    shares.reset(walk);
    touched = {};
    made.value = null;
    who.value = 'chosen';
    picked.value = [];
    editing.value = null;
}
/**
 * Closed, the sheet keeps what it shows, out of reach, until the dialog has faded: emptied at once it would collapse in sight.
 */
const { shown } = useLeaving(() => props.open, useTemplateRef<HTMLElement>('sheet'));
function putAway() {
    if (state.status === 'ready') remember();
    forget();
}
watch(shown, (still) => !still && putAway());
watch(
    [() => props.open, () => props.uuid],
    ([open]) => {
        if (!open) return;
        putAway();
        void shares.load();
    },
    { immediate: true },
);
watch([() => state.status, () => state.defaults], ([status, defaults]) => {
    if (status !== 'ready') return;
    restore();
    if (!touched.hide) hideEndsM.value = defaults.hideEndsM;
    if (!touched.friendsHide) friendsHide.value = defaults.hideEndsM;
    if (!touched.gpx) gpx.value = defaults.gpx;
    if (!touched.friendsGpx) friendsGpx.value = defaults.gpx;
    if (!touched.expiry) expiry.value = defaults.days === null ? 'never' : String(defaults.days);
});

/**
 * The hidden ends a select offers: the fixed choices, and the value it holds now when it is none of
 * them (the account's own default).
 */
function hideOptionsFor(current: number) {
    const choices = HIDE_CHOICES.includes(current) ? HIDE_CHOICES : [...HIDE_CHOICES, current].sort((a, b) => a - b);
    return choices.map((metres) => ({
        value: metres,
        label: metres === 0 ? t('share.sheet.hide_none') : t('share.sheet.hide_metres', { metres: number(metres) }),
    }));
}
const hideOptions = computed(() => hideOptionsFor(hideEndsM.value));
const friendsHideOptions = computed(() => hideOptionsFor(friendsHide.value));
const editHideOptions = computed(() => hideOptionsFor(editHide.value));
const expiryOptions = computed(() => {
    // The account's own default when it is none of the choices, in its place among the numbers and before "never".
    const counts = EXPIRY_CHOICES.filter((choice): choice is number => choice !== null);
    if (days.value !== null && !counts.includes(days.value)) counts.push(days.value);
    counts.sort((a, b) => a - b);
    const choices: Array<number | null> = [...counts, null];
    return choices.map((count) => ({
        value: count === null ? 'never' : String(count),
        label:
            count === null
                ? t('share.sheet.never')
                : count === 1
                  ? t('share.sheet.day')
                  : t('share.sheet.days', { days: number(count) }),
    }));
});

/** The form is sent by script, not by the browser. (Written out and not `@submit.prevent`, which asks the runtime for more.) */
function onSubmit(event: Event) {
    event.preventDefault();
    void make();
}

async function make() {
    forFriends.value = false;
    const form = { hideEndsM: hideEndsM.value, gpx: gpx.value, days: days.value };
    const link = await shares.make(form);
    if (link) {
        made.value = link;
        // The controls remain editable while the request is in flight.
        if (hideEndsM.value === form.hideEndsM) touched.hide = false;
        if (gpx.value === form.gpx) touched.gpx = false;
        if (days.value === form.days) touched.expiry = false;
    }
    await focusAfter(() => byTestId('share-make'));
}

const byTestId = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

/**
 * Puts the focus on `target` once the list has been drawn again: what was pressed went with its row, and the focus would drop to
 * the page behind the dialog. Without a connection the lists are gone too, and what is left to press is "Try
 * again". Not once the sheet is closed.
 */
async function focusAfter(target: () => HTMLElement | null | undefined) {
    await nextTick();
    if (props.open) (target() ?? byTestId('share-retry'))?.focus();
}

/** "Try again" goes once the lists are there, and the focus goes on to the first field of what came. */
async function retry() {
    await shares.load();
    await focusAfter(() => byTestId('share-expiry'));
}

// Everybody who has the link loses it, and a new one gets another address: it is asked about first (WCAG 3.3.4). What a friend
// was given can be given again.
const withdrawing = shallowRef<Share | null>(null);
/** The link as the question draws it: kept until the dialog has faded. */
const { shown: asked } = useLeaving(() => withdrawing.value, useTemplateRef<HTMLElement>('question'));
watch([() => props.open, () => props.uuid, () => props.suspended], () => (withdrawing.value = null));
const ending = (link: Share | null | undefined) => link?.url?.slice(-4) ?? '';

/** The question closes first, and gives the focus back to the button in the sheet. `withdraw` takes it on from there. */
async function confirmWithdraw() {
    const link = withdrawing.value;
    if (!link || state.working) return;
    withdrawing.value = null;
    await nextTick();
    await withdraw(link);
}

async function withdraw(link: Share) {
    forFriends.value = link.kind !== 'link';
    await shares.withdraw(link.id);
    if (made.value?.id === link.id) made.value = null;
    // The button that was pressed goes with its row, and the focus would drop to the page behind the dialog: it goes to the
    // list's heading, which a screen reader reads next to the notice. A withdrawal that failed leaves
    // the button, which gets it back.
    if (link.kind === 'link' && !state.links.some((share) => share.id === link.id)) {
        await focusAfter(() => linksTitle.value);
    } else if (link.kind !== 'link' && !state.friends.some((share) => share.id === link.id)) {
        await focusAfter(() => friendsTitle.value);
    } else await focusAfter(() => byTestId(`share-withdraw-${link.id}`));
}

// --- Friends ------------------------------------------------------------------------------------------------------------------

/** Whether the form can be sent: every friend needs no choice, chosen friends need at least one. */
const mayShare = computed(
    () => !!state.candidates?.length && !state.working && (who.value === 'every' || picked.value.length > 0),
);

function pick(id: number, on: boolean) {
    picked.value = on ? [...picked.value.filter((one) => one !== id), id] : picked.value.filter((one) => one !== id);
}

function onFriendsSubmit(event: Event) {
    event.preventDefault();
    void shareWithFriends();
}

async function shareWithFriends() {
    if (!mayShare.value) return;
    forFriends.value = true;
    const form = {
        who: who.value,
        friends: picked.value,
        hideEndsM: friendsHide.value,
        gpx: friendsGpx.value,
    };
    const done = await shares.makeForFriends(form);
    if (done) {
        if (picked.value === form.friends && who.value === form.who) {
            picked.value = [];
            who.value = 'chosen';
        }
        if (friendsHide.value === form.hideEndsM) touched.friendsHide = false;
        if (friendsGpx.value === form.gpx) touched.friendsGpx = false;
    }
    // The button was disabled while the request was out, and a disabled button cannot keep the focus (the browser puts it on the
    // page behind the dialog). A share that was made leaves nothing to press again (the choice is cleared), so the focus goes to
    // the heading of the friends' part, where the new row and the notice are read; a refusal leaves the button, which is enabled
    // again, and the focus goes back to it for another try.
    await focusAfter(() => (done || !mayShare.value ? friendsTitle.value : byTestId('share-friends-make')));
}

/** The button of a friend's row that opens its form, which the focus goes back to when the form is closed. */
const changeButton = (id: string) => byTestId(`share-change-${id}`);

async function startChange(share: Share) {
    editing.value = share.id;
    editHide.value = share.hideEndsM;
    editGpx.value = share.gpx;
    await focusAfter(() => byTestId(`share-edit-hide-${share.id}`));
}

async function saveChange(share: Share) {
    forFriends.value = true;
    const done = await shares.change(share.id, { hideEndsM: editHide.value, gpx: editGpx.value });
    // A refusal leaves the form open and the refusal said. Save was disabled while the request was out, which took the focus from
    // it (see `shareWithFriends`): it goes back to Save. A change that went through closes the
    // form, and the focus goes to Change.
    if (!done) {
        return await focusAfter(() => byTestId(`share-edit-save-${share.id}`));
    }
    editing.value = null;
    await focusAfter(() => changeButton(share.id));
}

async function cancelChange(share: Share) {
    editing.value = null;
    await focusAfter(() => changeButton(share.id));
}

/** The one line a row says about a share: what it hides, whether the GPX is allowed, and (for a link only) when it ends. */
function describe(share: Share): string {
    const hide =
        share.hideEndsM === 0
            ? t('share.sheet.item_hide_none')
            : t('share.sheet.item_hide', { metres: number(share.hideEndsM) });
    const file = share.gpx ? t('share.sheet.item_gpx') : t('share.sheet.item_no_gpx');
    if (share.kind !== 'link') return [hide, file].join(' · ');
    const ends = share.expiresAt
        ? t('share.sheet.item_expires', { date: date(share.expiresAt) })
        : t('share.sheet.item_never');
    return [hide, file, ends].join(' · ');
}

/** The text of a notice. Written out, not looked up by a built key, so that the key check sees every text used. */
function noticeText(kind: ShareNotice): string {
    switch (kind) {
        case 'uncertain':
            return t('share.sheet.uncertain');
        case 'made':
            return t('share.sheet.made');
        case 'withdrawn':
            return t('share.sheet.withdrawn');
        case 'too_many':
            return t('share.sheet.too_many');
        case 'running':
            return t('share.sheet.running');
        case 'failed':
            return t('share.sheet.failed');
        case 'not_withdrawn':
            return t('share.sheet.not_withdrawn');
        case 'friends_made':
            return t('share.sheet.friends_made');
        case 'changed':
            return t('share.sheet.changed');
        case 'not_friends':
            return t('share.sheet.not_friends');
        case 'friend_withdrawn':
            return t('share.sheet.friend_withdrawn');
        case 'friend_not_made':
            return t('share.sheet.friend_not_made');
        case 'friend_not_changed':
            return t('share.sheet.friend_not_changed');
        case 'friend_not_withdrawn':
            return t('share.sheet.friend_not_withdrawn');
    }
}
/** The text of what was just done, or of a failure; a failure is an alert, the rest a polite status. */
const notice = computed(() => (state.notice ? noticeText(state.notice) : ''));
/** What went as asked; every other notice is a fault. */
const DONE: ShareNotice[] = ['made', 'withdrawn', 'changed', 'friends_made', 'friend_withdrawn'];
const noticeIsFault = computed(() => !!state.notice && !DONE.includes(state.notice));

/**
 * The last thing asked for was about friends: it is answered in their part, where the focus is, and not
 * above what may have scrolled away.
 */
const forFriends = ref(false);
const inFriends = computed(() => forFriends.value && state.status === 'ready');

/** A friend's share, in words: "All your friends", or the name and the username. */
const friendName = (share: Share) =>
    share.kind === 'all_friends'
        ? t('share.sheet.friend_all')
        : share.friend
          ? t('share.sheet.friend_one', { name: share.friend.name, username: share.friend.username })
          : '';
</script>

<template>
    <AppDialog :open="open && !suspended" :title="t('share.sheet.title')" @close="!state.working && emit('close')">
        <AppToast class="dialog-toasts" :messages="toasts.messages" />
        <div ref="sheet" class="share-sheet" :class="{ waiting: state.status === 'loading' }" data-testid="share-sheet">
            <slot v-if="review" name="summary" />
            <p v-if="review && draft" class="muted-line">{{ t('trip.page.draft_note') }}</p>
            <p v-else-if="!review" class="muted-line">{{ t('share.sheet.lead') }}</p>
            <button
                v-if="review"
                type="button"
                class="btn outline"
                data-testid="improve-walk"
                :disabled="state.working"
                @click="emit('improve')"
            >
                {{ t('trip.page.improve') }}
            </button>

            <p v-if="state.status === 'loading'" class="muted-line" data-testid="share-loading">
                {{ t('share.sheet.loading_all') }}
            </p>
            <div class="sr-only" role="status" data-testid="share-said">
                {{ slow ? t('share.sheet.loading_all') : '' }}
            </div>
            <template v-if="state.status === 'failed'">
                <p class="share-fault" role="alert" data-testid="share-load-failed">
                    {{ t('share.sheet.load_failed_all') }}
                </p>
                <button type="button" class="btn outline" data-testid="share-retry" @click="retry">
                    {{ t('share.sheet.retry') }}
                </button>
            </template>

            <p v-if="state.status === 'ready'" class="muted-line" data-testid="share-link-intro">
                {{ t('share.sheet.intro') }}
            </p>
            <form v-if="state.status === 'ready'" class="share-form" @submit="onSubmit">
                <label class="share-field">
                    <span>{{ t('share.sheet.expiry') }}</span>
                    <select
                        data-testid="share-expiry"
                        :value="expiry"
                        @change="
                            touched.expiry = true;
                            expiry = ($event.target as HTMLSelectElement).value;
                        "
                    >
                        <option
                            v-for="option in expiryOptions"
                            :key="option.value"
                            :value="option.value"
                            :selected="option.value === expiry"
                        >
                            {{ option.label }}
                        </option>
                    </select>
                </label>
                <label class="share-field">
                    <span>{{ t('share.sheet.hide') }}</span>
                    <select
                        data-testid="share-hide"
                        :value="hideEndsM"
                        @change="
                            touched.hide = true;
                            hideEndsM = Number(($event.target as HTMLSelectElement).value);
                        "
                    >
                        <option
                            v-for="option in hideOptions"
                            :key="option.value"
                            :value="option.value"
                            :selected="option.value === hideEndsM"
                        >
                            {{ option.label }}
                        </option>
                    </select>
                </label>
                <label class="share-field share-check">
                    <input
                        type="checkbox"
                        data-testid="share-gpx"
                        :checked="gpx"
                        @change="
                            touched.gpx = true;
                            gpx = ($event.target as HTMLInputElement).checked;
                        "
                    />
                    <span>{{ t('share.sheet.gpx') }}</span>
                </label>
                <button
                    v-if="review"
                    type="button"
                    class="btn outline"
                    data-testid="share-preview"
                    :disabled="state.working"
                    @click="emit('preview', hideEndsM, gpx)"
                >
                    {{ t('trip.page.review') }}
                </button>
                <button type="submit" class="btn primary" data-testid="share-make" :disabled="state.working">
                    {{ t('share.sheet.make') }}
                </button>
            </form>

            <!-- Both regions are in the sheet from the start, so a screen reader reads what appears in them.
                 The friends' part has its own. -->
            <p role="status" class="share-note" data-testid="share-notice">
                {{ noticeIsFault || inFriends ? '' : notice }}
            </p>
            <p role="alert" class="share-fault" data-testid="share-error">
                {{ noticeIsFault && !inFriends ? notice : '' }}
            </p>

            <div v-if="made && made.url" class="share-made comes from-above" data-testid="share-made">
                <label class="share-field">
                    <span>{{ t('share.sheet.url') }}</span>
                    <input
                        type="text"
                        autocomplete="off"
                        class="keeper-ignore"
                        data-1p-ignore="true"
                        data-bwignore="true"
                        data-lpignore="true"
                        readonly
                        :value="made.url"
                        data-testid="share-url"
                        @focus="($event.target as HTMLInputElement).select()"
                    />
                </label>
                <button type="button" class="btn outline" data-testid="share-copy" @click="copy(made.url!)">
                    {{ t('share.sheet.copy') }}
                </button>
                <p role="status" class="share-note" data-testid="share-copy-note">
                    {{ manualCopy ? t('share.sheet.copy_failed') : '' }}
                </p>
            </div>

            <section v-if="state.status === 'ready'" aria-labelledby="share-links-title">
                <h3 id="share-links-title" ref="linksTitle" tabindex="-1">{{ t('share.sheet.links') }}</h3>
                <p v-if="links.length === 0" class="muted-line" data-testid="share-none">
                    {{ t('share.sheet.none') }}
                </p>
                <ul v-else ref="linkList" class="share-list" data-testid="share-links">
                    <li
                        v-for="{ row: link, leaving } in links"
                        :key="link.id"
                        :data-row="link.id"
                        :data-share="link.id"
                        class="comes"
                        :inert="leaving"
                    >
                        <span class="share-what">
                            <span class="share-address">{{ link.url }}</span>
                            <span class="muted-line">{{ describe(link) }}</span>
                        </span>
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`share-withdraw-${link.id}`"
                            :disabled="state.working"
                            @click="withdrawing = link"
                        >
                            {{ t('share.sheet.withdraw') }}
                            <span class="sr-only">{{ t('share.sheet.withdraw_link', { end: ending(link) }) }}</span>
                        </button>
                    </li>
                </ul>
            </section>

            <!-- Share with chosen friends or with every friend, change what such a share hides, withdraw it. -->
            <section v-if="state.status === 'ready'" aria-labelledby="share-friends-title" data-testid="share-friends">
                <h3 id="share-friends-title" ref="friendsTitle" tabindex="-1">{{ t('share.sheet.friends') }}</h3>
                <p role="status" class="share-note" data-testid="share-friends-notice">
                    {{ inFriends && !noticeIsFault ? notice : '' }}
                </p>
                <p class="muted-line">{{ t('share.sheet.friends_intro') }}</p>

                <p v-if="state.candidates === null" class="share-fault" role="alert" data-testid="share-friends-failed">
                    {{ t('share.sheet.friends_failed') }}
                </p>
                <template v-else-if="state.candidates.length === 0">
                    <p class="muted-line" data-testid="share-friends-none">{{ t('share.sheet.friends_none') }}</p>
                    <!-- A button-sized link: a link in a line of text is 21 px high, short of the 44 px target. -->
                    <a :href="path('/venner')" class="btn outline" data-testid="share-friends-page">{{
                        t('share.sheet.friends_page')
                    }}</a>
                </template>
                <form v-else class="share-form" data-testid="share-friends-form" @submit="onFriendsSubmit">
                    <fieldset class="share-group">
                        <legend>{{ t('share.sheet.friends_who') }}</legend>
                        <label class="share-field share-check">
                            <input
                                type="radio"
                                name="share-who"
                                data-testid="share-friends-chosen"
                                :checked="who === 'chosen'"
                                @change="who = 'chosen'"
                            />
                            <span>{{ t('share.sheet.friends_chosen') }}</span>
                        </label>
                        <label class="share-field share-check">
                            <input
                                type="radio"
                                name="share-who"
                                data-testid="share-friends-every"
                                :checked="who === 'every'"
                                @change="who = 'every'"
                            />
                            <span>{{ t('share.sheet.friends_every') }}</span>
                        </label>
                    </fieldset>
                    <fieldset
                        v-if="who === 'chosen'"
                        class="share-group comes from-above"
                        data-testid="share-friend-picker"
                    >
                        <legend>{{ t('share.sheet.friends_pick') }}</legend>
                        <label v-for="friend in state.candidates" :key="friend.id" class="share-field share-check">
                            <input
                                type="checkbox"
                                :data-testid="`share-friend-${friend.id}`"
                                :checked="picked.includes(friend.id)"
                                @change="pick(friend.id, ($event.target as HTMLInputElement).checked)"
                            />
                            <span>{{
                                t('share.sheet.friend_one', { name: friend.name, username: friend.username })
                            }}</span>
                        </label>
                    </fieldset>
                    <label class="share-field">
                        <span>{{ t('share.sheet.hide') }}</span>
                        <select
                            data-testid="share-friends-hide"
                            :value="friendsHide"
                            @change="
                                touched.friendsHide = true;
                                friendsHide = Number(($event.target as HTMLSelectElement).value);
                            "
                        >
                            <option
                                v-for="option in friendsHideOptions"
                                :key="option.value"
                                :value="option.value"
                                :selected="option.value === friendsHide"
                            >
                                {{ option.label }}
                            </option>
                        </select>
                    </label>
                    <label class="share-field share-check">
                        <input
                            type="checkbox"
                            data-testid="share-friends-gpx"
                            :checked="friendsGpx"
                            @change="
                                touched.friendsGpx = true;
                                friendsGpx = ($event.target as HTMLInputElement).checked;
                            "
                        />
                        <span>{{ t('share.sheet.gpx') }}</span>
                    </label>
                    <button
                        v-if="review"
                        type="button"
                        class="btn outline"
                        data-testid="share-friends-preview"
                        :disabled="state.working"
                        @click="emit('preview', friendsHide, friendsGpx)"
                    >
                        {{ t('trip.page.review') }}
                    </button>
                    <button type="submit" class="btn primary" data-testid="share-friends-make" :disabled="!mayShare">
                        {{ t('share.sheet.friends_share') }}
                    </button>
                </form>

                <!-- Between the button and the list: beside whichever of them was pressed. -->
                <p role="alert" class="share-fault" data-testid="share-friends-error">
                    {{ inFriends && noticeIsFault ? notice : '' }}
                </p>

                <ul
                    v-if="friendShares.length > 0"
                    ref="friendList"
                    class="share-list"
                    data-testid="share-friend-shares"
                >
                    <li
                        v-for="{ row: share, leaving } in friendShares"
                        :key="share.id"
                        :data-row="share.id"
                        :data-share="share.id"
                        class="comes"
                        :inert="leaving"
                    >
                        <span class="share-what">
                            <span>{{ friendName(share) }}</span>
                            <span class="muted-line">{{ describe(share) }}</span>
                        </span>
                        <div
                            v-if="editing === share.id"
                            class="share-edit comes from-above"
                            :data-testid="`share-edit-${share.id}`"
                        >
                            <label class="share-field">
                                <span>{{ t('share.sheet.hide') }}</span>
                                <select
                                    :data-testid="`share-edit-hide-${share.id}`"
                                    :value="editHide"
                                    @change="editHide = Number(($event.target as HTMLSelectElement).value)"
                                >
                                    <option
                                        v-for="option in editHideOptions"
                                        :key="option.value"
                                        :value="option.value"
                                        :selected="option.value === editHide"
                                    >
                                        {{ option.label }}
                                    </option>
                                </select>
                            </label>
                            <label class="share-field share-check">
                                <input
                                    type="checkbox"
                                    :data-testid="`share-edit-gpx-${share.id}`"
                                    :checked="editGpx"
                                    @change="editGpx = ($event.target as HTMLInputElement).checked"
                                />
                                <span>{{ t('share.sheet.gpx') }}</span>
                            </label>
                            <div class="share-actions">
                                <button
                                    type="button"
                                    class="btn outline"
                                    :data-testid="`share-edit-cancel-${share.id}`"
                                    @click="cancelChange(share)"
                                >
                                    {{ t('share.sheet.cancel') }}
                                </button>
                                <button
                                    type="button"
                                    class="btn primary"
                                    :data-testid="`share-edit-save-${share.id}`"
                                    :disabled="state.working"
                                    @click="saveChange(share)"
                                >
                                    {{ t('share.sheet.save') }}
                                </button>
                            </div>
                        </div>
                        <div v-else class="share-actions">
                            <button
                                type="button"
                                class="btn outline"
                                :data-testid="`share-change-${share.id}`"
                                :disabled="state.working"
                                @click="startChange(share)"
                            >
                                {{ t('share.sheet.change') }} <span class="sr-only">{{ friendName(share) }}</span>
                            </button>
                            <button
                                type="button"
                                class="btn outline"
                                :data-testid="`share-withdraw-${share.id}`"
                                :disabled="state.working"
                                @click="withdraw(share)"
                            >
                                {{ t('share.sheet.withdraw') }} <span class="sr-only">{{ friendName(share) }}</span>
                            </button>
                        </div>
                    </li>
                </ul>
            </section>
        </div>
    </AppDialog>
    <AppDialog
        :open="withdrawing !== null"
        :title="asked ? t('share.sheet.withdraw_title', { end: ending(asked) }) : ''"
        @close="withdrawing = null"
    >
        <div v-if="asked" ref="question" data-testid="share-withdraw-question">
            <p class="case-note">{{ t('share.sheet.withdraw_ask') }}</p>
            <div class="row confirm">
                <button type="button" class="btn outline" data-testid="share-withdraw-no" @click="withdrawing = null">
                    {{ t('share.sheet.cancel') }}
                </button>
                <button
                    type="button"
                    class="btn danger"
                    data-testid="share-withdraw-yes"
                    :disabled="state.working"
                    @click="confirmWithdraw"
                >
                    {{ t('share.sheet.withdraw') }}
                </button>
            </div>
        </div>
    </AppDialog>
</template>
