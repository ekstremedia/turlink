<script setup lang="ts">
// The log names changed fields. A review opens the version that action concerned, fetched only on request.
import '../../../css/admin-reviews.css';
import { Link } from '@inertiajs/vue3';
import { computed, onBeforeUnmount, shallowRef, useTemplateRef } from 'vue';
import type { AuthProps } from '../../account';
import { useAdminDates } from '../../admin';
import { adminRequest, LINE_TIMEOUT_MS } from '../../admin-requests';
import AdminShell from '../../components/admin/AdminShell.vue';
import AdminTable from '../../components/admin/AdminTable.vue';
import type { Proposal } from '../../route-library/revision-diff';
import AppDialog from '../../components/ui/AppDialog.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeaving } from '../../motion';

/** One change. A username is null when that account has since been deleted. */
interface Entry {
    id: number;
    created_at: string;
    action: string;
    admin_id: number;
    admin: string | null;
    user_id: number | null;
    account: string | null;
    fields: string[];
    route_title?: string;
    revision?: number;
}

/** A historical snapshot is read-only, including any earlier version used in the review. */
interface Detail {
    route: Proposal;
    previous: Proposal | null;
    base_revision?: number | null;
    terms: string;
    agreed: string;
    reason: string | null;
}

defineProps<
    {
        languages: LanguageLink[];
        rows: Entry[];
        total: number;
        page: number;
        pages: number;
        tilesUrl: string;
    } & AuthProps
>();

const i18n = useI18n();
const { t, path, number } = i18n;
const { moment } = useAdminDates();
const ReviewSnapshot = shallowRef<typeof import('../../components/admin/ReviewSnapshot.vue').default>();
const current = shallowRef<{ row: Entry; detail?: Detail; error?: string }>();
/** What the dialog shows: the row that is open, and as it closes the last one, until it has eased out. */
const { shown: seen } = useLeaving(() => current.value, useTemplateRef<HTMLElement>('meta'));

function close() {
    current.value = undefined;
}
onBeforeUnmount(close);

async function inspect(row: Entry) {
    // A second opening of the same row must ignore a delayed answer to the first.
    const opening = { row };
    current.value = opening;
    const [answer, snapshot] = await Promise.all([
        adminRequest('POST', path('/admin/reviews/details'), { action: row.id }, LINE_TIMEOUT_MS),
        import('../../components/admin/ReviewSnapshot.vue').catch(() => null),
    ]);
    if (current.value !== opening) return;
    if (answer.status !== 200 || !answer.data.route || !snapshot) {
        const unavailable = answer.status === 404 || answer.status === 409;
        current.value = { row, error: unavailable ? t('admin.reviews.unavailable') : t('admin.reviews.failed') };
        return;
    }
    ReviewSnapshot.value = snapshot.default;
    current.value = { row, detail: answer.data as Detail };
}

const columns = computed(() => [
    { key: 'when', label: t('admin.log.when') },
    { key: 'who', label: t('admin.log.who'), typed: true },
    { key: 'what', label: t('admin.log.what') },
    { key: 'account', label: t('admin.log.account'), typed: true },
    { key: 'fields', label: t('admin.log.fields'), typed: true },
]);

/** A field's name as the forms call it, or as the log does; as stored if neither has a word for it. */
function field(name: string) {
    const key = [`account.field.${name}`, `admin.log.field.${name}`].find((key) => i18n.has(key));
    return key ? t(key) : name;
}
const address = (page: number) => path('/admin/logg') + (page > 1 ? `?page=${page}` : '');
</script>

<template>
    <AdminShell :languages="languages">
        <h1>{{ t('admin.log.title') }}</h1>
        <p class="case-note">{{ t('admin.log.intro') }}</p>
        <AdminTable
            :label="t('admin.log.title')"
            :columns="columns"
            :rows="rows"
            :total="total"
            :page="page"
            :pages="pages"
            :href="address"
            :empty="t('admin.log.empty')"
        >
            <template #when="{ row }">{{ moment(row.created_at) }}</template>
            <template #who="{ row }">
                <template v-if="row.admin">@{{ row.admin }}</template>
                <template v-else>{{ t('admin.log.deleted', { id: row.admin_id }) }}</template>
            </template>
            <template #what="{ row }">{{ t(`admin.action.${row.action}`) }}</template>
            <template #account="{ row }">
                <Link v-if="row.account" class="admin-link" :href="path(`/admin/brukere/${row.user_id}`)">
                    @{{ row.account }}
                </Link>
                <template v-else-if="row.user_id !== null">{{ t('admin.log.deleted', { id: row.user_id }) }}</template>
            </template>
            <template #fields="{ row }">
                <button
                    v-if="row.route_title"
                    type="button"
                    class="admin-link review-open"
                    data-testid="log-route"
                    aria-haspopup="dialog"
                    @click="inspect(row)"
                >
                    <span>
                        {{ row.route_title }}
                        <small v-if="row.revision">
                            · {{ t('admin.reviews.version', { n: number(row.revision) }) }}</small
                        >
                    </span>
                </button>
                <div v-if="row.fields.length">{{ row.fields.map(field).join(', ') }}</div>
            </template>
        </AdminTable>
        <AppDialog
            :open="!!current"
            :title="seen?.row.route_title ?? ''"
            class="admin-review"
            :class="{ 'route-review': !!seen?.detail }"
            @close="close"
        >
            <template v-if="seen">
                <div ref="meta" class="review-meta">
                    <span>{{ moment(seen.row.created_at) }}</span>
                    <span v-if="seen.row.admin">@{{ seen.row.admin }}</span>
                    <span v-else>{{ t('admin.log.deleted', { id: seen.row.admin_id }) }}</span>
                    <strong>{{ t(`admin.action.${seen.row.action}`) }}</strong>
                    <Link
                        v-if="seen.row.user_id && seen.row.account"
                        class="admin-link"
                        :href="path(`/admin/brukere/${seen.row.user_id}`)"
                        >@{{ seen.row.account }}</Link
                    >
                    <span v-else-if="!seen.row.account && seen.row.user_id !== null">{{
                        t('admin.log.deleted', { id: seen.row.user_id })
                    }}</span>
                    <span v-if="seen.row.revision">{{
                        t('admin.reviews.version', { n: number(seen.row.revision) })
                    }}</span>
                </div>
                <component
                    v-if="seen.detail && ReviewSnapshot"
                    :is="ReviewSnapshot"
                    :proposed="seen.detail.route"
                    :previous="seen.detail.previous"
                    :base-revision="seen.detail.base_revision"
                    :tiles-url="tilesUrl"
                >
                    <p>
                        {{
                            t('admin.reviews.terms', {
                                version: seen.detail.terms,
                                when: moment(seen.detail.agreed),
                            })
                        }}
                    </p>
                    <p v-if="seen.detail.reason" class="review-prose">{{ seen.detail.reason }}</p>
                </component>
                <p v-else-if="seen.error" role="alert">{{ seen.error }}</p>
            </template>
            <SaidLine
                :text="seen && !seen.detail && !seen.error && t('admin.reviews.loading')"
                role="status"
                class="inert:absolute"
            />
        </AppDialog>
    </AdminShell>
</template>
