<script setup lang="ts">
// Both editors open this on demand. Only the submissions list requests previews.
import { creditLine } from './credit';
import { computed, inject, nextTick, onBeforeUnmount, provide, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { I18N_KEY, useI18n, type I18n } from '../i18n';
import { useDialogDraft } from '../dialog-draft';
import { BROWSER_MAP } from '../map-address';
import { loadCommunityTexts } from '../community';
import { giveFocus } from '../focus';
import { isWalk } from '../gpx/walk-mark';
import type { Viewer } from '../gpx/viewer';
import { useLeaving } from '../motion';
import AppDialog from '../components/ui/AppDialog.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import { useEditorDraft } from '../components/trip-editor/editor-draft';
import { walkOwner } from '../components/trip-editor/owner';
import { parseServerTrip } from '../trips/server-trip';
import { distanceKmText, matchesSearch } from '../record/format';
import type { RecordCore } from '../record/core';
import { libraryAccount } from './account';
import {
    fromFile,
    fromWalk,
    checkZones,
    contentOf,
    planBytes,
    tooLong,
    type Source,
    type Action,
    type Plan,
    type Publication,
    type Snapshot,
    type RouteData,
} from './route';
import PlanField from './PlanField.vue';
import Submission, { type SubmissionDraft } from './Submission.vue';
import Suggestions, { type Listing } from './Suggestions.vue';
import '../../css/route-library.css';

const recordCore = async () => (await import('../record/core')).recordCore();

interface Row {
    id: string;
    title: string;
    revision: number;
    updated_at: string;
}
interface Stored extends Row {
    distance_m: number;
}
interface Inbox {
    open: boolean;
    terms: string;
    routes: Listing[];
}
const props = defineProps<{ request?: Action; tilesUrl: string; viewer?: Viewer; plan?: Plan }>();
const emit = defineEmits<{
    close: [proceed?: boolean];
    load: [plan: Plan, bytes: ArrayBuffer, current: () => boolean];
    saved: [plan: Plan];
    amended: [];
    retire: [];
    lock: [locked: boolean];
}>();
const owner = inject(walkOwner, null);
const base = useI18n();
const words = shallowRef<I18n>();
const { date, number, path } = base;
const t: I18n['t'] = (key, args) => (words.value ?? base).t(key, args);
provide(I18N_KEY, { ...base, t });
const session = shallowRef<Awaited<ReturnType<typeof libraryAccount>>>();
const core = shallowRef<RecordCore>();
const life = new AbortController();
const mode = ref<
    | 'plans'
    | 'submissions'
    | 'submit'
    | 'save'
    | 'leave'
    | 'rename'
    | 'duplicate'
    | 'delete'
    | 'withdraw'
    | 'sent'
    | 'saved'
    | 'conflict'
    | 'gone'
    | 'unavailable'
>('plans');
/** The open question is about deleting or taking back, and has no field. */
const asking = computed(() => mode.value === 'delete' || mode.value === 'withdraw');
const loading = ref(true);
const busy = ref(false);
const problem = ref('');
const title = ref('');
const filter = ref('');
const plans = shallowRef<Stored[]>([]);
const inbox = shallowRef<Inbox>();
const target = shallowRef<Row>();
// Hold only the reviewed copy, until the author returns, changes steps or confirms once.
const held = shallowRef<{ route: RouteData; fields: Record<string, unknown> }>();
function resetWarning() {
    held.value = undefined;
    problem.value = '';
}
const submitting = ref(false);
// Versions of an open plan that were sent without an answer. Each may have arrived.
const unheard = new Map<string, Set<string>>();
const source = shallowRef<Source>();
const photos = shallowRef<import('../route-photos/client').Photo[]>([]);
const active = shallowRef<Plan>();
const result = shallowRef<Plan>();
const message = ref<HTMLElement>();
let turn = 0;
const titles = useEditorDraft<{ title: string }>(() => {
    // Expiry hides the open plan until the same person signs back in. A real sign-out retires it.
    if (lockedTo.value || session.value?.expired?.()) return;
    title.value = '';
    if (props.request) {
        source.value = undefined;
        emit('close');
    }
});
// The button answers also when the title is missing: the field says so, and has the keyboard.
const untitled = ref(false);
watch([title, mode], () => (untitled.value = false));
function titled() {
    if (title.value.trim()) return true;
    void refuse();
    return false;
}
/** Away first: the same refusal twice is said twice. */
async function refuse() {
    untitled.value = false;
    await nextTick();
    untitled.value = true;
    await nextTick();
    desk.value?.querySelector<HTMLElement>('.plan-field input')?.focus();
}
function startTitle(key: string, initial: string) {
    title.value = titles.edit(key, { title: initial }).fields.title;
    if (titles.conflict.value) explain(t('trip.page.draft_changed'));
}
const submissions = useDialogDraft<{
    revision: string | number;
    terms: string;
    fields: SubmissionDraft;
    conflict: boolean;
    base: Pick<SubmissionDraft, 'title' | 'description' | 'changes' | 'access'>;
}>();
let submissionKey = '';
// The viewer replaces the track on every edit. Track the change without holding on to the old line.
let editNumber = 0;
watch(
    () => {
        const file = props.viewer?.state.value;
        return file?.status === 'ready' ? file.track : undefined;
    },
    () => editNumber++,
);
function submissionTarget({ version, trip, plan, amendment, hide }: Source) {
    if (version) return { key: 'revision/' + version.id, revision: version.revision };
    if (trip) return { key: 'walk/' + trip.trip_id, revision: trip.trip_revision + '/' + hide };
    if (plan) return { key: 'plan/' + plan.plan_id, revision: editNumber + '/' + plan.plan_revision };
    if (amendment) return { key: 'amend/' + amendment.id, revision: editNumber + '/' + amendment.version_id };
    const file = props.viewer!.state.value;
    return { key: 'file/' + (file.status === 'ready' ? file.file : ''), revision: editNumber };
}
function restoreSubmission(fields: SubmissionDraft) {
    const { key, revision } = submissionTarget(source.value!);
    submissionKey = key;
    const terms = inbox.value!.terms;
    const saved = submissions.get(submissionKey);
    const { title, description, changes, access } = fields;
    const base = { title, description, changes, access };
    let conflict = saved?.conflict ?? false;
    if (saved && saved.revision === revision) {
        Object.assign(fields, saved.fields);
        if (saved.terms !== terms) fields.accepted = false;
    } else if (saved) {
        // A new line needs a fresh cut, places and permissions. Keep the author's edits to the text.
        for (const name of Object.keys(base) as (keyof typeof base)[]) {
            if (saved.fields[name] === saved.base[name] || saved.fields[name] === fields[name]) continue;
            if (saved.base[name] !== base[name]) conflict = true;
            fields[name] = saved.fields[name];
        }
    }
    if (conflict) explain(t('trip.page.draft_changed'));
    submissions.keep(submissionKey, { revision, terms, fields, base, conflict });
}
function current() {
    return !life.signal.aborted && !!session.value?.current() && (!owner || owner.current());
}
function retire() {
    if (life.signal.aborted) return;
    life.abort();
    held.value = undefined;
    unheard.clear();
    plans.value = [];
    inbox.value = undefined;
    source.value = undefined;
    session.value = undefined;
    emit('retire');
}
// A plain refusal can be repaired in another tab. The editor keeps the unsaved plan only in memory
// and unmounts its private views until /account/me has confirmed the original account.
const lockedTo = ref<number>();
function expire() {
    if (!props.plan || !session.value || owner) return retire();
    turn++;
    lockedTo.value = session.value.id;
    session.value = undefined;
    problem.value = '';
    loading.value = false;
    emit('lock', true);
}
async function resume() {
    if (busy.value || !lockedTo.value) return;
    busy.value = true;
    problem.value = '';
    try {
        const confirmed = await libraryAccount(life.signal, retire, expire);
        if (life.signal.aborted) return;
        if (!confirmed || !confirmed.current()) return explain(t('community.editor.login_note'));
        if (confirmed.id !== lockedTo.value) return retire();
        session.value = confirmed;
        lockedTo.value = undefined;
        // Preserve the title typed in the Save dialog. Never repeat a write without a press.
        if (!source.value || !['save', 'conflict', 'gone'].includes(mode.value)) emit('close');
        emit('lock', false);
        // The button that was pressed is gone with the question. The editor is back where it was.
        void nextTick(() => giveFocus(['main h1', 'main']));
    } catch {
        explain(t('community.editor.failed'));
    } finally {
        busy.value = false;
    }
}
function check() {
    if (session.value && !current()) {
        if (session.value.expired?.()) expire();
        else retire();
    }
}
window.addEventListener('storage', check);
window.addEventListener('pageshow', check);
onBeforeUnmount(() => {
    life.abort();
    window.removeEventListener('storage', check);
    window.removeEventListener('pageshow', check);
});
const heading = computed(() => {
    if (!words.value || loading.value || (!owner && (mode.value === 'plans' || mode.value === 'submissions')))
        return base.t('gpx.picture.library');
    if (mode.value === 'submit')
        return source.value?.amendment ? base.t('gpx.picture.amend') : base.t('gpx.picture.submit');
    if (mode.value === 'leave' && props.plan?.amendment) return t('community.editor.discard');
    return t(`community.editor.${mode.value}`);
});
function close(proceed = false) {
    if (busy.value) return;
    turn++;
    held.value = undefined;
    emit('close', proceed);
}
// Keep the draft and tell the author where to correct a rejected submission.
function submissionError(errors: unknown) {
    if (!errors || typeof errors !== 'object') return 'invalid';
    if ('places' in errors) return 'invalid_places';
    if ('walked_on' in errors) return 'invalid_date';
    if ('duration_s' in errors) return 'invalid_time';
    if ('join_gaps' in errors) return 'invalid_join';
    if ('recording' in errors || 'source' in errors) return 'stale';
    if ('finish' in errors) return 'loop_gap';
    if (['title', 'description', 'changes', 'submission'].some((key) => key in errors)) return 'invalid_details';
    if ('route' in errors) return 'invalid_line';
    if ('body' in errors) return 'stale';
    return 'invalid';
}
function alert(status: number, errors?: unknown) {
    const key =
        status === 409 && source.value?.amendment
            ? 'amend_conflict'
            : status === 404
              ? source.value?.plan && source.value.route.credit
                  ? 'gone_credit'
                  : 'missing'
              : status === 412 || status === 409
                ? 'stale'
                : status === 422
                  ? submissionError(errors)
                  : status === 429
                    ? 'limit'
                    : 'failed';
    explain(t(`community.editor.${key}`));
}
function explain(text: string) {
    problem.value = text;
    void nextTick(() => message.value?.focus());
}
const desk = useTemplateRef<HTMLElement>('desk');
// Each view takes the place of the button that led to it. The focus goes to the row that was asked about, else to the
// chosen list, the field to fill in, or the first words of the view.
watch(
    [mode, loading, busy, lockedTo],
    () => {
        // Until then the buttons are off.
        if (loading.value || busy.value) return;
        const inDesk = (selector: string) => () => desk.value?.querySelector<HTMLElement>(selector);
        giveFocus([
            '.plan-locked h1',
            inDesk(`[data-row="${target.value?.id}"] button`),
            inDesk('.plan-tabs [aria-pressed="true"]'),
            inDesk('.suggestion-tabs [aria-pressed="true"]'),
            inDesk('input[required]:not([type="checkbox"])'),
            inDesk('.route-form h3'),
            () => message.value,
            inDesk('strong, :scope > p, .route-fields > p'),
        ]);
        // Used once: the next way to the list is another one.
        if (mode.value === 'plans' || mode.value === 'submissions') target.value = undefined;
    },
    { flush: 'post' },
);
const matching = computed(() => plans.value.filter((p) => !filter.value || matchesSearch(filter.value, p.title)));
/** What the search found, for the list changes under the field. */
const found = computed(() => {
    const count = matching.value.length;
    if (!filter.value) return '';
    return count ? t('community.editor.matches', { count: number(count) }) : t('community.editor.no_match');
});

async function list(own: boolean) {
    titles.dismiss({ title: title.value });
    const mine = ++turn;
    mode.value = own ? 'submissions' : 'plans';
    problem.value = '';
    source.value = undefined;
    loading.value = true;
    const reply = await session.value!.api.routes('GET', own ? 'contributed-routes' : 'route-plans');
    if (mine !== turn || !current()) return;
    if (reply.status !== 200 || !Array.isArray(reply.body?.[own ? 'routes' : 'plans'])) alert(reply.status);
    else if (own) inbox.value = reply.body as unknown as Inbox;
    else plans.value = reply.body!.plans as Stored[];
    loading.value = false;
}

/** A reviewer's decision shows in an open list of suggestions, without a word of loading. */
watch(
    () => (mode.value === 'submissions' && !loading.value ? session.value : undefined),
    async (account, _, cleanup) => {
        if (!account) return;
        let left = false;
        let stop: (() => void) | undefined;
        cleanup(() => {
            left = true;
            stop?.();
        });
        const module = await import('../record/updates').catch(() => null);
        if (left || !module) return;
        stop = module.listen(
            account.api,
            () => !left && current(),
            async (fresh) => {
                if (busy.value) return;
                const { status, body } = await account.api.routes('GET', 'contributed-routes');
                if (fresh() && !busy.value && status === 200 && Array.isArray(body?.routes)) {
                    inbox.value = body as unknown as Inbox;
                }
            },
            { viewer: account.id, cost: () => 1, pollLists: true },
        );
    },
);

async function fileSource() {
    const now = props.viewer?.state.value;
    if (now?.status !== 'ready') throw new Error('No file');
    const source = fromFile(now.track, now.name, props.plan);
    // A recorded walk keeps its private ends also when it comes by way of the editor or a plan.
    const walk = props.plan ? props.plan.route.source === 'walk' : isWalk(now.original);
    if (walk && !props.plan?.amendment) source.hide = session.value?.hideEndsM ?? 200;
    return source;
}
async function recordedSource() {
    const { status, body } = await owner!.api.review('GET', owner!.uuid, '/corrections?editor=1');
    const walk = parseServerTrip(body);
    if (
        status !== 200 ||
        !walk ||
        typeof body?.revision !== 'string' ||
        !body.revision ||
        walk.track.count < 2 ||
        (walk.pointCount !== null && walk.pointCount !== walk.track.count)
    )
        throw new Error('Incomplete walk');
    return fromWalk(walk, owner!.uuid, body.revision, owner!.hideEndsM);
}
async function begin(request: Action) {
    const mine = ++turn;
    loading.value = true;
    problem.value = filter.value = '';
    target.value = undefined;
    active.value = props.plan;
    result.value = undefined;
    photos.value = [];
    source.value = undefined;
    try {
        words.value ??= await loadCommunityTexts(base);
        if (mine !== turn || life.signal.aborted) return;
        session.value ??= await libraryAccount(life.signal, retire, expire);
        if (mine !== turn) return;
        if (!session.value) {
            mode.value = 'plans';
            return;
        }
        if (!current() || (owner && session.value.id !== owner.id)) return retire();
        if (request.startsWith('plan=')) return await openPlan(request.slice(5));
        if (request.startsWith('amend=')) return await openPublication(request.slice(6));
        if (request === 'library' || request === 'submissions') return await list(request === 'submissions');
        if (request === 'leave') {
            mode.value = 'leave';
            return;
        }
        if (request === 'submit' || request.startsWith('revision=')) {
            const reply = await session.value.api.routes('GET', 'contributed-routes?for_submission=1');
            if (!current() || mine !== turn) return;
            if (reply.status !== 200 || !Array.isArray(reply.body?.routes)) throw new Error('Inbox unavailable');
            inbox.value = reply.body as unknown as Inbox;
            if (!inbox.value.open) {
                mode.value = 'submissions';
                return;
            }
            if (request.startsWith('revision=')) {
                mode.value = 'submissions';
                return await edit(request.slice('revision='.length));
            }
            const [engine, data] = await Promise.all([recordCore(), owner ? recordedSource() : fileSource()]);
            if (!current() || mine !== turn) return;
            if (data.plan || data.trip) {
                const { ownPhotos, PhotoRequestError } = await import('../route-photos/client');
                if (!current() || mine !== turn) return;
                const draft = data.plan
                    ? { kind: 'plan' as const, id: data.plan.plan_id, revision: data.plan.plan_revision }
                    : { kind: 'trip' as const, id: data.trip!.trip_id, revision: data.trip!.trip_revision };
                const images = await ownPhotos(session.value, draft).catch((error: unknown) => {
                    // Another device can delete the album with the plan. The editor still has its line,
                    // and the server decides whether the original plan is needed for credit.
                    if (draft.kind === 'plan' && error instanceof PhotoRequestError && error.status === 404) return [];
                    throw error;
                });
                if (!current() || mine !== turn) return;
                photos.value = images;
            }
            core.value = engine;
            source.value = data;
            mode.value = 'submit';
        } else if (!props.plan?.amendment) {
            mode.value = 'save';
            const data = await fileSource();
            if (mine !== turn || !current()) return;
            const file = props.viewer!.state.value;
            if (file.status !== 'ready') return;
            const initial =
                request === 'copy' ? t('community.editor.copy_title', { title: data.route.title }) : data.route.title;
            startTitle(`${request}/${data.plan?.plan_id ?? file.file}`, initial.slice(0, 120));
            source.value = data;
        }
    } catch {
        if (mine === turn) {
            mode.value = 'unavailable';
            problem.value = words.value ? t('community.editor.failed') : base.t('gpx.picture.failed');
        }
    } finally {
        if (mine === turn) loading.value = false;
    }
}
watch(
    () => props.request,
    (r) => {
        titles.dismiss({ title: title.value });
        held.value = undefined;
        if (r) return void begin(r);
        turn++;
    },
    { immediate: true },
);
/** Closed, it keeps what it shows until the dialog has faded: emptied at once it would collapse in sight. */
const { shown } = useLeaving(() => props.request, desk);
watch(shown, (still) => {
    if (still) return;
    source.value = active.value = result.value = target.value = inbox.value = undefined;
    plans.value = [];
    title.value = problem.value = filter.value = '';
    loading.value = true;
});

async function openPlan(id: string) {
    if (!current() || busy.value) return;
    const mine = turn;
    busy.value = true;
    problem.value = '';
    try {
        const reply = await session.value!.api.routes('GET', `route-plans/${encodeURIComponent(id)}`);
        if (!current() || mine !== turn) return;
        const plan = reply.body as unknown as Plan;
        if (reply.status !== 200 || !plan?.route || plan.id !== id || !Number.isInteger(plan.revision)) {
            mode.value = 'unavailable';
            return alert(reply.status);
        }
        emit('load', plan, planBytes(plan.route), current);
    } finally {
        busy.value = false;
    }
}
/** Edit the edition the walker actually saw. The editor and its exports retain credit, never private plan permissions. */
async function openPublication(fragment: string) {
    const [id, version] = fragment.split('.');
    const mine = turn;
    if (!id || !version || !current()) return;
    const reply = await session.value!.api.routes('GET', `contributed-routes/${encodeURIComponent(id)}/edit`);
    if (!current() || mine !== turn) return;
    const publication = reply.body as unknown as Publication;
    mode.value = 'unavailable';
    if (reply.status === 409 || reply.status === 403) {
        problem.value = t(reply.status === 409 ? 'community.editor.amend_pending' : 'community.editor.closed');
        return;
    }
    if (reply.status !== 200 || !publication?.route || publication.id !== id || !Number.isInteger(publication.revision))
        return alert(reply.status);
    if (publication.version_id !== version) return alert(412);
    const { route, revision } = publication;
    const credit = {
        id,
        revision: version,
        title: route.title,
        author: route.author,
        licence: route.licence,
        original: route.credit,
    };
    emit('load', { id, revision, route: { ...route, credit }, amendment: publication }, planBytes(route), current);
}
async function edit(row: Listing | string) {
    const id = typeof row === 'string' ? row : row.id;
    const mine = turn;
    if (!current() || busy.value) return;
    problem.value = '';
    busy.value = true;
    try {
        const [engine, reply] = await Promise.all([
            recordCore(),
            session.value!.api.routes('GET', `contributed-routes/${encodeURIComponent(id)}`),
        ]);
        if (!current() || mine !== turn) return;
        const version = reply.body as unknown as { id: string; revision: number; route: Snapshot };
        if (reply.status !== 200 || !version?.route || version.id !== id) return alert(reply.status);
        core.value = engine;
        source.value = { route: version.route, version };
        mode.value = 'submit';
    } catch {
        alert(0);
    } finally {
        busy.value = false;
    }
}
function choose(action: 'duplicate' | 'rename' | 'delete' | 'withdraw', item: Row) {
    problem.value = '';
    submitting.value = mode.value === 'submissions';
    target.value = item;
    if (action === 'rename' || action === 'duplicate') {
        const initial =
            action === 'duplicate' ? t('community.editor.copy_title', { title: item.title }).slice(0, 120) : item.title;
        startTitle(action + '/' + item.id, initial);
    } else title.value = item.title;
    mode.value = action;
}
async function apply() {
    if (!current() || busy.value || !target.value) return;
    const { revision, id } = target.value;
    const own = submitting.value;
    busy.value = true;
    problem.value = '';
    try {
        const api = session.value!.api;
        const name = title.value.trim();
        const reply = await (mode.value === 'withdraw'
            ? api.routes('POST', `contributed-routes/${id}/withdraw`, { revision })
            : mode.value === 'delete'
              ? api.routes('DELETE', own ? `contributed-routes/${id}` : `route-plans/${id}`, { revision })
              : mode.value === 'duplicate'
                ? api.routes('POST', 'route-plans', { plan_id: id, revision, title: name })
                : api.routes('PUT', `route-plans/${id}`, { revision, title: name }));
        if (!current()) return;
        if (reply.status < 200 || reply.status >= 300) return alert(reply.status);
        titles.clear();
        await list(own);
    } finally {
        busy.value = false;
    }
}
async function allowed(route: RouteData, submission?: { fields: Record<string, unknown>; confirmed: boolean }) {
    const mine = turn;
    try {
        core.value ??= await recordCore();
        const clear = await checkZones(route, core.value);
        if (mine !== turn || !current()) return false;
        if (clear || submission?.confirmed) return true;
        if (submission) {
            held.value = { route, fields: submission.fields };
            return false;
        }
        problem.value = t('community.editor.zone');
    } catch {
        if (mine !== turn || !current()) return false;
        problem.value = t('community.editor.zone_failed');
    }
    void nextTick(() => message.value?.focus());
    return false;
}
/** Save the open plan, also when the answer to an earlier save never came. */
async function update({ id, revision }: Plan, route: RouteData) {
    const { api } = session.value!;
    const path = `route-plans/${id}` as const;
    let reply = await api.routes('PUT', path, { revision, route });
    // The newer version can be this tab's own. Then nobody else's work is in the way, and this save goes on from it.
    if (reply.status === 412 && unheard.has(id)) {
        const { status, body } = await api.routes('GET', path);
        const latest = body as unknown as Plan;
        if (status !== 200) reply = { status };
        else if (current() && unheard.get(id)?.has(contentOf(latest.route)))
            reply = await api.routes('PUT', path, { revision: latest.revision, route });
    }
    if (reply.status === 200) unheard.delete(id);
    else if (current() && (!reply.status || reply.status >= 500)) {
        const versions = unheard.get(id) ?? new Set<string>();
        versions.add(contentOf(route));
        unheard.set(id, versions);
    }
    return reply;
}
async function save(asNew: boolean) {
    if (busy.value || !current() || !source.value || props.plan?.amendment) return;
    const mine = turn;
    busy.value = true;
    problem.value = '';
    try {
        const data = source.value;
        const route = { ...data.route, title: title.value.trim() };
        delete route.credit;
        // The plan remembers it. Its file is made anew each time it is opened.
        if (data.hide !== undefined) route.source = 'walk';
        // Every place is saved, so none can be left out here. Name the first ones to shorten.
        const long = route.places.filter(tooLong).slice(0, 3);
        if (long.length) {
            const names = long.map((p) => (p.name || t(`trip.story.${p.kind}`)).slice(0, 60));
            return explain(`${names.join(', ')}: ${t('community.editor.long_place')}`);
        }
        if (!(await allowed(route)) || mine !== turn) return;
        const old = active.value;
        const reply = await (old && !asNew
            ? update(old, route)
            : session.value!.api.routes('POST', 'route-plans', { ...data.plan, route }));
        if (!current() || mine !== turn) return;
        if (reply.status === 412 && !asNew) {
            mode.value = 'conflict';
            return;
        }
        // Deleted on another device. The server takes the whole route as a new one, but not a copy it can no longer credit.
        if (reply.status === 404 && !asNew && !data.route.credit) {
            mode.value = 'gone';
            return;
        }
        if (reply.status < 200 || reply.status >= 300 || !reply.body?.route) return alert(reply.status);
        titles.clear();
        result.value = reply.body as unknown as Plan;
        if (old && !asNew) {
            // A rename here must survive the next save, export and review of this open project.
            const { title, description } = result.value.route;
            if (title !== data.route.title && props.viewer) {
                const edit = await props.viewer.edit({ op: 'details', title, description });
                if (!current() || mine !== turn) return;
                if (!edit.ok) return alert(0);
            }
            emit('saved', result.value);
        }
        if (props.request === 'leave') emit('close', true);
        else if (props.request === 'photos') {
            // The active GPX may still supply times to this editor. A plan never stores them.
            const now = props.viewer?.state.value;
            emit(
                'load',
                result.value,
                planBytes(result.value.route, now?.status === 'ready' ? now.track.timeMs : undefined),
                current,
            );
        } else if (old && (props.request === 'save-as' || mode.value === 'gone' || mode.value === 'conflict'))
            emit('load', result.value, planBytes(result.value.route), current);
        else mode.value = 'saved';
    } finally {
        busy.value = false;
    }
}
function confirmZone() {
    const copy = held.value;
    if (!copy || busy.value || !current()) return;
    held.value = undefined;
    void send(copy.route, copy.fields, true);
}
async function send(route: RouteData, fields: Record<string, unknown>, confirmed = false) {
    if (!current() || busy.value) return;
    const old = source.value?.version;
    const amendment = source.value?.amendment;
    const mine = turn;
    busy.value = true;
    problem.value = '';
    try {
        // Compare the private plan with the complete save. The public line can be shorter and omit private places.
        const id = source.value?.plan?.plan_id;
        if (id && unheard.has(id)) {
            const { status, body } = await session.value!.api.routes('GET', `route-plans/${id}`);
            if (!current() || mine !== turn) return;
            if (status !== 200 && status !== 404) return alert(status);
            const latest = body as unknown as Plan;
            if (status === 200 && latest?.id === id && latest.route && unheard.get(id)?.has(contentOf(latest.route)))
                fields = { ...fields, plan_revision: latest.revision };
        }
        if (!(await allowed(route, { fields, confirmed })) || mine !== turn) return;
        const { api } = session.value!;
        const submission = [
            old ? 'PUT' : 'POST',
            amendment
                ? (`contributed-routes/${amendment.id}/revisions` as const)
                : old
                  ? (`contributed-routes/${old.id}` as const)
                  : 'contributed-routes',
            { ...fields, route },
        ] as const;
        const ids = fields.photo_ids;
        let reply;
        if (Array.isArray(ids) && ids.length) {
            const [{ dispatch }, { clearForPublication }] = await Promise.all([
                import('../record/dispatch'),
                import('../route-photos/client'),
            ]);
            const check = async () =>
                (await clearForPublication(photos.value, ids, core.value!.distance)) && current() && mine === turn;
            reply = await dispatch(check, () => api.routes(...submission, check));
            if (!current() || mine !== turn) return;
            if (!reply || reply.retryCancelled) return explain(t('community.photos.zone'));
        } else reply = await api.routes(...submission);
        if (!current() || mine !== turn) return;
        if (reply.status < 200 || reply.status >= 300 || !reply.body?.id)
            return alert(reply.status, reply.body?.errors);
        submissions.clear(submissionKey);
        mode.value = 'sent';
        if (amendment) emit('amended');
    } finally {
        busy.value = false;
    }
}
async function saveBeforeLeaving() {
    source.value = await fileSource();
    title.value = source.value.route.title;
    await save(false);
}
</script>

<template>
    <main v-if="lockedTo" class="plan-desk plan-locked wrap">
        <h1>{{ t('community.editor.login') }}</h1>
        <p role="alert">{{ t('community.editor.expired') }}</p>
        <div class="plan-actions">
            <a class="btn primary" :href="path('/logg-inn')" target="_blank" rel="noopener noreferrer">{{
                t('community.editor.login')
            }}</a>
            <button type="button" class="btn outline" :disabled="busy" data-testid="resume-plan" @click="resume">
                {{ t('community.editor.resume') }}
            </button>
        </div>
        <p v-if="problem" role="alert" tabindex="-1" ref="message">{{ problem }}</p>
    </main>
    <AppDialog v-else :open="!!request" :title="heading" @close="close()">
        <div ref="desk" class="plan-desk" data-testid="route-library" :aria-busy="busy || loading">
            <div role="status" class="empty:absolute">
                <p v-if="loading">{{ base.t('gpx.picture.library') }}…</p>
            </div>
            <template v-if="!loading && words">
                <p v-if="mode === 'unavailable'" />
                <template v-else-if="!session">
                    <p>{{ t('community.editor.login_note') }}</p>
                    <a class="btn primary" :href="path('/logg-inn')">{{ t('community.editor.login') }}</a>
                </template>
                <template v-else-if="mode === 'plans' || mode === 'submissions'">
                    <div v-if="!owner" class="pills plan-tabs" role="group" :aria-label="t('gpx.picture.library')">
                        <button type="button" :aria-pressed="mode === 'plans'" :disabled="busy" @click="list(false)">
                            <AppIcon name="lock-keyhole" :size="17" />
                            {{ t('community.editor.plans') }}
                        </button>
                        <button
                            type="button"
                            :aria-pressed="mode === 'submissions'"
                            :disabled="busy"
                            @click="list(true)"
                        >
                            <AppIcon name="map-pinned" :size="18" />
                            {{ t('community.editor.submissions') }}
                        </button>
                    </div>
                    <template v-if="mode === 'plans'">
                        <p class="muted-line">{{ t('community.editor.private') }}</p>
                        <input
                            v-if="plans.length"
                            v-model="filter"
                            type="search"
                            :placeholder="t('community.editor.search')"
                            :aria-label="t('community.editor.search')"
                        />
                        <p v-if="!plans.length && !problem">{{ t('community.editor.no_plans') }}</p>
                        <p role="status" :class="{ 'sr-only': !plans.length || !filter || matching.length }">
                            {{ plans.length ? found : '' }}
                        </p>
                        <article
                            class="plan-row"
                            v-for="p in matching"
                            :key="p.id"
                            :aria-label="p.title"
                            :data-row="p.id"
                        >
                            <button
                                type="button"
                                class="plan-entry"
                                :disabled="busy"
                                @click="openPlan(p.id)"
                                data-testid="open-plan"
                            >
                                <AppIcon name="route" />
                                <span>
                                    <strong>{{ p.title }}</strong>
                                    <small>
                                        {{ distanceKmText(p.distance_m, number) }} ·
                                        <time :datetime="p.updated_at">{{ date(p.updated_at) }}</time>
                                    </small>
                                </span>
                                <AppIcon name="chevron-right" />
                            </button>
                            <div class="plan-actions" v-if="p.id !== plan?.id">
                                <button class="btn outline" type="button" :disabled="busy" @click="choose('rename', p)">
                                    {{ t('community.editor.rename') }}
                                </button>
                                <button
                                    class="btn outline"
                                    type="button"
                                    :disabled="busy"
                                    @click="choose('duplicate', p)"
                                >
                                    {{ t('community.editor.duplicate') }}
                                </button>
                                <button
                                    type="button"
                                    class="btn plain plan-danger"
                                    :disabled="busy"
                                    @click="choose('delete', p)"
                                >
                                    <AppIcon name="trash-2" :size="17" />
                                    {{ t('community.editor.delete') }}
                                </button>
                            </div>
                        </article>
                    </template>
                    <template v-else>
                        <p v-if="inbox && !inbox.open">{{ t('community.editor.closed') }}</p>
                        <p v-if="inbox && !inbox.routes.length">{{ t('community.editor.no_submissions') }}</p>
                        <Suggestions
                            v-if="inbox?.routes.length"
                            :rows="inbox.routes"
                            :busy="busy"
                            :open="inbox.open"
                            @edit="edit"
                            @choose="choose"
                        />
                    </template>
                </template>
                <template v-else-if="mode === 'submit' && source && core && inbox">
                    <Submission
                        v-if="source.route.segments.reduce((n, line) => n + line.length, 0) > 1"
                        :core="core"
                        :photos="photos"
                        :source="source"
                        :tiles-url="tilesUrl"
                        :terms="inbox.terms"
                        :busy="busy"
                        :zone-warning="!!held"
                        @draft="restoreSubmission"
                        @submit="send"
                        @confirm-zone="confirmZone"
                        @navigate="resetWarning"
                        @back="source.amendment ? close() : list(true)"
                    />
                    <p v-else>{{ t('community.editor.short') }}</p>
                </template>
                <template v-else-if="mode === 'leave'">
                    <p>{{ plan?.amendment ? t('community.editor.amend_leave') : t('community.editor.leave_note') }}</p>
                    <div class="plan-actions">
                        <button class="btn outline" :disabled="busy" @click="close(true)">
                            {{ t('community.editor.discard') }}
                        </button>
                        <button v-if="plan?.amendment" class="btn primary" @click="close()">
                            {{ t('community.editor.back') }}
                        </button>
                        <button v-else class="btn primary" :disabled="busy" @click="saveBeforeLeaving">
                            {{ t('community.editor.save') }}
                        </button>
                    </div>
                </template>
                <form
                    v-else-if="mode === 'save' || mode === 'conflict' || mode === 'gone'"
                    class="route-fields"
                    novalidate
                    @submit.prevent="titled() && save(mode !== 'save' || request !== 'save')"
                >
                    <p>{{ t('community.editor.private') }}</p>
                    <p v-if="mode !== 'save'" role="alert">{{ t(`community.editor.${mode}_note`) }}</p>
                    <p v-if="request === 'photos'">{{ t('community.photos.save_first') }}</p>
                    <PlanField
                        v-slot="{ tied }"
                        :label="t('community.editor.title')"
                        :fault="untitled && t('community.editor.title_missing')"
                    >
                        <input
                            v-bind="tied"
                            v-model="title"
                            :disabled="busy"
                            required
                            maxlength="120"
                            data-testid="plan-title"
                        />
                    </PlanField>
                    <p>{{ t('community.editor.place_count', { count: source?.route.places.length ?? 0 }) }}</p>
                    <p v-if="source?.route.credit">
                        {{ t('community.editor.based') }} {{ creditLine(source.route.credit) }}
                    </p>
                    <div class="plan-actions">
                        <button
                            v-if="mode === 'conflict' && active"
                            type="button"
                            :disabled="busy"
                            class="btn outline"
                            @click="openPlan(active.id)"
                        >
                            {{ t('community.editor.reload') }}
                        </button>
                        <button class="btn primary" :disabled="busy" data-testid="save-plan">
                            {{ mode === 'conflict' ? t('community.editor.duplicate') : t('community.editor.save') }}
                        </button>
                    </div>
                </form>
                <template v-else-if="mode === 'saved' || mode === 'sent'">
                    <p role="status">
                        {{
                            mode === 'sent'
                                ? source?.amendment
                                    ? t('community.editor.amend_sent')
                                    : t('community.editor.sent_note')
                                : t('community.editor.saved_note')
                        }}
                    </p>
                    <div class="plan-actions">
                        <a
                            v-if="mode === 'sent' && source?.amendment"
                            class="btn outline"
                            :href="path(BROWSER_MAP) + '?r=' + source.amendment.id"
                        >
                            {{ t('community.editor.map') }}
                        </a>
                        <button v-else type="button" class="btn outline" @click="list(mode === 'sent')">
                            {{ mode === 'sent' ? t('community.editor.submissions') : t('community.editor.plans') }}
                        </button>
                        <button type="button" class="btn primary" @click="close()">
                            {{ t('community.editor.done') }}
                        </button>
                    </div>
                </template>
                <form
                    v-else-if="target"
                    class="route-fields"
                    novalidate
                    @submit.prevent="(asking || titled()) && apply()"
                >
                    <template v-if="asking">
                        <strong id="plan-question">{{ target.title }}</strong>
                        <p id="plan-consequence">
                            {{
                                mode === 'withdraw'
                                    ? t('community.editor.withdraw_note')
                                    : submitting
                                      ? t('community.editor.delete_public')
                                      : t('community.editor.delete_private')
                            }}
                        </p>
                    </template>
                    <PlanField
                        v-else
                        v-slot="{ tied }"
                        :label="t('community.editor.title')"
                        :fault="untitled && t('community.editor.title_missing')"
                    >
                        <input v-bind="tied" v-model="title" required maxlength="120" />
                    </PlanField>
                    <div class="plan-actions">
                        <button type="button" class="btn outline" :disabled="busy" @click="list(submitting)">
                            {{ t('community.editor.back') }}
                        </button>
                        <button
                            class="btn primary"
                            :disabled="busy"
                            :aria-describedby="asking ? 'plan-question plan-consequence' : undefined"
                        >
                            {{ heading }}
                        </button>
                    </div>
                </form>
            </template>
            <p v-if="problem" class="plan-danger comes from-above" tabindex="-1" role="alert" ref="message">
                {{ problem }}
            </p>
        </div>
    </AppDialog>
</template>
