<script setup vapor lang="ts">
// The warnings along the route in the trip panel (R52), in two places. What the line runs into is a `strip` over "Follow": the
// highest with its days, how many more there are, and opened a row for each, which opens the whole warning. What else there is to
// say has a row under the description: that there are none, which never stands without that it does not mean safe; or that they
// are on their way, old or not to be had, and then never "none". It only shows: `said` is worked out and worded by the warnings'
// own code (`components/map/WarningsOnMap.vue`), so nothing here asks for a warning.
import '../../../css/warning-rows.css';
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import type { Along } from '../../warnings/applies';
import RouteFold from './RouteFold.vue';

const props = defineProps<{ said: Along; strip?: boolean }>();
const { t, number } = useI18n();
/** What puts a sign up on the map comes first here, before a higher level that does not. */
const loud = computed(() => props.said.rows.find((row) => row.loud));
const first = computed(() => loud.value ?? props.said.rows[0]);
const strip = computed(() => {
    const more = props.said.rows.length - 1;
    return [first.value?.days, more > 0 && t('routes.preview.warned_more', { count: number(more) })]
        .filter(Boolean)
        .join(' · ');
});
const notes = computed(() => props.said.notes.map(({ text }) => text).join(' '));
/** Where one can look instead, each address once and named by what it is for: what is wrong with it is said by the row itself. */
const sites = computed(() => {
    const kinds = new Map<string, { site: string; of: Set<string> }>();
    for (const { href, site = 'Varsom.no', kind } of props.said.notes) {
        if (!href) continue;
        if (!kinds.has(href)) kinds.set(href, { site, of: new Set() });
        if (kind) kinds.get(href)!.of.add(kind);
    }
    return [...kinds].map(([href, { site, of }]) => ({
        href,
        text: [[...of].join(', '), site].filter(Boolean).join(': '),
    }));
});
/** While they are on their way there is nothing to open. */
const plain = computed(() => !props.said.none && !props.said.foot && !sites.value.length);
</script>

<template>
    <RouteFold
        v-if="props.strip && first"
        strip
        icon="triangle-alert"
        :title="first.title"
        :line="strip"
        testid="route-warned"
        :class="{ 'is-quiet': !loud }"
    >
        <ul class="warning-regions">
            <li v-for="row in props.said.rows" :key="row.key">
                <button type="button" data-testid="route-warning" aria-haspopup="dialog" @click="row.open()">
                    <span class="warning-badge" :data-level="row.level || -1" aria-hidden="true">{{
                        row.level || '?'
                    }}</span>
                    <span class="warning-row-words">
                        <span>{{ row.title }}</span>
                        <small v-if="row.place" :lang="row.lang">{{ row.place }}</small>
                        <small>{{ row.days }}</small>
                    </span>
                </button>
            </li>
        </ul>
        <p v-if="props.said.foot" class="route-warnings-foot">
            {{ props.said.foot.safe }}
            <a
                v-for="credit in props.said.foot.credits"
                :key="credit.href"
                :href="credit.href"
                target="_blank"
                rel="noopener noreferrer"
                >{{ credit.text }}</a
            >
        </p>
    </RouteFold>
    <RouteFold
        v-else
        icon="shield"
        :title="props.said.none ? t('routes.preview.no_warnings') : props.said.title"
        :line="props.said.none ? t('routes.preview.not_safe') : notes"
        :plain="plain"
        testid="route-warnings"
    >
        <p v-if="props.said.none">{{ props.said.none }}</p>
        <template v-else>
            <p v-if="props.said.foot">{{ props.said.foot.safe }}</p>
            <a v-for="{ href, text } in sites" :key="href" :href="href" target="_blank" rel="noopener noreferrer">{{
                text
            }}</a>
        </template>
    </RouteFold>
</template>
