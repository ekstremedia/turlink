<script setup vapor lang="ts">
// One flood or landslide warning, whole (R52), inside `WarningSheet.vue`: every field NVE sends, in the order a walker needs
// it. NVE's rule is that a warning is not complete unless all of it is presented, so what has no place of its own, a field
// NVE adds tomorrow too, stands under "More details". None of NVE's pictures are loaded.
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import type { ShownHazard } from '../../warnings/client';
import {
    each,
    filled,
    languageOf,
    list,
    names,
    rest,
    stampWith,
    words,
    type Fields,
    type Row,
} from '../../warnings/fields';
import { hazardTitle, type Hazard, type NveAreaWarning, type Texts } from '../../warnings/model';
import { now } from '../../warnings/now';
import WarningWait from './WarningWait.vue';

const props = defineProps<{
    hazard: Hazard;
    id: number;
    shown: ShownHazard;
    /** `null` while they are fetched. */
    texts: Texts<NveAreaWarning> | null;
    language: 'nb' | 'en';
    /** Where the warning is read on Varsom. */
    varsom: string;
}>();
const { t, date } = useI18n();

const stamp = stampWith(date);

/** The warning in the list, while it holds. */
const listed = computed(() =>
    props.shown.warnings.find((one) => one.id === props.id && Date.parse(one.to) >= now.value),
);
const warning = computed(() =>
    props.texts?.warnings.find((one) => Number(one.Id) === props.id && Date.parse(one.ValidTo) >= now.value),
);
/** The warning's own level, else the list's. An older text than the list gives way to it, as the avalanche sheet's does. */
const level = computed(() => {
    const own = warning.value ? Number(warning.value.ActivityLevel) : NaN;
    const older = Date.parse(props.texts?.fetched ?? '') < Date.parse(props.shown.fetched ?? '');
    return Number.isInteger(own) && !(older && listed.value) ? own : (listed.value?.level ?? null);
});
const changedSince = computed(() =>
    warning.value && level.value !== Number(warning.value.ActivityLevel) ? stamp(props.texts?.fetched) : null,
);
const area = computed(() => listed.value?.area || words(warning.value?.Area));
/**
 * A current list without it says it is gone, whatever its texts say: the last warning called off leaves texts with none,
 * which is not a text that cannot be had. A list that is not current says it only beside texts that were had, such as
 * NVE's English copy, which can outlive its warning.
 */
const gone = computed(
    () => !listed.value && (props.shown.state === 'ok' || (!!props.texts && props.texts.state !== 'unavailable')),
);
/** It has no area to draw; not said while the areas are on their way. */
const mapless = computed(
    () =>
        !!listed.value &&
        !props.shown.pending &&
        !props.shown.shapes?.features.some((feature) => feature.id === props.id),
);
/** Whether the counties or municipalities are listed further down, to be pointed to. */
const placed = computed(() => !!(names(warning.value?.CountyList) || names(warning.value?.MunicipalityList)));

/** NVE's long texts, in the order a walker reads them. */
const sections = computed(() =>
    (
        [
            [t('warnings.area.warning'), warning.value?.WarningText],
            [t('warnings.advice'), warning.value?.AdviceText],
            [t('warnings.area.consequence'), warning.value?.ConsequenceText],
            [t('warnings.area.meaning'), warning.value?.LevelMeaningText],
            [t('warnings.area.cause'), warning.value?.CauseText],
        ] as const
    )
        .map(([title, value]) => [title, words(value)] as const)
        .filter((section): section is [string, string] => !!section[1]),
);
const updates = computed(() =>
    list(warning.value?.MicroBlogPostList).map((one) => ({ time: stamp(one.DateTime), text: words(one.Text) })),
);
const facts = computed(() =>
    (
        [
            [t('warnings.area.causes'), names(warning.value?.CauseList), props.language],
            [t('warnings.area.types'), names(warning.value?.LandSlideTypeList), props.language],
            [t('warnings.counties'), names(warning.value?.CountyList), undefined],
            [t('warnings.municipalities'), names(warning.value?.MunicipalityList), undefined],
        ] as const
    ).filter(([, value]) => value),
);

/** Fields with a place of their own above. Every other one that NVE sends is listed under "More details". */
const PLACED = new Set([
    'ActivityLevel',
    'Area',
    'ValidFrom',
    'ValidTo',
    'PublishTime',
    'NextWarningTime',
    'DangerIncreaseDateTime',
    'DangerDecreaseDateTime',
    'MainText',
    'WarningText',
    'AdviceText',
    'ConsequenceText',
    'LevelMeaningText',
    'CauseText',
    'CauseList',
    'LandSlideTypeList',
    'CountyList',
    'MunicipalityList',
    'MicroBlogPostList',
]);
/** What is shown of each in a list, with the numbers those names and updates are kept by. */
const NAMED = new Set(['Id', 'Name']);
const UPDATE = new Set(['Id', 'WarningId', 'EventId', 'Version', 'DateTime', 'Text']);
/** What NVE leaves empty inside a county or a municipality is left out; what it fills in one day is listed. */
const more = computed(() => {
    const all = warning.value as Fields | undefined;
    if (!all) return [];
    const known: Row[] = [
        ['Id', t('warnings.field.warning'), all.Id],
        [
            'FirstPublishTime',
            t('warnings.field.first_published'),
            stamp(all.FirstPublishTime) ?? all.FirstPublishTime,
            true,
        ],
        ['CreatedTime', t('warnings.field.created'), stamp(all.CreatedTime) ?? all.CreatedTime, true],
        ['LangKey', t('warnings.field.language'), all.LangKey],
    ];
    const inside = ['CountyList', 'MunicipalityList', 'CauseList', 'LandSlideTypeList'].flatMap((field) =>
        each(all[field], NAMED, field),
    );
    return filled(
        [...known, ...rest(all, PLACED, known), ...inside, ...each(all.MicroBlogPostList, UPDATE, 'MicroBlogPostList')],
        props.language,
    );
});
</script>

<template>
    <div class="warning-area">
        <!-- Nothing is left to head one that is gone and has no text: no level of it is unknown. -->
        <div v-if="listed || warning" class="warning-head" data-testid="map-warning-level">
            <span class="warning-badge" :data-level="level ?? -1" aria-hidden="true">{{ level ?? '?' }}</span>
            <p>
                <strong v-if="level">{{ hazardTitle(t, props.hazard, level) }}</strong>
                <strong v-else>{{ t('warnings.unknown') }}</strong>
                <span lang="nb">{{ area }}</span>
                <!-- With no text there are no times below, and one that ends in the morning would read as the whole day. -->
                <span v-if="!warning && listed">{{
                    t('warnings.valid', { from: stamp(listed.from)!, to: stamp(listed.to)! })
                }}</span>
            </p>
        </div>
        <p v-if="changedSince" class="warning-change" data-testid="map-warning-changed">
            {{ t('warnings.level_changed', { time: changedSince }) }}
            <a :href="props.varsom" target="_blank" rel="noopener noreferrer">{{ t('warnings.read_on_varsom') }}</a>
        </p>
        <p v-if="mapless" class="warning-change" data-testid="map-warning-mapless">
            {{ placed ? t('warnings.check_area') : t('warnings.area_not_shown') }}
        </p>
        <!-- A warning with no text is one that could not be had, never no warning. -->
        <WarningWait
            :waiting="!props.texts"
            :instead="
                gone ? ['gone', t('warnings.gone')] : !!props.texts && !warning && ['no-text', t('warnings.no_text')]
            "
        />
        <article v-if="warning" class="comes" data-testid="map-warning-text">
            <p
                v-if="words(warning.MainText)"
                class="warning-main"
                :lang="languageOf(words(warning.MainText)!, props.language)"
            >
                {{ words(warning.MainText) }}
            </p>
            <p v-if="stamp(warning.DangerIncreaseDateTime)" class="warning-change">
                {{ t('warnings.increase', { time: stamp(warning.DangerIncreaseDateTime)! }) }}
            </p>
            <p v-if="stamp(warning.DangerDecreaseDateTime)" class="warning-change">
                {{ t('warnings.decrease', { time: stamp(warning.DangerDecreaseDateTime)! }) }}
            </p>
            <p class="warning-quiet warning-times">
                <span v-if="stamp(warning.ValidFrom) && stamp(warning.ValidTo)">{{
                    t('warnings.valid', { from: stamp(warning.ValidFrom)!, to: stamp(warning.ValidTo)! })
                }}</span>
                <span v-if="stamp(warning.PublishTime)">{{
                    t('warnings.published', { time: stamp(warning.PublishTime)! })
                }}</span>
                <span v-if="stamp(warning.NextWarningTime)">{{
                    t('warnings.next', { time: stamp(warning.NextWarningTime)! })
                }}</span>
            </p>

            <section v-for="[heading, text] in sections" :key="heading">
                <h3>{{ heading }}</h3>
                <p class="warning-long" :lang="languageOf(text, props.language)">{{ text }}</p>
            </section>

            <section v-if="updates.length">
                <h3>{{ t('warnings.area.updates') }}</h3>
                <p v-for="(update, at) in updates" :key="at" class="warning-long">
                    <span class="warning-quiet">{{ update.time }}</span>
                    <span v-if="update.text" :lang="languageOf(update.text, props.language)">{{ update.text }}</span>
                </p>
            </section>

            <section v-if="facts.length">
                <dl>
                    <div v-for="[label, value, lang] in facts" :key="label">
                        <dt>{{ label }}</dt>
                        <dd :lang="lang">{{ value }}</dd>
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
    </div>
</template>
