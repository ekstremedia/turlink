<script setup lang="ts">
// Log in with an email address and a password. A wrong email and a wrong password get one answer from the server
// (`account.error.credentials`, on the email field), so the page cannot be used to find out who has an account.
//
// A passkey is the other way in. The email field offers the saved ones in the browser's autofill (a request that
// waits from the moment the page opens), and a button starts the same ceremony for a browser that has no autofill
// for it. A browser without WebAuthn shows no button and the form works as before. One text covers every way a
// passkey login can fail, as on the server.
import '../../../css/login.css';
import { Link, router, useForm, usePage } from '@inertiajs/vue3';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    carryEmail,
    errorText,
    focusFirstInvalid,
    rememberAccount,
    rememberAccountId,
    useLostConnection,
    type AuthProps,
} from '../../account';
import { holdFocus } from '../../focus';
import { PasskeyError, autofillSupported, loginWithPasskey, passkeysSupported } from '../../account/passkeys';
import FieldRow from '../../components/FieldRow.vue';
import QuietShell from '../../components/QuietShell.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import AuthSwitch from '../../components/ui/AuthSwitch.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';

/**
 * `canRegister`: offer signup above the fields when the site accepts new accounts (`features::can_register`).
 * `canReset`: it can send the link for a forgotten password (`reset_by_email_offered`).
 */
defineProps<
    {
        languages: LanguageLink[];
        canRegister: boolean;
        canReset: boolean;
        /** The local site's own labels. Only administrators get the second button. */
        localLogin?: { profile: string; panel: string | null };
    } & AuthProps
>();

const i18n = useI18n();
const { t, path } = i18n;
const form = useForm({ email: '', password: '' });
const page = usePage();
/** The sign-in ended while the person was away, and a page that needs it sent them here (`account::to_login`). */
const ended = computed(() => page.flash?.notice === 'account.login.ended');
// Someone is about to sign in, so whoever the map page remembered is no longer this browser's account (an expired session
// that nothing cleared): the map page asks `/account/me` again before it trusts an id.
rememberAccountId(null);

const { lost, offline } = useLostConnection(form);
const error = (field: keyof typeof form.errors) => errorText(i18n, form.errors[field]);

const passkeys = ref(false);
const passkeyError = ref<string | null>(null);
const asking = ref(false);
/** The autofill request that waits while the page is open; the button cancels it to ask for itself. */
let waiting: AbortController | undefined;
// How many times the page has started to wait. A refused pick starts it again, but a device that keeps offering a
// credential the server no longer knows (a removed passkey) must not make the page ask for ever.
const WAITS = 3;
let waits = 0;

onMounted(async () => {
    passkeys.value = passkeysSupported();
    if (await autofillSupported()) void listen();
});
onBeforeUnmount(() => waiting?.abort());

/** Waits in the email field's autofill for a passkey to be picked. */
function listen() {
    waits++;
    waiting = new AbortController();
    return attempt({ conditional: true, signal: waiting.signal });
}

/** The button: the autofill request makes way, and the browser asks at once. */
async function press() {
    waiting?.abort();
    // The last message goes before the new try, so that the same failure twice is announced twice: a live region
    // reads a change, not a text that was already there.
    passkeyError.value = null;
    asking.value = true;
    await attempt({});
    asking.value = false;
}

/**
 * One try. What the person is told depends on who asked: the button was pressed and wants an answer, but the
 * request that waits in the autofill is the page's own, and nobody asked for it, so only the server's answer to
 * a passkey the person did pick is worth a message: `refused`, or `banned` for a closed account. Its own
 * cancellation (`aborted`), a timeout (`cancelled`), a lost connection (`offline`) and too many tries (`throttled`) are silent. A
 * refusal or a timeout starts the wait again, up to `WAITS` times; a closed account and too many tries do not, because asking
 * again changes nothing or makes it worse.
 */
async function attempt(options: { conditional?: boolean; signal?: AbortSignal }) {
    try {
        const redirect = await loginWithPasskey(path, options);
        rememberAccount(true);
        router.visit(redirect);
    } catch (error) {
        if (!(error instanceof PasskeyError) || error.reason === 'aborted') return;
        const quiet = options.conditional && error.reason !== 'refused' && error.reason !== 'banned';
        if (!quiet) {
            passkeyError.value =
                error.reason === 'throttled'
                    ? t('account.error.throttled')
                    : error.reason === 'banned'
                      ? t('account.error.banned')
                      : error.reason === 'offline'
                        ? t('error.generic')
                        : t('account.error.passkey');
        }
        // An answer that came after the challenge had expired, or a wait that ran out: wait for the next pick.
        const again = error.reason === 'refused' || error.reason === 'cancelled';
        if (options.conditional && again && waits < WAITS) void listen();
    }
}

/** A local press sends no credentials, including anything already filled in by a password manager. */
function enterLocal(panel: boolean) {
    waiting?.abort();
    passkeyError.value = null;
    asking.value = true;
    router.post(
        path(panel ? '/login/local-panel' : '/login/local'),
        {},
        {
            ...offline,
            onFinish: () => void (asking.value = false),
        },
    );
}

function submit() {
    form.post(path('/login'), {
        ...offline,
        // A refused password is typed again, not corrected: the field starts empty.
        onError: () => {
            form.reset('password');
            void focusFirstInvalid();
        },
    });
}
</script>

<template>
    <QuietShell summit class="enter enter-login" :languages="languages">
        <!-- No browser validation: its bubbles speak the browser's language, and the page has its own texts. -->
        <form novalidate @submit.prevent="submit">
            <h1>{{ t('account.login.title') }}</h1>
            <p v-if="ended" class="enter-intro">{{ t('account.login.ended') }}</p>
            <AuthSwitch v-if="canRegister" to="register">{{ t('account.login.no_account') }}</AuthSwitch>
            <div class="field-group">
                <FieldRow
                    v-model="form.email"
                    name="email"
                    type="email"
                    :label="t('account.field.email')"
                    autocomplete="username webauthn"
                    :error="error('email')"
                />
                <FieldRow
                    v-model="form.password"
                    name="password"
                    type="password"
                    :label="t('account.field.password')"
                    autocomplete="current-password"
                    :error="error('password')"
                />
            </div>
            <p v-if="canReset" class="enter-forgot">
                <Link class="quiet-link" :href="path('/glemt-passord')" @click="carryEmail(form.email)">
                    {{ t('account.login.forgot') }}
                </Link>
            </p>
            <button type="submit" class="btn primary big full" :disabled="form.processing">
                {{ t('account.login.submit') }}
            </button>
            <SaidLine :text="lost && t('error.generic')" class="field-error" role="alert" />
            <template v-if="passkeys">
                <button
                    type="button"
                    class="btn plain full quiet-btn"
                    :disabled="asking"
                    @click="holdFocus($event.target, press())"
                >
                    <AppIcon name="key-round" />{{ t('account.login.passkey') }}
                </button>
                <SaidLine :text="passkeyError" class="field-error" role="alert" />
            </template>
            <div v-if="localLogin" class="local-login">
                <button
                    type="button"
                    class="btn outline"
                    :disabled="asking || form.processing"
                    @click="enterLocal(false)"
                >
                    {{ localLogin.profile }}
                </button>
                <button
                    v-if="localLogin.panel"
                    type="button"
                    class="btn outline"
                    :disabled="asking || form.processing"
                    @click="enterLocal(true)"
                >
                    {{ localLogin.panel }}
                </button>
            </div>
        </form>
        <!-- Somebody who cannot get in needs it most: that page says how to report a fault. -->
        <template #foot>
            <nav :aria-label="t('nav.more')">
                <a :href="path('/tilgjengelighet')">{{ t('nav.about_accessibility') }}</a>
            </nav>
        </template>
    </QuietShell>
</template>
