<script setup vapor lang="ts">
// The same two rows stay above the detail view. The pager describes a spot, the strip a section of one trail.
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import type { Controller } from '../../record/controller';
import { useI18n } from '../../i18n';
import type { TrailHit } from '../../map/route-layer';
import { partFacts, pathTitle, pictureOf, routeDistanceText, routeMetres, titleOf } from '../../routes/describe';
import { isListed, type RouteFinderModel } from '../../routes/finder';
import { drawingOf, type Part } from '../../routes/parts';
import { routePath } from '../../trips/geometry';
import { routeSelection } from '../../routes/selection';
import { keepFromMap, keepSecondPressFrom } from '../map/double-press';
import { routeCount } from '../map/route-finder-source';
import type { PanelStar } from '../map/panel-head';
import RouteRow from './RouteRow.vue';
import RoutePartStrip from './RoutePartStrip.vue';
import AppIcon from '../ui/AppIcon.vue';
import '../../../css/route-card.css';

const props = defineProps<{
    ctl: Controller;
    model: RouteFinderModel;
    star?: PanelStar;
    estimate?: string;
    pointed?: number | null;
}>();
const emit = defineEmits<{
    back: [];
    say: [message: string];
    point: [id: string | null];
    pointPart: [id: number | null];
}>();
const i18n = useI18n();
const { t, number, date } = i18n;
const selection = routeSelection(props.ctl);
const s = selection.state;
const state = props.model.state;
const hit = computed(selection.current);
const opened = computed(() => s.step === 'open');
const picking = computed(() => s.step === 'pick');
const distance = (metres: number) => routeDistanceText(metres, number);
const nameOf = (item: TrailHit) => item.name || pathTitle(item.activity ?? 'walking', i18n, item.place);
const result = computed(() => state.preview?.result);
const total = computed(() => result.value && routeMetres(result.value));
const title = computed(() => {
    const row = state.selected;
    if (result.value) return titleOf(result.value, i18n);
    if (row && isListed(row)) return titleOf(row, i18n);
    if (row?.name) return row.name;
    if (hit.value) return nameOf(hit.value);
    // A link may lead to one that is gone, or that could not be fetched: nothing is searched for any more.
    if (state.previewStatus === 'not_found') return t('routes.preview.missing');
    return state.previewStatus === 'loading' ? t('routes.state.searching') : t('routes.preview.untold');
});
// The tab and the history say which route is open, as on a page of its own.
watch(
    () => opened.value && state.preview && title.value,
    (name, _, cleanup) => {
        if (!name) return;
        const [before, said] = [document.title, [name, ...document.title.split(' · ').slice(-1)].join(' · ')];
        document.title = said;
        cleanup(() => document.title === said && (document.title = before));
    },
);
const part = computed(() => (state.part === null ? undefined : state.preview?.sections?.[state.part]));
const strip = computed(() => {
    const sections = state.preview?.sections;
    if (!part.value?.position || !result.value?.axis || !sections?.every((p) => p.position)) return [];
    return [...sections].sort((a, b) => a.position! - b.position!);
});
const direction = computed(() => (result.value?.axis === 'ns' ? ['south', 'north'] : ['west', 'east']));
function describePart(section: Part) {
    return [
        t('routes.parts.one', { number: number(section.position!) }),
        ...partFacts(section, i18n).map((f) => f.text),
    ];
}
function walkFacts(item: TrailHit) {
    const facts = [item.shared ? t('map.finder.shared') : t('routes.yours')];
    if (item.length_m != null) facts.push(distance(item.length_m));
    if (item.startedAtMs != null) facts.push(date(item.startedAtMs, { day: 'numeric', month: 'short' }));
    return facts;
}
const facts = computed(() => {
    const item = hit.value;
    if (item?.walk) return walkFacts(item);
    const over = strip.value.find((p) => p.section === props.pointed && p.section !== state.part);
    if (over) return describePart(over);
    const r = result.value;
    const current = part.value;
    const position = current?.position ?? (current ? current.section + 1 : !r ? item?.position : undefined);
    const length = current ? routeMetres(current) : r ? total.value : item?.length_m;
    const activity = r?.activity ?? item?.activity;
    const grade = r?.grade ?? item?.grade;
    const words: string[] = [];
    if (position)
        words.push(
            t(!strip.value.length && current ? 'routes.parts.of' : 'routes.parts.one', {
                number: number(position),
                count: number(r?.sections ?? item?.parts ?? 1),
            }),
        );
    if (!opened.value && length) words.push(distance(length));
    if (state.preview?.community || item?.community) words.push(t('routes.community.walkers'));
    else if (!position || opened.value) {
        if (opened.value && activity) words.push(t(`routes.activity.${activity}`));
        if (!opened.value && props.estimate) words.push(t('routes.time.about', { time: props.estimate }));
        if (!position && grade && i18n.has(`routes.grade.${grade}`)) words.push(t(`routes.grade.${grade}`));
    }
    return words;
});
// Heat trails may contain thousands of walks. Format their names, dates and drawings one page at a time.
const limit = ref(50);
watch(
    () => s.hits,
    () => (limit.value = 50),
);
const choices = computed(() =>
    !picking.value
        ? []
        : s.hits.slice(0, Math.max(limit.value, s.index + 1)).map((item) => ({
              id: item.id,
              title: nameOf(item),
              facts: (item.walk ? walkFacts(item) : item.length_m ? [distance(item.length_m)] : []).map((text) => ({
                  text,
              })),
              walk: item.walk,
              path: !item.lines?.length ? '' : item.walk ? routePath(item.lines) : pictureOf(drawingOf(item.lines)),
              contributed: item.community,
              source: item.community ? t('routes.community.walkers') : undefined,
          })),
);
/** What a press on a part has chosen. The strip says it itself, as it has the focus. */
const reading = computed(() => {
    if (!part.value) return '';
    return part.value.position ? describePart(part.value).join(' · ') : facts.value[0];
});
const counter = computed(() => t('routes.page', { number: number(s.index + 1), count: number(s.hits.length) }));
const panel = useTemplateRef<HTMLElement>('panel');
// Keep the attribution and scale above the card, also with larger fonts and a part strip.
watch(
    () => panel.value,
    (element, _, cleanup) => {
        const root = element?.closest<HTMLElement>('.map-screen');
        if (!element || !root || typeof ResizeObserver === 'undefined') return;
        const size = new ResizeObserver(() => root.style.setProperty('--card-height', element.offsetHeight + 'px'));
        size.observe(element);
        cleanup(() => {
            size.disconnect();
            root.style.removeProperty('--card-height');
        });
    },
    { flush: 'post' },
);
const heading = useTemplateRef<HTMLElement>('heading');
const openButton = useTemplateRef<HTMLButtonElement>('openButton');
watch(
    [() => s.step, () => s.index, () => state.selected?.id],
    async ([step], before) => {
        await nextTick();
        if (panel.value) panel.value.scrollTop = 0;
        if (step === 'pick') panel.value?.querySelector<HTMLElement>('.trip-lifted')?.focus();
        else if (step === 'open') {
            // Whoever turns the pages or goes along the strip goes on with it, and hears below what has come.
            if (!document.activeElement?.matches('.route-strip, .route-pager *'))
                heading.value?.focus({ preventScroll: true });
        } else if (before?.[0] !== step) openButton.value?.focus({ preventScroll: true });
    },
    { immediate: true },
);
function returnToList(event: MouseEvent) {
    if (event.detail) keepSecondPressFrom(event, panel.value?.closest('.map-finder') ?? null);
    selection.returnToList(event.timeStamp);
}
function close(event: MouseEvent) {
    keepFromMap(event);
    selection.close();
}
function open() {
    if (opened.value || picking.value) return;
    if (hit.value?.walk) void props.ctl.trips.openReview(hit.value.id);
    else selection.open();
}
function choosePart(id: number) {
    props.model.choosePart(id);
    open();
}
function turn(delta: number) {
    selection.page(s.index + delta);
    const item = hit.value;
    if (item && s.step === 'card') s.layer?.revealPage(item.id);
}
function choose(index: number) {
    const item = s.hits[index];
    if (item?.walk && !item.shared && s.reviewWalk) {
        return s.reviewWalk(item, s.hits, s.at);
    }
    selection.page(index);
}
async function star() {
    const said = await props.star?.press();
    if (said) emit('say', said);
}
let start: PointerEvent | null = null;
let swiped = false;
function down(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0) return;
    start = e;
    swiped = false;
}
function up(e: PointerEvent) {
    if (!start || start.pointerId !== e.pointerId) return;
    const x = e.clientX - start.clientX,
        y = e.clientY - start.clientY;
    start = null;
    if (Math.max(Math.abs(x), Math.abs(y)) < 32) return;
    swiped = true;
    if (Math.abs(x) > Math.abs(y)) {
        if (s.hits.length > 1) turn(x > 0 ? -1 : 1);
    } else if (y > 0) emit('back');
    else if (opened.value) s.full = true;
    else open();
}
function press(e: MouseEvent) {
    if (swiped && e.detail) {
        e.preventDefault();
        e.stopPropagation();
    } else if (!(e.target as Element).closest('button, .route-strip')) open();
    swiped = false;
}
</script>

<template>
    <section
        ref="panel"
        class="route-panel"
        :data-open="opened"
        :data-testid="picking ? 'route-pick' : opened ? 'route-open' : 'route-card'"
    >
        <header v-if="picking" class="route-pick-title">
            <h2>{{ t('routes.here', { count: number(s.hits.length) }) }}</h2>
            <button
                type="button"
                class="square"
                data-testid="map-finder-close"
                :aria-label="t('nav.close')"
                @click="close"
            >
                <AppIcon name="x" :size="22" />
            </button>
        </header>
        <ul v-if="picking" class="map-trip-list">
            <RouteRow
                v-for="(item, index) in choices"
                :key="item.id"
                :row="item"
                :testid="'route-choice-' + item.id"
                :current="s.index === index"
                @point="(on: boolean) => emit('point', on ? item.id : null)"
                @press="choose(index)"
            />
            <li v-if="choices.length < s.hits.length">
                <button
                    type="button"
                    class="route-action"
                    data-testid="route-pick-more"
                    @click="limit = Math.max(limit, s.index + 1) + 50"
                >
                    {{ t('nav.more') }}
                </button>
            </li>
        </ul>
        <div
            v-else
            class="route-cap"
            @pointerdown="down"
            @pointerup="up"
            @pointercancel="start = null"
            @click.capture="press"
        >
            <button
                v-if="opened"
                class="route-grip"
                type="button"
                :aria-label="t('routes.panel_size')"
                :aria-expanded="s.full"
                data-testid="route-handle"
                @click="s.full = !s.full"
            ></button>
            <button
                v-if="s.list && opened"
                type="button"
                class="route-return"
                data-testid="route-back"
                @click="returnToList"
            >
                <AppIcon name="chevron-right" :size="18" />{{
                    s.tab === 'public'
                        ? routeCount(i18n, s.count)
                        : s.tab === 'favourites'
                          ? t('routes.favourite.heading')
                          : t('map.finder.tab_mine')
                }}
            </button>
            <div class="route-cap-row">
                <h2 v-if="opened" ref="heading" class="route-name" tabindex="-1" data-testid="route-preview-title">
                    {{ title }}
                </h2>
                <h2 v-else class="route-card-heading">
                    <button
                        ref="openButton"
                        type="button"
                        class="route-name map-info-name"
                        data-testid="route-preview-title"
                        :title="t('map.follow.about')"
                        @click="open"
                    >
                        <span>{{ title }}</span><AppIcon name="info" :size="17" />
                    </button>
                </h2>
                <button
                    v-if="props.star"
                    type="button"
                    class="square route-star"
                    data-testid="route-favourite"
                    :aria-pressed="props.star.on"
                    :aria-label="props.star.name"
                    :title="props.star.label"
                    @click="star"
                >
                    <AppIcon name="star" :size="22" />
                </button>
                <button
                    type="button"
                    class="square"
                    data-testid="map-finder-close"
                    :aria-label="t('nav.close')"
                    @click="close"
                >
                    <AppIcon name="x" :size="22" />
                </button>
            </div>
            <div class="route-cap-row route-cap-details">
                <span class="route-quick"><span v-for="fact in facts" :key="fact">{{ fact }}</span></span>
                <div v-if="s.hits.length > 1" class="route-pager">
                    <button class="route-pages" type="button" data-testid="route-pages" @click="selection.choose()">
                        {{ counter }}
                    </button>
                    <button
                        class="square"
                        type="button"
                        data-testid="route-previous"
                        :aria-label="t('gpx.edit.route.previous')"
                        @click="turn(-1)"
                    >
                        <AppIcon name="chevron-right" :size="20" />
                    </button>
                    <button
                        class="square"
                        type="button"
                        data-testid="route-next"
                        :aria-label="t('gpx.edit.route.next')"
                        @click="turn(1)"
                    >
                        <AppIcon name="chevron-right" :size="20" />
                    </button>
                </div>
            </div>
            <div class="sr-only" aria-live="polite" aria-atomic="true">
                {{ s.hits.length > 1 ? counter : '' }} {{ title }} {{ reading }}
            </div>
            <RoutePartStrip
                v-if="part && strip.length"
                :parts="strip"
                :current="part"
                :reading="describePart(part).join(' · ')"
                :pointed="props.pointed"
                @point="emit('pointPart', $event)"
                @choose="choosePart"
            />
            <div v-if="opened && part && result" class="route-compass">
                <span>{{ strip.length ? t(`routes.parts.${direction[0]}`) : '' }}</span>
                <button type="button" data-testid="route-whole" @click="model.choosePart(null)">
                    {{ t('routes.parts.whole') }}<template v-if="total != null">, {{ distance(total) }}</template>
                </button>
                <span>{{ strip.length ? t(`routes.parts.${direction[1]}`) : '' }}</span>
            </div>
        </div>
        <slot />
    </section>
</template>
