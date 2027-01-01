<script setup vapor lang="ts">
// The warnings in words (R52): one whole, those at a pressed place, or all of them, source by source. An avalanche warning
// is every field NVE sends for one region and one day, in the order a walker needs it (a flood or landslide warning is
// `WarningArea.vue`, one of MET's weather warnings `WarningWeather.vue`). NVE's rule is that a warning is not complete
// unless all of it is presented, so what has no place of its own, a field NVE adds tomorrow too, stands under "More
// details". Our words are in the page's language, NVE's and MET's in their own two (`lang` says which). Unknown is said
// to be unknown, a source that cannot be had is said so by itself, and no warning is never said to mean safe.
//
// It asks nothing: `shown` is what the sources say and `texts` the whole warnings of the source that is read (`null` while
// they are fetched). Fetched, with its texts, on the first opening (`WarningsOnMap.vue`). It stays mounted when closed, so
// that it can ease out.
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import '../../../css/warning-rows.css';
import '../../../css/warning-sheet.css';
import { useI18n } from '../../i18n';
import type { Shown } from '../../warnings/client';
import {
    each,
    filled,
    languageOf,
    list,
    names,
    rest,
    stampWith,
    unplaced,
    words,
    type Fields,
    type Row,
} from '../../warnings/fields';
import {
    dayDate,
    eventName,
    HAZARDS,
    hazardLevel,
    hazardTitle,
    laterWarnings,
    levelName,
    levelsOn,
    MET_WARNINGS,
    nveLanguage,
    oldText,
    sourcePage,
    tellsNone,
    unavailableText,
    untilText,
    varsomRegion,
    warningOn,
    warningsOn,
    weatherArea,
    weatherPeriod,
    weatherTitle,
    type Item,
    type NveAreaWarning,
    type NveWarning,
    type SheetView,
    type Source,
    type Texts,
    type WeatherText,
    type WeatherWarning,
} from '../../warnings/model';
import { now } from '../../warnings/now';
import AppDialog from '../ui/AppDialog.vue';
import WarningArea from './WarningArea.vue';
import WarningDays from './WarningDays.vue';
import WarningWait from './WarningWait.vue';
import WarningWeather from './WarningWeather.vue';

const props = defineProps<{
    open: boolean;
    view: SheetView;
    day: 0 | 1 | 2;
    shown: Shown | null;
    /** The whole warnings of the source `view` reads: avalanche's, a flood or landslide source's or MET's. */
    texts: Texts | Texts<NveAreaWarning> | Texts<WeatherText> | null;
}>();
const emit = defineEmits<{ close: []; view: [view: SheetView]; day: [day: 0 | 1 | 2] }>();
const page = useI18n();
const { t, date, number } = page;
const language = computed(() => nveLanguage(page.locale));
/** Spanish and English get NVE's English, which is Norwegian in places. */
const mixed = computed(() => language.value === 'en');

/** The avalanche region that is read, or `null`. */
const region = computed(() =>
    props.view.kind === 'one' && props.view.source === 'avalanche' ? Number(props.view.id) : null,
);
/** The flood or landslide warning that is read, or `null`. */
const single = computed(() =>
    props.view.kind === 'one' && (props.view.source === 'flood' || props.view.source === 'landslide')
        ? { hazard: props.view.source, id: Number(props.view.id) }
        : null,
);
/** The weather warning that is read, by its id, or `null`. */
const report = computed(() =>
    props.view.kind === 'one' && props.view.source === 'weather' ? String(props.view.id) : null,
);
const reported = computed(() => props.shown?.weather?.warnings.find((one) => one.id === report.value));
const avalanche = computed(() => props.shown?.avalanche ?? null);
const texts = computed(() => (single.value || report.value !== null ? null : (props.texts as Texts | null)));

const stamp = stampWith(date);

const sorted = (value: unknown) => list(value).sort((a, b) => Number(a.SortOrder) - Number(b.SortOrder));

const onDay = computed(() => dayDate(props.day, now.value));
const dayName = computed(() =>
    date(`${onDay.value}T12:00:00Z`, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }),
);
const levels = computed(() => (avalanche.value ? levelsOn(avalanche.value.days, onDay.value, now.value) : null));

const warning = computed<NveWarning | undefined>(() =>
    region.value === null || !texts.value ? undefined : warningOn(texts.value, region.value, onDay.value, now.value),
);

const nameOf = (id: number) =>
    avalanche.value?.shapes?.features.find((one) => one.id === id)?.properties.name ??
    texts.value?.warnings.find((one) => one.RegionId === id)?.RegionName ??
    t('warnings.region', { id });

/**
 * The level to show: the warning's own, else the list's; `null` for unknown. A text from an older copy than the list's (NVE's
 * English is a copy of its own) gives way to the list, so that the sheet never says less than the map.
 */
const level = computed(() => {
    const listed = region.value === null ? null : (levels.value?.[String(region.value)] ?? null);
    const own = warning.value ? Number(warning.value.DangerLevel) : NaN;
    const older = Date.parse(texts.value?.fetched ?? '') < Date.parse(avalanche.value?.fetched ?? '');
    return Number.isInteger(own) && !(older && listed !== null) ? own : listed;
});
/** From when the text is, where the level above it is not the text's own: it is never contradicted in silence. */
const changedSince = computed(() =>
    warning.value && level.value !== Number(warning.value.DangerLevel) ? stamp(texts.value?.fetched) : null,
);
const sign = (value: number | null) => (value === null ? '?' : value === 0 ? '–' : String(value));

/**
 * Every region the list, the shapes or the texts know, the most serious first and the unknown ones last: a region the chosen
 * day says nothing about is not one that can be left out.
 */
const regions = computed(() =>
    [
        ...new Set([
            ...Object.keys(levels.value ?? {}).map(Number),
            ...(avalanche.value?.shapes?.features ?? []).map((one) => one.id),
            ...(texts.value?.warnings ?? []).map((one) => one.RegionId),
        ]),
    ]
        .map((id) => ({ id, level: levels.value?.[String(id)] ?? null, name: nameOf(id) }))
        .sort((a, b) => (b.level ?? -1) - (a.level ?? -1) || a.name.localeCompare(b.name, 'nb')),
);

/**
 * NVE's heights of an exposed slope. `ExposedHeightFill` is NVE's code list (api.nve.no/doc/snoeskredvarsel/) of which part
 * of its figure is black, the exposed one: 1 white at the bottom (above), 2 black at the bottom (below), 3 white in the middle
 * (above the upper height and below the lower), 4 black in the middle (between the two). With any other code the numbers are
 * shown as they are, unless both are 0, which is how NVE leaves them ungiven.
 */
function heights(from: Fields) {
    const fill = Number(from.ExposedHeightFill);
    const one = Number(from.ExposedHeight1);
    const two = Number(from.ExposedHeight2 ?? 0);
    const [low, high] = [Math.min(one, two), Math.max(one, two)];
    if (!Number.isFinite(one)) return null;
    if (fill === 1) return t('warnings.height.above', { m: number(one) });
    if (fill === 2) return t('warnings.height.below', { m: number(one) });
    if (fill === 3) return t('warnings.height.outer', { high: number(high), low: number(low) });
    if (fill === 4) return t('warnings.height.between', { low: number(low), high: number(high) });
    const given = [...new Set([low, high])].filter((height) => Number.isFinite(height));
    return given.some((height) => height !== 0)
        ? t('warnings.height.plain', { m: given.map((height) => number(height)).join(', ') })
        : null;
}

/** Eight sectors from north, clockwise, as `ValidExpositions` has them. */
const sectors = Array.from({ length: 8 }, (_, at) => {
    const point = (degrees: number) => {
        const angle = (degrees * Math.PI) / 180;
        return `${(30 + 28 * Math.sin(angle)).toFixed(2)} ${(30 - 28 * Math.cos(angle)).toFixed(2)}`;
    };
    return `M30 30L${point(at * 45 - 22.5)}A28 28 0 0 1 ${point(at * 45 + 22.5)}Z`;
});

/** A label and what stands beside it. The language is NVE's, and left out where the words are ours. */
type Fact<Known = string> = [label: Known, value: Known, lang?: 'nb' | 'en'];
/** The facts that NVE has given. */
const given = (facts: Array<Fact<string | null>>) => facts.filter((fact): fact is Fact => !!fact[0] && !!fact[1]);

const problems = computed(() => {
    const directions = t('warnings.directions').split(',');
    return list(warning.value?.AvalancheProblems).map((problem) => {
        const exposed = words(problem.ValidExpositions);
        const aspects = (exposed ?? '').split('').map((bit) => bit === '1');
        const trigger = words(problem.AvalTriggerSimpleName);
        const sensitivity = words(problem.AvalTriggerSensitivityName);
        const nve = language.value;
        return {
            name: words(problem.AvalancheProblemTypeName),
            level: words(problem.DangerLevelName),
            summary: words(problem.TriggerSenitivityPropagationDestuctiveSizeText),
            aspects,
            aspectNames: directions.filter((_, at) => aspects[at]).join(', '),
            // Each with the language of NVE's words; the heights are in ours.
            facts: given([
                [t('warnings.problem.avalanche'), words(problem.AvalancheExtName), nve],
                [t('warnings.problem.type'), words(problem.AvalancheTypeName), nve],
                [t('warnings.problem.cause'), words(problem.AvalCauseName), nve],
                [t('warnings.problem.probability'), words(problem.AvalProbabilityName), nve],
                // NVE often says the same twice: the sensitivity is the row that stays.
                [t('warnings.problem.trigger'), trigger === sensitivity ? null : trigger, nve],
                [t('warnings.problem.sensitivity'), sensitivity, nve],
                [t('warnings.problem.size'), words(problem.DestructiveSizeExtName), nve],
                [t('warnings.problem.spread'), words(problem.AvalPropagationName), nve],
                [t('warnings.problem.height'), heights(problem)],
                // What cannot be drawn as the eight directions is shown as it came.
                [t('warnings.problem.aspects'), aspects.length === 8 ? null : exposed],
            ]),
        };
    });
});

const mountain = computed(() => {
    const weather = (warning.value?.MountainWeather ?? null) as Fields | null;
    if (!weather) return null;
    return {
        lines: [...sorted(weather.MeasurementTexts).map((one) => words(one.Text)), words(weather.Comment)].filter(
            (line): line is string => !!line,
        ),
        // Each with the language of its label, where that is NVE's word and not ours.
        rows: given([
            [t('warnings.cloud'), words(weather.CloudCoverName)],
            ...sorted(weather.MeasurementTypes).map((type): Fact<string | null> => [
                words(type.Name),
                sorted(type.MeasurementSubTypes)
                    .filter((sub) => words(sub.Value))
                    .map((sub) => `${words(sub.Name)} ${words(sub.Value)}`)
                    .join(', '),
                language.value,
            ]),
        ]),
        saved: stamp(weather.LastSavedTime),
    };
});

/** NVE writes "not given" where there is no emergency warning: that is no warning to head the page with. */
const emergency = computed(() => {
    const text = words(warning.value?.EmergencyWarning);
    return text === 'Ikke gitt' || text === 'Not given' ? null : text;
});

/** The long texts, in the order a walker reads them. */
const sections = computed(() =>
    (
        [
            [t('warnings.assessment'), warning.value?.AvalancheDanger],
            [t('warnings.weak_layers'), warning.value?.CurrentWeaklayers],
            [t('warnings.snow_surface'), warning.value?.SnowSurface],
            [t('warnings.activity'), warning.value?.LatestAvalancheActivity],
            [t('warnings.observations'), warning.value?.LatestObservations],
        ] as const
    )
        .map(([title, value]) => [title, words(value)] as const)
        .filter((section): section is [string, string] => !!section[1]),
);

/**
 * Fields with a place of their own above, and the codes whose names are shown (`RegionTypeId`, `ExtremWeatherId`) or that
 * are read together with another (the heights and the position). Every other one that NVE sends is listed under "More
 * details".
 */
const PLACED = new Set([
    'RegionName',
    'DangerLevel',
    'DangerLevelName',
    'ValidFrom',
    'ValidTo',
    'PublishTime',
    'NextWarningTime',
    'DangerIncreaseTime',
    'DangerDecreaseTime',
    'MainText',
    'AvalancheDanger',
    'AvalancheProblems',
    'AvalancheAdvices',
    'SnowSurface',
    'CurrentWeaklayers',
    'LatestAvalancheActivity',
    'LatestObservations',
    'MountainWeather',
    'CountyList',
    'MunicipalityList',
    'Author',
    'RegionTypeId',
    'ExtremWeatherId',
    'UtmEast',
    'UtmNorth',
    'ExposedHeight1',
    'ExposedHeight2',
]);
/**
 * What has its place inside a problem, an advice and the mountain weather: the texts and names that are shown, the codes of
 * those names, the numbers that only order them, and NVE's pictures, which are not loaded.
 */
const PROBLEM = new Set([
    'AvalancheProblemId',
    'AvalancheProblemTypeId',
    'AvalancheProblemTypeName',
    'DangerLevel',
    'DangerLevelName',
    'TriggerSenitivityPropagationDestuctiveSizeText',
    'ValidExpositions',
    'ExposedHeight1',
    'ExposedHeight2',
    'ExposedHeightFill',
    'AvalancheExtId',
    'AvalancheExtName',
    'AvalancheTypeId',
    'AvalancheTypeName',
    'AvalCauseId',
    'AvalCauseName',
    'AvalProbabilityId',
    'AvalProbabilityName',
    'AvalTriggerSimpleId',
    'AvalTriggerSimpleName',
    'AvalTriggerSensitivityId',
    'AvalTriggerSensitivityName',
    'DestructiveSizeExtId',
    'DestructiveSizeExtName',
    'AvalPropagationId',
    'AvalPropagationName',
]);
const ADVICE = new Set(['AdviceID', 'Text', 'ImageUrl']);
const WEATHER = new Set([
    'CloudCoverId',
    'CloudCoverName',
    'Comment',
    'LastSavedTime',
    'MeasurementTexts',
    'MeasurementTypes',
]);
const MEASURED_TEXT = new Set(['SortOrder', 'Text']);
const MEASURED = new Set(['Id', 'SortOrder', 'Name', 'MeasurementSubTypes']);
const MEASURED_PART = new Set(['Id', 'SortOrder', 'Name', 'Value']);

const inside = (all: Fields): Row[] => {
    const weather = (all.MountainWeather ?? {}) as Fields;
    return [
        ...each(all.AvalancheProblems, PROBLEM, 'AvalancheProblems'),
        ...each(all.AvalancheAdvices, ADVICE, 'AvalancheAdvices'),
        ...unplaced(weather, WEATHER, 'MountainWeather'),
        ...each(weather.MeasurementTexts, MEASURED_TEXT, 'MeasurementTexts'),
        ...each(weather.MeasurementTypes, MEASURED, 'MeasurementTypes'),
        ...list(weather.MeasurementTypes).flatMap((type, at) =>
            each(type.MeasurementSubTypes, MEASURED_PART, `MeasurementTypes ${at + 1}, MeasurementSubTypes`),
        ),
    ];
};

const more = computed(() => {
    const all = warning.value as Fields | undefined;
    if (!all) return [];
    const known: Row[] = [
        ['RegionId', t('warnings.field.region'), all.RegionId],
        ['RegionTypeName', t('warnings.field.region_type'), all.RegionTypeName],
        ['RegId', t('warnings.field.warning'), all.RegId],
        ['PreviousWarningRegId', t('warnings.field.previous'), all.PreviousWarningRegId],
        ['UtmZone', t('warnings.field.position'), all.UtmZone ? `${all.UtmZone} ${all.UtmEast} ${all.UtmNorth}` : null],
        ['IsTendency', t('warnings.field.tendency'), all.IsTendency ? t('warnings.yes') : t('warnings.no'), true],
        ['ExtremWeatherName', t('warnings.field.extreme'), all.ExtremWeatherName],
        ['EmergencyWarning', t('warnings.emergency'), emergency.value ? null : all.EmergencyWarning],
        ['ExposedHeightFill', t('warnings.problem.height'), heights(all), true],
        ['LangKey', t('warnings.field.language'), all.LangKey],
    ];
    return filled([...known, ...rest(all, PLACED, known), ...inside(all)], language.value);
});

/** A source's warnings of the chosen day, or `null` where they cannot be told (and `pending` says whether yet). */
const hazards = computed(() =>
    HAZARDS.map((hazard) => {
        const source = props.shown?.[hazard];
        const known = source && source.state !== 'unavailable' ? source : null;
        const untold = !!known && !tellsNone(known, onDay.value);
        return {
            hazard,
            title: hazard === 'flood' ? t('map.warnings.flood') : t('map.warnings.landslide'),
            untold,
            none: untold
                ? hazard === 'flood'
                    ? t('warnings.flood.untold')
                    : t('warnings.landslide.untold')
                : hazard === 'flood'
                  ? t('warnings.flood.none')
                  : t('warnings.landslide.none'),
            href: sourcePage(hazard, language.value, onDay.value),
            pending: !!source?.pending && !known,
            warnings: known
                ? warningsOn(known.warnings, onDay.value, now.value).map((one) => ({
                      ...one,
                      until: untilText(page, one, onDay.value),
                  }))
                : null,
        };
    }),
);

/** One weather warning as a row of a list says it. */
const weatherRow = (one: WeatherWarning) => ({
    id: one.id,
    level: one.level || null,
    title: weatherTitle(t, one),
    area: weatherArea(one, language.value),
    when: weatherPeriod(page, one, now.value),
});
/**
 * MET's warnings of the chosen day, and under them those that begin after the last day, which no day would show. `null`
 * where the site has none of MET's.
 */
const weather = computed(() => {
    const source = props.shown?.weather;
    if (!source) return null;
    const known = source.state !== 'unavailable' ? source : null;
    const untold = !!known && !tellsNone(known, onDay.value);
    return {
        pending: source.pending && !known,
        warnings: known ? warningsOn(known.warnings, onDay.value, now.value).map(weatherRow) : null,
        later: known ? laterWarnings(known.warnings, now.value).map(weatherRow) : [],
        none: untold ? t('warnings.weather.untold') : t('warnings.weather.none'),
        untold,
    };
});

/** One warning at the pressed place, in words. */
function told({ source, id }: Item) {
    if (source === 'avalanche') {
        const value = levels.value?.[String(id)] ?? null;
        const name = levelName(t, value);
        return {
            source,
            id,
            level: value,
            title: value
                ? t('warnings.here.avalanche', { level: value, name })
                : `${t('map.warnings.avalanche')}: ${name}`,
            area: undefined,
            place: nameOf(Number(id)),
        };
    }
    if (source === 'weather') {
        const of = props.shown?.weather;
        const found = of?.warnings.find((one) => one.id === id);
        const row = found && weatherRow(found);
        const missing =
            !of || of.state === 'unavailable'
                ? unavailableText(t, source)
                : of.lapsed?.includes(id)
                  ? t('warnings.weather.lapsed')
                  : t('warnings.gone');
        return {
            source,
            id,
            level: row?.level ?? null,
            title: row?.title ?? missing,
            area: row?.area,
            place: row?.when ?? '',
        };
    }
    const of = props.shown?.[source];
    const found = of?.warnings.find((one) => one.id === id);
    // A source that is not available has none to find: that says nothing of whether the warning still holds.
    const missing = !of || of.state === 'unavailable' ? unavailableText(t, source) : t('warnings.gone');
    return {
        source,
        id,
        level: found?.level ?? null,
        title: found ? hazardTitle(t, source, found.level) : missing,
        // NVE's words for where are Norwegian in every language.
        area: found?.area ? ({ text: found.area, lang: 'nb' } as const) : undefined,
        place: (found && untilText(page, found, onDay.value)) ?? '',
    };
}
const here = computed(() => (props.view.kind === 'here' ? props.view.items.map(told) : []));

/** The sources whose words stand in what is read now: whose credit is given, and whose age is said. */
const sources = computed<Source[]>(() => {
    if (props.view.kind === 'one') return [props.view.source];
    if (props.view.kind === 'here') return [...new Set(props.view.items.map((item) => item.source))];
    return ['avalanche', ...HAZARDS, ...(props.shown?.weather ? ['weather' as const] : [])];
});
const credits: Record<Source, string> = {
    avalanche: t('map.warnings.credit'),
    flood: t('map.warnings.credit_flood'),
    landslide: t('map.warnings.credit_landslide'),
    weather: t('warnings.weather.credit'),
};
/** NVE's sources among those read now: theirs is the link to Varsom. */
const nve = computed(() => sources.value.filter((source) => source !== 'weather'));
/** MET's page for what is read now, the warning's own where it names one; `null` where nothing of MET's is read. */
const met = computed(() => {
    if (!sources.value.includes('weather')) return null;
    const own = (props.texts?.warnings as WeatherText[] | undefined)?.find((one) => one.id === report.value);
    return own?.web ?? MET_WARNINGS;
});
const varsom = computed(() => {
    if (region.value !== null)
        return varsomRegion(language.value, warning.value?.RegionName ?? nameOf(region.value), onDay.value);
    // A warning of its own day, not of the day chosen in the list.
    const own = single.value && props.shown?.[single.value.hazard].warnings.find((one) => one.id === single.value!.id);
    const day = own ? dayDate(0, Date.parse(own.from)) : onDay.value;
    return sourcePage(nve.value.length === 1 ? nve.value[0]! : 'flood', language.value, day);
});
/** From when what is read is, where a newer could not be had: each source by itself. */
const old = computed(() =>
    sources.value.flatMap((source) => {
        const of = props.shown?.[source];
        const read = props.view.kind === 'one' && props.texts?.state === 'old' ? props.texts : null;
        const from = read ?? (of?.state === 'old' ? of : null);
        const time = stamp(from?.fetched);
        if (!time) return [];
        return [props.view.kind === 'one' ? t('warnings.old', { time }) : oldText(t, source, time)];
    }),
);

const title = computed(() => {
    if (region.value !== null) return nameOf(region.value);
    if (report.value !== null) return reported.value ? eventName(t, reported.value.event) : t('warnings.weather.one');
    if (single.value)
        return single.value.hazard === 'flood' ? t('warnings.flood.title') : t('warnings.landslide.title');
    return props.view.kind === 'here' ? t('warnings.here.title') : t('warnings.title');
});

/** Another view is another part: the list comes back from the left, and one warning comes in from the right. */
const viewKey = computed(() => {
    const { kind, ...of } = props.view;
    return [kind, ...Object.values(of)].join();
});
const arrives = ref('');
watch(
    () => [props.open, props.view.kind] as const,
    // With the sheet itself its view is just there.
    ([open, kind], [was]) => (arrives.value = open && was ? (kind === 'list' ? 'from-left' : 'from-right') : ''),
);

// What was read starts at its top, and the focus stays in the sheet when the pressed row or button is gone.
const body = useTemplateRef<HTMLElement>('body');
watch(
    () => [props.open, props.view] as const,
    async ([open], [wasOpen]) => {
        if (!open) return;
        await nextTick();
        if (!body.value) return;
        body.value.scrollTop = 0;
        if (wasOpen) body.value.focus({ preventScroll: true });
    },
);
</script>

<template>
    <AppDialog :open="props.open" :title="title" @close="emit('close')">
        <div
            ref="body"
            :key="viewKey"
            class="warning-sheet comes"
            :class="arrives"
            tabindex="0"
            role="region"
            :aria-label="title"
            data-testid="map-warning"
        >
            <button
                v-if="props.view.kind !== 'list'"
                type="button"
                class="warning-back"
                data-testid="map-warning-all"
                @click="emit('view', { kind: 'list' })"
            >
                <span aria-hidden="true">←</span> {{ t('warnings.all') }}
            </button>
            <WarningDays
                v-if="props.view.kind === 'list' || region !== null"
                :day="props.day"
                testid="map-warning-sheet-day"
                @day="emit('day', $event)"
            />
            <!-- Each of the boxes with a role is there before its words, or they would not be read out (`SaidLine.vue`). -->
            <div role="status" class="grid gap-2.5 empty:absolute">
                <p v-for="text in old" :key="text" class="warning-quiet" data-testid="map-warning-old">{{ text }}</p>
            </div>

            <template v-if="props.view.kind === 'list'">
                <p class="warning-quiet">{{ dayName }}</p>
                <section v-for="of in hazards" :key="of.hazard" :data-testid="`map-warning-${of.hazard}`">
                    <h3>{{ of.title }}</h3>
                    <div role="status">
                        <p v-if="of.pending" class="warning-quiet">{{ t('map.warnings.fetching') }}</p>
                        <p v-else-if="!of.warnings" data-testid="map-warning-unavailable">
                            {{ unavailableText(t, of.hazard) }}
                        </p>
                        <p v-else-if="!of.warnings.length">
                            {{ of.none }}
                            <a v-if="of.untold" :href="of.href" target="_blank" rel="noopener noreferrer">Varsom.no</a>
                        </p>
                    </div>
                    <ul v-if="of.warnings?.length" class="warning-regions">
                        <li v-for="one in of.warnings" :key="one.id">
                            <button
                                type="button"
                                :data-testid="`map-warning-area-${one.id}`"
                                @click="emit('view', { kind: 'one', source: of.hazard, id: one.id })"
                            >
                                <span class="warning-badge" :data-level="one.level">{{ one.level }}</span>
                                <span class="warning-row-words">
                                    <span>{{ hazardLevel(t, one.level) }}</span>
                                    <small lang="nb">{{ one.area }}</small>
                                    <small v-if="one.until">{{ one.until }}</small>
                                </span>
                            </button>
                        </li>
                    </ul>
                </section>
                <section v-if="weather" data-testid="map-warning-weather">
                    <h3>{{ t('warnings.weather.title') }}</h3>
                    <div role="status">
                        <p v-if="weather.pending" class="warning-quiet">{{ t('map.warnings.fetching') }}</p>
                        <p v-else-if="!weather.warnings" data-testid="map-warning-unavailable">
                            {{ unavailableText(t, 'weather') }}
                        </p>
                        <p v-else-if="!weather.warnings.length">
                            {{ weather.none }}
                            <a v-if="weather.untold" :href="MET_WARNINGS" target="_blank" rel="noopener noreferrer"
                                >met.no</a
                            >
                        </p>
                    </div>
                    <template
                        v-for="[heading, rows] in [
                            ['', weather.warnings ?? []],
                            [t('warnings.weather.later'), weather.later],
                        ] as const"
                        :key="heading"
                    >
                        <h4 v-if="heading && rows.length">{{ heading }}</h4>
                        <ul v-if="rows.length" class="warning-regions">
                            <li v-for="one in rows" :key="one.id">
                                <button
                                    type="button"
                                    :data-testid="`map-warning-weather-${one.id}`"
                                    @click="emit('view', { kind: 'one', source: 'weather', id: one.id })"
                                >
                                    <span class="warning-badge" :data-level="one.level ?? -1" aria-hidden="true">{{
                                        sign(one.level)
                                    }}</span>
                                    <span class="warning-row-words">
                                        <span>{{ one.title }}</span>
                                        <small v-if="one.area" :lang="one.area.lang">{{ one.area.text }}</small>
                                        <small v-if="one.when">{{ one.when }}</small>
                                    </span>
                                </button>
                            </li>
                        </ul>
                    </template>
                </section>
                <section data-testid="map-warning-avalanche">
                    <h3>{{ t('map.warnings.avalanche') }}</h3>
                    <p v-if="!avalanche || avalanche.state === 'unavailable'" data-testid="map-warning-unavailable">
                        {{ t('warnings.unavailable') }}
                    </p>
                    <template v-else>
                        <p class="warning-quiet">{{ t('warnings.pick') }}</p>
                        <p v-if="!levels" data-testid="map-warning-unknown">{{ t('warnings.note.no_day') }}</p>
                        <ul class="warning-regions">
                            <li v-for="one in regions" :key="one.id">
                                <button
                                    type="button"
                                    :data-testid="`map-warning-region-${one.id}`"
                                    @click="emit('view', { kind: 'one', source: 'avalanche', id: one.id })"
                                >
                                    <!-- Its number is how people speak of avalanche danger. A "?" says no more than the words do. -->
                                    <span
                                        class="warning-badge"
                                        :data-level="one.level ?? -1"
                                        :aria-hidden="one.level ? undefined : 'true'"
                                        >{{ sign(one.level) }}</span
                                    >
                                    <span>{{ one.name }}</span>
                                    <small>{{ levelName(t, one.level) }}</small>
                                </button>
                            </li>
                        </ul>
                    </template>
                </section>
            </template>

            <ul v-else-if="props.view.kind === 'here'" class="warning-regions">
                <li v-for="one in here" :key="`${one.source}-${one.id}`">
                    <button
                        type="button"
                        :data-testid="`map-warning-here-${one.source}-${one.id}`"
                        @click="emit('view', { kind: 'one', source: one.source, id: one.id })"
                    >
                        <span class="warning-badge" :data-level="one.level ?? -1" aria-hidden="true">{{
                            sign(one.level)
                        }}</span>
                        <span class="warning-row-words">
                            <span>{{ one.title }}</span>
                            <small v-if="one.area" :lang="one.area.lang">{{ one.area.text }}</small>
                            <small v-if="one.place">{{ one.place }}</small>
                        </span>
                    </button>
                </li>
            </ul>

            <template v-else-if="report !== null">
                <p
                    v-if="!props.shown?.weather || props.shown.weather.state === 'unavailable'"
                    data-testid="map-warning-unavailable"
                >
                    {{ unavailableText(t, 'weather') }}
                </p>
                <WarningWeather
                    v-else
                    :id="report"
                    :shown="props.shown.weather"
                    :texts="props.texts as Texts<WeatherText> | null"
                    :language="language"
                />
            </template>

            <template v-else-if="single">
                <p
                    v-if="!props.shown || props.shown[single.hazard].state === 'unavailable'"
                    data-testid="map-warning-unavailable"
                >
                    {{ unavailableText(t, single.hazard) }}
                </p>
                <WarningArea
                    v-else
                    :hazard="single.hazard"
                    :id="single.id"
                    :shown="props.shown[single.hazard]"
                    :texts="props.texts as Texts<NveAreaWarning> | null"
                    :language="language"
                    :varsom="varsom"
                />
                <p v-if="mixed" class="warning-quiet">{{ t('warnings.english') }}</p>
            </template>

            <p v-else-if="!avalanche || avalanche.state === 'unavailable'" data-testid="map-warning-unavailable">
                {{ t('warnings.unavailable') }}
            </p>
            <template v-else>
                <div class="warning-head" data-testid="map-warning-level">
                    <span class="warning-badge" :data-level="level ?? -1" aria-hidden="true">{{ sign(level) }}</span>
                    <p>
                        <strong
                            >{{ level ? `${t('warnings.danger', { level })}: ` : '' }}{{ levelName(t, level) }}</strong
                        >
                        <span>{{ dayName }}</span>
                    </p>
                </div>
                <p v-if="changedSince" class="warning-change" data-testid="map-warning-changed">
                    {{ t('warnings.level_changed', { time: changedSince }) }}
                    <a :href="varsom" target="_blank" rel="noopener noreferrer">{{ t('warnings.read_on_varsom') }}</a>
                </p>
                <!-- A level with no text is a warning that could not be had, never no warning. -->
                <WarningWait
                    :waiting="!texts"
                    :instead="
                        !!texts &&
                        !warning &&
                        (texts.state === 'unavailable' || level !== null
                            ? ['no-text', t('warnings.no_text')]
                            : ['unknown', t('warnings.unknown_region')])
                    "
                />
                <article v-if="warning" class="comes" data-testid="map-warning-text">
                    <p
                        v-if="words(warning.MainText)"
                        class="warning-main"
                        :lang="languageOf(words(warning.MainText)!, language)"
                    >
                        {{ words(warning.MainText) }}
                    </p>
                    <p v-if="stamp(warning.DangerIncreaseTime)" class="warning-change">
                        {{ t('warnings.increase', { time: stamp(warning.DangerIncreaseTime)! }) }}
                    </p>
                    <p v-if="stamp(warning.DangerDecreaseTime)" class="warning-change">
                        {{ t('warnings.decrease', { time: stamp(warning.DangerDecreaseTime)! }) }}
                    </p>
                    <p class="warning-quiet warning-times">
                        <span v-if="stamp(warning.ValidFrom) && stamp(warning.ValidTo)">{{
                            t('warnings.valid', {
                                from: stamp(warning.ValidFrom)!,
                                to: stamp(warning.ValidTo)!,
                            })
                        }}</span>
                        <span v-if="stamp(warning.PublishTime)">{{
                            t('warnings.published', { time: stamp(warning.PublishTime)! })
                        }}</span>
                        <span v-if="stamp(warning.NextWarningTime)">{{
                            t('warnings.next', { time: stamp(warning.NextWarningTime)! })
                        }}</span>
                    </p>

                    <section v-if="emergency" data-testid="map-warning-emergency">
                        <h3>{{ t('warnings.emergency') }}</h3>
                        <p :lang="languageOf(emergency, language)">{{ emergency }}</p>
                    </section>

                    <section v-if="list(warning.AvalancheAdvices).length">
                        <h3>{{ t('warnings.advice') }}</h3>
                        <ul class="warning-advice">
                            <li
                                v-for="(advice, at) in list(warning.AvalancheAdvices)"
                                :key="at"
                                :lang="languageOf(words(advice.Text) ?? '', language)"
                            >
                                {{ words(advice.Text) }}
                            </li>
                        </ul>
                    </section>

                    <section v-if="problems.length">
                        <h3>{{ t('warnings.problems') }}</h3>
                        <div v-for="(problem, at) in problems" :key="at" class="warning-problem">
                            <h4 :lang="language">{{ problem.name }}</h4>
                            <p v-if="problem.level" class="warning-quiet" :lang="language">{{ problem.level }}</p>
                            <p v-if="problem.summary" :lang="languageOf(problem.summary, language)">
                                {{ problem.summary }}
                            </p>
                            <div v-if="problem.aspects.length === 8" class="warning-aspects">
                                <!-- North is up, and its letter stands over the circle. -->
                                <svg viewBox="0 -12 60 72" aria-hidden="true">
                                    <path
                                        v-for="(sector, way) in sectors"
                                        :key="way"
                                        :d="sector"
                                        :class="{ exposed: problem.aspects[way] }"
                                    />
                                    <text x="30" y="-3">N</text>
                                </svg>
                                <p>
                                    <span class="warning-quiet">{{ t('warnings.problem.aspects') }}</span>
                                    {{ problem.aspectNames }}
                                </p>
                            </div>
                            <dl>
                                <div v-for="[label, value, lang] in problem.facts" :key="label">
                                    <dt>{{ label }}</dt>
                                    <dd :lang="lang">{{ value }}</dd>
                                </div>
                            </dl>
                        </div>
                    </section>

                    <section v-for="[heading, text] in sections" :key="heading">
                        <h3>{{ heading }}</h3>
                        <p class="warning-long" :lang="languageOf(text, language)">{{ text }}</p>
                    </section>

                    <section v-if="mountain">
                        <h3>{{ t('warnings.mountain') }}</h3>
                        <p
                            v-for="(line, at) in mountain.lines"
                            :key="at"
                            class="warning-long"
                            :lang="languageOf(line, language)"
                        >
                            {{ line }}
                        </p>
                        <dl>
                            <div v-for="[label, value, lang] in mountain.rows" :key="label">
                                <dt :lang="lang">{{ label }}</dt>
                                <dd :lang="language">{{ value }}</dd>
                            </div>
                        </dl>
                        <p v-if="mountain.saved" class="warning-quiet">
                            {{ t('warnings.saved', { time: mountain.saved }) }}
                        </p>
                    </section>

                    <section>
                        <dl>
                            <div v-if="names(warning.CountyList)">
                                <dt>{{ t('warnings.counties') }}</dt>
                                <dd>{{ names(warning.CountyList) }}</dd>
                            </div>
                            <div v-if="names(warning.MunicipalityList)">
                                <dt>{{ t('warnings.municipalities') }}</dt>
                                <dd>{{ names(warning.MunicipalityList) }}</dd>
                            </div>
                            <div v-if="words(warning.Author)">
                                <dt>{{ t('warnings.author') }}</dt>
                                <dd>{{ words(warning.Author) }}</dd>
                            </div>
                        </dl>
                    </section>

                    <section>
                        <h3>{{ t('warnings.more') }}</h3>
                        <dl>
                            <div v-for="row in more" :key="row.field">
                                <dt>{{ row.label }}</dt>
                                <dd :lang="row.lang">{{ row.value }}</dd>
                            </div>
                        </dl>
                    </section>
                </article>
                <p v-if="mixed && warning" class="warning-quiet">{{ t('warnings.english') }}</p>
            </template>

            <p class="warning-safe">{{ t('warnings.safe') }}</p>
            <div class="warning-foot">
                <a
                    v-if="nve.length"
                    :href="varsom"
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="map-warning-varsom"
                    >{{ t('warnings.read_on_varsom') }}</a
                >
                <a v-if="met" :href="met" target="_blank" rel="noopener noreferrer" data-testid="map-warning-met">{{
                    t('warnings.weather.read')
                }}</a>
                <span v-for="source in sources" :key="source">{{ credits[source] }}</span>
                <!-- MET's licence: a link to it, and what was changed. -->
                <template v-if="met">
                    <span>{{ t('warnings.weather.changed') }}</span>
                    <a
                        href="https://creativecommons.org/licenses/by/4.0/"
                        target="_blank"
                        rel="noopener noreferrer license"
                        >{{ t('warnings.weather.licence') }}</a
                    >
                </template>
            </div>
        </div>
    </AppDialog>
</template>
