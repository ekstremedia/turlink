<script setup vapor lang="ts">
// What the map shows, in words (WCAG 1.1.1): the name nearest to its middle, how wide it is, whether north is up, where the
// person is, the keys that move it, and where the routes are as a list. It is the description of the map's canvas
// (`MapCanvas.vue`), so a screen reader reads it when it gets there and not each time the map moves.
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import type { Controller } from '../../record/controller';
import { wayText } from '../../record/format';
import { metresApart } from '../../trips/drawn';

const props = defineProps<{
    ctl: Controller;
    view: MapView;
    /** The button for finding routes is there. */
    finder: boolean;
}>();
const { t, number } = useI18n();

const words = computed(() => {
    const { about, bearing } = props.view;
    if (!about) return '';
    const { position } = props.ctl.state;
    const away = position && metresApart([about.lon, about.lat], [position.lon, position.lat]);
    const degrees = (value: number) => number(value, { maximumFractionDigits: 3 });
    const turned = ((Math.round(bearing) % 360) + 360) % 360;
    return [
        about.near
            ? t('map.about.place', { place: about.near })
            : t('map.about.coordinates', { lat: degrees(about.lat), lon: degrees(about.lon) }),
        t('map.about.width', { distance: wayText(about.width, number) }),
        turned ? t('map.about.turned', { degrees: number(turned) }) : t('map.about.north'),
        // A twentieth of its width is as good as the middle.
        away === null
            ? ''
            : away < about.width / 20
              ? t('map.about.you_middle')
              : t('map.about.you', { distance: wayText(away, number) }),
        t('map.about.keys'),
        props.finder ? t('map.about.routes') : '',
    ]
        .filter(Boolean)
        .join(' ');
});
</script>

<template>
    <p id="map-about" class="sr-only" data-testid="map-about">{{ words }}</p>
</template>
