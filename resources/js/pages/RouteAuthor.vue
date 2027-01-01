<script setup lang="ts">
// A current byline's public route collection and edit history. Each list has its own page in the address.
import { router } from '@inertiajs/vue3';
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import '../../css/route-author.css';
import QuietShell from '../components/QuietShell.vue';
import AuthorPager from '../components/routes/AuthorPager.vue';
import UserAvatar from '../components/UserAvatar.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import { useI18n, type LanguageLink } from '../i18n';
import { BROWSER_MAP } from '../map-address';
import { listDistanceText, metresText } from '../record/format';
import type { AuthorRoute } from '../routes/contract';
import { pathOf } from '../routes/drawing';

const columns = ['title', 'activity', 'grade', 'distance', 'ascent', 'date'] as const;
type Column = (typeof columns)[number];
type Direction = 'asc' | 'desc';
type Filters = { q: string; sort: Column; dir: Direction; page: number; edits_page: number };
type Edit = { id: string; title: string; published_at: string; revision: number; changes: string };

const props = defineProps<{
    languages: LanguageLink[];
    anchor: string;
    photoAnchor?: string | null;
    photos?: { route: string; photo: string; title: string | null; date: string; count: number }[];
    author: string;
    gravatar: string | null;
    viewerId: number | null;
    friend: 'ask' | 'friends' | 'sent' | 'received' | null;
    stats: { routes: number; distance_m: number; ascent_m: number | null; edits: number };
    filters: Filters;
    routes: AuthorRoute[];
    matched: number;
    edits: Edit[];
    perPage: number;
}>();
const { path, t, date, number } = useI18n();
const routeUrl = (id: string) => path(BROWSER_MAP) + '?r=' + id;
const metrics = computed(
    () =>
        [
            { key: 'published', icon: 'route', value: number(props.stats.routes), href: '#routes' },
            {
                key: 'total_distance',
                icon: 'map-pinned',
                value: listDistanceText(props.stats.distance_m, number),
                href: null,
            },
            { key: 'total_ascent', icon: 'trending-up', value: metresText(props.stats.ascent_m, number), href: null },
            { key: 'approved', icon: 'pencil', value: number(props.stats.edits), href: '#edits' },
        ] as const,
);
const search = ref(props.filters.q);
const pending = ref(false);
const requested = ref(props.filters);
const natural = (key: Column) => (['title', 'activity', 'grade'].includes(key) ? 'asc' : 'desc');
let timer: ReturnType<typeof setTimeout> | undefined;
let visit = 0;
onBeforeUnmount(() => clearTimeout(timer));
watch(
    () => props.filters,
    (filters) => {
        requested.value = filters;
        if (!timer && search.value.trim() !== filters.q) search.value = filters.q;
    },
);

/** Keep both lists in the URL so a visit to the map and Back restores this exact view. */
function update(change: Partial<Filters>, replace = false, focus?: 'routes' | 'edits') {
    clearTimeout(timer);
    timer = undefined;
    const q = search.value.trim();
    const filters = { ...requested.value, q, ...change };
    if (q !== requested.value.q) filters.page = 1;
    requested.value = filters;
    const params = new URLSearchParams();
    if (props.photoAnchor) params.set('photo', props.photoAnchor);
    if (q) params.set('q', q);
    if (filters.sort !== 'date') params.set('sort', filters.sort);
    if (filters.dir !== natural(filters.sort)) params.set('dir', filters.dir);
    if (filters.page > 1) params.set('page', String(filters.page));
    if (filters.edits_page > 1) params.set('edits_page', String(filters.edits_page));
    pending.value = true;
    const current = ++visit;
    const url = path('/ruter/' + props.anchor + '/forfatter') + (params.size ? '?' + params : '');
    router.get(
        url,
        {},
        {
            preserveScroll: true,
            preserveState: true,
            replace,
            onSuccess: () => {
                if (focus) {
                    const heading = document.getElementById('author-' + focus + '-label');
                    heading?.focus({ preventScroll: true });
                    heading?.scrollIntoView({ block: 'start' });
                }
            },
            onFinish: () => {
                if (current === visit) pending.value = false;
            },
        },
    );
}

function typed(event: Event) {
    search.value = (event.target as HTMLInputElement).value;
    clearTimeout(timer);
    timer = setTimeout(() => update({ page: 1 }, true), 300);
}

function order(sort: Column) {
    const was = requested.value;
    const dir = was.sort === sort ? (was.dir === 'asc' ? 'desc' : 'asc') : natural(sort);
    update({ sort, dir, page: 1 });
}

const sent = ref(false);
const working = ref(false);
const error = ref('');
const relationship = computed(() => (sent.value && props.friend === 'ask' ? 'sent' : props.friend));
watch([() => props.viewerId, () => props.author, () => props.filters], () => {
    sent.value = false;
    error.value = '';
});
// The button goes as the relationship changes. Whoever pressed it goes on from the link in its place, unless they moved on.
const friendBox = useTemplateRef<HTMLElement>('friendBox');
watch(relationship, async () => {
    const had = friendBox.value?.contains(document.activeElement);
    await nextTick();
    if (had) friendBox.value?.querySelector('a')?.focus();
});

/** The write is conditional on the signed-in account, a live byline and an absent friendship. */
async function ask() {
    const { viewerId, author, anchor } = props;
    if (!viewerId || working.value || relationship.value !== 'ask') return;
    const current = () => viewerId === props.viewerId && author === props.author && anchor === props.anchor;
    working.value = true;
    error.value = '';
    try {
        const { createAccountApi } = await import('../record/api');
        const reload = () => window.location.reload();
        const api = createAccountApi({
            viewer: { id: viewerId, current, mismatch: reload, refused: async () => reload() },
        });
        const reply = await api.ask(author, anchor);
        if (!current()) return;
        if (reply.status === 201) sent.value = true;
        else if (reply.status === 412) router.reload();
        else
            error.value =
                reply.status === 422
                    ? 'api.error.friend_unavailable'
                    : reply.status === 429
                      ? 'account.error.throttled'
                      : 'friends.failed';
    } catch {
        if (current()) error.value = 'friends.failed';
    } finally {
        working.value = false;
    }
}
</script>

<template>
    <QuietShell class="contributor" :languages="languages">
        <template #link>
            <a class="quiet-link" :href="routeUrl(anchor)"
                >{{ t('nav.to_map') }} <AppIcon name="chevron-right" :size="18"
            /></a>
        </template>
        <div class="author-body" data-testid="author-page">
            <header class="author-intro">
                <UserAvatar class="author-photo" :photo="gravatar" :initials="author[0]!.toUpperCase()" />
                <div>
                    <p>{{ t('contributor.public') }}</p>
                    <h1>{{ author }}</h1>
                </div>
                <div v-if="relationship" ref="friendBox" class="author-friend" aria-live="polite">
                    <!-- `aria-disabled`, not `disabled`: the button keeps the focus while it works, and `ask` refuses a second press. -->
                    <button
                        v-if="relationship === 'ask'"
                        class="btn primary"
                        :aria-disabled="working"
                        data-testid="author-add"
                        @click="ask"
                    >
                        <AppIcon name="user-plus" />{{ t('routes.community.add_friend') }}
                    </button>
                    <a v-else class="btn outline" :href="path('/venner')" data-testid="author-relationship">
                        <AppIcon :name="relationship === 'received' ? 'user-plus' : 'check'" />
                        {{ t(`contributor.${relationship}`) }}
                    </a>
                    <p v-if="error" class="author-error">{{ t(error) }}</p>
                </div>
            </header>

            <dl class="author-metrics" data-testid="author-stats">
                <div v-for="metric in metrics" :key="metric.key">
                    <dt>
                        <AppIcon :name="metric.icon" :size="18" />
                        <a v-if="metric.href" :href="metric.href">{{ t(`contributor.${metric.key}`) }}</a>
                        <template v-else>{{ t(`contributor.${metric.key}`) }}</template>
                    </dt>
                    <dd>{{ metric.value }}</dd>
                </div>
            </dl>

            <div class="author-lists">
                <section id="routes" aria-labelledby="author-routes-label">
                    <div class="author-tools">
                        <h2 id="author-routes-label" tabindex="-1">{{ t('contributor.routes') }}</h2>
                        <label class="author-search">
                            <AppIcon name="search" :size="18" />
                            <input
                                type="search"
                                :value="search"
                                :placeholder="t('contributor.search')"
                                :aria-label="t('contributor.search')"
                                maxlength="120"
                                data-testid="author-search"
                                @input="typed"
                                @keydown.enter.prevent="update({ page: 1 }, true)"
                            />
                        </label>
                        <div class="author-sort">
                            <select
                                :aria-label="t('contributor.sort')"
                                :value="requested.sort"
                                @change="order(($event.target as HTMLSelectElement).value as Column)"
                            >
                                <option v-for="key in columns" :key="key" :value="key">
                                    {{ t(`contributor.${key}`) }}
                                </option>
                            </select>
                            <button
                                class="square"
                                :aria-label="t(requested.dir === 'asc' ? 'contributor.desc' : 'contributor.asc')"
                                @click="order(requested.sort)"
                            >
                                <AppIcon :name="requested.dir === 'asc' ? 'chevron-up' : 'chevron-down'" />
                            </button>
                        </div>
                    </div>
                    <p role="status" :class="filters.q ? 'author-matches' : 'sr-only'">
                        {{ t('contributor.matches', { count: number(matched) }) }}
                    </p>
                    <table
                        v-if="routes.length"
                        aria-labelledby="author-routes-label"
                        class="author-table"
                        :aria-busy="pending"
                    >
                        <thead>
                            <tr>
                                <th
                                    v-for="key in columns"
                                    :key="key"
                                    scope="col"
                                    :aria-sort="
                                        filters.sort === key
                                            ? filters.dir === 'asc'
                                                ? 'ascending'
                                                : 'descending'
                                            : undefined
                                    "
                                >
                                    <button type="button" :data-testid="'sort-' + key" @click="order(key)">
                                        {{ t(`contributor.${key}`) }}
                                        <AppIcon
                                            v-if="filters.sort === key"
                                            :name="filters.dir === 'asc' ? 'chevron-up' : 'chevron-down'"
                                            :size="16"
                                        />
                                    </button>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="route in routes" :key="route.id" data-testid="author-result">
                                <th scope="row">
                                    <a :href="routeUrl(route.id)">
                                        <svg v-if="route.drawing.length" viewBox="-30 -30 300 300" aria-hidden="true">
                                            <path :d="pathOf(route.drawing)" />
                                        </svg>
                                        <span
                                            >{{ route.title
                                            }}<small>{{ route.licence.replaceAll('-', ' ') }}</small></span
                                        >
                                    </a>
                                </th>
                                <td>{{ t(`routes.activity.${route.activity}`) }}</td>
                                <td>{{ t(`routes.grade.${route.grade}`) }}</td>
                                <td>{{ listDistanceText(route.distance_m, number) }}</td>
                                <td>
                                    <span class="author-mobile-label">{{ t('contributor.ascent') }} </span
                                    >{{ metresText(route.ascent_m, number) }}
                                </td>
                                <td><time :datetime="route.published_at">{{ date(route.published_at) }}</time></td>
                            </tr>
                        </tbody>
                    </table>
                    <p v-else class="author-empty">{{ t('contributor.no_routes') }}</p>
                    <AuthorPager
                        :label="t('contributor.routes')"
                        :page="filters.page"
                        :pages="Math.ceil(matched / perPage)"
                        @turn="update({ page: $event }, false, 'routes')"
                    />
                </section>
                <div>
                    <section v-if="photos?.length" class="author-photos" aria-labelledby="author-photos-label">
                        <h2 id="author-photos-label">{{ t('contributor.photos') }}</h2>
                        <ol class="author-edits">
                            <li v-for="entry in photos" :key="entry.photo" data-testid="author-photo">
                                <a :href="routeUrl(entry.route)">
                                    <img
                                        :src="`/api/routes/photos/${entry.photo}/thumbnail`"
                                        alt=""
                                        loading="lazy"
                                        width="56"
                                        height="56"
                                    />
                                    <strong>{{ entry.title || t('nav.to_map') }}</strong>
                                    <small
                                        >{{ t('contributor.photo_count', { count: number(entry.count) }) }} ·
                                        <time :datetime="entry.date">{{
                                            date(entry.date, { dateStyle: 'medium', timeZone: 'UTC' })
                                        }}</time>
                                    </small>
                                </a>
                            </li>
                        </ol>
                    </section>
                    <section id="edits" aria-labelledby="author-edits-label">
                        <h2 id="author-edits-label" tabindex="-1">{{ t('contributor.edits') }}</h2>
                        <ol v-if="edits.length" class="author-edits">
                            <li v-for="edit in edits" :key="edit.id + ':' + edit.revision" data-testid="author-edit">
                                <a :href="routeUrl(edit.id)">
                                    <strong>{{ edit.title }}</strong>
                                    <AppIcon name="chevron-right" :size="17" />
                                    <small
                                        ><time :datetime="edit.published_at">{{ date(edit.published_at) }}</time> ·
                                        {{ t('contributor.revision', { version: number(edit.revision) }) }}</small
                                    >
                                </a>
                                <p v-if="edit.changes">{{ edit.changes }}</p>
                            </li>
                        </ol>
                        <p v-else class="author-empty">{{ t('contributor.no_edits') }}</p>
                        <AuthorPager
                            :label="t('contributor.edits')"
                            :page="filters.edits_page"
                            :pages="Math.ceil(stats.edits / perPage)"
                            @turn="update({ edits_page: $event }, false, 'edits')"
                        />
                    </section>
                </div>
            </div>
        </div>
    </QuietShell>
</template>
