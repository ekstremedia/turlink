<script lang="ts">
// Keep the required catalogue with the lazy view so an unopened map never downloads its keys.
const liveTexts = [
    'friends.live_consent',
    'friends.live_offer',
    'friends.live_until',
    'friends.live_pending',
    'friends.live_unavailable',
    'friends.live_replace',
    'friends.live_all',
    'friends.live_confirm',
    'friends.live_failed',
    'friends.live_walks',
    'friends.live_deferred',
    'friends.live_missing',
    'friends.live_recenter',
    'friends.live_show',
    'friends.live_hide',
];
const activityTexts = [
    'friends.activity',
    'friends.activity_request',
    'friends.activity_accepted',
    'friends.activity_share',
    'friends.activity_failed',
    'friends.activity_read',
    'friends.activity_mark',
    'friends.activity_more',
];
const invitationTexts = [
    'open',
    'destination',
    'send',
    'check',
    'checking',
    'unavailable',
    'check_failed',
    'queued',
    'sending',
    'sent',
    'failed',
    'suppressed',
    'uncertain',
];
const requiredTexts = [
    'account.error.username_required',
    'account.error.username_format',
    'account.error.username_taken',
    'account.error.throttled',
    'api.error.unauthenticated',
    'api.error.account_deleted',
    'api.error.friend_unavailable',
    'friends.title',
    'friends.explain',
    'friends.add_label',
    'friends.add',
    'friends.request_sent',
    'friends.now_friends',
    'friends.already',
    'friends.list',
    'friends.requests_in',
    'friends.requests_out',
    'friends.accept',
    'friends.decline',
    'friends.cancel',
    'friends.remove',
    'friends.block',
    'friends.blocked',
    'friends.blocked_note',
    'friends.unblock',
    'friends.empty',
    'friends.confirm_remove_title',
    'friends.confirm_remove',
    'friends.confirm_block_title',
    'friends.confirm_block',
    'friends.confirm_no',
    'friends.done_declined',
    'friends.done_cancelled',
    'friends.done_removed',
    'friends.done_blocked',
    'friends.done_unblocked',
    'friends.failed',
    'friends.changed',
    'friends.loading',
    'friends.offline',
    'friends.badges_failed',
    'friends.cleanup_failed',
    'friends.stale',
    'friends.try_again',
    'friends.retry',
    'friends.uncertain',
    'friends.settings',
];
/** A partial response must offer the same retry as a failed fetch, before the first private read. */
export function validFriendsTexts(texts: Record<string, string>) {
    if (!texts) return false;
    const hasText = (key: string) => typeof texts[key] === 'string' && texts[key].trim() !== '';
    if (liveTexts.some((key) => key in texts) && !liveTexts.every(hasText)) return false;
    if (Object.keys(texts).some((key) => key.startsWith('friends_invite.'))) {
        if (!invitationTexts.every((key) => hasText(`friends_invite.${key}`))) return false;
    }
    // During a rolling upgrade an older server can still supply the complete previous catalogue.
    return requiredTexts.every(hasText) && (!('friends.activity' in texts) || activityTexts.every(hasText));
}
</script>

<script setup lang="ts">
// Shared by the private page and the lazy map panel. Only the page starts with server-rendered lists.
import '../../css/friends.css';
import { Link, router } from '@inertiajs/vue3';

import { openFriend } from '../trips/live-handoff';
import { LIVE_LIST_LIMIT, sameGrant, parseWalk, startRead, type Grant } from '../trips/live-walk';
import { computed, nextTick, onMounted, onBeforeUnmount, ref, useId, useTemplateRef, watch, type Ref } from 'vue';
import { accountGeneration, errorText, rememberAccount, rememberAccountId, rememberedAccountId } from '../account';
import type { Reply } from '../record/sync';
import type { Controller } from '../record/controller';
import { observeSession, observeViewer } from '../record/observer';
import { accountOwner, validBadges, type Me } from '../record/types';
import RecentActivity, { type Listed } from './RecentActivity.vue';
import FriendInvitation from './FriendInvitation.vue';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import AppToast from './ui/AppToast.vue';
import SaidLine from './ui/SaidLine.vue';
import { useToasts } from './ui/toast';
import { focusFirst } from '../focus';
import { useI18n } from '../i18n';
import { BROWSER_MAP } from '../map-address';
import { useLeaving } from '../motion';
import { foldSection, glide, useLeavingRows } from '../motion-places';
import { accountBudget, accountDeadline, admit, loadUpdates, retryUpdate, type Fresh } from '../record/update-retry';
import { createAccountApi } from '../record/api';
import {
    createFriends,
    parseBlocks,
    parseFriendships,
    type Blocked,
    type Friendship,
    type FriendsApi,
    type FriendsNotice,
    type Outcome,
} from '../trips/friends';

const props = defineProps<{
    viewerId: number;
    friendDraft?: string;
    focusRequests?: boolean;
    liveView?: typeof import('./LiveWalks.vue');
    open?: boolean;
    ctl?: Controller;
    friendships?: unknown[];
    blocks?: unknown[];
    api?: FriendsApi;
}>();
const emit = defineEmits<{ stale: []; close: []; uploadSettings: []; accepted: [text: string] }>();
const i18n = useI18n();
const { t, path } = i18n;
const id = props.viewerId;
const generation = accountGeneration();
const ctl = props.ctl;
// Only the initial document supplies this marker. Inertia can later restore the same props without contacting the server.
const root = document.documentElement;
const direct = root.dataset.friendsViewer === String(id);
if (!ctl) delete root.dataset.friendsViewer;
const checking = ref(!ctl && !direct);
const verificationFailed = ref(false);
// Retain the draft in memory. A reopened panel conceals it and the rows until the viewer is verified.
const listsReady = ref(!ctl);
const canInvite = computed(() => !props.api && i18n.has('friends_invite.open'));
const draftHidden = ref(false);
let keepResult = false;
let historyVersion = 0;
let waitingForHistory: 'manual' | 'passive' | null = null;
const retired = ref(false);
const reason = ref<'changed' | 'expired' | 'deleted' | 'offline' | 'throttled'>('changed');
const recovery = useTemplateRef<HTMLElement>('recovery');
const retrying = ref(false);
let mounted = true;
let focusVersion = 0;
let cleanupOwner = id;
let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
const cleanupFailed = ref(false);
const sameViewer = () =>
    generation === accountGeneration() &&
    (ctl
        ? ctl.state.account.kind === 'account' && ctl.state.account.me.user.id === id && rememberedAccountId() === id
        : (rememberedAccountId() ?? id) === id);
const current = () => mounted && !retired.value && sameViewer();
/** Whether the lists may be drawn. Asked anew for each drawing, because `sameViewer` reads the browser's storage. */
const showable = () => !checking.value && !verificationFailed.value && !retired.value && sameViewer();

function focusRecovery() {
    void nextTick(() => {
        // The heading has it when the page was come back to, and was being checked (`app.ts`).
        const active = document.activeElement;
        if (active === document.body || active?.matches('main, main h1'))
            recovery.value?.querySelector<HTMLElement>('button, a')?.focus();
    });
}

/** Drop private content immediately. A stale document must wait for a deliberate visit under the new cookie. */
function retire(why: typeof reason.value = 'changed') {
    checking.value = false;
    verificationFailed.value = false;
    reason.value = why;
    retired.value = true;
    confirming.value = null;
    username.value = '';
    savedDraft = '';
    state.friendships = [];
    state.blocks = [];
    state.notice = null;
    state.error = null;
    if (ctl) emit('stale');
    else focusRecovery();
}

/** A deletion is delivered only once. Keep the old owner's cleanup available even if storage is busy. */
async function cleanDeleted() {
    clearTimeout(cleanupTimer);
    cleanupFailed.value = false;
    try {
        const { idbStore } = await import('../record/store');
        await (await idbStore()).removeOwner(accountOwner(cleanupOwner));
    } catch {
        cleanupFailed.value = true;
        // A settings visit can unmount the page before this refusal arrives. Recovery still belongs to this document.
        if (!mounted) cleanupTimer = setTimeout(cleanDeleted, 5000);
    }
    if (mounted) focusRecovery();
}

async function deleted() {
    if (sameViewer()) rememberAccount(false);
    retire('deleted');
    await cleanDeleted();
}

async function refused(message: unknown) {
    if (ctl) await ctl.refused?.(String(message), id, generation);
    else {
        rememberAccount(false, 'expired');
        retire('expired');
    }
}

function mismatch() {
    retire();
    if (ctl) void ctl.accountMismatch();
    else if (sameViewer() && rememberedAccountId() === id) rememberAccountId(null);
}

const client = createAccountApi({
    viewer: { id, current, refused, mismatch },
    observe: ctl ? () => observeSession(ctl) : () => observeViewer(id, generation, sameViewer, deleted),
});

/** Keep drafts and action results in memory across a transient read failure, still hidden from an unverified viewer. */
function unavailable(throttled: boolean) {
    verificationFailed.value = true;
    checking.value = false;
    reason.value = throttled ? 'throttled' : 'offline';
    focusRecovery();
}

/** Verify private props restored by history while keeping the rows out of the DOM. */
async function verify(manual = false) {
    if (!current()) return retire();
    const version = ++historyVersion;
    checking.value = true;
    verificationFailed.value = false;
    if (!visible()) {
        restoring = true;
        return;
    }
    const reply = await client.me();
    if (!current() || version !== historyVersion) return;
    if (reply.status !== 200 || !validBadges((reply.body as unknown as Me)?.badges))
        return unavailable(reply.status === 429);
    if (!visible()) {
        restoring = true;
        return;
    }
    // The same viewer may have changed either list since the history entry was created.
    if (state.working) {
        waitingForHistory = manual ? 'manual' : 'passive';
        return;
    }
    const result = await friends.refresh(keepResult);
    if (!current() || version !== historyVersion) return;
    if (result !== 'done')
        return unavailable(state.notice?.kind === 'refused' && state.notice.key === 'account.error.throttled');
    listsReady.value = true;
    draftHidden.value = false;
    keepResult = false;
    checking.value = false;
    await nextTick();
    if (!current() || version !== historyVersion || document.activeElement !== document.body) return;
    if (manual) focusAdd();
    // The heading that stood alone while the lists were checked has made way for theirs.
    else if (!ctl) focusFirst(['main h1'], { preventScroll: true });
}

/** Resolve the cookie independently of an obsolete remembered ID before asking for a new private document. */
async function rediscover() {
    if (retrying.value) return;
    retrying.value = true;
    const captured = accountGeneration();
    const viewer = rememberedAccountId() ?? id;
    const owns = () => captured === accountGeneration() && (rememberedAccountId() ?? id) === viewer;
    const answer = await createAccountApi({
        deletionOwner: () => viewer,
        observe: () =>
            observeViewer(viewer, captured, owns, async () => {
                if (owns()) rememberAccount(false);
                cleanupOwner = viewer;
                retire('deleted');
                await cleanDeleted();
            }),
    }).me();
    retrying.value = false;
    if (!mounted || !owns() || reason.value === 'deleted') return;
    const user = (answer.body as unknown as Me | undefined)?.user;
    if (answer.status === 200 && user && Number.isSafeInteger(user.id) && user.id > 0) {
        rememberAccount(true);
        rememberAccountId(user.id);
        return location.replace(path('/venner'));
    }
    if (answer.status !== 401) return retire(answer.status === 429 ? 'throttled' : 'offline');
    rememberAccount(false, 'expired');
    retire('expired');
}

let checkingFollow = false;
let latestBadges: Promise<Reply>;
/** A superseded request must propagate the result of the newer read, including its retry warning. */
function badges(action = false): Promise<Reply> {
    if (reading && !visible()) return Promise.resolve({ status: 0 });
    // A delayed finder acknowledgement can replace a panel read. The newer badge request
    // must own the permission decision even while the superseded response is stalled.
    const checkShared = !!ctl?.trips?.checkingSharedFollow?.();
    if (action) checkingFollow = checkShared;
    const before = ctl?.state.account.kind === 'account' ? ctl.state.account.me.badges : null;
    const history = historyVersion;
    const pending: Promise<Reply> = client.me(checkShared).then((reply): Reply | Promise<Reply> => {
        if (history !== historyVersion) return { status: 0 };
        if (pending !== latestBadges) return latestBadges;
        if (!ctl || ctl.state.account.kind !== 'account' || !current()) return { status: 0 };
        const me = reply.body as unknown as Me | undefined;
        if (reply.status !== 200 || me?.user?.id !== id || !validBadges(me.badges)) {
            state.badgesFailed = true;
            return reply.status === 200 ? { status: 0 } : reply;
        }
        if (before !== ctl.state.account.me.badges) return badges(action);
        ctl.state.account.me.badges = me.badges;
        state.badgesFailed = false;
        return reply;
    });
    latestBadges = pending;
    if (checkShared) {
        ctl?.trips?.sharedHint?.(sameViewer);
        void ctl?.trips?.refreshShared(
            current,
            pending.then((reply) => (reply.status === 200 ? reply.sharedRevision : undefined)),
        );
    }
    return pending;
}

function refreshShared() {
    if (!checkingFollow) void ctl?.trips?.refreshShared(current);
}

/** A write's own reads wait until this viewer can see the page again. */
function seenAgain() {
    if (visible()) return;
    return new Promise<boolean>((resolve) => {
        const look = () => {
            if (current() && !visible()) return;
            document.removeEventListener('visibilitychange', look);
            resolve(current());
        };
        document.addEventListener('visibilitychange', look);
    });
}

const friends = createFriends({
    api: props.api ?? client,
    friendships: parseFriendships(props.friendships),
    blocks: parseBlocks(props.blocks),
    badges: ctl ? () => badges(true) : undefined,
    changing: () => ctl?.state.live?.holdRelationship(),
    seenAgain,
});
const { state } = friends;
const activityVersion = ref(0);
// A verified viewer can close the panel or temporarily lose the lists without new arrivals.
const listedActivity: Listed = { ids: new Set(), floor: null };
let activityPages = 1;
// The page only reads friends and blocks. The map also lists activity and can need a badge check on recovery.
function readCost() {
    if (!ctl) return 2;
    return props.open ? 2 + activityPages + Number(!listsReady.value || state.needsRefresh) : 0;
}

const live = computed(() => ctl?.state.live);
// A guest recording stays on this device if the account check finishes after Record was pressed.
const ownWalk = computed(() => {
    const state = ctl?.state;
    if (
        state?.account.kind === 'account' &&
        state.recorder?.phase !== 'idle' &&
        state.recorder?.trip?.owner === state.account.owner
    )
        return state.recorder?.trip;
});
const onMap = computed(() =>
    props.open && i18n.has('friends.live_show') ? props.liveView?.friendWalks(live.value) : undefined,
);
// Keep the map shortcuts in reach. Reveal the management actions for just one friend at a time.
const more = ref<number>();
const { shown: actions, leaving: actionsLeave } = useLeaving(() => more.value, {
    get value() {
        return view.value?.querySelector<HTMLElement>('.friend-actions.comes') ?? null;
    },
} as Readonly<Ref<HTMLElement | null>>);
// The rows after it make room as they come and close up when they have gone.
watch(actions, () => void glide(inLine(), () => {}));
const turnMore = (id: number) => (more.value = more.value === id ? undefined : id);
function closeActions(event: Event, id: number) {
    if (more.value !== id) return;
    event.preventDefault();
    event.stopPropagation();
    turnMore(id);
    (event.currentTarget as HTMLElement).closest('li')?.querySelector<HTMLButtonElement>('.friend-more')?.focus();
}
const checkingWalk = computed(() => live.value?.state.rechecking && !live.value.state.failed);

// Revocation may remove the focused button while the person remains a friend.
watch([onMap, () => live.value?.positions], async () => {
    if (!props.open || !document.activeElement?.closest('.friend-walk, .friend-visibility')) return;
    await nextTick();
    if (props.open && document.activeElement === document.body) focusAdd();
});

const withWalk = ref(false);
const confirmedOffer = ref<string>();
const availableFriend = ref<Grant>();
let waitingModel: { grant: Grant; valid: () => boolean; until: number } | undefined;
let acceptedVersion = 0;
let showing = false;
const feedback = useToasts<{ friendship?: number }>();

function initial(person: Friendship | Blocked) {
    return Array.from(person.name.trim() || person.username)[0];
}

function optionsLabel(friend: Friendship) {
    return i18n.has('friends.options') ? t('friends.options', { name: friend.name }) : friend.name;
}

function acceptanceText(name: string) {
    return i18n.has('friends.activity_accepted')
        ? t('friends.activity_accepted', { name })
        : t('friends.now_friends', { name });
}

// While the dialog is closed only the live list refreshes. A grant for an outgoing request also confirms acceptance.
const announced = new Set<number>();
watch(
    () => live.value?.state.walks,
    (walks) => {
        if (!walks?.length || props.open || !current() || !visible()) return;
        for (const walk of walks) {
            const id = walk.friendship_id;
            if (announced.has(id) || !outgoing.value.some((row) => row.id === id)) continue;
            announced.add(id);
            emit('accepted', acceptanceText(walk.name || walk.username));
        }
    },
);

watch(
    () => state.friendships,
    (rows, before) => {
        // Manual reads can finish well before the independent badge request.
        const ids = rows.filter((row) => row.state === 'accepted').map((row) => row.id);
        live.value?.relationships(ids);
        feedback.dismiss(({ friendship }) => friendship !== undefined && !ids.includes(friendship));
        const pending = new Set(
            before.filter((row) => row.state === 'pending' && row.direction === 'outgoing').map((row) => row.id),
        );
        const joined = rows.filter((row) => row.state === 'accepted' && pending.has(row.id) && !announced.has(row.id));
        for (const id of announced)
            if (!rows.some((row) => row.id === id && row.state === 'pending')) announced.delete(id);
        if (current() && visible() && (!ctl || props.open)) {
            for (const friend of joined)
                feedback.show({
                    friendship: friend.id,
                    silent: !!ctl,
                    text: acceptanceText(friend.name || friend.username),
                    icon: 'check',
                    testid: 'friend-accepted-toast',
                });
        }
        if (availableFriend.value && !ids.includes(availableFriend.value.friendship_id))
            availableFriend.value = undefined;
    },
    { flush: 'sync' },
);
const disabled = computed(() => state.working || state.needsRefresh || !!live.value?.state.working);
watch(
    [live, () => props.open],
    ([model, open]) => {
        model?.panel(!!open);
        if (model && waitingModel) {
            const { grant, valid, until } = waitingModel;
            waitingModel = undefined;
            if (
                current() &&
                state.friendships.some((row) => row.id === grant.friendship_id && row.state === 'accepted')
            ) {
                if (open && valid() && until > Date.now()) void show({ source: grant.source, grant });
                else void model.snapshot(grant);
            }
        }
        withWalk.value = false;
    },
    { immediate: true },
);
/** An obsolete document must not be used for the next viewer, even if they sign back into the same account. */
function changed() {
    // The map's storage listener rediscovering the same owner must be free to continue an active recording.
    if (!retired.value && !current()) retire();
}
function conceal() {
    more.value = undefined;
    feedback.dismiss();
    confirming.value = null;
    if (state.working && !reading) keepResult = true;
    if (!ctl) {
        checking.value = true;
        return;
    }
    listsReady.value = false;
    draftHidden.value = !!username.value;
}
let lifecycle = 0;
function cancelAction() {
    lifecycle++;
    availableFriend.value = undefined;
    acceptedVersion++;
}
let restoring = false;
const visible = () => !document.hidden && document.visibilityState !== 'hidden';
function visibility() {
    if (!visible()) {
        cancelAction();
        if (reading) reopened = true;
    } else if (restoring) void resumeHistory();
    else if (reopened && !reading && !state.working) void refresh();
}
function cancelPendingFit() {
    lifecycle++;
}
watch(() => ctl?.state.recorder?.phase, cancelPendingFit, { flush: 'sync' });
function gesture() {
    const version = lifecycle;
    const opened = opening;
    const model = live.value;
    const ready = model?.captureCamera();
    const idle = ctl?.state.recorder?.phase === 'idle';
    const receipt = acceptedVersion;
    return () => {
        if (!current() || opened !== opening || document.visibilityState === 'hidden') return false;
        // Standalone acceptance retains only an identity. A separate Show gesture
        // must be online and authorize that exact grant on the destination map.
        if (!ctl) return receipt === acceptedVersion;
        return (
            version === lifecycle && (model ? model === live.value : idle) && (!ready || ready()) && navigator.onLine
        );
    };
}
function hidden() {
    withWalk.value = false;
    cancelAction();
    historyVersion++;
    restoring = false;
    waitingModel = undefined;
    focusVersion++;
    // A queued reopen predates the hide too. Only pageshow may request the next private read.
    reopened = false;
    manualRefresh = false;
    waitingForHistory = null;
    if (!retired.value) conceal();
}
const reserveHistory = accountBudget(id);
function shown(event: PageTransitionEvent) {
    if (!event.persisted || retired.value) return;
    restoring = true;
    void resumeHistory();
}
let admission = 0;
async function resumeHistory() {
    if (!current()) return retire();
    if (!visible()) return;
    const attempt = ++admission;
    const version = historyVersion;
    const valid = Object.assign(() => current() && version === historyVersion && attempt === admission && visible(), {
        reserve: reserveHistory,
        remaining: () => accountDeadline(id) - Date.now(),
    });
    if (!(await admit(valid, 1 + readCost()))) return;
    restoring = false;
    if (!ctl) void verify();
    else if (props.open) void refresh();
    else void badges();
}
// A background read never disables the form or clears a draft, confirmation or action result.
let writeVersion = 0;
let opening = 0;
let waiting: Fresh | undefined;
watch(
    () => state.working,
    (working) => {
        if (working) {
            writeVersion++;
            checkingFollow = false;
        } else if (!reading && waiting) {
            const fresh = waiting;
            waiting = undefined;
            void passive(fresh);
        }
    },
    { flush: 'sync' },
);
async function passive(fresh: Fresh) {
    const history = historyVersion;
    const opened = opening;
    const active = Object.assign(
        () => fresh() && current() && (!ctl || props.open) && history === historyVersion && opened === opening,
        { remaining: fresh.remaining, reserve: fresh.reserve },
    );
    let failures = 0;
    await retryUpdate(
        active,
        async () => {
            if (state.working || reading) {
                waiting = fresh;
                return;
            }
            if (!listsReady.value || state.needsRefresh) return refresh();
            const version = writeVersion;
            const [pairs, blocked] = await Promise.all([
                client.friends().then((reply) => {
                    if (
                        active() &&
                        version === writeVersion &&
                        reply.status === 200 &&
                        Array.isArray(reply.body?.friendships)
                    )
                        state.friendships = parseFriendships(reply.body.friendships);
                    return reply;
                }),
                client.blocks(),
            ]);
            if (!active()) return;
            if (version !== writeVersion) return passive(fresh);
            if (
                pairs.status !== 200 ||
                blocked.status !== 200 ||
                !Array.isArray(pairs.body?.friendships) ||
                !Array.isArray(blocked.body?.blocks)
            ) {
                if (++failures === 3) {
                    confirming.value = null;
                    state.needsRefresh = true;
                    state.notice = { kind: 'offline' };
                    feedback.dismiss();
                    listsReady.value = false;
                    draftHidden.value = !!username.value;
                }
                return Math.max(pairs.retryAfter ?? 0, blocked.retryAfter ?? 0);
            }
            state.blocks = parseBlocks(blocked.body.blocks);
            const asked = confirming.value?.friendship;
            if (
                asked &&
                !state.friendships.some(
                    (row) =>
                        row.id === asked.id &&
                        row.username === asked.username &&
                        row.state === asked.state &&
                        row.direction === asked.direction,
                )
            )
                confirming.value = null;
            activityVersion.value++;
        },
        1,
        readCost,
    );
}

watch(
    () => !ctl && !retired.value && !checking.value && !verificationFailed.value,
    (ready, _, cleanup) => {
        if (!ready || props.api || !current()) return;
        cleanup(
            loadUpdates(
                current,
                () => import('../record/updates'),
                (module) => module.listen(client, current, passive, { pollLists: true, cost: readCost, viewer: id }),
            ),
        );
    },
    { immediate: true },
);

onMounted(() => {
    window.addEventListener('storage', changed);
    window.addEventListener('pagehide', hidden);
    window.addEventListener('offline', cancelPendingFit);
    window.addEventListener('turlink:move-map', cancelPendingFit);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', shown);
    if (!current()) return retire();
    if (ctl) {
        ctl.refreshBadges = badges;
        ctl.refreshFriends = passive;
        ctl.friendsReadCost = readCost;
    }
    if (checking.value) void verify();
    if (props.open) void refresh();
});
onBeforeUnmount(() => {
    mounted = false;
    live.value?.panel(false);
    if (cleanupFailed.value) cleanupTimer = setTimeout(cleanDeleted, 5000);
    if (ctl?.refreshFriends === passive) {
        delete ctl.refreshFriends;
        delete ctl.friendsReadCost;
    }
    if (ctl?.refreshBadges === badges) delete ctl.refreshBadges;
    window.removeEventListener('storage', changed);
    window.removeEventListener('pagehide', hidden);
    window.removeEventListener('offline', cancelPendingFit);
    window.removeEventListener('turlink:move-map', cancelPendingFit);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pageshow', shown);
});
const view = useTemplateRef<HTMLElement>('view');
const { shown: drawnOpen, leaving } = useLeaving(() => props.open, view);
let closingHeight = 0;
watch(
    () => props.open,
    (open) => {
        opening++;
        manualRefresh = false;
        reopened = false;
        waiting = undefined;
        focusVersion++;
        // Closed, the panel keeps what it shows, out of reach, until it has gone; it is concealed
        // then, and before it opens again.
        if (open) {
            conceal();
            void refresh();
        } else {
            // Activity and invitations unmount immediately. Keep their space until the inert dialog has faded.
            if (ctl && view.value && leaving.value) closingHeight = view.value.offsetHeight;
            confirming.value = null;
            // What a request still on its way comes to is said at the next opening.
            if (state.working && !reading) keepResult = true;
            if (!showing) live.value?.cancelCamera();
        }
        showing = false;
    },
);
watch(drawnOpen, (still) => !still && ctl && conceal());

let reading = false;
let reopened = false;
let manualRefresh = false;
watch(
    () => state.working,
    (working) => {
        if (!working && reopened && !reading && (props.open || !ctl)) void refresh();
        if (!working && waitingForHistory) {
            const manual = waitingForHistory === 'manual';
            waitingForHistory = null;
            void verify(manual);
        }
    },
);
/** Passive reads leave the keyboard where the user put it. */
async function refresh(manual = false) {
    if (!current() || (ctl && !props.open)) return;
    // Neither list failure nor a quota wait may leave an unverified Follow visible indefinitely.
    if (ctl?.trips?.checkingSharedFollow?.()) ctl.trips.sharedHint?.(sameViewer);
    // A press can join an opening read that is still waiting for account admission.
    // Keep its demand for an HTTP snapshot independent of socket availability.
    manualRefresh ||= manual;
    if (reading || state.working || !visible()) {
        reopened = true;
        return;
    }
    const focus = focusVersion;
    reading = true;
    try {
        do {
            reopened = false;
            const version = historyVersion;
            const opened = opening;
            const valid = () =>
                current() && visible() && version === historyVersion && opened === opening && (!ctl || !!props.open);
            const admitted = async () =>
                (await admit(Object.assign(valid, { remaining: () => accountDeadline(id) - Date.now() }))) && valid();
            if (accountDeadline(id) > Date.now()) {
                if (!(await admitted())) return;
                // A manual refresh during the wait joins this same read.
                reopened = false;
            }
            const outcome = await friends.refresh(keepResult);
            if (outcome === 'signed-out') return settle(outcome);
            if (valid() && !reopened) {
                activityVersion.value++;
                listsReady.value = outcome === 'done';
                if (listsReady.value) {
                    draftHidden.value = false;
                    keepResult = false;
                } else feedback.dismiss();
            }
            // Another tab can start a wait during these reads. The live model refuses a read until it is over, and
            // without a socket it never asks again, so a press keeps its demand here.
            if (manualRefresh && !reopened && accountDeadline(id) > Date.now() && !(await admitted())) return;
        } while (reopened && (!ctl || props.open) && current() && visible());
    } finally {
        reading = false;
        if (reopened && visible() && current() && (!ctl || props.open)) void refresh();
        if (waiting) {
            const fresh = waiting;
            waiting = undefined;
            void passive(fresh);
        }
    }
    if (manualRefresh && !reopened && visible() && (!ctl || props.open)) {
        manualRefresh = false;
        if (current()) {
            if (ctl?.state.recorder?.trip) void live.value?.inspect();
            else void live.value?.refresh();
            refreshShared();
            window.dispatchEvent(new Event('turlink:check-updates'));
        }
        await nextTick();
        if (focus === focusVersion && current() && (!ctl || props.open) && !onClose()) {
            if (state.needsRefresh) status.value?.focus();
            else focusAdd();
        }
    }
}

const incoming = computed(() =>
    state.friendships.filter((friendship) => friendship.state === 'pending' && friendship.direction === 'incoming'),
);
// The map announces arrivals through RecentActivity. The page already has the sender in the incoming list.
const newRequest = ref<Friendship>();
if (!ctl)
    watch(incoming, (rows, before) => {
        const seen = new Set(before.map((row) => row.id));
        const fresh = rows.find((row) => !seen.has(row.id));
        if (fresh || !rows.some((row) => row.id === newRequest.value?.id)) newRequest.value = fresh;
    });
const outgoing = computed(() =>
    state.friendships.filter((friendship) => friendship.state === 'pending' && friendship.direction === 'outgoing'),
);
const accepted = computed(() => state.friendships.filter((friendship) => friendship.state === 'accepted'));
// The four lists as they are drawn: a row eases in and out, and all that stands under it glides to its new place.
const inLine = () => view.value?.querySelectorAll('.friends-section, .friends-section li, .account-links') ?? [];
const drawn = <T extends { id: number }>(rows: () => readonly T[], list: string) =>
    useLeavingRows(rows, (row) => row.id, useTemplateRef<HTMLElement>(list), inLine);
const drawnIn = drawn(() => incoming.value, 'listIn');
const drawnOut = drawn(() => outgoing.value, 'listOut');
const liveFirst = computed(
    (previous?: Friendship[]) => onMap.value?.liveFirst(accepted.value, previous) ?? accepted.value,
);
const drawnFriends = drawn(() => liveFirst.value, 'listFriends');
const drawnBlocks = drawn(() => state.blocks, 'listBlocks');
/** A section goes together with the last of its rows. */
const last = (rows: readonly { leaving: boolean }[]) => rows.every((row) => row.leaving);

const fieldId = useId();
const username = ref('');
const submitted = ref('');
/** "Add" was pressed with nothing in the field. */
const missing = ref(false);
// It was about the empty field, so it goes as soon as something is written.
watch(username, () => (missing.value = false));
// A route author is a temporary suggestion. Preserve a name already typed in the ordinary Friends form.
const adding = ref(false);
let savedDraft = '';
let savedOpen = false;
watch(
    () => props.friendDraft,
    (name, before) => {
        if (!name && !before) return;
        if (!before) {
            savedDraft = username.value;
            savedOpen = adding.value;
        }
        adding.value = !!name || savedOpen;
        username.value = name ?? savedDraft;
        if (!name) savedDraft = '';
        draftHidden.value = !!username.value;
        submitted.value = '';
        withWalk.value = false;
    },
    { immediate: true },
);
const normalized = computed(() => username.value.trim().toLowerCase());
const offerBinding = computed(() => {
    const owner = live.value?.state.owner;
    const uuid = ownWalk.value?.uuid;
    if (props.friendDraft || !props.liveView || !props.open || !owner || !uuid || !listsReady.value) return;
    const retained = owner.audience.map((entry) => {
        const rows = state.friendships.filter((row) => entry.id === row.id && row.state === entry.state);
        const row = rows[0];
        if (rows.length !== 1 || !row?.username || !row.name) return;
        return [row.id, row.username, row.name, row.state];
    });
    if (retained.includes(undefined) || (retained.length && !owner.active)) return;
    return JSON.stringify([normalized.value, uuid, owner.generation, owner.version, retained]);
});
watch(
    withWalk,
    (checked) => {
        confirmedOffer.value = checked ? offerBinding.value : undefined;
    },
    { flush: 'sync' },
);
watch(
    offerBinding,
    () => {
        if (withWalk.value && confirmedOffer.value !== offerBinding.value) withWalk.value = false;
    },
    { flush: 'sync' },
);
const field = useTemplateRef<HTMLInputElement>('field');
const addToggle = useTemplateRef<HTMLButtonElement>('addToggle');
const { shown: formVisible, leaving: folding } = useLeaving(
    () => adding.value,
    useTemplateRef<HTMLElement>('addForm'),
    () => addToggle.value,
);
const focusAdd = () => (adding.value ? field.value : addToggle.value)?.focus();
async function toggleAdd() {
    await foldSection(addToggle.value?.parentElement, () => {
        adding.value = !adding.value;
        missing.value = false;
        if (!adding.value) withWalk.value = false;
    });
    if (!ctl) focusAdd();
    else if (adding.value && props.open) field.value?.focus();
}
// The opening read must verify the viewer before the form shows a name or takes focus.
watch(
    draftHidden,
    (hidden) => {
        if (!hidden && props.open && props.friendDraft && current()) field.value?.focus();
    },
    { flush: 'post' },
);
const status = useTemplateRef<HTMLElement>('status');

// A toast opens at the verified requests, without focusing an Accept button or
// pulling someone back here after a later refresh.
const requestsTitle = useTemplateRef<HTMLElement>('requestsTitle');
let focusedOpening = -1;
watch(
    listsReady,
    (ready) => {
        if (!ready || !props.open || !props.focusRequests || focusedOpening === opening || !current()) return;
        focusedOpening = opening;
        if (!onClose() && document.activeElement !== document.body) return;
        requestsTitle.value?.focus();
        requestsTitle.value?.scrollIntoView?.({ block: 'start' });
    },
    { flush: 'post' },
);

/** What a refusal says, as the server wrote it (the key's text); the one for every name that cannot be asked. */
const denial = computed(() => errorText(i18n, state.error ?? undefined) ?? '');
const refusal = computed(() => {
    if (draftHidden.value) return '';
    // During a rolling upgrade an older server has only the account's own words for it.
    if (missing.value)
        return i18n.has('friends.name_required') ? t('friends.name_required') : t('account.error.username_required');
    return submitted.value === normalized.value ? denial.value : '';
});

/** The text of what was just done. Written out, not looked up by a built key, so that the key check sees every text used. */
function noticeText(notice: FriendsNotice): string {
    switch (notice.kind) {
        case 'request_sent':
            return t('friends.request_sent', { name: notice.name });
        case 'now_friends':
            return t('friends.now_friends', { name: notice.name });
        case 'already':
            return t('friends.already', { name: notice.name });
        case 'declined':
            return t('friends.done_declined', { name: notice.name });
        case 'cancelled':
            return t('friends.done_cancelled', { name: notice.name });
        case 'removed':
            return t('friends.done_removed', { name: notice.name });
        case 'blocked':
            return t('friends.done_blocked', { name: notice.name });
        case 'unblocked':
            return t('friends.done_unblocked', { name: notice.name });
        case 'changed':
            return t('friends.changed');
        case 'uncertain':
            return t('friends.uncertain');
        case 'loading':
            return t('friends.loading');
        case 'offline':
            return t('friends.offline');
        case 'failed':
            return t('friends.failed');
        case 'refused':
            // The server's own text key, in the page's language; a key the page has no text for is not shown as it is.
            return i18n.has(notice.key) ? t(notice.key) : t('friends.failed');
    }
}
/** What stands in place of the lists on the page: that they are being checked, or why they are gone. */
function standing() {
    if (checking.value) return t('friends.loading');
    if (ctl || cleanupFailed.value || showable()) return '';
    switch (reason.value) {
        case 'deleted':
            return t('api.error.account_deleted');
        case 'expired':
            return t('api.error.unauthenticated');
        case 'throttled':
            return t('account.error.throttled');
        case 'offline':
            return t('friends.offline');
        case 'changed':
            return t('friends.stale');
    }
}
const notice = computed(() => {
    if (denial.value && !refusal.value && !draftHidden.value) return denial.value;
    if (!state.notice || (!listsReady.value && 'name' in state.notice)) return '';
    const notice = state.notice;
    if (notice.kind === 'request_sent' && accepted.value.some((row) => row.id === notice.id)) return '';
    return noticeText(notice);
});

/** Whether the focus is on the dialog's close button. */
function onClose() {
    return !!ctl && document.activeElement?.matches('dialog button.square');
}
/** After a press on a row: the row is gone or has moved, so the focus goes to the line that says what happened. */
async function settle(outcome: Outcome, focus = focusVersion) {
    if (!current()) return;
    if (outcome === 'signed-out') {
        if (!ctl) rememberAccount(false, 'expired');
        return retire('expired');
    }
    activityVersion.value++;
    if (outcome !== 'busy') refreshShared();
    if (focus !== focusVersion || outcome === 'busy' || (ctl && !props.open)) return;
    await nextTick();
    // A row's press is said by the status line, whatever it came to: the field's error (`friends-error`) is the add form's alone.
    if (!onClose()) status.value?.focus();
}

// An offer is a single atomic request. Never downgrade a checked submission to an ordinary add.
async function offer(typed: string): Promise<Outcome> {
    const model = live.value;
    const owner = model?.state.owner;
    if (!owner || !model?.eligible() || !offerBinding.value || confirmedOffer.value !== offerBinding.value)
        return 'failed';
    const result = await friends.offer(() => model.share(owner, { username: typed, operation: crypto.randomUUID() }));
    withWalk.value = false;
    return result;
}

async function show(target: { source: string; grant?: Grant }) {
    const version = opening;
    const history = historyVersion;
    more.value = undefined;
    if (!current() || document.visibilityState === 'hidden') return;
    if (ctl) {
        if (!props.open || !live.value) return;
        if (
            (await live.value.show(target)) &&
            current() &&
            props.open &&
            version === opening &&
            history === historyVersion
        ) {
            showing = true;
            emit('close');
        }
    } else if (target.grant) {
        // The receipt carries no position. Retain it through a transient read or an
        // initial wait for GPS. The map must authorize it again before any display.
        const grant = target.grant;
        const acceptance = ++acceptedVersion;
        availableFriend.value = grant;
        if (!navigator.onLine) return;
        const active = () =>
            current() &&
            acceptance === acceptedVersion &&
            history === historyVersion &&
            document.visibilityState === 'visible';
        const start = startRead();
        const reply = await client.liveWalks();
        if (!active()) return;
        const walks = reply.body?.walks;
        if (reply.status === 403 || reply.status === 404) availableFriend.value = undefined;
        if (reply.status !== 200 || !Array.isArray(walks)) return;
        const match = walks
            .map((row) => parseWalk(row, start))
            .find((walk) => walk && (walk.source === grant.source || walk.uuid === grant.uuid));
        if (match) {
            if (!sameGrant(match, grant)) availableFriend.value = undefined;
        } else if (walks.length < LIVE_LIST_LIMIT) availableFriend.value = undefined;
        else if (walks.length === LIVE_LIST_LIMIT) {
            const at = startRead();
            const detail = await client.liveWalk(grant.uuid);
            if (!active()) return;
            const walk = detail.status === 200 && parseWalk(detail.body, at);
            if (detail.status === 404 || detail.status === 403 || (walk && !sameGrant(walk, grant)))
                availableFriend.value = undefined;
        }
    }
}

function visitMap() {
    const friendship = availableFriend.value;
    if (
        !current() ||
        !friendship ||
        !navigator.onLine ||
        document.visibilityState === 'hidden' ||
        !accepted.value.some((row) => row.id === friendship.friendship_id)
    )
        return;
    const cancel = openFriend(id, friendship);
    router.visit(path(BROWSER_MAP), {
        onCancel: cancel,
        onError: cancel,
        onSuccess: (page) => {
            if (page.component !== 'Map') cancel();
        },
    });
}

function acceptedWalk(valid: () => boolean, grant?: Grant) {
    if (!current()) return;
    // Ordinary Friends is usable while the optional live module is still downloading.
    if (grant && ctl && !live.value) {
        waitingModel = { grant, valid, until: Date.now() + 15_000 };
        return;
    }
    if (grant && valid()) void show({ source: grant.source, grant });
    // Losing a pending fit (including on socket loss) never suppresses a fresh HTTP snapshot.
    else if (ctl && grant) void live.value?.snapshot(grant);
    else if (ctl && live.value?.allowed()) void live.value.refresh();
}
async function add() {
    const typed = normalized.value;
    if (disabled.value || draftHidden.value) return;
    if (typed === '') {
        // Away and back, so that the same answer is read again: an alert is read as it is added.
        missing.value = false;
        await nextTick();
        missing.value = true;
        field.value?.focus();
        return;
    }
    submitted.value = typed;
    const focus = focusVersion;
    const valid = gesture();
    const outcome = await (withWalk.value ? offer(typed) : friends.ask(typed, (grant) => acceptedWalk(valid, grant)));
    if (!current() || outcome === 'busy') return;
    // A lost reply can hide a successful crossed acceptance even with the broker offline.
    if (outcome === 'done' || outcome === 'failed') {
        activityVersion.value++;
        refreshShared();
    }
    if (outcome === 'done' && username.value.trim().toLowerCase() === typed) {
        username.value = '';
        // A map draft or live sharing offer can still need the field after adding a friend.
        if (adding.value && (!ctl || (props.open && !props.friendDraft && !ctl.state.recorder?.trip)))
            await toggleAdd();
    }
    if (outcome === 'signed-out') return settle(outcome);
    // A refusal leaves the field open. After a successful request focus returns to the button.
    await nextTick();
    if (focus === focusVersion && (!ctl || props.open) && !onClose()) focusAdd();
}

async function rowAction(action: Promise<Outcome>) {
    const focus = focusVersion;
    const outcome = await action;

    await settle(outcome, focus);
}
async function accept(friendship: Friendship) {
    const valid = gesture();
    const focus = focusVersion;
    const outcome = await friends.accept(friendship, (grant) => acceptedWalk(valid, grant));
    await settle(outcome, focus);
}
const end = (friendship: Friendship) => rowAction(friends.end(friendship));
const unblock = (block: Blocked) => rowAction(friends.unblock(block));

/** The row a removal or a block is waiting for the person's yes on. */
const confirming = ref<{ kind: 'remove' | 'block'; friendship: Friendship } | null>(null);
/** The question as it is drawn: kept until its dialog has faded. */
const { shown: question } = useLeaving(() => confirming.value, useTemplateRef<HTMLElement>('questionPart'));
async function confirmed() {
    const asked = confirming.value;
    // The yes waits while a request is on its way (its button is disabled): closing the question for a press that asks nothing
    // would leave the person with no word of what became of it.
    if (state.working) return;
    confirming.value = null;
    if (!asked) return;
    await rowAction(asked.kind === 'remove' ? friends.end(asked.friendship) : friends.block(asked.friendship));
}
</script>

<template>
    <!-- Here before its words, as the region under the heading is: both stay while the lists come and go. -->
    <p class="sr-only" role="status" data-testid="friend-request-announcement">
        <span
            v-if="newRequest && listsReady && showable() && i18n.has('friends.activity_request')"
            :key="newRequest.id"
            >{{ t('friends.activity_request', { name: newRequest.name + ' (@' + newRequest.username + ')' }) }}</span
        >
    </p>
    <div
        v-if="showable()"
        ref="view"
        class="friends-view"
        :class="{ 'with-invitation': canInvite }"
        :style="ctl && leaving ? { height: closingHeight + 'px' } : undefined"
        data-testid="friends-page"
    >
        <AppToast v-if="listsReady" :class="ctl ? 'dialog-toasts' : 'page-toasts'" :messages="feedback.messages" />

        <component
            :is="liveView.default"
            v-if="liveView && live && listsReady && drawnOpen && i18n.has('friends.live_consent')"
            :key="viewerId"
            :live="live"
            :friendships="state.friendships"
            :recording="!!ownWalk"
            :disabled="disabled"
            @empty-focus="focusAdd"
            @upload-settings="current() && emit('uploadSettings')"
            :follow="ctl?.trips?.state?.follow"
            @clear-copied="feedback.dismiss((row) => row.testid === 'live-public-copied-toast')"
            @copied="
                feedback.show({ text: t('friends.public_copied'), icon: 'check', testid: 'live-public-copied-toast' })
            "
        />
        <div class="friends-tools">
            <h1 v-if="!ctl">{{ t('friends.title') }}</h1>
            <button
                ref="addToggle"
                type="button"
                class="btn friend-add-toggle"
                :class="ctl ? 'plain' : adding ? 'outline' : 'primary'"
                :disabled="!ctl && state.working && !reading"
                data-testid="friend-add-toggle"
                :aria-expanded="adding"
                @click="toggleAdd"
            >
                <template v-if="!ctl && adding">
                    <AppIcon name="x" :size="18" />{{ t('friends.confirm_no') }}
                </template>
                <template v-else>
                    <AppIcon name="user-plus" :size="18" />
                    {{ i18n.has('friends.add_friend') ? t('friends.add_friend') : t('friends.add') }}
                    <AppIcon v-if="ctl" name="chevron-down" :size="16" />
                </template>
            </button>
            <button
                v-if="ctl && !state.needsRefresh && !state.badgesFailed"
                type="button"
                class="btn plain friends-refresh"
                data-testid="friends-refresh"
                :disabled="state.working"
                @click="refresh(true)"
            >
                <AppIcon name="history" :size="16" />{{ t('friends.retry') }}
            </button>
        </div>
        <div v-if="formVisible" ref="addForm" class="comes from-above friend-add-form" :inert="folding">
            <!-- No browser validation: its bubbles speak the browser's language, and the page has its own texts. -->
            <form
                novalidate
                autocomplete="off"
                class="friends-add"
                @submit.prevent="add"
                @keydown.esc="!ctl && !state.working && toggleAdd()"
            >
                <div class="field" :class="{ invalid: refusal }">
                    <label :for="fieldId">{{ t('friends.add_label') }}</label>
                    <span class="control">
                        <AppIcon name="at-sign" :size="19" />
                        <!-- "username" makes Firefox offer the viewer's login for someone else's name. -->
                        <input
                            :id="fieldId"
                            ref="field"
                            :value="draftHidden ? '' : username"
                            :readonly="draftHidden"
                            data-testid="friends-add-field"
                            name="peer"
                            type="text"
                            autocomplete="off"
                            class="keeper-ignore"
                            data-1p-ignore="true"
                            data-bwignore="true"
                            data-lpignore="true"
                            autocapitalize="none"
                            spellcheck="false"
                            :maxlength="24"
                            :aria-invalid="refusal ? 'true' : undefined"
                            :aria-describedby="refusal ? 'friends-error' : undefined"
                            @focus="focusVersion++"
                            @input="
                                focusVersion++;
                                if (!draftHidden) username = ($event.target as HTMLInputElement).value;
                            "
                        />
                    </span>
                    <span
                        v-if="refusal"
                        id="friends-error"
                        class="field-error"
                        role="alert"
                        data-testid="friends-error"
                        >{{ refusal }}</span
                    >
                </div>
                <label
                    v-if="
                        !friendDraft &&
                        liveView &&
                        drawnOpen &&
                        listsReady &&
                        live &&
                        i18n.has('friends.live_consent') &&
                        (live.eligible() || withWalk)
                    "
                    class="row live-choice"
                >
                    <input
                        type="checkbox"
                        v-model="withWalk"
                        data-testid="live-offer"
                        :disabled="disabled || !offerBinding"
                    />
                    {{ t('friends.live_offer') }}
                </label>
                <p v-if="withWalk" class="case-note">{{ t('friends.live_consent') }}</p>
                <p v-if="!ctl" class="friends-privacy" data-testid="friends-explain">
                    <AppIcon name="shield-check" :size="18" />{{ t('friends.explain') }}
                </p>
                <button
                    type="submit"
                    class="btn primary full"
                    data-testid="friends-add"
                    :disabled="
                        disabled ||
                        (withWalk && (!live?.eligible() || !offerBinding || confirmedOffer !== offerBinding))
                    "
                >
                    <AppIcon name="user-plus" :size="18" />{{ t('friends.add') }}
                </button>
            </form>
        </div>
        <p
            v-if="ctl ? formVisible || drawnIn.length : !formVisible && drawnIn.length"
            class="friends-privacy"
            data-testid="friends-explain"
        >
            <AppIcon name="shield-check" :size="18" />{{ t('friends.explain') }}
        </p>

        <div class="friends-feedback">
            <!-- What was just done. The focus comes here when the row that was pressed has gone (`settle`). -->
            <p ref="status" class="friends-status" role="status" tabindex="-1" data-testid="friends-notice">
                {{ notice }}
            </p>

            <button
                v-if="!ctl && availableFriend && accepted.some((row) => row.id === availableFriend?.friendship_id)"
                type="button"
                class="btn outline"
                data-testid="friends-show-on-map"
                @click="visitMap"
            >
                {{ t('friends.live_show') }}
            </button>
            <SaidLine
                :text="state.badgesFailed && t('friends.badges_failed')"
                role="status"
                data-testid="friends-badges-failed"
            />
            <button
                type="button"
                class="btn outline"
                v-if="state.needsRefresh || state.badgesFailed"
                data-testid="friends-retry"
                :disabled="state.working"
                @click="refresh(true)"
            >
                {{ t('friends.retry') }}
            </button>
        </div>
        <section
            v-if="listsReady && drawnIn.length"
            class="friends-section comes from-below"
            :inert="last(drawnIn)"
            aria-labelledby="friends-in-title"
            data-testid="friends-requests-in"
        >
            <h2 id="friends-in-title" ref="requestsTitle" tabindex="-1">{{ t('friends.requests_in') }}</h2>
            <ul ref="listIn">
                <li
                    v-for="{ row: friendship, leaving } in drawnIn"
                    :key="friendship.id"
                    class="comes"
                    :inert="leaving"
                    :data-row="friendship.id"
                    :data-friendship="friendship.id"
                >
                    <div class="friend-text" :data-initial="initial(friendship)">
                        <strong>{{ friendship.name }}</strong>
                        <small>@{{ friendship.username }}</small>
                    </div>
                    <div class="friend-actions">
                        <button
                            type="button"
                            class="btn primary"
                            :data-testid="`friend-accept-${friendship.id}`"
                            :disabled="disabled"
                            @click="accept(friendship)"
                        >
                            {{ t('friends.accept') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`friend-decline-${friendship.id}`"
                            :disabled="disabled"
                            @click="end(friendship)"
                        >
                            {{ t('friends.decline') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`friend-block-${friendship.id}`"
                            :disabled="disabled"
                            @click="confirming = { kind: 'block', friendship }"
                        >
                            {{ t('friends.block') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                    </div>
                </li>
            </ul>
        </section>

        <section
            v-if="listsReady && drawnOut.length"
            class="friends-section comes from-below"
            :inert="last(drawnOut)"
            aria-labelledby="friends-out-title"
            data-testid="friends-requests-out"
        >
            <h2 id="friends-out-title">{{ t('friends.requests_out') }}</h2>
            <ul ref="listOut">
                <li
                    v-for="{ row: friendship, leaving } in drawnOut"
                    :key="friendship.id"
                    class="comes"
                    :inert="leaving"
                    :data-row="friendship.id"
                    :data-friendship="friendship.id"
                >
                    <div class="friend-text" :data-initial="initial(friendship)">
                        <strong>{{ friendship.name }}</strong>
                        <small>@{{ friendship.username }}</small>
                    </div>
                    <div class="friend-actions">
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`friend-cancel-${friendship.id}`"
                            :disabled="disabled"
                            @click="end(friendship)"
                        >
                            {{ t('friends.cancel') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                    </div>
                </li>
            </ul>
        </section>

        <section
            v-if="listsReady && !state.needsRefresh && state.notice?.kind !== 'loading'"
            class="friends-section"
            aria-labelledby="friends-list-title"
            data-testid="friends-list"
        >
            <h2 id="friends-list-title">
                {{ t('friends.list') }}
                <span v-if="ctl" class="friend-total">({{ i18n.number(accepted.length) }})</span>
            </h2>
            <button
                v-if="!ctl && !state.needsRefresh && !state.badgesFailed"
                type="button"
                class="square friends-refresh"
                data-testid="friends-refresh"
                :title="t('friends.retry')"
                :aria-label="t('friends.retry')"
                :disabled="state.working"
                @click="refresh(true)"
            >
                <AppIcon name="history" :size="19" />
            </button>
            <ul v-if="drawnFriends.length" ref="listFriends">
                <li
                    v-for="{ row: friendship, leaving } in drawnFriends"
                    class="friend-entry comes from-left"
                    @keydown.esc="closeActions($event, friendship.id)"
                    :key="friendship.id"
                    :inert="leaving"
                    :data-row="friendship.id"
                    :data-friendship="friendship.id"
                >
                    <component
                        :is="liveView.FriendWalk"
                        v-if="!leaving && liveView && live && onMap?.active.has(friendship.id)"
                        :live="live"
                        :walk="onMap.active.get(friendship.id)!"
                        :friend="friendship"
                        :disabled="disabled"
                        @show="show({ source: $event })"
                    />
                    <div v-else class="friend-text" :data-initial="initial(friendship)">
                        <strong>{{ friendship.name }}</strong>
                        <small>@{{ friendship.username }}</small>
                    </div>
                    <button
                        v-if="!leaving && live && onMap?.choices.has(friendship.id)"
                        type="button"
                        class="btn plain friend-map friend-visibility"
                        data-testid="live-show"
                        :disabled="!live.canShow() || disabled"
                        :aria-disabled="checkingWalk"
                        @click="checkingWalk || show({ source: onMap.choices.get(friendship.id)! })"
                    >
                        <AppIcon name="locate" :size="17" />{{ t('friends.live_show') }}
                        <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                    </button>
                    <button
                        v-if="ctl"
                        type="button"
                        class="square friend-more"
                        :data-testid="`friend-more-${friendship.id}`"
                        :aria-expanded="more === friendship.id"
                        :title="optionsLabel(friendship)"
                        @click="turnMore(friendship.id)"
                    >
                        <AppIcon name="ellipsis" />
                        <span class="sr-only">{{ optionsLabel(friendship) }} @{{ friendship.username }}</span>
                    </button>
                    <div
                        v-if="!ctl || actions === friendship.id"
                        class="friend-actions"
                        :class="{ 'comes from-above': ctl }"
                        :inert="!!ctl && actionsLeave"
                    >
                        <button
                            v-if="!leaving && live && onMap?.active.has(friendship.id)"
                            type="button"
                            class="btn outline friend-visibility"
                            data-testid="live-hide"
                            @click="
                                closeActions($event, friendship.id);
                                live.hide(onMap.active.get(friendship.id)!.source);
                            "
                        >
                            {{ t('friends.live_hide') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`friend-remove-${friendship.id}`"
                            :disabled="disabled"
                            @click="confirming = { kind: 'remove', friendship }"
                        >
                            {{ t('friends.remove') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`friend-block-${friendship.id}`"
                            :disabled="disabled"
                            @click="confirming = { kind: 'block', friendship }"
                        >
                            {{ t('friends.block') }}
                            <span class="sr-only">{{ friendship.name }} @{{ friendship.username }}</span>
                        </button>
                    </div>
                </li>
            </ul>
            <p v-else class="case-note" data-testid="friends-empty">
                <AppIcon v-if="!ctl" name="user-round" :size="24" />{{ t('friends.empty') }}
            </p>
            <p
                v-if="ctl?.state.recorder?.phase === 'idle' && accepted.length && i18n.has('friends.map_help')"
                class="friends-privacy"
                data-testid="friends-map-help"
            >
                <AppIcon name="map-pinned" :size="18" />{{ t('friends.map_help') }}
            </p>
        </section>

        <section
            v-if="listsReady && drawnBlocks.length"
            class="friends-section comes from-below"
            :inert="last(drawnBlocks)"
            aria-labelledby="friends-blocked-title"
            data-testid="friends-blocked"
        >
            <h2 id="friends-blocked-title">{{ t('friends.blocked') }}</h2>
            <p class="case-note">{{ t('friends.blocked_note') }}</p>
            <ul ref="listBlocks">
                <li
                    v-for="{ row: block, leaving } in drawnBlocks"
                    :key="block.id"
                    class="comes"
                    :inert="leaving"
                    :data-row="block.id"
                >
                    <div class="friend-text" :data-initial="initial(block)">
                        <strong>{{ block.name }}</strong>
                        <small>@{{ block.username }}</small>
                    </div>
                    <div class="friend-actions">
                        <button
                            type="button"
                            class="btn outline"
                            :data-testid="`friend-unblock-${block.id}`"
                            :disabled="disabled"
                            @click="unblock(block)"
                        >
                            {{ t('friends.unblock') }}
                            <span class="sr-only">{{ block.name }} @{{ block.username }}</span>
                        </button>
                    </div>
                </li>
            </ul>
        </section>

        <RecentActivity
            v-if="ctl && open && !props.api && i18n.has('friends.activity') && listsReady"
            :api="client"
            :version="activityVersion"
            :listed="listedActivity"
            compact
            @depth="activityPages = $event"
            @empty-focus="focusAdd"
        />

        <FriendInvitation v-if="canInvite && listsReady && (!ctl || open)" :api="client" />

        <p class="account-links">
            <!-- Both navigation paths would lose the pending result and its duplicate guard. -->
            <button
                v-if="state.working && !reading"
                type="button"
                class="btn outline"
                disabled
                data-testid="friends-settings"
            >
                {{ t('friends.settings') }}
            </button>
            <a v-else-if="ctl" :href="path('/profil')" data-testid="friends-settings">{{ t('friends.settings') }}</a>
            <Link v-else :href="path('/profil')" data-testid="friends-settings">
                <AppIcon name="shield-check" :size="19" />{{ t('friends.settings')
                }}<AppIcon name="chevron-right" :size="16" />
            </Link>
        </p>
    </div>

    <!-- The heading stays where it is, as high as the button beside it. -->
    <div v-else-if="!ctl" class="friends-tools">
        <h1 class="flex min-h-11 items-center">{{ t('friends.title') }}</h1>
    </div>
    <SaidLine :text="standing()" role="status" class="inert:absolute" />
    <div v-if="!ctl && !checking && !showable()" ref="recovery" class="mt-3">
        <template v-if="cleanupFailed">
            <p role="alert">{{ t('friends.cleanup_failed') }}</p>
            <button type="button" data-testid="friends-cleanup-retry" class="btn outline" @click="cleanDeleted">
                {{ t('friends.try_again') }}
            </button>
        </template>
        <a
            v-else-if="reason === 'expired' || reason === 'deleted'"
            :href="path('/logg-inn')"
            class="btn outline"
            data-testid="friends-sign-in"
            >{{ t('nav.login') }}</a
        >
        <button
            v-else
            type="button"
            data-testid="friends-rediscover"
            class="btn outline"
            :disabled="retrying"
            @click="verificationFailed ? verify(true) : rediscover()"
        >
            {{ t('friends.retry') }}
        </button>
    </div>

    <AppDialog
        v-if="listsReady && showable()"
        :open="confirming !== null"
        :title="
            question
                ? question.kind === 'remove'
                    ? t('friends.confirm_remove_title', {
                          name: question.friendship.name + ' (@' + question.friendship.username + ')',
                      })
                    : t('friends.confirm_block_title', {
                          name: question.friendship.name + ' (@' + question.friendship.username + ')',
                      })
                : ''
        "
        @close="confirming = null"
    >
        <div v-if="question" ref="questionPart" class="friends-confirm" data-testid="friend-confirm">
            <p class="case-note">
                {{
                    question.kind === 'remove'
                        ? t('friends.confirm_remove', { name: question.friendship.name })
                        : t('friends.confirm_block', { name: question.friendship.name })
                }}
            </p>
            <div class="row confirm">
                <button type="button" class="btn outline" data-testid="friend-confirm-no" @click="confirming = null">
                    {{ t('friends.confirm_no') }}
                </button>
                <button
                    type="button"
                    class="btn danger"
                    data-testid="friend-confirm-yes"
                    :disabled="disabled"
                    @click="confirmed"
                >
                    {{ question.kind === 'remove' ? t('friends.remove') : t('friends.block') }}
                </button>
            </div>
        </div>
    </AppDialog>
</template>
