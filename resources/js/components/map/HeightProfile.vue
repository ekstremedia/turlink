<script setup vapor lang="ts">
// The height profile (`map-profile`) of the walk so far, in the finish dialog, and of the trip in review (R36): the line spans
// the whole width, the area under it fades from the accent colour at 33 % to nothing, the stroke is 2 px and not scaled. With
// fewer than two heights its place says "Waiting for elevation" (`data-state` `waiting`). The drawing is `record/profile.ts`'s
// numbers in a box that the SVG stretches to its place; a drawing is `role="img"` with the label "Height profile". In the review
// it is not there on a screen under 510 px high (`map.css`).
import { computed, useId } from 'vue';
import { useI18n } from '../../i18n';
import type { ProfileState } from '../../record/format';
import { PROFILE_HEIGHT, PROFILE_WIDTH, profilePaths } from '../../record/profile';

const props = defineProps<{ profile: ProfileState; fractions?: number[] }>();
const { t } = useI18n();
const fade = useId();
const paths = computed(() =>
    props.profile.state === 'drawn' ? profilePaths(props.profile.samples, props.fractions) : null,
);
</script>

<template>
    <div class="map-profile" data-testid="map-profile" :data-state="profile.state === 'drawn' ? 'drawn' : 'waiting'">
        <svg
            v-if="paths"
            role="img"
            :aria-label="t('map.profile.label')"
            :viewBox="`0 0 ${PROFILE_WIDTH} ${PROFILE_HEIGHT}`"
            preserveAspectRatio="none"
        >
            <defs>
                <linearGradient :id="fade" x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0" stop-color="currentColor" stop-opacity="0.33" />
                    <stop offset="1" stop-color="currentColor" stop-opacity="0" />
                </linearGradient>
            </defs>
            <path :d="paths.area" :fill="`url(#${fade})`" stroke="none" />
            <path
                :d="paths.line"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linejoin="round"
                vector-effect="non-scaling-stroke"
            />
        </svg>
        <span v-else>{{ t('map.profile.waiting') }}</span>
    </div>
</template>
