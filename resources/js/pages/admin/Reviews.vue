<script setup lang="ts">
// Inspect a submission, a public version reached from the map, or a report. Fetch each snapshot on demand.
import '../../../css/admin-reviews.css';
import { Link, router } from '@inertiajs/vue3';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useAdminDates } from '../../admin';
import { adminRequest, LINE_TIMEOUT_MS } from '../../admin-requests';
import AdminShell from '../../components/admin/AdminShell.vue';
import AdminTable from '../../components/admin/AdminTable.vue';
import PreviewMap from '../../route-library/PreviewMap.vue';
import type { Proposal } from '../../route-library/revision-diff';
import ReviewSnapshot from '../../components/admin/ReviewSnapshot.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import AppDialog from '../../components/ui/AppDialog.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeaving } from '../../motion';

interface Row {
    id: number;
    report: string | null;
    route_id: string;
    revision: number | null;
    title: string;
    username: string | null;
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
    terms: string;
    agreed: string;
    report?: {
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
    kind: 'reports' | 'routes';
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
}>();
const { t, path, number } = useI18n();
const { moment } = useAdminDates();
const reports = computed(() => props.filters.kind === 'reports');
const columns = computed(() => [
    {
        key: 'title',
        label: reports.value ? t('admin.reviews.report') : t('admin.reviews.route'),
        typed: true,
        sortable: true,
    },
    { key: 'username', label: t('admin.reviews.sender'), typed: true, sortable: true },
    { key: 'created_at', label: t('admin.reviews.sent'), sortable: true },
    { key: 'status', label: t('admin.reviews.status'), sortable: true },
]);
const selected = ref<number[]>([]);
const title = (row: Row) => (row.report ? t(`admin.reviews.category.${row.title}`) : row.title);
const selectable = (row: Row) => !row.report && row.status === 'pending';
const checked = (row: Row) => selectable(row) && row.reviewed;
const picked = computed(() => props.rows.filter((row) => selectable(row) && selected.value.includes(row.id)));
const canSelect = computed(() => !reports.value && props.rows.some(selectable));
const bulk = ref(false);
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
const reason = ref('');
const explaining = ref<'reject' | 'remove' | null>(null);
const message = ref<HTMLTextAreaElement>();
let reasonButton: HTMLButtonElement | null = null;
const expires = ref('');
const busy = ref(false);
const error = ref('');
const result = ref('');
const published = shallowRef<Row[]>([]);

const search = ref(props.filters.q);
let timer: ReturnType<typeof setTimeout> | undefined;
let asked = props.filters;
const life = new AbortController();
onMounted(() => {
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
    (rows) => {
        selected.value = selected.value.filter((id) => rows.some((row) => row.id === id && selectable(row)));
    },
);

function address(filters: Filters, page = 1) {
    const query = new URLSearchParams();
    if (filters.kind === 'reports') query.set('kind', filters.kind);
    if (filters.q) query.set('q', filters.q);
    if (filters.status !== 'pending') query.set('status', filters.status);
    if (filters.sort !== 'created_at') query.set('sort', filters.sort);
    if (filters.dir === 'desc') query.set('dir', filters.dir);
    if (page > 1) query.set('page', String(page));
    return path('/admin/reviews') + (query.size ? `?${query}` : '');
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
function openBulk() {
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
    return row.title === 'privacy' ? what : `${what} ${t('admin.reviews.line_waiting')}`;
}
async function inspect(row: Row) {
    clearTimeout(timer);
    error.value = '';
    result.value = '';
    current.value = row;
    detail.value = null;
    reason.value = '';
    explaining.value = null;
    reasonButton = null;
    expires.value = '';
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
        window.location.assign(path('/gpx') + '#plan=' + encodeURIComponent(reply.body.id));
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
    reason.value = '';
    error.value = '';
    void nextTick(() => reasonButton?.focus());
}

async function decide(action: 'approve' | 'reject' | 'remove' | 'resolve') {
    if (busy.value) return;
    const item = current.value;
    if (!item && !bulk.value) return;
    busy.value = true;
    error.value = '';
    const reasonText = action === 'reject' || action === 'remove' ? reason.value.trim() : null;
    const endpoint = item?.report ? 'reports' : 'routes';
    const payload = item?.report
        ? { id: item.report, action, reason: reasonText, expires_on: expires.value || null }
        : {
              ids: item ? [item.id] : selected.value,
              action: !item && action === 'approve' ? 'approve_selected' : action,
              reason: reasonText,
              published: action === 'remove' ? detail.value?.published : null,
          };
    const answer = await adminRequest('POST', path(`/admin/reviews/${endpoint}`), payload);
    busy.value = false;
    if (answer.status !== 200) {
        error.value = failed(answer.status);
        return;
    }
    close();
    published.value = action === 'approve' && !item?.report ? (item ? [item] : picked.value) : [];
    result.value = t(`admin.reviews.done.${action}`);
    if (!item) {
        selected.value = [];
        // The button that opened the dialog goes with what was picked.
        void nextTick(() => field.value?.focus());
    }
    router.reload({ only: ['rows', 'total', 'page', 'pages', 'filters', 'pending_reviews'] });
}
</script>

<template>
    <AdminShell :languages="languages">
        <h1>{{ t('admin.reviews.title') }}</h1>
        <Link v-if="linkedRoute" class="admin-link" :href="path('/admin/reviews') + '?status=all'">{{
            t('admin.reviews.all_routes')
        }}</Link>
        <div v-else class="admin-choices" role="group" :aria-label="t('admin.reviews.queue')">
            <button type="button" :aria-pressed="!reports" @click="visit({ kind: 'routes', status: 'pending', q: '' })">
                {{ t('admin.reviews.routes') }}
            </button>
            <button type="button" :aria-pressed="reports" @click="visit({ kind: 'reports', status: 'pending', q: '' })">
                {{ t('admin.reviews.reports') }}
            </button>
        </div>
        <form v-if="!linkedRoute" class="admin-search review-search" role="search" @submit.prevent="visit({}, true)">
            <input
                :value="search"
                type="search"
                name="q"
                maxlength="100"
                autocomplete="off"
                :aria-label="t('admin.reviews.search')"
                :placeholder="t('admin.reviews.search')"
                @input="typed"
            />
            <select
                ref="field"
                :aria-label="t('admin.reviews.status')"
                :value="filters.status"
                @change="visit({ status: ($event.target as HTMLSelectElement).value })"
            >
                <option
                    v-for="state in ['pending', 'accepted', 'rejected', reports ? 'resolved' : 'removed', 'all']"
                    :key="state"
                    :value="state"
                >
                    {{ t(`admin.reviews.state.${state}`) }}
                </option>
            </select>
            <div v-if="counted !== null" ref="selection" class="review-selection comes" :inert="unpicked">
                <button type="button" data-testid="review-clear" class="btn outline" @click="selected = []">
                    <AppIcon name="x" :size="16" />{{ t('admin.reviews.clear') }}
                </button>
                <button type="button" class="btn primary" @click="openBulk">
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
                    :href="path('/map') + '?r=' + row.route_id"
                    target="_blank"
                    rel="noopener"
                >
                    {{ published.length === 1 ? t('admin.reviews.open_map') : row.title }}
                </a>
            </template>
        </p>
        <button
            v-if="!reports && filters.status === 'pending' && (result || !total)"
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
            :select-label="(row: Row) => t('admin.reviews.select', { title: row.title })"
            @sort="
                (sort: string) => visit({ sort, dir: sort === filters.sort && filters.dir === 'asc' ? 'desc' : 'asc' })
            "
        >
            <template #title="{ row }"
                ><button type="button" class="admin-link review-open" @click="inspect(row)">{{ title(row) }}</button>
                <small v-if="row.revision">{{ t('admin.reviews.version', { n: number(row.revision) }) }}</small>
            </template>
            <template #username="{ row }">{{ row.username ? '@' + row.username : '—' }}</template>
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
            :title="seen ? title(seen) : ''"
            class="admin-review"
            :class="{ 'route-review': seen && detail?.route }"
            @close="close"
        >
            <!-- Always there, so that the way out can be told also while the row is being fetched, or could not be. -->
            <span ref="meta" hidden></span>
            <template v-if="seen && detail">
                <div class="review-meta">
                    <Link v-if="sender && seen.username" class="admin-link" :href="path(`/admin/users/${sender}`)"
                        >@{{ seen.username }}</Link
                    >
                    <span>{{ moment(seen.created_at) }}</span>
                    <span v-if="seen.revision">{{ t('admin.reviews.version', { n: number(seen.revision) }) }}</span>
                    <a
                        v-if="detail.route && detail.published === seen.id"
                        class="admin-link"
                        :href="path('/map') + '?r=' + seen.route_id"
                        target="_blank"
                        rel="noopener"
                        >{{ t('admin.reviews.open_map') }}</a
                    >
                    <a
                        v-if="detail.canEdit"
                        class="btn primary review-editor"
                        :href="path('/gpx') + '#revision=' + seen.route_id"
                    >
                        <AppIcon name="pencil" :size="16" />{{ t('admin.reviews.edit') }}
                    </a>
                    <button
                        v-else-if="detail.adminId"
                        class="btn outline review-editor"
                        type="button"
                        :disabled="busy"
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
                    <a class="admin-link" :href="path('/map') + '?r=' + seen.route_id" target="_blank" rel="noopener">{{
                        t('admin.reviews.open_map')
                    }}</a>
                    <p v-if="detail.line" class="review-warning">{{ otherLine(detail.line, seen) }}</p>
                    <p v-if="seen.title === 'privacy'" class="review-checks">{{ t('admin.reviews.private') }}</p>
                    <p v-if="detail.report.expires_on">
                        {{ t('admin.reviews.expires') }} · {{ detail.report.expires_on }}
                    </p>
                    <label v-if="seen.status === 'pending' && seen.title !== 'privacy' && !detail.line"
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
                                :disabled="busy || !reason.trim()"
                                @click="decide(explaining)"
                            >
                                {{ explaining === 'reject' ? t('admin.reviews.reject') : t('admin.reviews.remove') }}
                            </button>
                        </div>
                    </template>
                    <div :hidden="!!explaining" class="review-actions">
                        <template v-if="seen.status === 'pending'">
                            <button
                                v-if="!seen.report && !reviewed(seen)"
                                type="button"
                                class="btn primary"
                                :disabled="busy"
                                @click="decide('review')"
                            >
                                {{ t('admin.reviews.mark') }}
                            </button>
                            <button
                                v-else-if="!seen.report || (seen.title !== 'privacy' && !detail.line)"
                                type="button"
                                class="btn primary"
                                :disabled="busy"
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
                            :disabled="busy"
                            @click="decide('resolve')"
                        >
                            {{ t('admin.reviews.resolve') }}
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
            <p v-else-if="!error" role="status">{{ t('admin.reviews.loading') }}</p>
            <SaidLine :text="error" role="alert" />
        </AppDialog>
        <AppDialog
            :open="bulk"
            :title="t('admin.reviews.bulk', { count: number(approving?.length ?? 0) })"
            @close="close"
        >
            <p v-if="approving?.some((row) => !row.reviewed)" class="review-warning">
                {{ t('admin.reviews.direct') }}
            </p>
            <ul ref="picks" class="review-picks">
                <li v-for="row in approving ?? []" :key="row.id">
                    <strong>{{ row.title }}</strong>
                    <small
                        ><template v-if="row.username">@{{ row.username }} · </template
                        >{{ t('admin.reviews.version', { n: number(row.revision!) }) }}</small
                    >
                    <span v-if="row.reports_lost" class="review-warning">{{
                        t('admin.reviews.reports_lost', { count: number(row.reports_lost) })
                    }}</span>
                </li>
            </ul>
            <SaidLine :text="error" role="alert" />
            <div class="review-actions">
                <button type="button" class="btn outline" :disabled="busy" @click="close">
                    {{ t('admin.reviews.cancel') }}
                </button>
                <button type="button" class="btn primary" :disabled="busy || !picked.length" @click="decide('approve')">
                    {{ t('admin.reviews.approve') }}
                </button>
            </div>
        </AppDialog>
    </AdminShell>
</template>
