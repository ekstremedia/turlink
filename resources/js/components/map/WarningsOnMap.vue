<script setup lang="ts">
// The warnings (R52), one client for all that shows them: asks our server (`warnings/client.ts`), tells the screen what is
// warned where the map looks today (the chip's sign and the forecast panel's rows, `ui.warnedHere`) and along the route that
// is previewed (`ui.warnedAlong`), and draws the chosen
// day's areas of each source whose layer is on on the live map (`map/warnings-layer.ts`), saying on the map when something is
// wrong with one. It opens the sheet with the whole warning for a pressed area, sign or row, or a list. Fetched when a layer
// is first on, the map first stops close enough or a route is first previewed (`WarningsHost.vue`); `near` (either of the
// last two) and `on` say which. `weather` says whether the site has MET's weather warnings too: they are said in words and
// never drawn. The sheet's code follows when something can be pressed open, not with data saver on. `walking` (a walk is
// recorded or a route followed) has the warnings kept on the device, with the sheet's code, for when the network is gone.
// With none of the three nothing is asked. What is asked is the same for every place, route and layer.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { Component } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { warningsLayer, type Area, type Hit } from '../../map/warnings-layer';
import { useLeaving } from '../../motion';
import { mayFetchAhead } from '../../record/ahead';
import type { Controller } from '../../record/controller';
import {
    counts,
    warnedAlong,
    warnedAt,
    type Along,
    type Crossing,
    type Here,
    type Warned,
} from '../../warnings/applies';
import { createWarnings, type Shown } from '../../warnings/client';
import {
    dayDate,
    HAZARDS,
    hazardTitle,
    LAYERS,
    levelName,
    levelsOn,
    nveLanguage,
    oldText,
    OSLO,
    siteName,
    SOURCES,
    sourcePage,
    tellsNone,
    unavailableText,
    untilText,
    warningsOn,
    weatherArea,
    weatherPeriod,
    weatherTitle,
    type Hazard,
    type Item,
    type Layer,
    type NveAreaWarning,
    type SheetView,
    type Source,
    type Texts,
} from '../../warnings/model';
import { dayNames, now } from '../../warnings/now';
import { focusTestId, type ScreenUi } from './screen';
import { twice } from './share-sheet-source';
import { warningsSource } from './warnings-source';
import { MIN_ZOOM } from './weather-source';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    view: MapView;
    on: boolean;
    near: boolean;
    walking: boolean;
    weather: boolean;
}>();
/** Whether the list or the shapes are on their way: the host says so when it takes long. */
const emit = defineEmits<{ waiting: [waiting: boolean] }>();
const page = useI18n();
const { t, date, number } = page;
const language = computed(() => nveLanguage(page.locale));

const shown = shallowRef<Shown | null>(null);
const client = createWarnings((next) => (shown.value = next), language.value, props.weather);
watch(
    () => !shown.value || SOURCES.some((source) => shown.value![source]?.pending),
    (waiting) => emit('waiting', waiting),
    { immediate: true },
);
watch(
    () => props.walking,
    (walking) => {
        client.keep(walking);
        // The sheet is fetched on the first opening, which may be without a network.
        if (walking) void warningsSource.sheet().catch(() => {});
    },
    { immediate: true },
);
watch(
    () => props.on || props.near || props.walking,
    (wanted) => (wanted ? client.start() : client.stop()),
    { immediate: true },
);

/** The layers that are on. */
const enabled = computed(() => {
    const { avalanche, flood, landslide } = props.ctl.state.settings;
    return { avalanche: props.on && avalanche, flood: props.on && flood, landslide: props.on && landslide };
});

/** The chosen day's date, its avalanche levels (`null` where it has none that holds) and each hazard's warnings. */
const chosen = computed(() => dayDate(props.ui.warningDay, now.value));
const levels = computed(() => (shown.value ? levelsOn(shown.value.avalanche.days, chosen.value, now.value) : null));
const dayWarnings = (hazard: Hazard) =>
    computed(() => (shown.value ? warningsOn(shown.value[hazard].warnings, chosen.value, now.value) : []));
const ofDay = { flood: dayWarnings('flood'), landslide: dayWarnings('landslide') };
/** Whether a warning of the chosen day has no area to draw. */
const mapless = (hazard: Hazard) =>
    ofDay[hazard].value.some(
        (warning) => !shown.value?.[hazard].shapes?.features.some((feature) => feature.id === warning.id),
    );

/** What each source draws: `null` while its layer is off or its shapes are not here. */
const avalancheAreas = computed<Area[] | null>(() => {
    const shapes = enabled.value.avalanche ? shown.value?.avalanche.shapes : null;
    if (!shapes) return null;
    return shapes.features.map((region) => ({
        id: region.id,
        level: levels.value?.[String(region.id)] ?? -1,
        geometry: region.geometry,
    }));
});
const hazardAreas = (hazard: Hazard) =>
    computed<Area[] | null>(() => {
        const shapes = enabled.value[hazard] ? shown.value?.[hazard].shapes : null;
        if (!shapes) return null;
        return ofDay[hazard].value.flatMap(({ id, level }) => {
            const outline = shapes.features.find((feature) => feature.id === id);
            return outline ? [{ id, level, geometry: outline.geometry }] : [];
        });
    });
const areas = { avalanche: avalancheAreas, flood: hazardAreas('flood'), landslide: hazardAreas('landslide') };
const drawn = (source: Layer) => !!areas[source].value?.length;

let layer: ReturnType<typeof warningsLayer> | undefined;
const labels = computed(() => ({ flood: t('map.warnings.flood'), landslide: t('map.warnings.landslide') }));
watch(labels, (next) => layer?.setLabels(next));
let drawnOn: unknown;
function draw() {
    const live = props.view.live();
    if (live?.map !== drawnOn) {
        layer?.dispose();
        layer = undefined;
        drawnOn = live?.map;
    }
    // Nothing of ours is on the map, and no press is listened for, until a layer has something to draw.
    if (live && LAYERS.some(drawn)) layer ??= warningsLayer(live.map, labels.value, pressed);
    for (const source of LAYERS) layer?.show(source, areas[source].value);
}
// `view.at` is set once the map is up, and again after one that was started anew.
watch(() => [props.view.at !== null, ...LAYERS.map((source) => areas[source].value)] as const, draw, {
    immediate: true,
});

/** A press that closes the layers panel or the forecast is that alone, and none while a zone is placed or a trip is cut. */
let panelWasOpen = false;
const pointerDown = () => (panelWasOpen = props.ui.layersOpen || props.ui.weatherOpen);
onMounted(() => document.addEventListener('pointerdown', pointerDown, true));
onBeforeUnmount(() => {
    document.removeEventListener('pointerdown', pointerDown, true);
    client.stop();
    layer?.dispose();
    props.ui.warnedHere = null;
    props.ui.warnedAlong = null;
});
/** One warning under the press is opened; several, of one kind or of more, are listed to choose from. */
function pressed(hits: Hit[]) {
    if (panelWasOpen || props.ctl.state.placing !== null || props.ctl.trips.state.review?.trimming) return;
    void openSheet(chosenOf(hits.map(({ source, id }) => ({ source, id }))));
}
const chosenOf = (items: Item[]): SheetView =>
    items.length === 1 ? { kind: 'one', ...items[0]! } : { kind: 'here', items };

const Sheet = shallowRef<Component | null>(null);
/** What the sheet shows. Kept while it fades out. */
const view = ref<SheetView>({ kind: 'list' });
const sheetOpen = ref(false);
/** The source whose whole warnings the sheet reads; the list's are avalanche's, for the names of its regions. */
const reading = computed<Source | null>(() =>
    view.value.kind === 'one' ? view.value.source : view.value.kind === 'list' ? 'avalanche' : null,
);
/** The last answer about each source's texts, and the list it was asked under; typed as a hazard's, the sheet knows which. */
const read = shallowRef<Partial<Record<Source, { texts: Texts<NveAreaWarning>; list: string | undefined }>>>({});
/**
 * The texts the sheet may show: never ones kept from before the list on the map, which may give a higher level than they do;
 * until the new answer is here the warning is being fetched. An answer to the list's own question is shown whatever its age:
 * NVE's English is another copy than the list's, and may be a little older.
 */
const texts = computed(() => {
    const source = reading.value;
    const last = source && read.value[source];
    if (!source || !last) return null;
    const list = shown.value?.[source]?.fetched;
    const newer = !!list && !!last.texts.fetched && Date.parse(last.texts.fetched) >= Date.parse(list);
    return last.list === list || newer ? last.texts : null;
});
/** Counts each source's requests, so that an earlier one that answers late writes nothing. */
const latest: Partial<Record<Source, number>> = {};
watch(language, (next) => {
    client.setLanguage(next);
    read.value = {};
    for (const source of SOURCES) latest[source] = (latest[source] ?? 0) + 1;
});
let fetching = false;
const keepSheet = (component: Component) => (Sheet.value = component);

/** Asked at each opening, and again when the list is newer than what the sheet shows. */
async function readTexts(source: Source) {
    const mine = (latest[source] ?? 0) + 1;
    latest[source] = mine;
    const list = shown.value?.[source]?.fetched;
    // "Cannot be fetched" is not said while it is being fetched again.
    if (read.value[source]?.texts.state === 'unavailable') read.value = { ...read.value, [source]: undefined };
    const answer = await client.texts<NveAreaWarning>(source);
    if (mine === latest[source]) read.value = { ...read.value, [source]: { texts: answer, list } };
}
watch(
    () => {
        const source = reading.value;
        return sheetOpen.value && source ? `${language.value} ${source} ${shown.value?.[source]?.fetched}` : '';
    },
    (key) => key && void readTexts(reading.value!),
);

async function openSheet(next: SheetView) {
    const wanted = props.on;
    view.value = next;
    if (!Sheet.value) {
        if (fetching) return;
        fetching = true;
        try {
            keepSheet((await twice(() => warningsSource.sheet())).default);
        } catch {
            props.ui.say(t('map.warnings.failed'));
            return;
        } finally {
            fetching = false;
        }
    }
    // The layer was switched off while the sheet was fetched: a sheet asked for from the map is not wanted any more.
    if (wanted && !props.on) return;
    sheetOpen.value = true;
}
watch(
    () => props.ui.warningList,
    (asked) => {
        if (!asked) return;
        props.ui.warningList = false;
        void openSheet({ kind: 'list' });
    },
    { immediate: true },
);
watch(
    () => props.on,
    (on) => !on && (sheetOpen.value = false),
);
function close() {
    sheetOpen.value = false;
    // The dialog gives the focus back to what had it, which fails when that was in the layers panel: opening the dialog shut
    // the panel. The browser then goes on naming what was focused inside the closed dialog for a while.
    void nextTick(() => {
        const at = document.activeElement;
        const lost =
            !at ||
            at === document.body ||
            !!at.closest('dialog:not([open])') ||
            (!props.ui.layersOpen && !!at.closest('.map-layers-menu'));
        if (lost) focusTestId('map-layers');
    });
}

const time = (value: string) =>
    date(value, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: OSLO,
    });

/** A sign and a row speak of today: the sheet they open shows that day, and the map's day with it. */
function openToday(next: SheetView) {
    props.ui.warningDay = 0;
    void openSheet(next);
}

/** Whose the warnings are, under rows of them: each source's own credit, for the rows that have its words. */
const varsom = computed(() => (language.value === 'nb' ? 'https://www.varsom.no/' : 'https://www.varsom.no/en/'));
const met = computed(() => (language.value === 'nb' ? 'https://www.met.no/' : 'https://www.met.no/en'));
function creditsOf(rows: ReadonlyArray<{ kind: Source }>) {
    const nve = rows.some((one) => one.kind !== 'weather');
    const weather = rows.some((one) => one.kind === 'weather');
    return [
        ...(nve ? [{ text: t('map.warnings.credit_short'), href: varsom.value }] : []),
        ...(weather ? [{ text: t('warnings.weather.credit_short'), href: met.value }] : []),
    ];
}

/** Where a source that cannot be told is read, and what the link says where that is not Varsom. */
const elsewhere = (source: Source, day: string) => ({
    href: sourcePage(source, language.value, day),
    ...(source === 'weather' && { site: siteName(source) }),
});

/** The sources the site has: MET's only where it is switched on. */
const present = (all: Shown) => SOURCES.filter((source) => all[source]);

const weatherWarning = (id: Item['id']) => shown.value!.weather!.warnings.find((one) => one.id === id)!;

/** One warning at the place, as a row of the panel says it. */
function row({ kind, level, id, name, everywhere }: Warned) {
    const key = `${kind}-${id}`;
    const open = () => openToday({ kind: 'one', source: kind, id });
    if (kind === 'weather') {
        const warning = weatherWarning(id);
        const place = [weatherPeriod(page, warning, now.value), everywhere && t('warnings.weather.no_area')];
        return {
            key,
            kind,
            id,
            level,
            title: weatherTitle(t, warning),
            area: weatherArea(warning, language.value),
            place: place.filter(Boolean).join(' · '),
            open,
        };
    }
    const warning = kind === 'avalanche' ? undefined : shown.value?.[kind].warnings.find((one) => one.id === id);
    const until = warning && untilText(page, warning, dayDate(0, now.value));
    const avalanche = kind === 'avalanche';
    const place = [avalanche && name, until, everywhere && t('warnings.no_map_area')];
    return {
        key,
        kind,
        id,
        level,
        title: avalanche
            ? t('warnings.here.avalanche', { level, name: levelName(t, level) })
            : hazardTitle(t, kind, level),
        // A flood's or a landslide's area is in NVE's Norwegian words.
        area: !avalanche && name ? ({ text: name, lang: 'nb' } as const) : undefined,
        place: place.filter(Boolean).join(' · '),
        open,
    };
}

/**
 * What is warned where the map looks today, in words. `null` where there is no "here": the map is zoomed too far out. It is
 * worked out on the device (`warnings/applies.ts`), and each source that cannot be told is said to be unavailable.
 */
const here = computed<Here | null>(() => {
    const at = props.view.at;
    if (!props.near || !at || at.zoom < MIN_ZOOM) return null;
    const all = shown.value;
    const fetchingNote = { text: t('map.warnings.fetching') };
    if (!all) return { sign: null, rows: [], notes: [fetchingNote], foot: null };
    const found = warnedAt(all, at.lon, at.lat, now.value);
    const rows = present(all)
        .flatMap((source) => found[source] ?? [])
        .sort((a, b) => b.level - a.level)
        .map(row);
    const notes: Here['notes'] = present(all).some((source) => all[source]!.pending) ? [fetchingNote] : [];
    const today = dayDate(0, now.value);
    const olds: string[] = [];
    for (const source of present(all)) {
        const of = all[source]!;
        if (!found[source]) {
            if (!of.pending) notes.push({ text: unavailableText(t, source), ...elsewhere(source, today) });
        } else if (of.state === 'old' && of.fetched) {
            const text = oldText(t, source, time(of.fetched));
            notes.push({ text });
            olds.push(text);
        }
    }
    // The sign speaks of fewer than the rows: only of what counts for one.
    const signed = rows.filter((one) => counts(one.kind, one.level));
    const said = [
        ...signed.map(({ title, area, place }) => [{ text: title }, ...(area ? [area] : []), { text: place }]),
        ...olds.map((text) => [{ text }]),
    ].flatMap((sentence, at) =>
        sentence
            .filter(({ text }) => text)
            .flatMap((part, nth) => [...(nth ? [{ text: ', ' }] : at ? [{ text: '. ' }] : []), part]),
    );
    const known = present(all).some((source) => found[source]);
    return {
        sign: signed.length
            ? {
                  level: Math.max(...signed.map((one) => one.level)),
                  count: signed.length,
                  said,
                  // With several, the sign alone cannot say which is meant: they are listed.
                  open: () => openToday(chosenOf(signed.map(({ kind, id }) => ({ source: kind, id })))),
              }
            : null,
        rows,
        notes,
        foot: known ? { safe: t('warnings.safe'), credits: creditsOf(rows) } : null,
    };
});
watch(here, (value) => (props.ui.warnedHere = value), { immediate: true });

/** A warning the previewed route runs into, as a row of the preview says it. */
function crossingRow({ kind, id, level, name, everywhere, days }: Crossing) {
    const names = dayNames(page, now.value);
    const nameAt = (day: string) => names[[0, 1, 2].findIndex((ahead) => dayDate(ahead, now.value) === day)]!;
    // The sheet and the map are opened on the first day that has the level the row's sign shows.
    const at = [0, 1, 2].findIndex((ahead) =>
        days.some((day) => day.level === level && day.date === dayDate(ahead, now.value)),
    ) as 0 | 1 | 2;
    const open = () => {
        props.ui.warningDay = at;
        void openSheet({ kind: 'one', source: kind, id });
    };
    const key = `${kind}-${id}`;
    if (kind === 'weather') {
        const warning = weatherWarning(id);
        const area = weatherArea(warning, language.value);
        const when = [
            days.map((day) => nameAt(day.date)).join(' · '),
            weatherPeriod(page, warning, now.value),
            everywhere && t('warnings.weather.no_area'),
        ];
        return {
            key,
            kind,
            level,
            title: weatherTitle(t, warning),
            place: area?.text ?? '',
            lang: area?.lang,
            loud: counts(kind, level),
            days: when.filter(Boolean).join(' · '),
            open,
        };
    }
    const warning = kind === 'avalanche' ? undefined : shown.value?.[kind].warnings.find((one) => one.id === id);
    // An avalanche region has a level for each day; a flood or landslide warning has one, and may end in a morning.
    const said = days.map((day) => {
        if (kind === 'avalanche') {
            const value = day.level ? number(day.level) : levelName(t, day.level);
            return `${nameAt(day.date)}: ${value}`;
        }
        const until = warning && untilText(page, warning, day.date);
        return [nameAt(day.date), until].filter(Boolean).join(' ');
    });
    return {
        key,
        kind,
        level,
        title:
            kind === 'avalanche'
                ? t('warnings.here.avalanche', { level, name: levelName(t, level) })
                : hazardTitle(t, kind, level),
        place: name,
        lang: kind === 'avalanche' ? undefined : ('nb' as const),
        loud: counts(kind, level),
        days: [said.join(' · '), everywhere && t('warnings.no_map_area')].filter(Boolean).join(' · '),
        open,
    };
}

/**
 * What the previewed route runs into, in words (`routes/RouteWarnings.vue`). "No warning" is said only of the whole line and
 * of every source, each current and telling of all three days: anything less is said for what it is.
 */
const along = computed<Along | null>(() => {
    const line = props.ui.routeLine;
    if (!line) return null;
    const title = t('warnings.route.title');
    const all = shown.value;
    const fetchingNote = { text: t('map.warnings.fetching') };
    if (!all) return { title, rows: [], notes: [fetchingNote], foot: null };
    const today = dayDate(0, now.value);
    const notes: Along['notes'] = [];
    if (line.lost) notes.push({ text: t('warnings.route.line_lost'), href: varsom.value });
    else if (!line.whole) notes.push({ text: t('warnings.route.line') });
    if (present(all).some((source) => all[source]!.pending)) notes.push(fetchingNote);

    const told = warnedAlong(all, line.lines, now.value);
    const names = dayNames(page, now.value);
    const rows = present(all)
        .flatMap((source) => told[source].found)
        .sort((a, b) => b.level - a.level)
        .map(crossingRow);
    const kinds: Record<Source, string> = {
        avalanche: t('map.warnings.avalanche'),
        flood: t('map.warnings.flood'),
        landslide: t('map.warnings.landslide'),
        weather: t('warnings.weather.title'),
    };
    for (const source of present(all)) {
        const of = all[source]!;
        const link = { ...elsewhere(source, today), kind: kinds[source] };
        const { untold } = told[source];
        // While it is fetched, the note above speaks for what is missing; what is shown and old is still said to be.
        if (!of.pending && of.state === 'unavailable') notes.push({ text: unavailableText(t, source), ...link });
        else if (!of.pending && untold.length) {
            const days = untold.map(
                (date) => names[[0, 1, 2].findIndex((ahead) => dayDate(ahead, now.value) === date)],
            );
            notes.push({ text: t('warnings.route.untold', { kind: kinds[source], days: days.join(', ') }), ...link });
        }
        if (of.state === 'old' && of.fetched) notes.push({ text: oldText(t, source, time(of.fetched)) });
    }
    // "No warnings" names what was looked at: weather warnings only where the site has them.
    const none = all.weather ? t('warnings.route.none_weather') : t('warnings.route.none');
    const foot = { safe: t('warnings.safe'), credits: creditsOf(rows) };
    return { title, rows, notes, none: rows.length || notes.length ? undefined : none, foot };
});
watch(along, (value) => (props.ui.warnedAlong = value), { immediate: true });

/**
 * A warning can be pressed open: an area on the map, a row in the open forecast panel or in the previewed route, or the
 * list's button in the open layers panel. The sheet's code is then fetched ahead, so that the press answers at once
 * (`docs/performance.md`); with data saver on it waits for the press.
 */
const openable = computed(
    () =>
        LAYERS.some(drawn) ||
        (props.ui.weatherOpen && !!here.value?.rows.length) ||
        !!along.value?.rows.length ||
        (props.on && props.ui.layersOpen),
);
watch(
    openable,
    (openable) => {
        if (openable && mayFetchAhead()) void warningsSource.sheet().catch(() => {});
    },
    { immediate: true },
);

/** What the map has to say of each layer that is on. An empty map must never read as nothing warned. */
const trouble = computed(() => {
    const all = shown.value;
    if (!all) return null;
    const lines: Array<{ source: Layer; text: string; link: boolean; read?: boolean }> = [];
    for (const source of LAYERS) {
        const of = all[source];
        if (!enabled.value[source]) continue;
        const old = of.state === 'old' && of.fetched ? oldText(t, source, time(of.fetched)) : null;
        if (of.pending) {
            // Nothing is said to be missing while it is fetched; what is drawn and old is still said to be.
            if (old) lines.push({ source, text: old, link: false });
        } else if (of.state === 'unavailable') {
            lines.push({ source, text: unavailableText(t, source), link: true });
        } else if (source === 'avalanche') {
            if (!of.areas) lines.push({ source, text: t('warnings.note.areas'), link: true, read: true });
            else if (!levels.value) lines.push({ source, text: t('warnings.note.no_day'), link: true });
            if (old) lines.push({ source, text: old, link: false });
        } else {
            if (mapless(source)) {
                const text = source === 'flood' ? t('warnings.flood.no_area') : t('warnings.landslide.no_area');
                lines.push({ source, text, link: true, read: true });
            }
            if (old) lines.push({ source, text: old, link: false });
            if (!ofDay[source].value.length && !tellsNone(of, chosen.value)) {
                const text = source === 'flood' ? t('warnings.flood.untold') : t('warnings.landslide.untold');
                lines.push({ source, text, link: true });
            }
        }
    }
    // One button for the list, however many lines ask for it.
    const first = lines.findIndex((line) => line.read);
    return lines.length ? lines.map((line, at) => ({ ...line, read: at === first })) : null;
});
const note = useTemplateRef<HTMLElement>('note');
const { shown: said, leaving } = useLeaving(() => trouble.value, note);

/**
 * That the chosen day has no flood or landslide warning is said once, in passing: an empty map is then an answer, not a
 * fault, and nothing is wrong that would have to stay on it.
 */
const quiet = computed(() => {
    const all = shown.value;
    if (!all) return '';
    const none = HAZARDS.filter(
        (hazard) =>
            enabled.value[hazard] &&
            !all[hazard].pending &&
            !ofDay[hazard].value.length &&
            tellsNone(all[hazard], chosen.value),
    );
    return none.length ? `${chosen.value} ${none.join(' ')}` : '';
});
const told = new Set<string>();
watch(
    quiet,
    (key) => {
        if (!key || told.has(key)) return;
        told.add(key);
        const [, ...none] = key.split(' ');
        props.ui.say(
            none.length > 1
                ? t('warnings.none_both')
                : none[0] === 'flood'
                  ? t('warnings.flood.none')
                  : t('warnings.landslide.none'),
            'map-warnings-none',
        );
    },
    { immediate: true },
);
</script>

<template>
    <!-- There before its words, or they would not be read out (`SaidLine.vue`), and without room of its own while it is empty. -->
    <div role="status" class="empty:absolute">
        <div
            v-if="said"
            ref="note"
            class="map-note map-warnings-note comes from-below"
            :inert="leaving"
            data-testid="map-warnings-note"
        >
            <p v-for="line in said" :key="`${line.source} ${line.text}`">
                <span>{{ line.text }}</span>
                <button
                    v-if="line.read"
                    type="button"
                    class="map-note-action"
                    data-testid="map-warnings-read"
                    @click="openSheet({ kind: 'list' })"
                >
                    {{ t('warnings.note.read') }}
                </button>
                <a
                    v-if="line.link"
                    class="map-note-link map-note-action"
                    :href="sourcePage(line.source, language, chosen)"
                    target="_blank"
                    rel="noopener noreferrer"
                    >Varsom.no</a
                >
            </p>
        </div>
    </div>
    <component
        :is="Sheet"
        v-if="Sheet"
        :open="sheetOpen"
        :view="view"
        :day="props.ui.warningDay"
        :shown="shown"
        :texts="texts"
        @close="close"
        @view="view = $event"
        @day="props.ui.warningDay = $event"
    />
</template>
