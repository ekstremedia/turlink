<script setup lang="ts">
// Simulated Mark's page in `/admin`, which only a developer's own site has: who moves him, how far he has come and who
// sees it, the buttons that start, pause, resume and end his walk, his friends, and a browser signed in as him. His
// tools do the work on the server; this page asks for `mark` again every few seconds, so a walk can be followed, and
// left.
import { router, useForm, usePage } from '@inertiajs/vue3';
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { errorText, focusFirstInvalid, heldVisit, type AuthProps } from '../../account';
import { behindTheDoor, openTheDoor, requestOnce, type Closed } from '../../admin-requests';
import AdminShell from '../../components/admin/AdminShell.vue';
import MarkFriends from '../../components/admin/MarkFriends.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { BROWSER_MAP } from '../../map-address';
import SaidLine from '../../components/ui/SaidLine.vue';

/** Why one of Mark's tools did nothing. `detail` and `next` are its own English sentences. */
interface Failure {
    reason: 'refused' | 'timed_out' | 'crashed' | 'bad_output' | 'unavailable';
    detail: string | null;
    next?: string;
}

interface Mark {
    setup: boolean;
    mover: 'panel' | 'terminal' | 'nobody';
    walk: {
        status: 'idle' | 'walking' | 'paused' | 'finishing' | 'finished' | 'conflict';
        route: string | null;
        progress_percent: number | null;
        trip_id: string | null;
    } | null;
    stored: { fixes: number; distance_m: number } | null;
    audience: { username: string; now: boolean }[];
    routes: string[];
    lock: 'stale' | 'unproven' | null;
    failure: Failure | null;
    friends: { id: number; username: string; state: 'incoming' | 'outgoing' | 'accepted' }[];
    browser: boolean;
}

const props = defineProps<{ languages: LanguageLink[]; mark: Mark } & AuthProps>();

const i18n = useI18n();
const { t, path, number } = i18n;

const state = computed(() => props.mark.walk?.status ?? 'idle');
/** A walk that is begun and not finished. */
const unfinished = computed(() => ['walking', 'paused', 'finishing'].includes(state.value));
const idle = computed(() => props.mark.mover === 'nobody');
/** A driver would give up on a lock an interrupted run left, so none is offered until it is cleared. */
const movable = computed(() => idle.value && props.mark.lock !== 'stale');

const details = computed(() => {
    const { setup, mover, walk, stored, audience, browser } = props.mark;
    const rows: [string, string, string[]][] = [
        ['prepared', t('admin.mark.prepared'), [setup ? t('admin.mark.yes') : t('admin.mark.no')]],
        ['mover', t('admin.mark.mover_label'), [t(`admin.mark.mover.${mover}`)]],
        ['walk', t('admin.mark.walk'), [t(`admin.mark.state.${state.value}`)]],
    ];
    if (setup) {
        rows.push(['browser', t('admin.mark.browser'), [browser ? t('admin.mark.signed_in') : t('admin.mark.no')]]);
    }
    if (walk?.route) rows.push(['route', t('admin.mark.route'), [walk.route]]);
    if (walk && walk.progress_percent !== null) {
        const percent = number(walk.progress_percent, { maximumFractionDigits: 1 });
        rows.push(['progress', t('admin.mark.progress'), [t('admin.mark.percent', { percent })]]);
    }
    if (stored) {
        const km = number(stored.distance_m / 1000, { maximumFractionDigits: 1 });
        rows.push(['fixes', t('admin.mark.fixes'), [number(stored.fixes)]]);
        rows.push(['distance', t('admin.mark.distance'), [t('admin.mark.km', { km })]]);
        const offers = audience.map(({ username, now }) =>
            now ? t('admin.mark.sharing_now', { username }) : t('admin.mark.sharing_hidden', { username }),
        );
        rows.push(['sharing', t('admin.mark.sharing'), offers.length ? offers : [t('admin.mark.sharing_none')]]);
    }
    return rows;
});

const page = usePage();
// Kept here: the next poll's answer carries no flash, and the reason must stay until the next press.
const refused = ref<Failure | null>(null);
watch(
    () => page.flash,
    (flash) => {
        const failure = flash?.mark_failure as Failure | undefined;
        if (failure) refused.value = failure;
    },
    { immediate: true },
);
const failure = computed(() => refused.value ?? props.mark.failure);

/** A press is being answered. Every button rests meanwhile, and keeps the focus: one that goes with its work hands it on. */
const sending = ref(false);
const ACTIONS = ['.admin-actions .btn', 'main h1'];
// Not Inertia's `usePoll`: nothing else uses it, so it would be added to the JavaScript every page loads.
// A reload takes the notice of the last answer with it, so there is none while a press is being answered or just after.
// There is none behind a hidden tab either.
const pollMs = 5000;
let answeredAt = -Infinity;
let timer: ReturnType<typeof setInterval>;
/** Under way while the page looks how Mark is doing. */
let looking: Promise<void> | null = null;
onMounted(() => {
    timer = setInterval(() => {
        const noticeSeen = Date.now() - answeredAt >= pollMs;
        if (!noticeSeen || sending.value || document.hidden) return;
        const held = heldVisit(ACTIONS);
        looking ??= new Promise((done) => {
            router.reload({
                only: ['mark'],
                ...behindTheDoor(),
                onStart: held.onStart,
                onFinish: () => {
                    held.onFinish();
                    looking = null;
                    done();
                },
            });
        });
    }, pollMs);
});
onBeforeUnmount(() => clearInterval(timer));

/** Why a browser did not open as Mark. */
const unopened = ref<string | null>(null);

function begin() {
    sending.value = true;
    refused.value = null;
    unopened.value = null;
}

function done() {
    answeredAt = Date.now();
    sending.value = false;
}

async function press(method: 'post' | 'put' | 'delete', url: string, data: Record<string, any> = {}) {
    if (sending.value) return;
    begin();
    // A look that ends after the press would save the session as it was before it, without the notice of what was done.
    if (looking) await looking;
    const held = heldVisit(url.startsWith('/admin/mark/friends') ? ['[data-part="friends"]'] : ACTIONS);
    const options = {
        preserveScroll: true,
        ...behindTheDoor(() => press(method, url, data)),
        onStart: held.onStart,
        onFinish: () => {
            done();
            held.onFinish();
        },
    };
    if (method === 'delete') router.delete(path(url), options);
    else router[method](path(url), data, options);
}

const post = (url: string) => press('post', url);
const remove = (url: string) => press('delete', url);

/** As long as the server gives a press (`PRESS_LIMIT` in `src/routes/admin.rs`): Mark's tools take their time, one after another. */
const PRESS_LIMIT_MS = 600_000;

async function openAsMark() {
    if (sending.value) return;
    begin();
    // Opened at the press: a tab asked for once the server has answered would be stopped as a pop-up.
    const tab = window.open('', '_blank');
    if (!tab) {
        unopened.value = t('admin.mark.popup_blocked');
        done();
        return;
    }
    const { status, data } = await requestOnce('POST', path('/admin/mark/browser'), {}, PRESS_LIMIT_MS);
    done();
    if (status === 200) {
        enter(tab, data.url, data.token);
        return;
    }
    tab.close();
    // The empty tab was in front of the page that asks.
    if (status === 423) {
        if (await openTheDoor(data as Closed)) void openAsMark();
        return;
    }
    if (data.failure) refused.value = data.failure;
    else if (String(data.message).startsWith('admin.mark.')) unopened.value = t(data.message);
    else unopened.value = t('admin.mark.browser_failed');
}

/** Posts the link's secret from the new tab, so that it is in no address: not in its history, not in a log. */
function enter(tab: Window, url: string, token: string) {
    tab.opener = null;
    const form = tab.document.createElement('form');
    form.method = 'post';
    form.action = url;
    const field = tab.document.createElement('input');
    field.type = 'hidden';
    field.name = 'token';
    field.value = token;
    form.append(field);
    tab.document.body.append(form);
    form.submit();
}

const start = useForm({ route: '', at_percent: null as number | null, minutes: null as number | null });
const route = ref<string | null>(null);
const chosen = computed(() => route.value ?? props.mark.routes[0] ?? '');
const by = ref<'percent' | 'minutes'>('percent');
const amount = ref('0');
const routeId = useId();
const byId = useId();
const amountId = useId();
const routeError = computed(() => errorText(i18n, start.errors.route));
const amountError = computed(() => errorText(i18n, start.errors.at_percent ?? start.errors.minutes));

async function startWalk() {
    if (sending.value) return;
    const value = amount.value.trim() === '' ? null : Number(amount.value);
    start.route = chosen.value;
    start.at_percent = by.value === 'percent' ? value : null;
    start.minutes = by.value === 'minutes' ? value : null;
    begin();
    if (looking) await looking;
    const held = heldVisit(ACTIONS);
    start.post(path('/admin/mark/driver'), {
        preserveScroll: true,
        ...behindTheDoor(startWalk),
        onStart: () => {
            // The same refusal twice is said twice.
            start.clearErrors();
            held.onStart();
        },
        onError: focusFirstInvalid,
        onFinish: () => {
            done();
            held.onFinish();
        },
    });
}
</script>

<template>
    <AdminShell :languages="languages">
        <h1>{{ t('admin.mark.title') }}</h1>
        <p class="case-note">{{ t('admin.mark.intro') }}</p>
        <p v-if="failure" class="field-error comes from-above" role="alert">
            {{ t(`admin.mark.failure.${failure.reason}`) }}
            <span v-if="failure.detail" lang="en">{{ failure.detail }}</span>
        </p>
        <p v-if="failure?.next" class="case-note">
            {{ t('admin.mark.failure.next') }} <span lang="en">{{ failure.next }}</span>
        </p>
        <SaidLine :text="unopened" class="field-error" role="alert" />
        <dl class="admin-details">
            <div v-for="[key, label, values] in details" :key="key" :data-detail="key">
                <dt>{{ label }}</dt>
                <dd v-for="value in values" :key="value">{{ value }}</dd>
            </div>
        </dl>
        <p v-if="mark.mover === 'terminal'" class="case-note">{{ t('admin.mark.terminal_note') }}</p>
        <p v-if="state === 'conflict'" class="case-note">{{ t('admin.mark.conflict_note') }}</p>
        <p v-if="mark.lock" class="case-note">{{ t(`admin.mark.lock.${mark.lock}`) }}</p>

        <div class="admin-actions">
            <button
                v-if="idle"
                type="button"
                class="btn outline"
                data-action="setup"
                :aria-disabled="sending"
                @click="post('/admin/mark/setup')"
            >
                {{ t('admin.mark.prepare') }}
            </button>
            <button
                v-if="mark.mover === 'panel'"
                type="button"
                class="btn primary"
                data-action="pause"
                :aria-disabled="sending"
                @click="remove('/admin/mark/driver')"
            >
                {{ t('admin.mark.pause') }}
            </button>
            <button
                v-if="movable && unfinished"
                type="button"
                class="btn primary"
                data-action="resume"
                :aria-disabled="sending"
                @click="post('/admin/mark/driver')"
            >
                {{ t('admin.mark.resume') }}
            </button>
            <button
                v-if="mark.mover !== 'terminal' && unfinished"
                type="button"
                class="btn outline"
                data-action="end"
                :aria-disabled="sending"
                @click="remove('/admin/mark/walk')"
            >
                {{ t('admin.mark.end') }}
            </button>
            <button
                v-if="unfinished"
                type="button"
                class="btn outline"
                data-action="stop-sharing"
                :aria-disabled="sending"
                @click="remove('/admin/mark/sharing')"
            >
                {{ t('admin.mark.stop_sharing') }}
            </button>
            <button
                v-if="mark.lock === 'stale'"
                type="button"
                class="btn outline"
                data-action="unlock"
                :aria-disabled="sending"
                @click="remove('/admin/mark/locks')"
            >
                {{ t('admin.mark.clear_lock') }}
            </button>
            <button
                v-if="mark.setup"
                type="button"
                class="btn outline"
                data-action="open-as"
                :aria-disabled="sending"
                @click="openAsMark"
            >
                {{ t('admin.mark.open_as') }}
            </button>
            <button
                v-if="mark.browser"
                type="button"
                class="btn outline"
                data-action="sign-out"
                :aria-disabled="sending"
                @click="remove('/admin/mark/browser')"
            >
                {{ t('admin.mark.sign_out') }}
            </button>
            <a class="admin-link" :href="path(BROWSER_MAP)">{{ t('admin.mark.open_map') }}</a>
        </div>

        <template v-if="movable && mark.setup && !unfinished && state !== 'conflict' && mark.routes.length">
            <h2>{{ t('admin.mark.new_walk') }}</h2>
            <!-- Bound by hand: `v-model` here would add Vue's directives to the runtime every page loads. -->
            <form class="admin-form" novalidate @submit.prevent="startWalk">
                <div class="field" :class="{ invalid: routeError }">
                    <label :for="routeId">{{ t('admin.mark.route') }}</label>
                    <span class="control">
                        <select
                            :id="routeId"
                            name="route"
                            :aria-invalid="routeError ? 'true' : undefined"
                            :aria-describedby="routeError ? `${routeId}-error` : undefined"
                            @change="route = ($event.target as HTMLSelectElement).value"
                        >
                            <option v-for="key in mark.routes" :key="key" :value="key" :selected="key === chosen">
                                {{ key }}
                            </option>
                        </select>
                    </span>
                    <span v-if="routeError" :id="`${routeId}-error`" class="field-error comes from-above">{{
                        routeError
                    }}</span>
                </div>
                <div class="field">
                    <label :for="byId">{{ t('admin.mark.start_by') }}</label>
                    <span class="control">
                        <select
                            :id="byId"
                            name="by"
                            @change="by = ($event.target as HTMLSelectElement).value as 'percent' | 'minutes'"
                        >
                            <option value="percent" :selected="by === 'percent'">
                                {{ t('admin.mark.by_percent') }}
                            </option>
                            <option value="minutes" :selected="by === 'minutes'">
                                {{ t('admin.mark.by_minutes') }}
                            </option>
                        </select>
                    </span>
                </div>
                <div class="field" :class="{ invalid: amountError }">
                    <label :for="amountId">
                        {{ t(by === 'percent' ? 'admin.mark.by_percent' : 'admin.mark.by_minutes') }}
                    </label>
                    <span class="control">
                        <input
                            :id="amountId"
                            :value="amount"
                            name="amount"
                            type="number"
                            inputmode="decimal"
                            min="0"
                            :max="by === 'percent' ? 99 : 600"
                            step="any"
                            :aria-invalid="amountError ? 'true' : undefined"
                            :aria-describedby="amountError ? `${amountId}-error` : undefined"
                            @input="amount = ($event.target as HTMLInputElement).value"
                        />
                    </span>
                    <span v-if="amountError" :id="`${amountId}-error`" class="field-error comes from-above">{{
                        amountError
                    }}</span>
                </div>
                <button type="submit" class="btn primary" data-action="start" :aria-disabled="sending">
                    {{ t('admin.mark.start') }}
                </button>
            </form>
        </template>

        <MarkFriends
            v-if="mark.setup"
            :friends="mark.friends"
            :walk="state === 'walking' || state === 'paused' ? (mark.walk?.trip_id ?? null) : null"
            :sending="sending"
            @press="press"
        />
    </AdminShell>
</template>
