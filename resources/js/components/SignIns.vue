<script setup vapor lang="ts">
// "Signed-in devices" on My profile: the apps and browsers signed in to the account, each with its name, the
// day it signed in (a browser) and when it was last used.
// "Log out" on a row works at once; it only takes access away, and someone who has lost a phone is in a hurry. "Log out
// everywhere else" keeps this device and first says in a dialog how many it ends. Both are form visits, answered with the
// page again and a notice the page shows. On a phone the section folds like the passkeys.
import { router } from '@inertiajs/vue3';
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import type { SignIn } from '../account';
import { useI18n } from '../i18n';
import { foldSection, useLeavingRows } from '../motion-places';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import SaidLine from './ui/SaidLine.vue';

const props = defineProps<{ signIns: SignIn[] }>();

const i18n = useI18n();
const { t, path } = i18n;

/** This device and the four used last (the server's order), until "Show all". */
const FIRST = 5;
const all = ref(false);
/** On a phone the list is folded under its heading. Wider, it is always there, and this says nothing. */
const unfolded = ref(false);
const section = useTemplateRef<HTMLElement>('section');
const fold = () => foldSection(section.value, () => (unfolded.value = !unfolded.value));
const drawn = useLeavingRows(
    () => (all.value ? props.signIns : props.signIns.slice(0, FIRST)),
    (signIn) => signIn.id,
    useTemplateRef<HTMLElement>('list'),
);

const nameOf = (signIn: SignIn) => signIn.name ?? t('account.sign_ins.unnamed');

/** The day a row signed in, with as much of the time as tells it from the `twins` of its name. */
function signedIn(signIn: SignIn, twins: SignIn[]) {
    const at = (row: SignIn, timeStyle?: 'short' | 'medium') =>
        i18n.date(row.created_at, { dateStyle: 'medium', timeStyle });
    const styles = [undefined, 'short', 'medium'] as const;

    return at(
        signIn,
        styles.find((style) => !twins.some((other) => at(other, style) === at(signIn, style))),
    );
}

/**
 * Under the name, and what describes the row's "Log out": whether it is this device, when it signed in and when it was
 * last used. A browser says the day it signed in, as does any row that shares its name; an app of a name of its own says
 * only one of the two dates.
 */
function detail(signIn: SignIn) {
    const day = i18n.date(signIn.created_at);
    const twins = props.signIns.filter((other) => other.id !== signIn.id && nameOf(other) === nameOf(signIn));
    const dated = signIn.kind === 'browser' || twins.length > 0 || !signIn.last_used_at;
    const used = signIn.last_used_at && i18n.date(signIn.last_used_at);
    const parts = signIn.current ? [t('account.sign_ins.this_device')] : [];
    if (dated) parts.push(t('account.sign_ins.signed_in', { date: signedIn(signIn, twins) }));
    // A last use on the day of the sign-in says nothing more.
    if (used && !(dated && used === day)) parts.push(t('account.sign_ins.used', { date: used }));

    return parts.join(' · ');
}

/** How many "Log out everywhere else" ends. */
const others = computed(() => props.signIns.filter((signIn) => !signIn.current).length);
const asking = ref(false);
/** The number the dialog was opened with: it must not count down while the dialog fades. */
const asked = ref(0);

const howMany = computed(() =>
    asked.value === 1
        ? t('account.sign_ins.others_one', { count: asked.value })
        : t('account.sign_ins.others_other', { count: asked.value }),
);

function ask() {
    failed.value = null;
    asked.value = others.value;
    asking.value = true;
}

const sending = ref(false);
const failed = ref<'account.error.throttled' | 'error.generic' | null>(null);

/** Puts the focus where a press leaves the person, once the page is drawn and a closed dialog has handed the focus back. */
async function focusOn(selector: string) {
    await nextTick();
    document.querySelector<HTMLElement>(`.me-devices ${selector}`)?.focus();
}

/** The button goes with what it was for: the focus goes on to the first of the rows it brought. */
function showAll() {
    all.value = true;
    void focusOn(`[data-row="${props.signIns[FIRST]!.id}"] button`);
}

/** Both failures are kept from Inertia, which would put its error page over the list. */
function fail(key: NonNullable<typeof failed.value>) {
    failed.value = key;
    return false;
}

/** `pressed` finds the button: it gets the focus again if the press fails, having lost it while it was disabled. */
function end(page: string, pressed: string) {
    if (sending.value) return;
    sending.value = true;
    failed.value = null;
    // A row that has ended meanwhile (a 404) is no failure: the list is asked for again, once this visit is over.
    let gone = false;
    router.delete(path(page), {
        preserveScroll: true,
        onSuccess: () => {
            asking.value = false;
            // What was pressed goes with its row, so the focus goes to the section's heading.
            void focusOn('h2');
        },
        onHttpException: (response) => {
            if (response.status === 404) {
                gone = true;
                return false;
            }
            return fail(response.status === 429 ? 'account.error.throttled' : 'error.generic');
        },
        onNetworkError: () => fail('error.generic'),
        onFinish: () => {
            sending.value = false;
            if (gone) router.reload({ only: ['signIns'], onFinish: () => void focusOn('h2') });
            else if (failed.value) void focusOn(pressed);
        },
    });
}
</script>

<template>
    <section
        ref="section"
        class="me-section me-folding me-devices"
        :class="{ 'is-shut': !unfolded }"
        aria-labelledby="sign-ins-title"
    >
        <h2 id="sign-ins-title" tabindex="-1">
            <span class="wide-only">{{ t('account.sign_ins.title') }}</span>
            <button
                type="button"
                class="me-row me-fold narrow-only"
                :aria-expanded="unfolded"
                aria-controls="sign-ins-body"
                @click="fold"
            >
                <span>{{ t('account.sign_ins.title') }}</span>
                <span class="me-value">
                    <span>{{ signIns.length }}</span>
                    <AppIcon name="chevron-down" :size="17" />
                </span>
            </button>
        </h2>
        <div id="sign-ins-body" class="me-keys">
            <ul ref="list">
                <li
                    v-for="{ row, leaving } in drawn"
                    :key="row.id"
                    class="me-key comes"
                    :data-row="row.id"
                    :inert="leaving"
                >
                    <div>
                        <span class="key-name">{{ nameOf(row) }}</span>
                        <small :id="`sign-in-${row.id}`">{{ detail(row) }}</small>
                    </div>
                    <!-- This device has its "Log out" at the foot of the page. -->
                    <button
                        v-if="!row.current"
                        type="button"
                        class="me-more"
                        data-action="end"
                        :aria-label="`${t('account.profile.logout')}: ${nameOf(row)}`"
                        :aria-describedby="`sign-in-${row.id}`"
                        :disabled="sending"
                        @click="end(`/profile/sign-ins/${row.id}`, `[data-row='${row.id}'] button`)"
                    >
                        {{ t('account.profile.logout') }}
                    </button>
                </li>
            </ul>
            <div v-if="!drawn.length" class="me-no-keys">
                <p>{{ t('account.sign_ins.none') }}</p>
            </div>
            <div class="me-actions">
                <button
                    v-if="!all && signIns.length > FIRST"
                    type="button"
                    class="me-more"
                    data-action="all"
                    @click="showAll"
                >
                    {{ t('account.sign_ins.show_all', { count: signIns.length }) }}
                </button>
                <button v-if="others" type="button" class="me-more" data-action="end-others" @click="ask">
                    {{ t('account.sign_ins.end_others') }}
                </button>
            </div>
            <SaidLine :text="failed && !asking && t(failed)" class="field-error" role="alert" />
        </div>

        <AppDialog :open="asking" :title="t('account.sign_ins.end_others')" @close="asking = false">
            <p class="case-note">{{ howMany }}</p>
            <p class="case-note">{{ t('account.sign_ins.recording') }}</p>
            <SaidLine :text="failed && asking && t(failed)" class="field-error" role="alert" />
            <div class="row confirm">
                <button type="button" class="btn outline" @click="asking = false">
                    {{ t('account.passkey.cancel') }}
                </button>
                <button
                    type="button"
                    class="btn primary"
                    data-action="confirm"
                    :disabled="sending"
                    @click="end('/profile/sign-ins', '[data-action=confirm]')"
                >
                    {{ t('account.profile.logout') }}
                </button>
            </div>
        </AppDialog>
    </section>
</template>
