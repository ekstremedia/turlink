<script setup vapor lang="ts">
// The radar's strip below the weather or above the phone dock (`map-radar`, R54): play, a handle for the last hour, when the
// picture on the map is from, what its colours mean and whose it is, what there is to say of it, and buttons to hide the strip or
// turn off the radar. The handle is a range input with a step for every five minutes, drawn by us so that it glides while the
// hour plays; a time MET has no picture of is a longer step. `compact` is one row, without the key: a walk, a followed route, a
// low window and full screen need the room. It says what `RadarOnMap.vue` has found out and does nothing by itself.
import { computed, useTemplateRef, watch } from 'vue';
import '../../../css/radar.css';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { WeatherPlace } from '../../weather/place';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{
    open: boolean;
    /** The forecast is open above the controls in the same scroll area. */
    stacked?: boolean;
    compact: boolean;
    notes: string[];
    /** What the picture shows, in words for who cannot see it. */
    told?: string;
    /** When the picture on the map is from and how long ago that is, or `null` with none there. */
    time: { at: string; ago: string } | null;
    /**
     * The times of the first and the last picture, where the handle is and what it says there, and whether it plays; `null` with
     * one picture alone. The handle can be ahead of the map: a picture it is put at may be on its way.
     */
    hour: { from: number; to: number; at: number; says: string; playing: boolean } | null;
    /** The map is too close to see the rain around: the strip offers to zoom out. */
    close: boolean;
    /** It lies on photographs, over which the colours are darker. */
    photo: boolean;
    /** No coordinates unless the forecast has already cleared them for Yr. */
    cell?: WeatherPlace;
}>();
const emit = defineEmits<{ play: []; pick: [at: number]; hide: []; off: []; wide: [] }>();
const i18n = useI18n();
const { t } = i18n;
const yr = computed(() => {
    const lang = i18n.locale;
    const path = lang === 'nb' || lang === 'nn' ? lang + '/kart/radar' : 'en/map/radar';
    const cell = props.cell;
    return 'https://www.yr.no/' + path + (cell ? `/${cell.lat},${cell.lon}` : '');
});

const strip = useTemplateRef<HTMLElement>('strip');
const { shown, leaving } = useLeaving(
    () => props.open,
    strip,
    () => document.querySelector<HTMLElement>('[data-testid="map-layers"]'),
);

// Keep the same controls in the column until the panel has finished folding back into its chip.
// A second press can turn the movement round without detaching either card.
const { shown: together } = useLeaving(() => props.stacked, strip);

// Place the strip before weather-grow measures the column. Restore it before Vue removes its block.
watch(
    [() => shown.value && strip.value, () => together.value && (props.stacked || props.open)] as const,
    ([element, stacked], [previous], cleanup) => {
        if (!element || !stacked) return;
        const cards = element.closest('.map-screen')?.querySelector<HTMLElement>('.wx-cards');
        if (!cards) return;
        const home = document.createComment('radar');
        element.before(home);
        if (previous === element) element.dataset.placed = '';
        cards.append(element);
        const detach = markOverflow(cards);
        cleanup(() => {
            detach();
            element.dataset.placed = '';
            home.replaceWith(element);
        });
    },
    { flush: 'sync' },
);

/** A warning or a new radar message can change the height without a window resize. */
function markOverflow(cards: HTMLElement) {
    const column = cards.parentElement!;
    const measure = () => {
        const bottom = column.scrollHeight - column.clientHeight - column.scrollTop;
        // Ignore the padding reserved for the card edges.
        const inset = cards.offsetTop;
        column.toggleAttribute('data-more', bottom > inset + 1);
        column.toggleAttribute('data-above', column.scrollTop > inset + 1);
    };
    const sizes = new ResizeObserver(measure);
    sizes.observe(column);
    sizes.observe(cards);
    column.addEventListener('scroll', measure);
    return () => {
        sizes.disconnect();
        column.removeEventListener('scroll', measure);
        column.removeAttribute('data-more');
        column.removeAttribute('data-above');
    };
}

/** Between two pictures. */
const EVERY_MS = 5 * 60_000;
const handle = computed(() => {
    if (!props.hour) return null;
    const { from, to, at } = props.hour;
    return {
        most: Math.round((to - from) / EVERY_MS),
        value: Math.round((at - from) / EVERY_MS),
        share: ((at - from) / (to - from)).toFixed(4),
    };
});
function moved(event: Event) {
    const input = event.target as HTMLInputElement;
    emit('pick', props.hour!.from + Number(input.value) * EVERY_MS);
    // Past a hole in the hour the picture is not where the handle was put.
    input.value = String(handle.value?.value);
}

const press = computed(() => (props.hour?.playing ? t('radar.pause') : t('radar.play')));

const KEY = ['light', 'moderate', 'heavy'] as const;
</script>

<template>
    <div
        v-if="shown"
        ref="strip"
        :class="['map-radar glass comes from-below', { 'is-compact': compact }]"
        :inert="leaving"
        role="group"
        :aria-label="t('map.radar.switch')"
        id="map-radar"
        data-testid="map-radar"
    >
        <div class="map-radar-notes" role="status" data-testid="map-radar-notes">
            <p v-for="note in notes" :key="note" class="comes from-above">{{ note }}</p>
            <p v-if="told" class="sr-only">{{ told }}</p>
        </div>
        <div class="map-radar-row">
            <button
                v-if="hour"
                type="button"
                class="map-radar-play comes"
                data-testid="map-radar-play"
                :data-state="hour.playing ? 'on' : 'off'"
                :aria-label="press"
                :title="press"
                @click="emit('play')"
            >
                <AppIcon :name="hour.playing ? 'pause' : 'play'" :size="20" />
            </button>
            <div class="map-radar-hour">
                <p class="map-radar-time">
                    <template v-if="time">
                        <strong data-testid="map-radar-time">{{ time.at }}</strong> <span>{{ time.ago }}</span>
                    </template>
                </p>
                <div v-if="handle" class="map-radar-handle" :style="{ '--at': handle.share }">
                    <input
                        type="range"
                        min="0"
                        :max="handle.most"
                        step="1"
                        :value="handle.value"
                        :aria-label="t('radar.at')"
                        :aria-valuetext="hour?.says"
                        data-testid="map-radar-at"
                        @input="moved"
                    />
                    <i aria-hidden="true"></i>
                </div>
            </div>
            <button
                v-if="close"
                type="button"
                class="map-radar-wide comes"
                data-testid="map-radar-zoom"
                :title="t('radar.zoom')"
                @click="emit('wide')"
            >
                <AppIcon name="minus" :size="18" /><span>{{ t('radar.zoom') }}</span>
            </button>
            <a
                class="square map-yr"
                data-testid="map-radar-yr"
                :href="yr"
                target="_blank"
                rel="noopener noreferrer"
                :aria-label="t('radar.yr')"
                :title="t('radar.yr')"
            >
                <span>{{ t('radar.yr_name') }}</span>
            </a>
            <button
                type="button"
                class="map-radar-off"
                data-testid="map-radar-off"
                :aria-label="t('radar.off')"
                :title="t('radar.off')"
                @click="emit('off')"
            >
                <AppIcon name="power" :size="18" />
            </button>
            <button
                type="button"
                class="map-radar-hide"
                data-testid="map-radar-hide"
                :aria-label="t('radar.hide')"
                :title="t('radar.hide')"
                @click="emit('hide')"
            >
                <AppIcon name="eye-off" :size="19" />
            </button>
        </div>
        <ul class="map-radar-key" data-testid="map-radar-key">
            <li v-for="name in KEY" :key="name">
                <i :data-pixel="name" :data-photo="photo || undefined" aria-hidden="true"></i
                >{{ t(`radar.key.${name}`) }}
            </li>
            <li>MET Norway</li>
        </ul>
    </div>
</template>
