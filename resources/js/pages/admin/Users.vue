<script setup lang="ts">
// The users table of `/admin`. The search, the filter, the order and the page are all in the address, which the server
// reads: a reload, Back and a copied link show the same list. A change here visits the new address and asks for no more
// than what changes.
//
// Each row has a menu with what can be done to its account (`AccountMenu.vue`, `AccountActions.vue`), and the accounts
// ticked can be deleted together, once their number has been typed. Both come back to this list as it was. Only what is
// on the screen is ever selected: an account that leaves the list leaves the selection.
import { Link, router, useForm } from '@inertiajs/vue3';
import { computed, onBeforeUnmount, ref, useId, useTemplateRef, watch } from 'vue';
import { errorText, focusFirstInvalid, heldVisit, type AuthProps } from '../../account';
import { behindTheDoor } from '../../admin-requests';
import AccountActions from '../../components/admin/AccountActions.vue';
import AccountMenu from '../../components/admin/AccountMenu.vue';
import AdminShell from '../../components/admin/AdminShell.vue';
import AdminTable from '../../components/admin/AdminTable.vue';
import TextField from '../../components/TextField.vue';
import AppDialog from '../../components/ui/AppDialog.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeaving } from '../../motion';
import { isEditable, useAdminDates, usePinnedHeight, type Account } from '../../admin';

type SortKey = 'name' | 'username' | 'email' | 'created' | 'last_seen' | 'trips' | 'status';
type Direction = 'asc' | 'desc';

const FILTERS = ['all', 'new', 'active', 'banned', 'admins'] as const;

/** How long the typing rests before the search is sent, in milliseconds. */
const TYPING = 300;

const props = defineProps<
    {
        languages: LanguageLink[];
        rows: Account[];
        total: number;
        page: number;
        pages: number;
        filters: { q: string; filter: (typeof FILTERS)[number]; sort: SortKey; dir: Direction };
    } & AuthProps
>();

const i18n = useI18n();
const { t, path, number } = i18n;
const { day, moment } = useAdminDates();

/** The direction a column starts in: names from A, dates from the newest, counts from the most (as the server has it). */
const natural = (sort: SortKey): Direction => (['created', 'last_seen', 'trips'].includes(sort) ? 'desc' : 'asc');

const search = ref(props.filters.q);
const searchId = useId();
/** The list last asked for. It is ahead of `filters` until the answer is here, and the next choice builds on it. */
const asked = ref({ ...props.filters });
let timer: ReturnType<typeof setTimeout> | undefined;

watch(
    () => props.filters,
    (filters) => {
        // Another search than the one asked for: the address changed by itself (Back). The field takes it, and what was
        // waiting to be sent goes. An answer to what was asked never overwrites what is being typed.
        if (filters.q !== asked.value.q) {
            clearTimeout(timer);
            search.value = filters.q;
        }
        asked.value = { ...filters };
    },
);
// A link followed while the typing rests must not be overtaken by the search a moment later.
const unlisten = router.on('before', () => clearTimeout(timer));
onBeforeUnmount(() => {
    unlisten();
    clearTimeout(timer);
});

/** The address of a page of a list. What is the default is left out. */
function address({ q, filter, sort, dir }: typeof props.filters, page = 1) {
    const query = new URLSearchParams();
    if (q) query.set('q', q);
    if (filter !== 'all') query.set('filter', filter);
    if (sort !== 'created') query.set('sort', sort);
    if (dir !== natural(sort)) query.set('dir', dir);
    if (page > 1) query.set('page', String(page));
    const text = query.toString();
    return path('/admin/brukere') + (text && `?${text}`);
}

/** Asks for the first page of the list with `choice`, and with what the search field holds now. */
function visit(choice: Partial<typeof props.filters> = {}, replace = false) {
    clearTimeout(timer);
    asked.value = { ...asked.value, q: search.value.trim(), ...choice };
    router.get(
        address(asked.value),
        {},
        {
            replace,
            preserveState: true,
            preserveScroll: true,
            only: ['rows', 'total', 'page', 'pages', 'filters', 'languages'],
            ...behindTheDoor(() => visit(choice, replace)),
        },
    );
}

/**
 * A search as it is typed replaces the address, so that Back does not step through the letters. The field is `:value` and
 * `@input`, not `v-model`: the virtual DOM's `v-model` would add its code to the entry every page loads.
 */
function typed(event: Event) {
    search.value = (event.target as HTMLInputElement).value;
    clearTimeout(timer);
    timer = setTimeout(() => visit({}, true), TYPING);
}

function sortBy(key: string) {
    const sort = key as SortKey;
    const turned = asked.value.dir === 'asc' ? 'desc' : 'asc';
    visit({ sort, dir: sort === asked.value.sort ? turned : natural(sort) });
}

const columns = computed(() => [
    { key: 'name', label: t('account.field.name'), sortable: true, typed: true },
    { key: 'username', label: t('account.field.username'), sortable: true, typed: true },
    { key: 'email', label: t('account.field.email'), sortable: true, typed: true },
    { key: 'created', label: t('admin.users.created'), sortable: true },
    { key: 'last_seen', label: t('admin.users.last_seen'), sortable: true },
    { key: 'trips', label: t('admin.users.trips'), sortable: true, numeric: true },
    { key: 'status', label: t('admin.users.status'), sortable: true },
    { key: 'menu', label: t('admin.user.actions') },
]);

const actions = useTemplateRef('actions');

const selected = ref<number[]>([]);
watch(
    () => props.rows,
    (rows) => (selected.value = selected.value.filter((id) => rows.some((row) => row.id === id))),
);
const selection = useTemplateRef<HTMLElement>('selection');
const { shown: ticked, leaving } = useLeaving(
    () => selected.value.length,
    selection,
    // "Clear" goes with what was ticked. Here the next choice begins.
    () => document.querySelector<HTMLElement>('thead [data-select] input'),
);

// What gets the focus is scrolled clear of the bar, however many rows its buttons need (WCAG 2.4.11).
usePinnedHeight(selection, '--selection', () => document.documentElement);

/**
 * The usernames the dialog says it deletes, in the table's order: those it was opened for, also
 * while it fades once they are gone.
 */
const names = ref<string[]>([]);
const deleting = ref(false);
const deletion = useForm({ ids: [] as number[], count: '' });

function askToDelete() {
    // After a successful visit Inertia's reset would restore the last count.
    deletion.count = '';
    deletion.clearErrors();
    deletion.ids = [...selected.value];
    names.value = props.rows.filter((row) => selected.value.includes(row.id)).map((row) => row.username);
    deleting.value = true;
}

function deleteSelected() {
    if (deletion.processing) return;
    // The same refusal twice is said twice.
    deletion.clearErrors();
    deletion.delete(path('/admin/users'), {
        preserveScroll: true,
        // The button that opened the dialog goes with the accounts: on to the line that says how many are left.
        ...heldVisit(['[data-list-start]']),
        ...behindTheDoor(deleteSelected),
        onSuccess: () => (deleting.value = false),
        onError: focusFirstInvalid,
    });
}
</script>

<template>
    <AdminShell :languages="languages">
        <h1>{{ t('admin.users.title') }}</h1>
        <Link class="btn primary admin-new" :href="path('/admin/brukere/ny')">{{ t('admin.users.create') }}</Link>
        <form class="admin-search" role="search" @submit.prevent="visit({}, true)">
            <label :for="searchId">{{ t('admin.users.search') }}</label>
            <input
                :id="searchId"
                :value="search"
                type="search"
                name="q"
                maxlength="100"
                autocomplete="off"
                @input="typed"
            />
        </form>
        <div class="admin-choices" role="group" :aria-label="t('admin.filter.label')">
            <button
                v-for="filter in FILTERS"
                :key="filter"
                type="button"
                :data-filter="filter"
                :aria-pressed="filters.filter === filter"
                @click="visit({ filter })"
            >
                {{ t(`admin.filter.${filter}`) }}
            </button>
        </div>
        <AdminTable
            :label="t('admin.users.title')"
            :columns="columns"
            :rows="rows"
            :total="total"
            :page="page"
            :pages="pages"
            :href="(to: number) => address(asked, to)"
            :empty="t('admin.users.empty')"
            :sort="filters.sort"
            :dir="filters.dir"
            v-model:selected="selected"
            :selectable="isEditable"
            :select-label="(row: Account) => t('admin.users.select', { username: `@${row.username}` })"
            @sort="sortBy"
        >
            <template #name="{ row }">
                <Link class="admin-link" :href="path(`/admin/brukere/${row.id}`)">{{ row.name }}</Link>
            </template>
            <template #username="{ row }">@{{ row.username }}</template>
            <template #email="{ row }">{{ row.email }}</template>
            <template #created="{ row }">{{ day(row.created_at) }}</template>
            <template #last_seen="{ row }">{{
                row.last_seen_at ? moment(row.last_seen_at) : t('admin.users.never')
            }}</template>
            <template #trips="{ row }">{{ number(row.trips) }}</template>
            <template #status="{ row }">
                <span class="admin-status" :data-status="row.status">{{ t(`admin.status.${row.status}`) }}</span>
            </template>
            <template #menu="{ row }">
                <AccountMenu :account="row" @choose="(action) => actions?.run(action, row)" />
            </template>
        </AdminTable>
        <!-- Under the table and held at the bottom of the screen: above it, the first tick would push the rows down. -->
        <div v-if="ticked" ref="selection" class="admin-selection comes from-below" :inert="leaving">
            <button type="button" class="btn danger" data-action="delete-selected" @click="askToDelete">
                {{ t('admin.users.delete_selected', { count: number(ticked) }) }}
            </button>
            <button type="button" class="btn outline" data-action="clear" @click="selected = []">
                {{ t('admin.users.clear') }}
            </button>
        </div>

        <!-- A new password ends the app sign-ins, which "last seen" is read from. -->
        <AccountActions ref="actions" @replaced="router.reload({ only: ['rows'], ...behindTheDoor() })" />
        <AppDialog
            :open="deleting"
            :title="t('admin.users.delete_selected', { count: number(names.length) })"
            @close="deleting = false"
        >
            <form novalidate @submit.prevent="deleteSelected">
                <p class="admin-whom">{{ names.map((name) => `@${name}`).join(', ') }}</p>
                <p class="case-note">{{ t('admin.users.delete_text') }}</p>
                <p class="case-note">{{ t('admin.users.count_confirm', { count: number(names.length) }) }}</p>
                <TextField
                    v-model="deletion.count"
                    name="count"
                    :label="t('admin.users.count')"
                    icon="user-round"
                    :error="errorText(i18n, deletion.errors.count)"
                />
                <div class="row confirm">
                    <button type="button" class="btn outline" @click="deleting = false">
                        {{ t('admin.user.cancel') }}
                    </button>
                    <button type="submit" class="btn danger" :aria-disabled="deletion.processing">
                        {{ t('admin.users.delete_selected', { count: number(names.length) }) }}
                    </button>
                </div>
            </form>
        </AppDialog>
    </AdminShell>
</template>
