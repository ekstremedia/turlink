<script setup vapor lang="ts">
// The play row under the map on a phone (R49 of docs/map-screen.md): play and pause in one button, stop, the playback
// speed and, while the visitor has moved the map away from a flyover, "Follow". It does what kart3d's own panel does,
// which below 920 px would cover the map and is hidden there; its words are kart3d's (`gpx/playback.ts`), so a map that
// is not there yet has an empty row that keeps its height. From 920 px the row is not drawn (`css/trip-phone.css`).
import type { FlyoverSpeed } from 'kart3d/route';
import { computed, useTemplateRef } from 'vue';
import type { Playback } from '../gpx/playback';

const props = defineProps<{ playback: Playback }>();

const state = computed(() => props.playback.state.value);
const SPEEDS: FlyoverSpeed[] = [0.5, 1, 2, 4, 8];
/** «0,5×» in Norwegian, as kart3d writes it. */
const speedText = (speed: FlyoverSpeed) => `${String(speed).replace('.', state.value?.words.decimalSeparator ?? '.')}×`;

const playButton = useTemplateRef<HTMLButtonElement>('playButton');
/** "Follow" goes once the camera follows again: the focus it had goes to the play button, not to the top of the page. */
function follow() {
    state.value?.follow();
    playButton.value?.focus();
}
const setSpeed = (event: Event) =>
    state.value?.setSpeed(Number((event.target as HTMLSelectElement).value) as FlyoverSpeed);
</script>

<template>
    <div class="trip-play" role="group" :aria-label="state?.words.flyoverLabel" data-testid="trip-play-row">
        <template v-if="state">
            <button
                ref="playButton"
                type="button"
                class="square outline trip-play-button"
                data-testid="trip-play"
                :data-state="state.playing ? 'playing' : 'idle'"
                :aria-label="state.playing ? state.words.pause : state.words.play"
                :title="state.playing ? state.words.pause : state.words.play"
                :disabled="!state.ready"
                @click="state.toggle()"
            >
                <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
                    <path :d="state.playing ? 'M7 5h4v14H7zM13 5h4v14h-4z' : 'M8 5l12 7-12 7z'" />
                </svg>
            </button>
            <button
                type="button"
                class="square outline"
                data-testid="trip-stop"
                :aria-label="state.words.stop"
                :title="state.words.stop"
                :disabled="!state.ready"
                @click="state.stop()"
            >
                <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
                    <path d="M7 7h10v10H7z" />
                </svg>
            </button>
            <select
                class="trip-speed"
                data-testid="trip-speed"
                :aria-label="state.words.speedLabel"
                :disabled="!state.ready"
                :value="state.speed"
                @change="setSpeed"
            >
                <option v-for="speed in SPEEDS" :key="speed" :value="speed">{{ speedText(speed) }}</option>
            </select>
            <button
                v-if="state.detached"
                type="button"
                class="btn outline trip-follow"
                data-testid="trip-follow"
                @click="follow"
            >
                {{ state.words.follow }}
            </button>
        </template>
    </div>
</template>
