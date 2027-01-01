<script setup lang="ts" generic="Row extends { id: number }">
// A table of the panel: the accounts and the log. It draws what it is given, one page at a time: the rows, headers that
// ask to sort by their column (with `aria-sort` on the one in use) and the links to the pages before and after. What
// the address means is the page's own. With `selectable` each row has a checkbox and the header one for all of them; what
// is selected (`selected`, the rows' numbers) is the page's too. On a phone each row is a card that names its values
// (`admin.css`), which is why the roles are written out: a table element laid out as blocks loses its own.
import { Link } from '@inertiajs/vue3';
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';

export interface Column {
    key: string;
    label: string;
    sortable?: boolean;
    numeric?: boolean;
    /** What somebody typed (a name, an address): it may be broken anywhere, so that one long word does not widen the page. */
    typed?: boolean;
}

const props = defineProps<{
    label: string;
    columns: Column[];
    rows: Row[];
    total: number;
    page: number;
    pages: number;
    /** The address of another page of the same list. */
    href: (page: number) => string;
    empty: string;
    sort?: string;
    dir?: 'asc' | 'desc';
    /** Whether a row may be selected, for a table whose rows can be. */
    selectable?: (row: Row) => boolean;
    /** The name of a row's checkbox. */
    selectLabel?: (row: Row) => string;
    /** What is heard after it, where several rows could have the same name. */
    selectDetail?: (row: Row) => string;
}>();

const emit = defineEmits<{ sort: [key: string] }>();
/** The numbers of the selected rows, in the order they were chosen. */
const selected = defineModel<number[]>('selected', { default: () => [] });
defineSlots<Record<string, (scope: { row: Row }) => unknown>>();

const { t, number } = useI18n();

const ariaSort = (column: Column) => {
    if (!column.sortable || column.key !== props.sort) return undefined;
    return props.dir === 'asc' ? 'ascending' : 'descending';
};

/** The rows of this page that can be selected. */
const choices = computed(() => props.rows.filter((row) => props.selectable?.(row)).map((row) => row.id));
const allSelected = computed(() => choices.value.length > 0 && choices.value.length === selected.value.length);

const selectAll = () => (selected.value = allSelected.value ? [] : choices.value);
function select(id: number) {
    selected.value = selected.value.includes(id)
        ? selected.value.filter((other) => other !== id)
        : [...selected.value, id];
}
</script>

<template>
    <!-- The next page starts here (`app.ts`). Which page it is stands in sight at the foot, and is heard here. -->
    <p class="case-note" role="status" data-list-start>
        {{ t('admin.table.total', { count: number(total) })
        }}<template v-if="selected.length">
            · {{ t('admin.table.selected', { count: number(selected.length) }) }}</template
        ><span v-if="pages > 1" class="sr-only">
            · {{ t('admin.table.pages', { page: number(page), pages: number(pages) }) }}</span
        >
    </p>
    <p v-if="!rows.length" class="admin-empty">{{ empty }}</p>
    <table v-if="rows.length" role="table" :aria-label="label">
        <thead role="rowgroup">
            <tr role="row">
                <th v-if="selectable" role="columnheader" scope="col" data-select>
                    <label>
                        <input
                            type="checkbox"
                            :checked="allSelected"
                            :indeterminate="selected.length > 0 && !allSelected"
                            :disabled="!choices.length"
                            @change="selectAll"
                        />
                        <span>{{ t('admin.table.select_all') }}</span>
                    </label>
                </th>
                <th
                    v-for="column in columns"
                    :key="column.key"
                    role="columnheader"
                    scope="col"
                    :data-sortable="column.sortable || undefined"
                    :data-numeric="column.numeric || undefined"
                    :aria-sort="ariaSort(column)"
                >
                    <button
                        v-if="column.sortable"
                        type="button"
                        :data-sort="column.key"
                        @click="emit('sort', column.key)"
                    >
                        {{ column.label }}
                        <AppIcon
                            v-if="column.key === sort"
                            :name="dir === 'asc' ? 'chevron-up' : 'chevron-down'"
                            :size="16"
                        />
                    </button>
                    <template v-else>{{ column.label }}</template>
                </th>
            </tr>
        </thead>
        <tbody role="rowgroup">
            <tr v-for="row in rows" :key="row.id" role="row" :data-selected="selected.includes(row.id) || undefined">
                <td v-if="selectable" role="cell" data-select :data-label="selectLabel?.(row)">
                    <label>
                        <input
                            type="checkbox"
                            :checked="selected.includes(row.id)"
                            :disabled="!selectable(row)"
                            :aria-label="[selectLabel?.(row), selectDetail?.(row)].filter(Boolean).join(' · ')"
                            @change="select(row.id)"
                        />
                    </label>
                </td>
                <td
                    v-for="column in columns"
                    :key="column.key"
                    role="cell"
                    :data-label="column.label"
                    :data-numeric="column.numeric || undefined"
                    :data-typed="column.typed || undefined"
                >
                    <slot :name="column.key" :row="row" />
                </td>
            </tr>
        </tbody>
    </table>
    <nav v-if="pages > 1" class="admin-pager" :aria-label="t('admin.table.pager')">
        <Link v-if="page > 1" class="btn outline" rel="prev" :href="href(page - 1)">{{
            t('admin.table.previous')
        }}</Link>
        <span>{{ t('admin.table.pages', { page: number(page), pages: number(pages) }) }}</span>
        <Link v-if="page < pages" class="btn outline" rel="next" :href="href(page + 1)">{{
            t('admin.table.next')
        }}</Link>
    </nav>
</template>
