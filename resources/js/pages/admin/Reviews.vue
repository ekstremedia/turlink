<script setup lang="ts">
// Inspect a submission, a public version reached from the map, or a report. Fetch each snapshot on demand.
import '../../../css/admin-reviews.css';
import { Link, router } from '@inertiajs/vue3';
import {
    computed,
    defineAsyncComponent,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    useId,
    useTemplateRef,
    watch,
} from 'vue';
import { heldVisit } from '../../account';
import { useAdminDates } from '../../admin';
import { adminRequest, behindTheDoor, LINE_TIMEOUT_MS } from '../../admin-requests';
import AdminShell from '../../components/admin/AdminShell.vue';
import AdminTable from '../../components/admin/AdminTable.vue';
import PreviewMap from '../../route-library/PreviewMap.vue';
import type { Proposal } from '../../route-library/revision-diff';
import ReviewSnapshot from '../../components/admin/ReviewSnapshot.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import AppDialog from '../../components/ui/AppDialog.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { BROWSER_MAP } from '../../map-address';
import { useDialogDraft } from '../../dialog-draft';
import { useLeaving } from '../../motion';

import PlaceIcon from '../../components/PlaceIcon.vue';
import { placeKind } from '../../place-icons';
import ReportPhotos from '../../components/routes/ReportPhotos.vue';
import ReviewPhoto from '../../components/admin/ReviewPhoto.vue';

interface Row {
    id: number;
    report: string | null;
    photo?: string;
    place_kind?: string;
    /** What the sender says the photo shows. Sent back with an approval, which is refused if it has changed since. */
    description?: string;
    route_id: string;
    revision: number | null;
    title: string;
    username: string | null;
    profile?: string;
    created_at: string;
    status: string;
    reviewed: boolean;
    approved_by?: string;
    approved_at?: string;
    /** How many published reports leave the route when this version, with another line, is approved. */
    reports_lost?: number;
}
interface Detail {
    owner: number | null;
    submitter?: number | null;
    base_revision?: number | null;
    adminId?: number;
    canEdit?: boolean;
    hasNewer?: boolean;
    route?: Proposal;
    previous: Proposal | null;
    published: number | null;
    /** What the photos sent in with this version are said to show. They are published with the route. */
    photo_texts?: string[] | null;
    terms: string;
    agreed: string;
    report?: {
        private: boolean;
        photo_ids: string[];
        message: string;
        observed_on: string;
        lon: number | null;
        lat: number | null;
        expires_on: string | null;
    };
    /** Only when the route no longer has the line that the report was made for. The versions are those of a walker's route. */
    line?: { seen: number | null; shown: number | null; gone: boolean };
    reason: string | null;
    reviewed_at: string | null;
}
interface Filters {
    q: string;
    status: string;
    sort: string;
    dir: 'asc' | 'desc';
}

const props = defineProps<{
    languages: LanguageLink[];
    rows: Row[];
    total: number;
    page: number;
    pages: number;
    filters: Filters;
    tilesUrl: string;
    linkedRoute?: boolean;
    reviewViewer?: number;
}>();
const { t, path, number } = useI18n();
const { moment } = useAdminDates();
const columns = computed(() => [
    {
        key: 'title',
        label: t('admin.reviews.item'),
        typed: true,
        sortable: true,
    },
    { key: 'username', label: t('admin.reviews.sender'), typed: true, sortable: true },
    { key: 'created_at', label: t('admin.reviews.sent'), sortable: true },
    { key: 'status', label: t('admin.reviews.status'), sortable: true },
]);
const selected = ref<number[]>([]);
const title = (row: Row) =>
    row.report ? t(`admin.reviews.category.${row.title}`) : row.title || t('admin.reviews.photo');
/** The marker a photo is sent in for, in words. */
const markerOf = (row: Row) =>
    row.place_kind && `${t('admin.reviews.marker_photo')} · ${t(`trip.story.${placeKind(row.place_kind)}`)}`;
/** What tells the boxes of one route from each other: a photo and what it is for and shows, or which version, who sent it and when. */
const detailOf = (row: Row) =>
    [
        row.photo
            ? markerOf(row) || t('admin.reviews.photo')
            : t('admin.reviews.version', { n: number(row.revision ?? 1) }),
        row.photo && row.description,
        row.username && '@' + row.username,
        moment(row.created_at),
    ]
        .filter(Boolean)
        .join(' · ');
const selectable = (row: Row) => !row.report && row.status === 'pending';
const checked = (row: Row) => selectable(row) && row.reviewed;
const picked = computed(() => props.rows.filter((row) => selectable(row) && selected.value.includes(row.id)));
const canSelect = computed(() => props.rows.some(selectable));
const bulk = ref(false);
const declining = ref(false);
const photosOnly = computed(() => picked.value.length > 0 && picked.value.every((row) => row.photo));
const current = shallowRef<Row | null>(null);
const detail = shallowRef<Detail | null>(null);
// Reports and older submissions name their sender as owner. A revision can have a different sender.
const sender = computed(() => (detail.value?.submitter === undefined ? detail.value?.owner : detail.value.submitter));
/** What the dialog shows: the row that is open, and as it closes the last one, until it has eased out. */
const { shown: seen } = useLeaving(() => current.value, useTemplateRef<HTMLElement>('meta'));
/** Where the focus goes from buttons that go. Not the search field, which brings a phone's keyboard up. */
const field = useTemplateRef<HTMLElement>('field');
/** What is to be published, held in the dialog until that has gone. */
const { shown: approving } = useLeaving(() => bulk.value && picked.value, useTemplateRef<HTMLElement>('picks'));
/** How many are picked, kept in the buttons' words until they have gone. */
const { shown: counted, leaving: unpicked } = useLeaving(
    () => picked.value.length || null,
    useTemplateRef<HTMLElement>('selection'),
    () => field.value,
);
/** The pinned answers under a photo. What gets the focus is scrolled clear of them, however many rows their buttons need (WCAG 2.4.11). */
const answers = useTemplateRef<HTMLElement>('answers');
watch(answers, (bar, _, cleanup) => {
    const dialog = bar?.closest('dialog');
    if (!bar || !dialog || typeof ResizeObserver === 'undefined') return;
    const sizes = new ResizeObserver(() => dialog.style.setProperty('--answers', `${bar.offsetHeight}px`));
    sizes.observe(bar);
    cleanup(() => {
        sizes.disconnect();
        dialog.style.removeProperty('--answers');
    });
});
// A restored pin stays pending until the placement tool checks the current route revision.
const correction = ref<{ along_m: number; revision: string } | null>(null);
const pendingPin = ref<typeof correction.value>(null);
// Even reversing a fade is a new inspection of the public line.
const inspection = ref(0);
const reason = ref('');
const explaining = ref<'reject' | 'remove' | null>(null);
const message = ref<HTMLTextAreaElement>();
let reasonButton: HTMLButtonElement | null = null;
const expires = ref('');
/** A decision is out. The button that sent it only rests (`aria-disabled`), so that it has the focus if it is refused. */
const busy = ref(false);
const error = ref('');
const result = ref('');
const published = shallowRef<Row[]>([]);

interface DecisionDraft {
    reason: string;
    expires: string;
    explaining: 'reject' | 'remove' | null;
    correction: typeof correction.value;
}
const drafts = useDialogDraft<DecisionDraft>(retireDrafts);
let draftKey = '';
// A photo's row number changes when the queue is sorted. Only its UUID follows it.
function decisionKey(row: Row) {
    return row.photo ? 'photo:' + row.photo : row.report ? 'report:' + row.report : 'version:' + row.id;
}
function restore(key: string) {
    draftKey = key;
    const draft = drafts.get(key);
    correction.value = null;
    pendingPin.value = draft?.correction ?? null;
    reason.value = draft?.reason ?? '';
    expires.value = draft?.expires ?? '';
    explaining.value = draft?.explaining ?? null;
}
function movePin(pin: typeof correction.value) {
    pendingPin.value = null;
    correction.value = pin;
}
function retireDrafts() {
    bulk.value = false;
    current.value = null;
    drafts.reset();
    restore('');
}
watch(() => props.reviewViewer, retireDrafts);

function dismiss() {
    if (busy.value) return;
    const pin = correction.value ?? pendingPin.value;
    if (draftKey && (reason.value || expires.value || pin))
        drafts.keep(draftKey, {
            reason: reason.value,
            expires: expires.value,
            explaining: explaining.value,
            correction: pin,
        });
    else drafts.clear(draftKey);
    close();
}
function discard() {
    if (busy.value) return;
    drafts.clear(draftKey);
    close();
}

const search = ref(props.filters.q);
const fieldId = useId();
let timer: ReturnType<typeof setTimeout> | undefined;
let asked = props.filters;
const life = new AbortController();
/** Asks for the queue again. The row that has the focus may be decided by now: on to the field that chooses what to see. */
function reloadQueue() {
    const held = heldVisit([() => field.value, '[data-list-start]']);
    return new Promise<void>((resolve) =>
        router.reload({
            only: ['rows', 'total', 'page', 'pages', 'filters', 'pending_reviews'],
            showProgress: false,
            ...behindTheDoor(),
            onStart: held.onStart,
            onFinish: () => {
                held.onFinish();
                resolve();
            },
        }),
    );
}
async function watchQueue(id: number) {
    const [{ listen }, { createAccountApi }] = await Promise.all([
        import('../../record/updates'),
        import('../../record/api'),
    ]);
    if (life.signal.aborted) return;
    const active = () => !life.signal.aborted && props.reviewViewer === id;
    const retire = () => life.abort();
    const api = createAccountApi({ viewer: { id, current: active, mismatch: retire, refused: async () => retire() } });
    const stop = listen(
        api,
        active,
        async (fresh) => {
            if (!fresh() || busy.value || search.value.trim() !== props.filters.q) return;
            await reloadQueue();
        },
        { viewer: id, cost: () => 1, pollLists: true },
    );
    life.signal.addEventListener('abort', stop, { once: true });
}
onMounted(() => {
    if (props.reviewViewer) void watchQueue(props.reviewViewer);
    if (props.linkedRoute && props.rows[0]) void inspect(props.rows[0]);
});
const cancelTimer = router.on('before', () => clearTimeout(timer));
onBeforeUnmount(() => {
    clearTimeout(timer);
    cancelTimer();
    life.abort();
});
watch(
    () => props.filters,
    (filters) => {
        if (filters.q !== asked.q) search.value = filters.q;
        asked = filters;
    },
);
watch(
    () => props.rows,
    (rows, previous) => {
        // A photo's table key is its page position. Keep the selection attached to its UUID.
        const prior = selected.value.length;
        selected.value = selected.value.flatMap((id) => {
            const old = previous.find((row) => row.id === id);
            const next = rows.find((row) => selectable(row) && (old?.photo ? row.photo === old.photo : row.id === id));
            return next ? [next.id] : [];
        });
        const open = current.value;
        if (
            !busy.value &&
            ((bulk.value && prior !== selected.value.length) ||
                (open &&
                    !rows.some(
                        (row) =>
                            row.status === open.status &&
                            (open.photo
                                ? row.photo === open.photo
                                : open.report
                                  ? row.report === open.report
                                  : row.id === open.id),
                    )))
        ) {
            close();
            result.value = t('admin.reviews.stale');
        }
    },
);

function address(filters: Filters, page = 1) {
    const query = new URLSearchParams();
    if (filters.q) query.set('q', filters.q);
    if (filters.status !== 'pending') query.set('status', filters.status);
    if (filters.sort !== 'created_at') query.set('sort', filters.sort);
    if (filters.dir === 'desc') query.set('dir', filters.dir);
    if (page > 1) query.set('page', String(page));
    return path('/admin/turforslag') + (query.size ? `?${query}` : '');
}
function visit(filters: Partial<Filters>, replace = false) {
    clearTimeout(timer);
    if (filters.q !== undefined) search.value = filters.q;
    result.value = '';
    asked = { ...asked, q: search.value.trim(), ...filters };
    router.get(
        address(asked),
        {},
        {
            replace,
            preserveState: true,
            preserveScroll: true,
            only: ['rows', 'total', 'page', 'pages', 'filters', 'languages', 'pending_reviews'],
            ...behindTheDoor(() => visit(filters, replace)),
        },
    );
}
function typed(event: Event) {
    search.value = (event.target as HTMLInputElement).value;
    clearTimeout(timer);
    timer = setTimeout(() => visit({}, true), 250);
}
function close() {
    if (busy.value) return;
    bulk.value = false;
    current.value = null;
}
/** What went wrong stays in the dialog while it goes, and the next one that opens begins without it. */
function openBulk(decline = false) {
    if (current.value) dismiss();
    restore(decline ? 'decline:' + picked.value.map(decisionKey).sort().join(',') : '');
    declining.value = decline;
    error.value = '';
    bulk.value = true;
}
function failed(status: number) {
    return status === 409 || status === 404
        ? t('admin.reviews.stale')
        : status === 422
          ? t('admin.reviews.invalid')
          : t('admin.reviews.failed');
}
/** Which line a report was made for when that is not the one on the map, and what this means for the report. */
function otherLine({ seen, shown, gone }: NonNullable<Detail['line']>, row: Row) {
    if (gone) return t('admin.reviews.line_gone');
    const versions = seen !== null && shown !== null;
    const what = versions
        ? t('admin.reviews.line_versions', { seen: number(seen), shown: number(shown) })
        : t('admin.reviews.line_changed');
    if (row.status === 'accepted') return `${what} ${t('admin.reviews.line_hidden')}`;
    return row.title === 'privacy' || detail.value?.report?.private
        ? what
        : `${what} ${t('admin.reviews.line_waiting')}`;
}
async function inspect(row: Row) {
    clearTimeout(timer);
    // The browser tells that a dialog is closed after the next key: the list's would take this one with it.
    if (bulk.value) dismiss();
    error.value = '';
    result.value = '';
    current.value = row;
    detail.value = null;
    restore(decisionKey(row) + ':' + row.status);
    reasonButton = null;
    if (row.photo) {
        inspection.value++;
        return;
    }
    const answer = await adminRequest(
        'POST',
        path('/admin/reviews/details'),
        row.report ? { report: row.report } : row.status === 'accepted' ? { published: row.id } : { version: row.id },
        LINE_TIMEOUT_MS,
    );
    if (current.value !== row) return;
    if (answer.status !== 200) error.value = failed(answer.status);
    else detail.value = answer.data as Detail;
}
// The editor may revise an owned submission. For another author keep the version and its credit intact.
async function editCopy(row: Row, adminId: number) {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    const controller = new AbortController();
    const retire = () => controller.abort();
    life.signal.addEventListener('abort', retire, { once: true });
    try {
        const { libraryAccount } = await import('../../route-library/account');
        const session = await libraryAccount(controller.signal, retire);
        if (!session?.current() || session.id !== adminId || life.signal.aborted) throw new Error();
        const reply = await session.api.routes('POST', 'route-plans', {
            copy_id: row.route_id,
            copy_revision: String(row.id),
        });
        if (!session.current() || life.signal.aborted) throw new Error();
        if (reply.status !== 200 || typeof reply.body?.id !== 'string') {
            error.value = failed(reply.status);
            return;
        }
        window.location.assign(path('/rediger-kart') + '#plan=' + encodeURIComponent(reply.body.id));
    } catch {
        error.value = failed(0);
    } finally {
        life.signal.removeEventListener('abort', retire);
        retire();
        busy.value = false;
    }
}
// Only rejection and removal need a message. Opening the field never changes the submission.
function explain(action: 'reject' | 'remove', event: MouseEvent) {
    reasonButton = event.currentTarget as HTMLButtonElement;
    explaining.value = action;
    error.value = '';
    void nextTick(() => {
        message.value?.focus({ preventScroll: true });
        message.value?.closest('.review-decision')?.scrollIntoView({ block: 'nearest' });
    });
}

function cancelReason() {
    explaining.value = null;
    drafts.clear(draftKey);
    reason.value = expires.value = '';
    error.value = '';
    void nextTick(() => reasonButton?.focus());
}

async function decide(action: 'approve' | 'reject' | 'remove' | 'resolve') {
    if (busy.value) return;
    const item = current.value;
    if (!item && !bulk.value) return;
    busy.value = true;
    error.value = '';
    const reasonText = item?.report || action === 'reject' || action === 'remove' ? reason.value.trim() || null : null;
    const endpoint = item?.photo ? 'photos' : item?.report ? 'reports' : 'routes';
    const payload = item?.photo
        ? {
              id: item.photo,
              action,
              reason: reasonText,
              description: item.description,
              ...(action === 'approve' ? correction.value : null),
          }
        : item?.report
          ? { id: item.report, action, reason: reasonText, expires_on: expires.value || null }
          : {
                ids: item ? [item.id] : picked.value.filter((row) => !row.photo).map((row) => row.id),
                photos: item ? undefined : picked.value.flatMap((row) => (row.photo ? [row.photo] : [])),
                descriptions: item
                    ? undefined
                    : picked.value.flatMap((row) => (row.photo ? [row.description ?? ''] : [])),
                action: item ? action : action === 'approve' ? 'approve_selected' : 'reject_selected',
                reason: reasonText,
                published: action === 'remove' ? detail.value?.published : null,
            };
    const answer = await adminRequest('POST', path(`/admin/reviews/${endpoint}`), payload);
    busy.value = false;
    if (answer.status !== 200) {
        error.value = failed(answer.status);
        return;
    }
    discard();
    published.value =
        action === 'approve' && !item?.report && !item?.photo
            ? item
                ? [item]
                : picked.value.filter((row) => !row.photo)
            : [];
    result.value = t(`admin.reviews.done.${action}`);
    if (!item) {
        selected.value = [];
        // The button that opened the dialog goes with what was picked.
        void nextTick(() => field.value?.focus());
    }
    void reloadQueue();
}
</script>

<template>
    <AdminShell :languages="languages">
        <h1>{{ t('admin.reviews.title') }}</h1>
        <Link v-if="linkedRoute" class="admin-link" :href="path('/admin/turforslag') + '?status=all'">{{
            t('admin.reviews.all_routes')
        }}</Link>
        <form v-if="!linkedRoute" class="admin-search review-search" role="search" @submit.prevent="visit({}, true)">
            <div>
                <label :for="`${fieldId}-search`">{{ t('admin.reviews.search') }}</label>
                <input
                    :id="`${fieldId}-search`"
                    :value="search"
                    type="search"
                    name="q"
                    maxlength="100"
                    autocomplete="off"
                    @input="typed"
                />
            </div>
            <div>
                <label :for="`${fieldId}-status`">{{ t('admin.reviews.status') }}</label>
                <select
                    :id="`${fieldId}-status`"
                    ref="field"
                    :value="filters.status"
                    @change="visit({ status: ($event.target as HTMLSelectElement).value })"
                >
                    <option
                        v-for="state in ['pending', 'accepted', 'rejected', 'resolved', 'removed', 'all']"
                        :key="state"
                        :value="state"
                    >
                        {{ t(`admin.reviews.state.${state}`) }}
                    </option>
                </select>
            </div>
            <div v-if="counted !== null" ref="selection" class="review-selection comes" :inert="unpicked">
                <button type="button" data-testid="review-clear" class="btn outline" @click="selected = []">
                    <AppIcon name="x" :size="16" />{{ t('admin.reviews.clear') }}
                </button>
                <button v-if="photosOnly" type="button" class="btn outline" @click="openBulk(true)">
                    {{ t('admin.reviews.decline_selected', { count: number(counted) }) }}
                </button>
                <button type="button" class="btn primary" @click="openBulk()">
                    <AppIcon name="check" :size="18" />{{ t('admin.reviews.bulk', { count: number(counted) }) }}
                </button>
            </div>
        </form>
        <p v-if="canSelect && filters.status === 'pending'" class="case-note">{{ t('admin.reviews.intro') }}</p>
        <p role="status" class="review-result">
            <span>{{ result }}</span>
            <template v-if="result">
                <a
                    v-for="row in published"
                    :key="row.route_id"
                    class="admin-link"
                    :href="path(BROWSER_MAP) + '?r=' + row.route_id"
                    target="_blank"
                    rel="noopener"
                >
                    {{ published.length === 1 ? t('admin.reviews.open_map') : row.title }}
                </a>
            </template>
        </p>
        <button
            v-if="filters.status === 'pending' && (result || !total)"
            class="admin-link"
            type="button"
            @click="visit({ status: 'accepted', q: '' })"
        >
            {{ t('admin.reviews.see_approved') }}
        </button>
        <AdminTable
            v-model:selected="selected"
            :rows="rows"
            :columns="linkedRoute ? columns.map((column) => ({ ...column, sortable: false })) : columns"
            :sort="filters.sort"
            :dir="filters.dir"
            :label="t('admin.reviews.title')"
            :page="page"
            :pages="pages"
            :total="total"
            :empty="linkedRoute ? t('admin.reviews.unavailable') : t('admin.reviews.empty')"
            :href="(page: number) => address(filters, page)"
            :selectable="canSelect ? selectable : undefined"
            :select-label="(row: Row) => t('admin.reviews.select', { title: title(row) })"
            :select-detail="detailOf"
            @sort="
                (sort: string) => visit({ sort, dir: sort === filters.sort && filters.dir === 'asc' ? 'desc' : 'asc' })
            "
        >
            <template #title="{ row }"
                ><button type="button" class="admin-link review-open" @click="inspect(row)">
                    <img
                        v-if="row.photo"
                        :src="path('/admin/reviews/photos/' + row.photo) + '?size=thumbnail'"
                        :alt="row.title ? t('admin.reviews.photo') : ''"
                        loading="lazy"
                        width="52"
                        height="52"
                    />
                    <span class="review-caption">
                        <span>{{ title(row) }}</span>
                        <small v-if="row.place_kind" class="review-marker">
                            <PlaceIcon :kind="row.place_kind" badge />
                            {{ markerOf(row) }}
                        </small>
                        <small v-if="row.description">{{ row.description }}</small>
                    </span>
                </button>
                <small v-if="row.report">{{ t('admin.reviews.report') }}</small>
                <small v-else-if="row.revision" class="review-version">{{
                    t('admin.reviews.version', { n: number(row.revision) })
                }}</small>
            </template>
            <template #username="{ row }">
                <a
                    v-if="row.profile"
                    class="admin-link"
                    :href="path(row.profile)"
                    target="_blank"
                    rel="noopener noreferrer"
                    >@{{ row.username }}</a
                >
                <template v-else>{{ row.username ? '@' + row.username : '—' }}</template>
            </template>
            <template #created_at="{ row }">{{ moment(row.created_at) }}</template>
            <template #status="{ row }">
                <span class="review-status" :data-state="checked(row) ? 'reviewed' : row.status">
                    <AppIcon v-if="checked(row) || row.status === 'accepted'" name="check" :size="16" />
                    <AppIcon v-else-if="row.status === 'pending'" name="clock-3" :size="16" />
                    {{ checked(row) ? t('admin.reviews.checked') : t(`admin.reviews.state.${row.status}`) }}
                </span>
                <small v-if="row.approved_by || row.approved_at" class="review-approval">
                    <template v-if="row.approved_by">@{{ row.approved_by }}</template>
                    <template v-if="row.approved_by && row.approved_at"> · </template>
                    <time v-if="row.approved_at" :datetime="row.approved_at">{{ moment(row.approved_at) }}</time>
                </small>
            </template>
        </AdminTable>
        <AppDialog
            :open="!!current"
            :title="seen?.place_kind ? t('admin.reviews.marker_photo') : seen ? title(seen) : ''"
            class="admin-review"
            :class="{ 'route-review': seen && detail?.route }"
            @close="dismiss"
        >
            <!-- Always there, so that the way out can be told also while the row is being fetched, or could not be. -->
            <span ref="meta" hidden></span>
            <template v-if="seen?.photo">
                <ReviewPhoto
                    :saved="pendingPin"
                    @move="movePin"
                    :key="inspection"
                    :photo="seen.photo"
                    :place-kind="seen.place_kind"
                    :description="seen.description"
                    :route="seen.route_id"
                    :title="title(seen)"
                >
                    <a
                        v-if="seen.profile"
                        class="admin-link"
                        :href="path(seen.profile)"
                        target="_blank"
                        rel="noopener noreferrer"
                        >@{{ seen.username }}</a
                    >
                    <span v-else-if="seen.username">@{{ seen.username }}</span>
                    <span>{{ moment(seen.created_at) }}</span>
                </ReviewPhoto>
                <div v-if="explaining" class="review-decision">
                    <div class="field review-reason">
                        <label for="photo-reason">{{ t('admin.reviews.photo_reason') }}</label>
                        <div class="control">
                            <textarea
                                id="photo-reason"
                                ref="message"
                                v-model="reason"
                                :disabled="busy"
                                maxlength="1000"
                                rows="3"
                                required
                            />
                        </div>
                    </div>
                    <div class="review-actions">
                        <button type="button" class="btn outline" :disabled="busy" @click="cancelReason">
                            {{ t('admin.reviews.cancel') }}
                        </button>
                        <button
                            type="button"
                            class="btn danger"
                            :disabled="!reason.trim()"
                            :aria-disabled="busy"
                            @click="decide('reject')"
                        >
                            {{ t('admin.reviews.reject') }}
                        </button>
                    </div>
                </div>
                <div ref="answers" :hidden="!!explaining" class="review-actions">
                    <button type="button" class="btn outline" :disabled="busy" @click="explain('reject', $event)">
                        {{ t('admin.reviews.reject') }}
                    </button>
                    <button
                        type="button"
                        class="btn primary"
                        :disabled="!!pendingPin"
                        :aria-disabled="busy"
                        @click="decide('approve')"
                    >
                        {{ t(correction === null ? 'admin.reviews.approve' : 'admin.reviews.save_pin') }}
                    </button>
                </div>
            </template>
            <template v-else-if="seen && detail">
                <div class="review-meta">
                    <Link v-if="sender && seen.username" class="admin-link" :href="path(`/admin/brukere/${sender}`)"
                        >@{{ seen.username }}</Link
                    >
                    <span>{{ moment(seen.created_at) }}</span>
                    <span v-if="seen.revision">{{ t('admin.reviews.version', { n: number(seen.revision) }) }}</span>
                    <a
                        v-if="detail.route && detail.published === seen.id"
                        class="admin-link"
                        :href="path(BROWSER_MAP) + '?r=' + seen.route_id"
                        target="_blank"
                        rel="noopener"
                        >{{ t('admin.reviews.open_map') }}</a
                    >
                    <a
                        v-if="detail.canEdit"
                        class="btn primary review-editor"
                        :href="path('/rediger-kart') + '#revision=' + seen.route_id"
                    >
                        <AppIcon name="pencil" :size="16" />{{ t('admin.reviews.edit') }}
                    </a>
                    <button
                        v-else-if="detail.adminId"
                        class="btn outline review-editor"
                        type="button"
                        :aria-disabled="busy"
                        @click="editCopy(seen, detail.adminId)"
                    >
                        <AppIcon name="pencil" :size="16" />{{ t('admin.reviews.copy') }}
                    </button>
                </div>
                <ReviewSnapshot
                    v-if="detail.route"
                    :proposed="detail.route"
                    :previous="detail.previous"
                    :base-revision="detail.base_revision"
                    :tiles-url="tilesUrl"
                >
                    <p v-for="(text, i) in detail.photo_texts ?? []" :key="i" class="review-prose">
                        {{ t('admin.reviews.photo') }} · {{ text }}
                    </p>
                    <p>{{ t('admin.reviews.terms', { version: detail.terms, when: moment(detail.agreed) }) }}</p>
                    <p v-if="seen.approved_by">
                        {{ t('admin.reviews.approved_by', { name: '@' + seen.approved_by }) }}
                    </p>
                    <p v-if="detail.reviewed_at">
                        {{ t('admin.reviews.decided', { when: moment(detail.reviewed_at) }) }}
                    </p>
                    <p v-if="detail.reason" class="review-prose">{{ detail.reason }}</p>
                </ReviewSnapshot>
                <template v-if="detail.report">
                    <p>{{ t('admin.reviews.observed') }} · {{ detail.report.observed_on }}</p>
                    <p class="review-prose">{{ detail.report.message }}</p>
                    <p class="review-checks">
                        {{
                            t(
                                detail.report.private || seen.title === 'privacy'
                                    ? 'admin.reviews.private'
                                    : 'admin.reviews.walkers',
                            )
                        }}
                    </p>
                    <ReportPhotos v-if="detail.report.photo_ids?.length" review :ids="detail.report.photo_ids" />
                    <template v-if="detail.report.lon !== null && detail.report.lat !== null">
                        <PreviewMap
                            :points="[]"
                            :first="0"
                            :last="0"
                            :places="[
                                {
                                    lon: detail.report.lon,
                                    lat: detail.report.lat,
                                    kind: seen.title === 'danger' ? 'danger' : 'caution',
                                    name: null,
                                    note: null,
                                },
                            ]"
                            :tiles-url="tilesUrl"
                            :label="title(seen)"
                        />
                        <p>
                            {{ number(detail.report.lat, { maximumFractionDigits: 6 }) }}° ·
                            {{ number(detail.report.lon, { maximumFractionDigits: 6 }) }}°
                        </p>
                    </template>
                    <a
                        class="admin-link"
                        :href="path(BROWSER_MAP) + '?r=' + seen.route_id"
                        target="_blank"
                        rel="noopener"
                        >{{ t('admin.reviews.open_map') }}</a
                    >
                    <p v-if="detail.line" class="review-warning">{{ otherLine(detail.line, seen) }}</p>
                    <p v-if="detail.report.expires_on">
                        {{ t('admin.reviews.expires') }} · {{ detail.report.expires_on }}
                    </p>
                    <label
                        v-if="
                            seen.status === 'pending' &&
                            seen.title !== 'privacy' &&
                            !detail.report?.private &&
                            !detail.line
                        "
                        >{{ t('admin.reviews.expires')
                        }}<input
                            type="date"
                            :value="expires"
                            @input="expires = ($event.target as HTMLInputElement).value"
                    /></label>
                    <p v-if="detail.reviewed_at" class="case-note">
                        {{ t('admin.reviews.decided', { when: moment(detail.reviewed_at) }) }}
                    </p>
                    <p v-if="detail.reason" class="review-prose">{{ detail.reason }}</p>
                </template>
                <p v-if="seen.reports_lost" class="review-warning">
                    {{ t('admin.reviews.reports_lost', { count: number(seen.reports_lost) }) }}
                </p>
                <div
                    class="review-decision"
                    v-if="
                        seen.status === 'pending' ||
                        (detail.published && seen.status !== 'removed') ||
                        (seen.report && seen.status === 'accepted')
                    "
                >
                    <div v-if="seen.report && !explaining" class="field review-reason">
                        <label for="report-reply">{{ t('admin.reviews.reply') }}</label>
                        <div class="control">
                            <textarea id="report-reply" v-model="reason" :disabled="busy" maxlength="1000" rows="3" />
                        </div>
                    </div>
                    <template v-if="explaining">
                        <div class="field review-reason comes">
                            <div class="review-label">
                                <label for="review-reason"
                                    ><AppIcon name="mail" :size="17" />{{ t('admin.reviews.reason') }}</label
                                >
                                <small aria-hidden="true">{{ number(reason.length) }} / {{ number(1000) }}</small>
                            </div>
                            <div class="control">
                                <textarea
                                    id="review-reason"
                                    ref="message"
                                    :value="reason"
                                    @input="reason = ($event.target as HTMLTextAreaElement).value"
                                    :disabled="busy"
                                    :placeholder="
                                        explaining === 'reject'
                                            ? t('admin.reviews.why_reject')
                                            : t('admin.reviews.why_remove')
                                    "
                                    :aria-describedby="detail.hasNewer ? 'review-newer' : undefined"
                                    maxlength="1000"
                                    rows="2"
                                    required
                                />
                            </div>
                            <p v-if="detail.hasNewer" id="review-newer" class="review-warning">
                                {{ t('admin.reviews.remove_newer') }}
                            </p>
                        </div>
                        <div class="review-actions comes">
                            <button type="button" class="btn outline" :disabled="busy" @click="cancelReason">
                                {{ t('admin.reviews.cancel') }}
                            </button>
                            <button
                                type="button"
                                class="btn danger"
                                :disabled="!reason.trim()"
                                :aria-disabled="busy"
                                @click="decide(explaining)"
                            >
                                {{ explaining === 'reject' ? t('admin.reviews.reject') : t('admin.reviews.remove') }}
                            </button>
                        </div>
                    </template>
                    <div :hidden="!!explaining" class="review-actions">
                        <template v-if="seen.status === 'pending'">
                            <button
                                v-if="
                                    !seen.report ||
                                    (seen.title !== 'privacy' && !detail.report?.private && !detail.line)
                                "
                                type="button"
                                class="btn primary"
                                :aria-disabled="busy"
                                @click="decide('approve')"
                            >
                                {{ t('admin.reviews.approve') }}
                            </button>
                            <button
                                type="button"
                                class="btn outline"
                                :disabled="busy"
                                @click="explain('reject', $event)"
                            >
                                {{ t('admin.reviews.reject') }}
                            </button>
                        </template>
                        <button
                            v-if="seen.report && ['pending', 'accepted'].includes(seen.status)"
                            type="button"
                            class="btn outline"
                            :aria-disabled="busy"
                            @click="decide('resolve')"
                        >
                            {{ t(seen.status === 'accepted' ? 'admin.reviews.close_report' : 'admin.reviews.resolve') }}
                        </button>
                        <button
                            v-if="detail.published && seen.status !== 'removed'"
                            type="button"
                            class="btn outline"
                            :disabled="busy"
                            @click="explain('remove', $event)"
                        >
                            {{ t('admin.reviews.remove') }}
                        </button>
                    </div>
                </div>
            </template>
            <SaidLine
                :text="seen && !seen.photo && !detail && !error && t('admin.reviews.loading')"
                role="status"
                class="inert:absolute"
            />
            <SaidLine :text="error" role="alert" />
        </AppDialog>
        <AppDialog
            :open="bulk"
            :title="
                t(declining ? 'admin.reviews.decline_selected' : 'admin.reviews.bulk', {
                    count: number(approving?.length ?? 0),
                })
            "
            @close="dismiss"
        >
            <p v-if="!declining && approving?.some((row) => !row.reviewed)" class="review-warning">
                {{ t('admin.reviews.direct') }}
            </p>
            <ul ref="picks" class="review-picks">
                <li v-for="row in approving ?? []" :key="row.id">
                    <img
                        v-if="row.photo"
                        :src="path('/admin/reviews/photos/' + row.photo) + '?size=thumbnail'"
                        :alt="row.title ? t('admin.reviews.photo') : ''"
                    />
                    <strong>{{ title(row) }}</strong>
                    <small>
                        <template v-if="row.username">@{{ row.username }}</template>
                        <template v-if="row.revision"
                            >{{ row.username ? ' · ' : ''
                            }}{{ t('admin.reviews.version', { n: number(row.revision) }) }}</template
                        >
                    </small>
                    <small v-if="row.description">{{ row.description }}</small>
                    <span v-if="row.reports_lost" class="review-warning">{{
                        t('admin.reviews.reports_lost', { count: number(row.reports_lost) })
                    }}</span>
                </li>
            </ul>
            <div v-if="declining" class="field review-reason">
                <label for="photo-reason">{{ t('admin.reviews.photo_reason') }}</label>
                <div class="control">
                    <textarea id="photo-reason" v-model="reason" :disabled="busy" maxlength="1000" rows="3" required />
                </div>
            </div>
            <SaidLine :text="error" role="alert" />
            <div class="review-actions">
                <button type="button" class="btn outline" :disabled="busy" @click="discard">
                    {{ t('admin.reviews.cancel') }}
                </button>
                <button
                    type="button"
                    class="btn"
                    :class="declining ? 'danger' : 'primary'"
                    :disabled="!picked.length || (declining && (!photosOnly || !reason.trim()))"
                    :aria-disabled="busy"
                    @click="decide(declining ? 'reject' : 'approve')"
                >
                    {{ t(declining ? 'admin.reviews.reject' : 'admin.reviews.approve') }}
                </button>
            </div>
        </AppDialog>
    </AdminShell>
</template>
