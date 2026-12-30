<script setup lang="ts">
// The front page of `/admin`: four figures, three of which open the users table with the matching filter, the switch
// that opens and closes registration, and graphs of new accounts, trips and kilometres for the last 30 days or 12
// months. The server sends both periods, counted together and up to ten minutes old, so switching between them asks for
// nothing.
import { Link } from '@inertiajs/vue3';
import { computed, ref } from 'vue';
import type { AuthProps } from '../../account';
import AdminShell from '../../components/admin/AdminShell.vue';
import AutosaveSwitch from '../../components/admin/AutosaveSwitch.vue';
import BarGraph from '../../components/admin/BarGraph.vue';
import { useI18n, type LanguageLink } from '../../i18n';

/** One value for each day or month from `from` (`YYYY-MM-DD`) on. */
interface Series {
    from: string;
    accounts: number[];
    trips: number[];
    km: number[];
}

const props = defineProps<
    {
        languages: LanguageLink[];
        figures: { accounts: number; new: number; active: number; banned: number };
        daily: Series;
        monthly: Series;
        counted_at: string;
        settings: { notices_pending?: boolean; registration_open: boolean; contributed_routes_open: boolean };
    } & AuthProps
>();

const { t, path, number, date } = useI18n();

const figures = computed(() =>
    (['accounts', 'new', 'active', 'banned'] as const).map((key) => ({
        key,
        label: t(`admin.figure.${key}`),
        value: number(props.figures[key]),
        href: key === 'accounts' ? path('/admin/brukere') : `${path('/admin/brukere')}?filter=${key}`,
    })),
);

const byMonth = ref(false);

/** The date of the `index`th bucket. The server's days are plain dates, so they are written as UTC ones. */
function dayOf(from: string, index: number, month: boolean) {
    const [year, first, day] = from.split('-').map(Number) as [number, number, number];
    return month ? Date.UTC(year, first - 1 + index, 1) : Date.UTC(year, first - 1, day + index);
}

const graphs = computed(() => {
    const month = byMonth.value;
    const series = month ? props.monthly : props.daily;
    const long = { timeZone: 'UTC', year: 'numeric', month: 'long', day: month ? undefined : 'numeric' } as const;
    const short = { timeZone: 'UTC', month: 'short', day: month ? undefined : 'numeric' } as const;

    return (
        [
            ['accounts', series.accounts],
            ['trips', series.trips],
            ['distance', series.km],
        ] as const
    ).map(([key, values]) => ({
        key,
        title: t(`admin.graph.${key}`),
        // The kilometres are rounded again: a sum of tenths is not quite a tenth.
        total: t('admin.graph.total', {
            total: number(
                values.reduce((sum, value) => sum + value, 0),
                { maximumFractionDigits: 1 },
            ),
        }),
        points: values.map((value, index) => {
            const day = dayOf(series.from, index, month);
            return { label: date(day, long), tick: date(day, short), value, text: number(value) };
        }),
    }));
});

const countedAt = computed(() => date(props.counted_at, { timeStyle: 'short', timeZone: 'Europe/Oslo' }));
</script>

<template>
    <AdminShell :languages="languages">
        <h1>{{ t('admin.title') }}</h1>
        <ul class="admin-figures" :aria-label="t('admin.overview.figures')">
            <li v-for="figure in figures" :key="figure.key">
                <Link :href="figure.href" :data-figure="figure.key">
                    <span>{{ figure.label }}</span>
                    <strong>{{ figure.value }}</strong>
                </Link>
            </li>
        </ul>
        <section class="admin-setting">
            <h2>{{ t('admin.settings.registration') }}</h2>
            <AutosaveSwitch
                :url="path('/admin/settings')"
                name="registration_open"
                :label="t('admin.settings.registration_open')"
                :value="settings.registration_open"
            />
            <p v-if="settings.notices_pending" class="case-note">{{ t('admin.settings.notices_pending') }}</p>
            <p v-else class="case-note">{{ t('admin.settings.registration_note') }}</p>
        </section>
        <section class="admin-setting">
            <h2>{{ t('admin.settings.contributions') }}</h2>
            <AutosaveSwitch
                :url="path('/admin/settings/routes')"
                name="contributed_routes_open"
                :label="t('admin.settings.contributions_open')"
                :value="settings.contributed_routes_open"
            />
            <p class="case-note">{{ t('admin.settings.contributions_note') }}</p>
        </section>
        <div class="admin-choices" role="group" :aria-label="t('admin.graph.range')">
            <button type="button" :aria-pressed="!byMonth" @click="byMonth = false">{{ t('admin.graph.days') }}</button>
            <button type="button" :aria-pressed="byMonth" @click="byMonth = true">{{ t('admin.graph.months') }}</button>
        </div>
        <BarGraph
            v-for="graph in graphs"
            :key="graph.key"
            :title="graph.title"
            :total="graph.total"
            :points="graph.points"
        />
        <p class="case-note">{{ t('admin.overview.counted', { time: countedAt }) }}</p>
    </AdminShell>
</template>
