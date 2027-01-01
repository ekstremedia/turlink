<script setup vapor lang="ts">
// My position (`map-locate`): where you are and the way back to it. In the navbar it says how exact the position is ("± 12 m";
// "GPS" while there is none), and from 1100 px "My position" too. On small phones accuracy sits below the sight. In full screen
// (`tool`) only the sight is drawn. Three states: `off` (a press centres on the position and turns follow on), `follow` (the
// map keeps the position in view) and `released` (a pan, a rotate or a pinch let go of it; a press goes back to follow). The
// state is on the button as `data-state`, in words for a screen reader, and in the middle of the sight: none, full and hollow
// (`map.css`). Location is asked here, on the first press, and never
// on page load (R17); the question is the browser's own. Not drawn in the review.
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import type { Controller } from '../../record/controller';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{
    ctl: Controller;
    tool?: boolean;
    /** The navbar has slid out and the tool has the id: there is one `map-locate` at a time. */
    away?: boolean;
}>();
const { t, number } = useI18n();
const state = props.ctl.state;
const locate = computed(() => state.locate);

/** "± 12 m"; from 1000 m in kilometres, so that the button keeps its width; "GPS" when there is no position to be exact about. */
const accuracy = computed(() => {
    const metres = state.position?.h_acc;
    if (locate.value === 'off' || metres === undefined) return t('map.place.gps');
    if (Math.round(metres) < 1000) return t('map.place.accuracy_short', { metres: number(Math.round(metres)) });
    const km = metres / 1000;
    return t('map.place.accuracy_km', { km: number(km, { maximumFractionDigits: km < 10 ? 1 : 0 }) });
});
/** What a press does and the state, and then what is written on the button, which has to be in its name (WCAG 2.5.3). */
const label = computed(() => {
    const does = t('map.locate.label');
    const how = locate.value === 'off' ? does : `${does}: ${t(`map.locate.${locate.value}`)}`;
    return `${how}. ${t('map.place.position')} ${accuracy.value}`;
});
</script>

<template>
    <button
        type="button"
        :class="tool ? 'map-tool' : 'ctl map-here'"
        :data-testid="away ? undefined : 'map-locate'"
        :data-state="locate"
        :aria-label="label"
        :title="label"
        @click="props.ctl.pressLocate()"
    >
        <AppIcon :name="locate === 'off' ? 'locate' : 'locate-fixed'" :size="21" />
        <template v-if="!tool">
            <span class="map-here-words">{{ `${t('map.place.position')} ` }}</span>
            <span data-testid="map-accuracy">{{ accuracy }}</span>
        </template>
    </button>
</template>
