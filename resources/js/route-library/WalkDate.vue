<script setup lang="ts">
// A Monday-first calendar for the public walk date. A legacy month is shown as a month until a day is picked.
import { computed, nextTick, ref } from 'vue';
import { holdFocus } from '../focus';
import { useI18n } from '../i18n';
import AppDialog from '../components/ui/AppDialog.vue';
import AppIcon from '../components/ui/AppIcon.vue';

const value = defineModel<string>({ required: true });
const { today, suggestedDay } = defineProps<{
    today: string;
    suggestedDay?: string;
    /** The day was read from the open file, and nobody has chosen another. */
    fromFile?: boolean;
}>();
const { date, t } = useI18n();
const open = ref(false);
const grid = ref<HTMLElement>();
const first = '1900-01-01';
const cursor = ref('');
const current = computed(() => new Date(cursor.value));
const year = computed(() => current.value.getUTCFullYear());
const month = computed(() => current.value.getUTCMonth());
const latest = new Date(today);
const lastYear = latest.getUTCFullYear();
/** At either end an arrow rests, but is not `disabled`, which would drop the focus of somebody who pressed it there. */
const earliest = computed(() => year.value === 1900 && !month.value);
const newest = computed(() => year.value === lastYear && month.value === latest.getUTCMonth());
const monthCount = computed(() => (year.value === lastYear ? latest.getUTCMonth() + 1 : 12));
const monthName = (i: number) => date(Date.UTC(2000, i, 1), { month: 'long', timeZone: 'UTC' });
const weekday = (i: number, width: 'short' | 'long') => date(Date.UTC(2024, 0, i), { weekday: width, timeZone: 'UTC' });
const iso = (d: Date) => d.toISOString().slice(0, 10);
const title = computed(() =>
    value.value.length === 7
        ? date(value.value + '-01', { year: 'numeric', month: 'long', timeZone: 'UTC' })
        : value.value
          ? date(value.value, { dateStyle: 'long', timeZone: 'UTC' })
          : t('community.editor.pick_date'),
);
const weeks = computed(() => {
    const start = new Date(Date.UTC(year.value, month.value, 1));
    const offset = (start.getUTCDay() + 6) % 7;
    const count = new Date(Date.UTC(year.value, month.value + 1, 0)).getUTCDate();
    return Array.from({ length: Math.ceil((offset + count) / 7) }, (_, week) =>
        Array.from({ length: 7 }, (_, index) => {
            const day = 7 * week + index - offset + 1;
            return day < 1 || day > count ? null : { day, key: iso(new Date(Date.UTC(year.value, month.value, day))) };
        }),
    );
});

function move(key: string, focus = false) {
    cursor.value = key < first ? first : key > today ? today : key;
    if (focus) void nextTick(() => grid.value?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus());
}
function show() {
    open.value = true;
    move(value.value.length === 7 ? value.value + '-01' : value.value || suggestedDay || today, true);
}
function choose(key: string) {
    value.value = key;
    open.value = false;
}
/** Preserve the day where possible, including when moving from a leap year into February. */
function jump(by: number, focus = false) {
    const target = new Date(Date.UTC(year.value, month.value + by + 1, 0));
    target.setUTCDate(Math.min(current.value.getUTCDate(), target.getUTCDate()));
    move(iso(target), focus);
}
function navigate(event: KeyboardEvent) {
    const column = (current.value.getUTCDay() + 6) % 7;
    const shifts: Record<string, number> = {
        ArrowLeft: -1,
        ArrowRight: 1,
        ArrowUp: -7,
        ArrowDown: 7,
        Home: -column,
        End: 6 - column,
    };
    const days = shifts[event.key];
    if (days !== undefined) {
        const target = new Date(cursor.value);
        target.setUTCDate(target.getUTCDate() + days);
        move(iso(target), true);
    } else if (event.key === 'PageUp' || event.key === 'PageDown') {
        jump((event.key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1), true);
    } else return;
    event.preventDefault();
}
</script>

<template>
    <div class="walk-date">
        <div>
            <span id="walk-date-label">{{ t('community.editor.date') }}</span>
            <small id="walk-date-info"
                ><template v-if="fromFile">{{ t('community.editor.date_file') }} · </template
                >{{ t('community.editor.date_public') }}</small
            >
        </div>
        <div>
            <button
                type="button"
                data-testid="submission-date"
                :value="value"
                aria-haspopup="dialog"
                aria-labelledby="walk-date-label walk-date-title"
                aria-describedby="walk-date-info"
                @click="show"
            >
                <span id="walk-date-title">{{ title }}</span><AppIcon name="chevron-down" :size="18" />
            </button>
            <button
                type="button"
                class="btn outline"
                data-testid="submission-date-clear"
                :disabled="!value"
                @click="
                    holdFocus($event.target, nextTick(), ['[data-testid=submission-date]']);
                    choose('');
                "
            >
                {{ t('community.editor.clear_date') }}
            </button>
        </div>
        <AppDialog :open="open" :title="t('community.editor.date')" @close="open = false">
            <div v-if="cursor" class="walk-calendar">
                <div class="walk-month">
                    <button
                        type="button"
                        :aria-disabled="earliest || undefined"
                        @click="earliest || jump(-1)"
                        :aria-label="t('community.editor.prev_month')"
                        :title="t('community.editor.prev_month')"
                    >
                        <AppIcon name="chevron-left" />
                    </button>
                    <select
                        :value="month"
                        :aria-label="t('community.editor.month')"
                        @change="jump(Number(($event.target as HTMLSelectElement).value) - month)"
                    >
                        <option v-for="n in monthCount" :key="n" :value="n - 1">{{ monthName(n - 1) }}</option>
                    </select>
                    <select
                        :value="year"
                        :aria-label="t('community.editor.year')"
                        @change="jump(12 * (Number(($event.target as HTMLSelectElement).value) - year))"
                    >
                        <option v-for="n in lastYear - 1899" :key="n" :value="lastYear + 1 - n">
                            {{ lastYear + 1 - n }}
                        </option>
                    </select>
                    <button
                        type="button"
                        :aria-disabled="newest || undefined"
                        @click="newest || jump(1)"
                        :aria-label="t('community.editor.next_month')"
                        :title="t('community.editor.next_month')"
                    >
                        <AppIcon name="chevron-right" />
                    </button>
                </div>
                <table role="grid" ref="grid" :aria-label="monthName(month) + ' ' + year" @keydown="navigate">
                    <thead>
                        <tr>
                            <th v-for="n in 7" :key="n" scope="col" :aria-label="weekday(n, 'long')">
                                {{ weekday(n, 'short') }}
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="(week, i) in weeks" :key="i">
                            <td v-for="(entry, j) in week" :key="j" :aria-selected="entry?.key === value">
                                <button
                                    v-if="entry"
                                    type="button"
                                    :value="entry.key"
                                    :disabled="entry.key > today"
                                    :tabindex="entry.key === cursor ? 0 : -1"
                                    :aria-label="date(entry.key, { dateStyle: 'full', timeZone: 'UTC' })"
                                    :aria-current="entry.key === today ? 'date' : undefined"
                                    @click="choose(entry.key)"
                                >
                                    {{ entry.day }}
                                </button>
                            </td>
                        </tr>
                    </tbody>
                </table>
                <div class="walk-date-actions">
                    <button type="button" class="btn outline" :disabled="!value" @click="choose('')">
                        {{ t('community.editor.clear_date') }}
                    </button>
                    <button type="button" class="btn primary" data-testid="walk-today" @click="choose(today)">
                        {{ t('community.editor.today') }}
                    </button>
                </div>
            </div>
        </AppDialog>
    </div>
</template>
