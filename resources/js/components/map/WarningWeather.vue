<script setup vapor lang="ts">
// One of MET's weather warnings, whole (R52), inside `WarningSheet.vue`: what is expected, what to do, what may happen, and
// where and when. Our words are the headings and the event's and level's names; MET's are as MET wrote them, in the language
// `lang` says.
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import type { ShownWeather } from '../../warnings/client';
import { stampWith } from '../../warnings/fields';
import { endOf, weatherArea, weatherTitle, type Texts, type WeatherText } from '../../warnings/model';
import { now } from '../../warnings/now';

const props = defineProps<{
    id: string;
    shown: ShownWeather;
    /** `null` while they are fetched. */
    texts: Texts<WeatherText> | null;
    language: 'nb' | 'en';
}>();
const { t, date, number } = useI18n();

const stamp = stampWith(date);

/** The warning in the list, while it holds. */
const listed = computed(() => props.shown.warnings.find((one) => one.id === props.id && endOf(one) >= now.value));
const warning = computed(() => props.texts?.warnings.find((one) => one.id === props.id && endOf(one) >= now.value));
const level = computed(() => warning.value?.level || listed.value?.level || 0);
const title = computed(() =>
    weatherTitle(t, { event: warning.value?.event ?? listed.value?.event, level: level.value }),
);
/** The text's own words for where, else the list's. */
const area = computed(() =>
    warning.value?.area
        ? { text: warning.value.area, lang: props.language }
        : listed.value && weatherArea(listed.value, props.language),
);
/** It has no area to work out where it holds; not said while the areas are on their way. */
const mapless = computed(
    () => !!listed.value && !props.shown.pending && !props.shown.shapes?.features.some((one) => one.id === props.id),
);

/** The list still has it, but it names no end and the list is not current: whether it holds cannot be told. */
const lapsed = computed(() => !!props.shown.lapsed?.includes(props.id));
/**
 * A current list without it says it is gone, whatever its texts say: MET's last warning called off leaves texts with
 * none, which is not a text that cannot be had. A list that is not current says it only beside texts that were had.
 */
const gone = computed(
    () =>
        !listed.value &&
        !lapsed.value &&
        (props.shown.state === 'ok' || (!!props.texts && props.texts.state !== 'unavailable')),
);

/** The beginning and the end, as far as MET says them, and that it has not said when the warning ends. */
const times = computed(() => {
    const said: { from?: string; to?: string } | undefined = warning.value ?? listed.value;
    if (!said) return [];
    const { from, to } = said;
    const ending = warning.value?.ending;
    const start = stamp(from);
    const end = stamp(to);
    return [
        start && end ? t('warnings.valid', { from: start, to: end }) : null,
        start && !end ? t('warnings.weather.from', { time: start }) : null,
        !start && end ? t('warnings.weather.until', { time: end }) : null,
        end ? null : t('warnings.weather.no_end_long'),
        ending && ending !== to && stamp(ending) ? t('warnings.weather.ending', { time: stamp(ending)! }) : null,
    ].filter((line): line is string => !!line);
});

/** MET's long texts, in the order a walker reads them. */
const sections = computed(() =>
    (
        [
            [t('warnings.weather.description'), warning.value?.description],
            [t('warnings.advice'), warning.value?.instruction],
            [t('warnings.area.consequence'), warning.value?.consequences],
        ] as const
    ).filter((section): section is [string, string] => !!section[1]),
);

/** The highest summit in Norway: a ceiling at or above it leaves nothing out, as MET's usual 2743 m does. */
const SUMMIT_M = 2469;
function heights({ altitude = 0, ceiling = SUMMIT_M }: WeatherText) {
    const [low, high] = [number(altitude), number(ceiling)];
    if (altitude > 0 && ceiling < SUMMIT_M) return t('warnings.height.between', { low, high });
    if (altitude > 0) return t('warnings.height.above', { m: low });
    return ceiling < SUMMIT_M ? t('warnings.height.below', { m: high }) : null;
}

const facts = computed(() => {
    const all = warning.value;
    if (!all) return [];
    const certainty = new Map([
        ['Observed', t('warnings.weather.observed')],
        ['Likely', t('warnings.weather.likely')],
        ['Possible', t('warnings.weather.possible')],
    ]);
    return (
        [
            [t('warnings.weather.incident'), all.incident, props.language],
            [t('warnings.weather.trigger'), all.trigger_level, props.language],
            [t('warnings.weather.certainty'), certainty.get(all.certainty ?? '') ?? all.certainty, undefined],
            [t('warnings.problem.height'), heights(all), undefined],
            [t('warnings.weather.summary'), all.title, props.language],
        ] as const
    ).filter(([, value]) => value);
});
</script>

<template>
    <div class="warning-area">
        <!-- Nothing is left to head one that is gone and has no text: no level of it is unknown. -->
        <div v-if="listed || warning" class="warning-head" data-testid="map-warning-level">
            <span class="warning-badge" :data-level="level || -1" aria-hidden="true">{{ level || '?' }}</span>
            <p>
                <strong>{{ title }}</strong>
                <span v-if="area" :lang="area.lang">{{ area.text }}</span>
            </p>
        </div>
        <p v-if="mapless" class="warning-change" data-testid="map-warning-mapless">
            {{ area ? t('warnings.weather.unknown_where') : t('warnings.weather.no_place') }}
        </p>
        <p v-if="times.length" class="warning-quiet warning-times">
            <span v-for="line in times" :key="line">{{ line }}</span>
        </p>
        <p v-if="lapsed" class="warning-change" data-testid="map-warning-lapsed">{{ t('warnings.weather.lapsed') }}</p>
        <p v-if="gone" class="warning-change" data-testid="map-warning-gone">{{ t('warnings.gone') }}</p>
        <p v-else-if="!props.texts" class="warning-quiet" role="status">{{ t('warnings.loading') }}</p>
        <!-- A warning with no text is one that could not be had, never no warning. -->
        <p v-else-if="props.texts.state === 'unavailable' || !warning" data-testid="map-warning-no-text">
            {{ t('warnings.weather.no_text') }}
        </p>
        <article v-if="warning" class="comes" data-testid="map-warning-text">
            <p v-if="warning.name" class="warning-main" :lang="props.language">{{ warning.name }}</p>
            <p v-if="warning.response || warning.seriousness" class="warning-change" :lang="props.language">
                {{ [warning.response, warning.seriousness].filter(Boolean).join(' · ') }}
            </p>

            <section v-for="[heading, text] in sections" :key="heading">
                <h3>{{ heading }}</h3>
                <p class="warning-long" :lang="props.language">{{ text }}</p>
            </section>

            <section v-if="facts.length">
                <dl>
                    <div v-for="[label, value, lang] in facts" :key="label">
                        <dt>{{ label }}</dt>
                        <dd :lang="lang">{{ value }}</dd>
                    </div>
                </dl>
            </section>
        </article>
    </div>
</template>
