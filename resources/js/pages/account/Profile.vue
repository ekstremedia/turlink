<script setup lang="ts">
// My profile, a quiet page: who the account is, the ways on from here, its passkeys, where it is signed in (`SignIns`) and its
// settings, which are changed where they stand (`SharingSettings`), and at the foot logging out and deleting. Deleting asks for
// the password again in a dialog, because an irreversible step on a phone that was left unlocked should not be one tap.
//
// Passkeys: the list comes from the server (`passkeys`); adding one is the browser's ceremony (`account/passkeys.ts`)
// and then a reload of that list. The whole section is for a browser that can do WebAuthn, and the offer right after
// registering (a one-time flash) only for an account that has none. Adding asks for a recent sign-in: without one the
// server says so and `ConfirmSignIn` asks who it is, then adds. Renaming is a plain visit, and so is removing once a dialog
// has asked: a passkey can only be made again on the device it was for.
//
// Logging out and deleting are answered with a full page load of the landing page (`inertia.location`), which reads the
// device's "signed in" hint when it loads. The hint is therefore taken away BEFORE the request leaves, and put back if
// the server refuses, so the landing page never shows "My profile" to someone who has gone.
import '../../../css/profile-frame.css';
import '../../../css/profile.css';
import { Link, router, useForm, usePage } from '@inertiajs/vue3';
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue';
import {
    accountGeneration,
    errorText,
    focusInvalidIn,
    heldVisit,
    rememberAccount,
    useLostConnection,
    type AuthProps,
    type Profile,
    type Settings,
    type SignIn,
} from '../../account';
import { PasskeyError, addPasskey, passkeysSupported, type PasskeySummary } from '../../account/passkeys';
import ConfirmSignIn from '../../components/ConfirmSignIn.vue';
import ForgotPasswordLink from '../../components/ForgotPasswordLink.vue';
import QuietShell from '../../components/QuietShell.vue';
import SharingSettings from '../../components/SharingSettings.vue';
import SignIns from '../../components/SignIns.vue';
import TextField from '../../components/TextField.vue';
import UserAvatar from '../../components/UserAvatar.vue';
import AppDialog from '../../components/ui/AppDialog.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import AppNotice from '../../components/ui/AppNotice.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { BROWSER_MAP } from '../../map-address';
import RequestBadge from '../../components/map/RequestBadge.vue';
import { useLeaving } from '../../motion';
import { loadUpdates } from '../../record/load-updates';
import { foldSection, useLeavingRows } from '../../motion-places';

const props = defineProps<
    {
        languages: LanguageLink[];
        passkeys: PasskeySummary[];
        signIns: SignIn[];
        settings: Settings;
        viewerId: number;
        /** Old history entries may predate the initial count. */
        friendRequests?: number;
        admin?: boolean;
        emailVerified: boolean;
        gravatarOffered: boolean;
        verificationOffered: boolean;
        verificationPending: boolean;
        /** Only an explicit import can supply a public address. Older copies can still be deleted. */
        gravatar?: string | null;
        legacyGravatar?: boolean;
        /** The site can send the link for a forgotten password (`reset_by_email_offered`). */
        canReset: boolean;
    } & AuthProps
>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();

const requests = ref(props.friendRequests ?? 0);
// QuietShell records the sign-in before the subscription captures this browser's generation.
onMounted(() => {
    watch(
        () => props.viewerId,
        (id, _, cleanup) => {
            const generation = accountGeneration();
            requests.value = props.friendRequests ?? 0;
            cleanup(
                loadUpdates(
                    () => props.viewerId === id,
                    () => import('../../account/friend-requests'),
                    (module) => module.watchRequests(id, generation, (count) => (requests.value = count)),
                ),
            );
        },
        { immediate: true },
    );
});

// The router only sends a signed-in visitor here, so `user` is there; the type does not know it.
const user = computed<Profile | null>(() => props.auth.user);
const name = computed(() => user.value?.name ?? '');
/**
 * The first letter of the first and of the last word of the name; a name of one word has one. By character, not by UTF-16 unit.
 */
const initials = computed(() => {
    const words = name.value.trim().split(/\s+/);
    return [words[0], ...words.slice(1).slice(-1)]
        .map((word) => [...word!][0] ?? '')
        .join('')
        .toLocaleUpperCase();
});

// The server flashes the key of a text (`account.notice.saved`); anything else it might flash is not ours to show.
const flashed = computed(() => {
    const key = page.flash?.notice;
    return typeof key === 'string' && i18n.has(key) ? key : null;
});
// A setting saves itself without a visit, so the server's flash stands behind "Saved": that is what the notice says until
// the server flashes something newer. `said` makes the same words said anew.
const saved = ref(false);
const said = ref(0);
function sayAnew(savedSetting: boolean) {
    saved.value = savedSetting;
    said.value++;
}
watch(
    () => page.flash,
    () => flashed.value && sayAnew(false),
);
const notice = computed(() => (saved.value ? t('account.settings.saved') : flashed.value && t(flashed.value)));
// The advice about a lost device's passkey takes longer to read.
const seconds = computed(() => (!saved.value && flashed.value?.endsWith('_passkey') ? 12 : undefined));

const pictureOpen = ref(false);
const canImport = computed(() => props.gravatarOffered && props.emailVerified);
const canVerify = computed(() => props.gravatarOffered && !props.emailVerified && props.verificationOffered);
const codeForm = useTemplateRef<HTMLFormElement>('codeForm');
const verifying = ref(false);
const verificationError = ref('');
const emailCode = ref('');
/** What the server says of a wrong or expired code, on the field. */
const codeError = ref<string>();

/** Only this signed-in browser can return the code. Expiry and the current address are checked on the server. */
function verifyEmail(send: boolean) {
    if (verifying.value) return;
    // The form goes with a code that was right: on to the address it was about.
    const held = heldVisit(['.me-account .me-row']);
    verifying.value = true;
    verificationError.value = '';
    codeError.value = undefined;
    router.post(
        path(send ? '/profile/email-code' : '/profile/email-verification'),
        // A code that was pasted may have brought a space.
        send ? {} : { code: emailCode.value.trim() },
        {
            onStart: held.onStart,
            headers: { 'X-Expected-Account': String(props.viewerId) },
            preserveScroll: true,
            onSuccess: async () => {
                emailCode.value = '';
                if (send) {
                    await nextTick();
                    codeForm.value?.querySelector('input')?.focus();
                }
            },
            onError: (errors: Record<string, string>) => {
                codeError.value = errorText(i18n, errors.code);
                void focusInvalidIn(codeForm.value);
            },
            onHttpException: ({ status }: { status: number }) => {
                if (status === 412) router.get(path('/profil'), {}, { replace: true });
                else verificationError.value = status === 429 ? t('account.error.throttled') : t('error.generic');
                return false;
            },
            onNetworkError: () => {
                verificationError.value = t('error.generic');
                return false;
            },
            onFinish: () => {
                verifying.value = false;
                held.onFinish();
            },
        },
    );
}
/** A code can already be in flight. Take the owner to that field without invalidating their code. */
async function verifyForPicture() {
    pictureOpen.value = false;
    if (!props.verificationPending) return verifyEmail(true);
    await nextTick();
    codeForm.value?.querySelector('input')?.focus();
}
const pictureBusy = ref(false);
const pictureError = ref('');

/** A stale profile must never import or delete another account's public photo. */
function changePicture(method: 'post' | 'delete') {
    if (pictureBusy.value || (method === 'post' && !canImport.value)) return;
    const held = heldVisit();
    pictureBusy.value = true;
    pictureError.value = '';
    const options = {
        onStart: held.onStart,
        headers: { 'X-Expected-Account': String(props.viewerId) },
        preserveScroll: true,
        onSuccess: () => void (pictureOpen.value = false),
        onHttpException: ({ status }: { status: number }) => {
            if (status === 412) router.get(path('/profil'), {}, { replace: true });
            else pictureError.value = status === 429 ? t('account.error.throttled') : t('error.generic');
            return false;
        },
        onNetworkError: () => {
            pictureError.value = t('error.generic');
            return false;
        },
        onFinish: () => {
            pictureBusy.value = false;
            held.onFinish();
        },
    };
    const url = path('/profile/gravatar');
    if (method === 'post') router.post(url, {}, options);
    else router.delete(url, options);
}

const supported = ref(false);
onMounted(() => (supported.value = passkeysSupported()));

const passkeyError = ref<string | null>(null);
const adding = ref(false);
// The offer right after registering: once (the server flashes it), and not for an account that has a passkey already.
const offered = ref(true);
const offer = computed(
    () => supported.value && offered.value && page.flash?.passkey_offer === true && !props.passkeys.length,
);
const offerPart = ref<HTMLElement | null>(null);
const { shown: offerShown, leaving: offerLeaving } = useLeaving(
    () => offer.value,
    offerPart,
    // On to what comes after the offer.
    () => document.querySelector<HTMLElement>('.me-shortcuts a'),
);
/** A passkey that is removed eases out of the list, and the others close up after it. */
const keys = useLeavingRows(
    () => props.passkeys,
    (passkey) => passkey.id,
    useTemplateRef<HTMLElement>('keyList'),
);
/** On a phone the list of passkeys is folded under its heading. Wider, it is always there, and this says nothing. */
const unfolded = ref(false);
const passkeysPart = ref<HTMLElement | null>(null);
const fold = () => foldSection(passkeysPart.value, () => (unfolded.value = !unfolded.value));

/** The server wants to hear who this is before it adds a passkey: the dialog is open. */
const confirming = ref(false);
/** Which of the two buttons that add was pressed: the focus goes back to it. */
let pressed: 'offer' | 'section' = 'section';

/**
 * Puts the focus back where adding was asked from, once the page is drawn and a closed dialog has handed it back: the
 * button was disabled meanwhile, or is gone with the offer, and the focus would fall to the top of the page. On a
 * phone the list and its button may be folded away, and then it is the heading that folds them out.
 */
async function focusAdd() {
    await nextTick();
    const offer =
        pressed === 'offer' ? document.querySelector<HTMLElement>('.passkey-offer:not([inert]) .primary') : null;
    const button = offer ?? document.querySelector<HTMLElement>('.passkeys [data-action="add"]');
    button?.focus();
    if (document.activeElement !== button) document.querySelector<HTMLElement>('.passkeys .me-fold')?.focus();
}

async function add(from: typeof pressed) {
    if (adding.value) return;
    pressed = from;
    adding.value = true;
    passkeyError.value = null;
    try {
        await addPasskey(path);
        // The list is the server's: ask again for it (and for nothing else). The answer carries the notice
        // the server flashed when it kept the passkey.
        router.reload({ only: ['passkeys'], onFinish: () => void focusAdd() });
    } catch (error) {
        const reason = error instanceof PasskeyError ? error.reason : null;
        // Not a failure: the dialog asks, and adds once it has been told.
        if (reason === 'unconfirmed') {
            confirming.value = true;
            return;
        }
        // Cancelling is an answer too, and gets the one message every failure gets.
        passkeyError.value =
            reason === 'throttled'
                ? t('account.error.throttled')
                : reason === 'offline'
                  ? t('error.generic')
                  : reason === 'registered'
                    ? t('account.error.passkey_exists')
                    : t('account.error.passkey');
        // Without the offer it is said in the list, which a phone may have folded away: "Forgot your password?"
        // in the dialog flashes something else, and the offer goes with its flash.
        if (!offer.value) unfolded.value = true;
        // Drawn after the button is enabled again (`finally`): `focusAdd` waits for the page.
        void focusAdd();
    } finally {
        adding.value = false;
    }
}

function cancelConfirming() {
    confirming.value = false;
    void focusAdd();
}

/** The dialog has been told: it closes and the passkey is made. */
function confirmedAdd() {
    confirming.value = false;
    void add(pressed);
}

/** When a passkey was last used, or, until it has been, when it was added. */
const keyDates = (passkey: PasskeySummary) =>
    passkey.last_used_at
        ? t('account.passkey.used', { date: i18n.date(passkey.last_used_at) })
        : `${t('account.passkey.added', { date: i18n.date(passkey.created_at) })} · ${t('account.passkey.never_used')}`;

/** The passkey being renamed, if any. */
const renaming = ref<number | null>(null);
const rename = useForm({ name: '' });

/**
 * Puts the focus on a control of the passkeys section once the page has drawn it: what was pressed is gone with
 * the row's text or the row itself, and the focus would fall to the top of the page.
 */
async function focusPasskey(selector: string) {
    await nextTick();
    document.querySelector<HTMLElement>(`.passkeys ${selector}`)?.focus();
}

const renameButton = (passkey: PasskeySummary) => `[data-passkey="${passkey.id}"] [data-action="rename"]`;

async function startRename(passkey: PasskeySummary) {
    rename.reset();
    rename.clearErrors();
    rename.name = passkey.name;
    renaming.value = passkey.id;
    // The field takes the place of the text: the focus goes there.
    await focusPasskey('input[name="name"]');
}

function cancelRename(passkey: PasskeySummary) {
    renaming.value = null;
    void focusPasskey(renameButton(passkey));
}

/** A change of the list that got no answer is said where adding one is, or in the question that is open. */
const held = heldVisit();
const unanswered = {
    onStart: () => {
        passkeyError.value = null;
        held.onStart();
    },
    onFinish: held.onFinish,
    onNetworkError: () => {
        passkeyError.value = t('error.generic');
        return false;
    },
};

function saveRename(passkey: PasskeySummary, event: Event) {
    rename.put(path(`/profile/passkeys/${passkey.id}`), {
        ...unanswered,
        preserveScroll: true,
        onStart: () => {
            // The same refusal twice is said twice.
            rename.clearErrors();
            unanswered.onStart();
        },
        onSuccess: () => {
            renaming.value = null;
            void focusPasskey(renameButton(passkey));
        },
        onError: () => focusInvalidIn(event.target as HTMLFormElement),
    });
}

/** The passkey the dialog asks about, and the same as it is drawn: kept until the dialog has faded. */
const removing = ref<PasskeySummary | null>(null);
const { shown: asked } = useLeaving(() => removing.value, useTemplateRef<HTMLElement>('removePart'));
/** The answer was yes, and the request is out. */
const removal = ref(false);

function askRemove(passkey: PasskeySummary | null) {
    passkeyError.value = null;
    removing.value = passkey;
}

function removePasskey() {
    if (!removing.value || removal.value) return;
    removal.value = true;
    router.delete(path(`/profile/passkeys/${removing.value.id}`), {
        ...unanswered,
        preserveScroll: true,
        onSuccess: () => {
            removing.value = null;
            // The row is gone, and its neighbours may be too: the one control that is always there is "Add a passkey".
            void focusPasskey('[data-action="add"]');
        },
        onFinish: () => {
            removal.value = false;
            held.onFinish();
        },
    });
}

// A visit that fails (the server refuses, no answer comes, it is cancelled) leaves the account where it was, and the
// hint taken away for it must come back. A success is a full page load, which ends this page: nothing to undo.
const FAILED = ['onError', 'onNetworkError', 'onHttpException', 'onCancel'] as const;
const deleting = ref(false);
const form = useForm({ password: '', remove_routes: false });
// No answer came to one of these: the page says so by the buttons, or in the dialog.
const { lost, offline } = useLostConnection(form);
const onFailure = (undo: () => void) => ({
    ...Object.fromEntries(FAILED.map((name) => [name, undo])),
    ...offline,
    onNetworkError: () => {
        undo();
        return offline.onNetworkError();
    },
});

const leaving = ref(false);
function logout() {
    if (leaving.value) return;
    leaving.value = true;
    rememberAccount(false);
    router.post(
        path('/logout'),
        {},
        onFailure(() => {
            leaving.value = false;
            rememberAccount(true);
        }),
    );
}

function openDialog() {
    form.reset();
    form.clearErrors();
    lost.value = false;
    deleting.value = true;
}

function destroy(event: Event) {
    rememberAccount(false);
    form.delete(path('/profile'), {
        // Whatever went wrong, the account is still there: the hint was true after all.
        ...onFailure(() => rememberAccount(true)),
        onError: () => {
            rememberAccount(true);
            form.reset('password');
            void focusInvalidIn(event.target as HTMLFormElement);
        },
    });
}
</script>

<template>
    <QuietShell summit class="profile me" :languages="languages">
        <template #link>
            <a class="quiet-link" :href="path(BROWSER_MAP)">{{ t('nav.to_map') }}</a>
        </template>

        <div class="me-who">
            <div class="me-picture">
                <UserAvatar class="me-avatar" :photo="gravatar" :initials="initials" />
                <button
                    type="button"
                    data-testid="profile-gravatar"
                    :aria-label="t('account.gravatar.title')"
                    :title="t('account.gravatar.title')"
                    aria-haspopup="dialog"
                    @click="
                        pictureError = '';
                        pictureOpen = true;
                    "
                >
                    <AppIcon name="pencil" :size="14" />
                </button>
            </div>
            <div class="me-name">
                <h1 :class="{ 'is-long': name.length > 24 }">{{ name }}</h1>
                <p>
                    <span data-detail="username">@{{ user?.username }}</span>
                    <span class="me-private"
                        ><AppIcon name="lock-keyhole" :size="15" />{{ t('account.profile.private') }}</span
                    >
                </p>
            </div>
            <Link :href="path('/profil/rediger')" class="me-edit" :aria-label="t('account.profile.edit')">
                <AppIcon name="pencil" :size="20" />
                <span class="label">{{ t('account.profile.edit_short') }}</span>
            </Link>
        </div>

        <aside
            v-if="offerShown"
            ref="offerPart"
            class="passkey-offer comes from-above"
            aria-labelledby="passkey-offer-title"
            :inert="offerLeaving"
        >
            <h2 id="passkey-offer-title">
                <AppIcon name="key-round" :size="20" />{{ t('account.passkey.offer_title') }}
            </h2>
            <p class="case-note">{{ t('account.passkey.offer_text') }}</p>
            <div class="row confirm">
                <button type="button" class="btn outline" @click="offered = false">
                    {{ t('account.passkey.offer_later') }}
                </button>
                <button type="button" class="btn primary" :disabled="adding" @click="add('offer')">
                    {{ t('account.passkey.add') }}
                </button>
            </div>
            <SaidLine :text="passkeyError" class="field-error" role="alert" />
        </aside>

        <!-- A fresh document keeps the private lists current when returning through browser history. -->
        <nav class="me-shortcuts" :aria-label="t('nav.profile')">
            <a :href="path('/venner')" data-testid="profile-friends">
                <span class="me-request-icon">
                    <AppIcon name="user-round" :size="22" />
                    <RequestBadge :key="viewerId" :count="requests" data-testid="profile-friends-badge" />
                </span>
                <span
                    >{{ t('account.profile.friends')
                    }}<span class="sr-only" aria-live="polite">
                        {{ requests ? t('account.profile.requests', { count: i18n.number(requests) }) : '' }}
                    </span></span
                >
            </a>
            <a :href="path('/statistikk')" data-testid="profile-stats">
                <AppIcon name="chart-spline" :size="22" />
                <span>{{ t('nav.stats') }}</span>
            </a>
            <a :href="path('/rediger-kart') + '#library'" data-testid="profile-plans">
                <AppIcon name="route" :size="22" />
                <span>{{ t('account.profile.plans') }}</span>
            </a>
        </nav>

        <div class="me-grid">
            <section class="me-section me-account" aria-labelledby="account-title">
                <div class="me-section-head">
                    <h2 id="account-title">{{ t('account.profile.account') }}</h2>
                </div>
                <ul class="me-rows">
                    <li>
                        <Link :href="path('/profil/rediger')" class="me-row">
                            <span>{{ t('account.field.email') }}</span>
                            <span class="me-value">
                                <span data-detail="email">{{ user?.email }}</span>
                                <AppIcon name="chevron-right" :size="17" />
                            </span>
                        </Link>
                    </li>
                    <li v-if="verificationOffered && !emailVerified">
                        <form
                            v-if="verificationPending"
                            ref="codeForm"
                            class="me-key comes from-above"
                            data-testid="verify-email"
                            @submit.prevent="verifyEmail(false)"
                        >
                            <div>
                                <TextField
                                    v-model="emailCode"
                                    name="code"
                                    :label="t('account.verify.label')"
                                    icon="key-round"
                                    autocomplete="one-time-code"
                                    :error="codeError"
                                />
                                <p class="case-note">{{ t('account.verify.hint') }}</p>
                                <div class="row confirm">
                                    <button
                                        type="button"
                                        class="btn outline"
                                        :disabled="verifying"
                                        @click="verifyEmail(true)"
                                    >
                                        {{ t('account.verify.resend') }}
                                    </button>
                                    <button
                                        type="submit"
                                        class="btn primary"
                                        :disabled="verifying || !emailCode.trim()"
                                    >
                                        {{ t('account.verify.submit') }}
                                    </button>
                                </div>
                            </div>
                        </form>
                        <button v-else type="button" class="me-row" :disabled="verifying" @click="verifyEmail(true)">
                            {{ t('account.verify.send') }}
                        </button>
                        <SaidLine :text="verificationError" role="alert" class="field-error" />
                    </li>
                    <li v-if="admin">
                        <Link :href="path('/admin')" class="me-row" data-testid="profile-admin">
                            <span>{{ t('account.profile.admin') }}</span>
                            <span class="me-value"><AppIcon name="chevron-right" :size="17" /></span>
                        </Link>
                    </li>
                </ul>
            </section>

            <!-- `passkeys`: what `focusPasskey` looks in. -->
            <section
                v-if="supported"
                ref="passkeysPart"
                class="me-section me-folding me-passkeys passkeys"
                :class="{ 'is-shut': !unfolded }"
                aria-labelledby="passkeys-title"
            >
                <h2 id="passkeys-title">
                    <span class="wide-only">{{ t('account.passkey.title') }}</span>
                    <button
                        type="button"
                        class="me-row me-fold narrow-only"
                        :aria-expanded="unfolded"
                        aria-controls="passkeys-body"
                        @click="fold"
                    >
                        <span>{{ t('account.passkey.title') }}</span>
                        <span class="me-value">
                            <span>{{ passkeys.length }}</span>
                            <AppIcon name="chevron-down" :size="17" />
                        </span>
                    </button>
                </h2>
                <div id="passkeys-body" class="me-keys">
                    <ul v-if="keys.length" ref="keyList">
                        <li
                            v-for="{ row: passkey, leaving: leaves } in keys"
                            :key="passkey.id"
                            class="me-key comes"
                            :inert="leaves"
                            :data-row="passkey.id"
                            :data-passkey="passkey.id"
                        >
                            <form
                                v-if="renaming === passkey.id"
                                class="comes from-above"
                                novalidate
                                @submit.prevent="saveRename(passkey, $event)"
                            >
                                <TextField
                                    v-model="rename.name"
                                    name="name"
                                    :label="t('account.passkey.rename_label')"
                                    icon="key-round"
                                    :maxlength="60"
                                    :error="errorText(i18n, rename.errors.name)"
                                />
                                <div class="row confirm">
                                    <button type="button" class="btn outline" @click="cancelRename(passkey)">
                                        {{ t('account.passkey.cancel') }}
                                    </button>
                                    <button type="submit" class="btn primary" :disabled="rename.processing">
                                        {{ t('account.passkey.save') }}
                                    </button>
                                </div>
                            </form>
                            <template v-else>
                                <div>
                                    <span class="key-name">{{ passkey.name }}</span>
                                    <small>{{ keyDates(passkey) }}</small>
                                </div>
                                <button
                                    type="button"
                                    class="square"
                                    data-action="rename"
                                    :aria-label="`${t('account.passkey.rename')}: ${passkey.name}`"
                                    @click="startRename(passkey)"
                                >
                                    <AppIcon name="pencil" :size="19" />
                                </button>
                                <button
                                    type="button"
                                    class="square"
                                    :aria-label="`${t('account.passkey.remove')}: ${passkey.name}`"
                                    aria-haspopup="dialog"
                                    @click="askRemove(passkey)"
                                >
                                    <AppIcon name="trash-2" :size="19" />
                                </button>
                            </template>
                        </li>
                    </ul>
                    <div v-else class="me-no-keys">
                        <p>{{ t('account.passkey.none') }}</p>
                        <p class="case-note">{{ t('account.passkey.intro') }}</p>
                    </div>
                    <button
                        type="button"
                        class="me-add"
                        data-action="add"
                        :aria-label="t('account.passkey.add')"
                        :disabled="adding"
                        @click="add('section')"
                    >
                        <span class="wide-only">{{ t('account.passkey.add_short') }}</span>
                        <span class="narrow-only">{{ t('account.passkey.add') }}</span>
                    </button>
                    <SaidLine :text="!offer && !removing && passkeyError" class="field-error" role="alert" />
                </div>
            </section>

            <SignIns :sign-ins="signIns" />

            <SharingSettings :settings="settings" :viewer-id="viewerId" @saved="sayAnew(true)" />
        </div>

        <AppDialog :open="deleting" :title="t('account.delete.title')" @close="deleting = false">
            <form novalidate @submit.prevent="destroy">
                <p class="case-note">{{ t('account.delete.text') }}</p>
                <label class="case-note flex min-h-11 items-center gap-2">
                    <input v-model="form.remove_routes" type="checkbox" />
                    {{ t('account.delete.routes') }}
                </label>
                <p class="case-note">{{ t('account.delete.confirm_password') }}</p>
                <TextField
                    v-model="form.password"
                    name="password"
                    type="password"
                    :label="t('account.field.password')"
                    icon="lock-keyhole"
                    :placeholder="t('account.placeholder.password')"
                    autocomplete="current-password"
                    by-hand
                    :error="errorText(i18n, form.errors.password)"
                />
                <ForgotPasswordLink v-if="canReset" />
                <SaidLine :text="lost && t('error.generic')" class="field-error" role="alert" />
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="deleting = false">
                        {{ t('account.delete.cancel') }}
                    </button>
                    <button type="submit" class="btn danger" :disabled="form.processing">
                        {{ t('account.profile.delete') }}
                    </button>
                </div>
            </form>
        </AppDialog>
        <ConfirmSignIn
            :open="confirming"
            :passkey="passkeys.length > 0"
            :can-reset="canReset"
            @close="cancelConfirming"
            @add="confirmedAdd"
        />
        <AppDialog
            :open="removing !== null"
            :title="asked ? t('account.passkey.remove_title', { name: asked.name }) : ''"
            @close="askRemove(null)"
        >
            <div v-if="asked" ref="removePart">
                <p class="case-note">{{ t('account.passkey.remove_text') }}</p>
                <SaidLine :text="removing && passkeyError" class="field-error" role="alert" />
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="askRemove(null)">
                        {{ t('account.passkey.cancel') }}
                    </button>
                    <button type="button" class="btn danger" :disabled="removal" @click="removePasskey">
                        {{ t('account.passkey.remove') }}
                    </button>
                </div>
            </div>
        </AppDialog>
        <AppDialog :open="pictureOpen" :title="t('account.gravatar.title')" @close="pictureOpen = false">
            <p v-if="!gravatarOffered" class="case-note">{{ t('account.gravatar.disabled') }}</p>
            <p v-else-if="canVerify" class="case-note">{{ t('account.gravatar.verify') }}</p>
            <p v-else-if="!emailVerified" class="case-note">{{ t('account.gravatar.no_verification') }}</p>
            <p v-else class="case-note">{{ t('account.gravatar.info') }}</p>
            <p v-if="legacyGravatar" class="case-note">{{ t('account.gravatar.legacy') }}</p>
            <SaidLine :text="pictureError" class="field-error" role="alert" />
            <div v-if="gravatar || legacyGravatar || canVerify || canImport" class="row confirm">
                <button
                    v-if="gravatar || legacyGravatar"
                    type="button"
                    class="btn outline"
                    :disabled="pictureBusy"
                    @click="changePicture('delete')"
                >
                    {{ legacyGravatar ? t('account.gravatar.discard') : t('account.gravatar.remove') }}
                </button>
                <button
                    v-if="canVerify"
                    type="button"
                    class="btn primary"
                    :disabled="verifying"
                    @click="verifyForPicture"
                >
                    {{ verificationPending ? t('account.gravatar.enter_code') : t('account.gravatar.send_code') }}
                </button>
                <button
                    v-else-if="canImport"
                    type="button"
                    class="btn primary"
                    :disabled="pictureBusy"
                    @click="changePicture('post')"
                >
                    {{ gravatar ? t('account.gravatar.refresh') : t('account.gravatar.use') }}
                </button>
            </div>
        </AppDialog>
        <AppNotice :text="notice" :occasion="said" :seconds="seconds" />

        <template #foot>
            <SaidLine :text="lost && !deleting && t('error.generic')" class="field-error" role="alert" />
            <nav :aria-label="t('nav.more')">
                <a :href="path('/personvern')">{{ t('nav.about_privacy') }}</a>
                <a :href="path('/vilkar')">{{ t('nav.about_terms') }}</a>
                <a :href="path('/tilgjengelighet')">{{ t('nav.about_accessibility') }}</a>
            </nav>
            <div class="me-outs">
                <button type="button" class="me-out" :disabled="leaving" @click="logout">
                    {{ t('account.profile.logout') }}
                </button>
                <button type="button" class="me-out remove" @click="openDialog">
                    {{ t('account.profile.delete') }}
                </button>
            </div>
        </template>
    </QuietShell>
</template>
