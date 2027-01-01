<script setup vapor lang="ts">
// The Favourites tab lists saved routes, newest first, as rows of the
// public list, filtered by that view's search field. In the route finder's chunk: brought with its views by
// `map/RouteHost.vue`, and drawn by `map/FavouritesHost.vue`.
// A press shows the route's preview over that view (`RouteFinder.vue`, through `openers`), and Back gives the view as it
// was left, with the focus on the row. A favourite that the catalogue shows nothing of keeps its name and can only be
// removed. Under the rows, for a guest, where they are kept, and whose data they are.
import { computed, nextTick, useTemplateRef, watch, watchEffect } from 'vue';
import { useI18n } from '../../i18n';
import { useLeavingRows } from '../../motion-places';
import type { Controller } from '../../record/controller';
import { matchesSearch } from '../../record/format';
import type { Favourite } from '../../routes/contract';
import { creditOf } from '../../routes/credit';
import { listFacts, numberTitle, pathTitle, pictureOf, shownName, titleOf } from '../../routes/describe';
import { favouritesOf, openers } from '../../routes/favourites';
import { routeSelection } from '../../routes/selection';
import { type PanelFavourites } from '../map/panel-head';
import type { ScreenUi } from '../map/screen';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import RouteCredit from './RouteCredit.vue';
import RouteRow from './RouteRow.vue';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; query: string }>();
const emit = defineEmits<{ told: [told: PanelFavourites] }>();
const i18n = useI18n();
const { t } = i18n;
const app = props.ctl.state;
const favourites = favouritesOf(props.ctl);

function rowOf({ id, gone, result, name, number, walker, saved_at }: Favourite) {
    if (walker && !gone)
        return {
            id,
            opens: id,
            title: t('routes.community.walkers'),
            facts: [{ text: i18n.date(saved_at) }],
            path: '',
        };
    // A guest's gone one keeps its row, to be asked about again: `gone` is what says that nothing opens it.
    if (result && !gone) {
        const facts = listFacts(result, i18n);
        return {
            id,
            opens: result.id,
            title: titleOf(result, i18n),
            source: result.community_revision ? t('routes.community.walkers') : t('routes.community.catalogue'),
            contributed: !!result.community_revision,
            facts,
            path: pictureOf(result.drawing),
        };
    }
    const called = shownName(name ?? '') || (number ? numberTitle(number, i18n) : pathTitle('other', i18n));
    return { id, opens: '', title: called, facts: [{ text: t('routes.favourite.gone') }], path: '' };
}
type Row = ReturnType<typeof rowOf>;

const all = computed(() => (favourites.list() ?? []).map(rowOf));
const matches = (row: Row) => matchesSearch(props.query, [row.title, ...row.facts.map(({ text }) => text)].join(' '));
const list = useTemplateRef<HTMLElement>('list');
// The one that is removed eases out before the others close up; what the search leaves out is just not there.
const drawn = useLeavingRows(
    () => all.value,
    (row) => row.id,
    list,
);
const rows = computed(() => drawn.value.filter(({ row }) => matches(row)));
/** An account's list could not be read. Nothing is asked during a walk, so nothing is said of it then. */
const unread = computed(() => app.recorder.phase === 'idle' && !!favourites.unread());
const guest = computed(() => app.account.kind === 'guest' || app.account.kind === 'deleted');
const credit = computed(() => {
    const notice = favourites.notice();
    return notice && creditOf(notice);
});

const root = useTemplateRef<HTMLElement>('root');
/** The finder's panel, and in it the list this group stands in, which scrolls. */
const panel = () => root.value!.closest<HTMLElement>('.map-finder');
const scroller = () => root.value!.closest<HTMLElement>('.map-finder-scroll');
const rowAt = (id: string) => root.value?.querySelector<HTMLElement>(`[data-testid="route-kept-${id}"]`);

/** What was opened and where the list stood then. */
let left: { id: string; top: number } | undefined;
function open(row: Row) {
    left = { id: row.id, top: scroller()?.scrollTop ?? 0 };
    openers.get(props.ctl)?.(row.opens, row.title);
}
// The preview stands while the panel has its head: without it, the view is as it was left, with the focus on the row, or
// where the person removed it there on the chosen tab, which brings no keyboard up.
const routes = routeSelection(props.ctl).state;
watch(
    () => routes.step !== 'list',
    async (standing) => {
        if (standing || !left) return;
        const { id, top } = left;
        left = undefined;
        await nextTick();
        const list = scroller();
        if (list) list.scrollTop = top;
        (rowAt(id) ?? panel()?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus({
            preventScroll: true,
        });
    },
);

/** The row goes with its button: the focus goes to the one that takes its place, else to the chosen tab. */
async function remove({ id }: Row) {
    const at = rows.value.findIndex(({ row }) => row.id === id);
    const why = await favourites.remove(id);
    if (why) return props.ui.say(t('routes.favourite.failed'));
    await nextTick();
    const held = document.activeElement;
    if (held !== document.body && !held?.closest('[inert]')) return;
    const next = rows.value.filter(({ leaving }) => !leaving)[at] ?? rows.value.findLast(({ leaving }) => !leaving);
    const to = next && root.value?.querySelector<HTMLElement>(`[data-row="${next.row.id}"] button`);
    (to ?? panel()?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus({ preventScroll: true });
}

watchEffect(() => {
    routes.favouriteIds = rows.value.flatMap(({ row }) => (row.opens ? [row.opens, row.id] : []));
    const first = rows.value.find(({ row }) => row.opens)?.row;
    emit('told', { total: all.value.length, shown: rows.value.length, openFirst: first && (() => open(first)) });
});
</script>

<template>
    <div ref="root">
        <p
            v-if="!rows.length && !unread && favourites.list()"
            class="map-empty route-empty"
            role="status"
            data-testid="route-favourites-empty"
        >
            {{ all.length ? t('map.finder.empty') : t('routes.favourite.empty') }}
        </p>
        <div v-if="rows.length || unread" class="map-finder-group route-favourites" data-testid="map-finder-favourites">
            <h3 id="route-favourites" class="sr-only">{{ t('routes.favourite.heading') }}</h3>
            <SaidLine
                :text="unread && t('routes.favourite.unread')"
                class="route-state"
                role="status"
                data-testid="route-favourites-unread"
            />
            <button
                v-if="unread"
                type="button"
                class="route-action"
                data-testid="route-favourites-retry"
                @click="favourites.load()"
            >
                {{ t('routes.retry') }}
            </button>
            <ul ref="list" class="map-trip-list" aria-labelledby="route-favourites">
                <template v-for="{ row, leaving } in rows" :key="row.id">
                    <RouteRow
                        v-if="row.opens"
                        class="comes from-left"
                        :data-row="row.id"
                        :inert="leaving"
                        :row="row"
                        :testid="`route-kept-${row.id}`"
                        :lifted="false"
                        @press="open(row)"
                    />
                    <li
                        v-else
                        class="route-lost comes from-left"
                        :data-row="row.id"
                        :inert="leaving"
                        :data-testid="`route-lost-${row.id}`"
                    >
                        <span class="map-trip-drawing route-symbol"><AppIcon name="route" :size="24" /></span>
                        <span class="map-trip-text">
                            <strong>{{ row.title }}</strong>
                            <span>{{ row.facts[0]!.text }}</span>
                        </span>
                        <button
                            type="button"
                            class="square"
                            :data-testid="`route-remove-${row.id}`"
                            :aria-label="`${t('routes.favourite.remove')}: ${row.title}`"
                            :title="t('routes.favourite.remove')"
                            @click="remove(row)"
                        >
                            <AppIcon name="x" :size="20" />
                        </button>
                    </li>
                </template>
            </ul>
            <p v-if="guest" class="map-small route-kept-here" data-testid="route-favourites-guest">
                {{ t('routes.favourite.guest') }}
            </p>
            <RouteCredit v-if="credit && rows.length" :credit="credit" />
        </div>
    </div>
</template>
