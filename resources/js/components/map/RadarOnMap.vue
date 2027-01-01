<script setup vapor lang="ts">
// The precipitation radar (R54): asks our server (`radar/client.ts`), draws the pictures of the last hour on the live map
// (`radar/player.ts` says which, `radar/film.ts` and `map/radar-layer.ts` draw it), and has the strip that plays them and says
// when one is from and what the colours mean (`RadarStrip.vue`). Switched on, it shows the newest, plays the hour through once
// when all of it is here, and rests on the newest again; with reduced motion or data saver on, or a map too close to see it
// move, only when asked. Fetched when the layer is first on or the forecast panel opens (`RadarHost.vue`); `on` and `asked` say
// which. With neither nothing is asked. What is asked is the same for every place.
//
// It is never a silent blank: what is fetched, old or not to be had is said, and so is a radar that is out and would have
// seen some of the map, and a middle or a part that no radar sees, for only precipitation is drawn. "No precipitation here" is
// said only where all of the view is seen, and only of the newest picture while that is what the map shows. THE TIME IS THE DRAWN
// PICTURE'S, whatever is wanted and on its way.
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { radarLayer } from '../../map/radar-layer';
import type { MapView } from '../../map/view';
import { reducedMotion } from '../../motion';
import { createRadar, type Shown } from '../../radar/client';
import { createFilm, MOST, pixels } from '../../radar/film';
import { grid, outIn, read, sizeOf, stateOf, withNear, type Grid, type Picture, type Seen } from '../../radar/model';
import { createPlayer, type Playing } from '../../radar/player';
import { mayFetchAhead } from '../../record/ahead';
import type { Controller } from '../../record/controller';
import { visibleLayer } from '../../record/satellite';
import type { Box } from '../../trips/geometry';
import RadarStrip from './RadarStrip.vue';
import { focusTestId, useSlowMapLoad, type ScreenUi } from './screen';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    view: MapView;
    on: boolean;
    /** Reopening the map shows the newest picture without starting playback. */
    restored: boolean;
    asked: boolean;
    compact: boolean;
    covered: boolean;
}>();
const i18n = useI18n();
const { t, date, number } = i18n;

/** How much more than the map shows is cut, on each side: of its own size. */
const AROUND = 0.5;
/** Closer than this a cell of a kilometre fills much of a phone: the strip then offers to zoom out, to `WIDE`. */
const CLOSE = 10;
const WIDE = 8;

/** The time, for what has an age: anew every 20 seconds, and whenever somebody begins to look. */
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | undefined;
const shown = shallowRef<Shown>({ list: null, failed: false });
const client = createRadar((next) => {
    now.value = Date.now();
    shown.value = next;
});
watch(
    () => props.on || props.asked,
    (wanted) => {
        clearInterval(ticker);
        now.value = Date.now();
        if (wanted) ticker = setInterval(() => (now.value = Date.now()), 20_000);
        client.want(wanted);
    },
    { immediate: true },
);
onBeforeUnmount(() => clearInterval(ticker));

/** `null`: the first list is on its way. */
const state = computed(() => {
    const { list, failed } = shown.value;
    return list ? stateOf(list, now.value) : failed ? 'unavailable' : null;
});
const newest = computed(() => (state.value === 'unavailable' ? undefined : shown.value.list?.pictures.at(-1)));
/** Where the pictures lie; known with the first of them. */
const plane = shallowRef<Grid | null>(null);
/** What the newest picture says of what the map shows, and which that is. */
const seen = shallowRef<(Seen & { of: Picture }) | null>(null);

/** What a picture says of the part of the country that the map shows, or `null` where that cannot be read. */
async function readIn(
    picture: Picture,
    box: Box,
    middle: { lat: number; lon: number },
): Promise<(Seen & { of: Picture }) | null> {
    const png = await client.picture(picture.url);
    if (!png) return null;
    const where = (plane.value ??= grid(shown.value.list!.bounds, ...sizeOf(png)));
    const view = where.part(box);
    const all = where.part(withNear(box, middle));
    // A view as wide as this always has something no radar sees: only the middle and what is near it are looked at.
    const wide = !!all && all.width * all.height > MOST;
    const part = wide
        ? where.part(withNear({ west: middle.lon, east: middle.lon, south: middle.lat, north: middle.lat }, middle))
        : all;
    // Outside the pictures altogether.
    if (!part) return { wet: false, near: false, heaviest: 0, blind: true, unseen: false, middle: true, of: picture };
    const found = await pixels(png, part).catch(() => null);
    if (!found) return null;
    const it = read(found, part, view, where.at(middle), wide || where.leaves(box));
    return { ...it, unseen: it.unseen || wide, of: picture };
}
/** Counts the looks, so that an earlier one's answer is dropped. */
let turn = 0;
async function look() {
    const mine = ++turn;
    const [picture, box, middle] = [newest.value, props.view.box, props.view.centre()];
    // What was seen last is not of where the map is when somebody asks again.
    if (!picture || !(props.on || props.asked)) return void (seen.value = null);
    if (!box || !middle) return;
    const found = await readIn(picture, box, middle);
    if (mine === turn) seen.value = found;
}
watch(() => [newest.value?.url, props.view.box, props.on || props.asked], look, { immediate: true });
// The forecast panel has the switch where there is something to see, and once it is there it stays while the panel is open.
watch(
    () => props.asked && (props.on || !!seen.value?.near || !!seen.value?.middle),
    (offer) => offer && (props.ui.radarOffer = true),
    { immediate: true },
);

// What is drawn.
const satellite = computed(() => visibleLayer(props.ctl.state) === 'satellite');
let layer: ReturnType<typeof radarLayer> | undefined;
let drawnOn: ReturnType<MapView['live']> = null;
/** The picture on the map. */
const drawn = shallowRef<Picture | null>(null);
const film = createFilm(client.picture, (canvas, part, picture) => {
    layer?.show(canvas, plane.value!.corners(part));
    drawn.value = picture;
});
/** What is to be on show: the player says so at each frame. */
const playing = shallowRef<Playing | null>(null);
/** What a person played or picked could not be fetched. */
const lost = ref(false);
const player = createPlayer(
    film,
    (next) => (playing.value = next),
    () => (lost.value = true),
);
/** The part of the country that `box` shows is what is cut from the pictures. */
function aim(box: Box | null) {
    const view = box && plane.value?.part(box);
    if (view) film.aim(view, plane.value!.part(box, AROUND)!);
}
/** The map moves: what it shows may leave the part that is cut before it comes to rest. */
function moving() {
    if (!drawn.value || !drawnOn) return;
    const bounds = drawnOn.map.getBounds();
    aim({ west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() });
}
function leave() {
    drawnOn?.map.off('move', moving);
    layer?.dispose();
    layer = undefined;
    drawnOn = null;
}
function draw() {
    const live = props.view.live();
    if (live?.map !== drawnOn?.map) leave();
    const picture = props.on ? newest.value : undefined;
    if (!live || !picture) {
        layer?.hide();
        player.stop();
        film.clear();
        playing.value = drawn.value = null;
        lost.value = false;
        return;
    }
    if (!layer) {
        drawnOn = live;
        layer = radarLayer(live.map);
        live.map.on('move', moving);
    }
    if (!plane.value) return;
    aim(props.view.box);
    if (!playing.value) player.list(shown.value.list!.pictures);
}
// `view.box` is set once the map is up, and again after one that was started anew.
watch(() => [props.on, newest.value?.url, props.view.box, plane.value], draw, { immediate: true });
watch(shown, ({ list }) => {
    lost.value = false;
    if (playing.value && list?.pictures.length) player.list(list.pictures);
});
onBeforeUnmount(() => {
    leave();
    player.stop();
    film.clear();
    client.dispose();
});

// What is said.
/** The map shows nothing of what the pictures cover, so none will be drawn. */
const outside = computed(() => !!props.view.box && !!plane.value && !plane.value.part(props.view.box));
/** Pictures are on their way, for longer than one that is near takes. */
const slow = useSlowMapLoad(
    () => props.on && state.value !== 'unavailable' && ((!drawn.value && !outside.value) || !!playing.value?.fetching),
);

const clock = (at: number) =>
    date(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Oslo' });
/** The map shows the newest picture, and it is what was looked at: an older one can have what the newest has not. */
const resting = computed(() => {
    const url = newest.value?.url;
    return !!url && seen.value?.of.url === url && drawn.value?.url === url && !playing.value?.playing;
});
const notes = computed(() => {
    if (state.value === 'unavailable') return [t('radar.unavailable')];
    const lines = [];
    if (slow.value) lines.push(t('map.radar.fetching'));
    else if (lost.value) lines.push(t('radar.lost'));
    const last = newest.value;
    if (!last || !props.view.box) return lines;
    if (state.value === 'old') lines.push(t('radar.old', { time: clock(last.at) }));
    const out = outIn(shown.value.list!.out, props.view.box);
    if (out.length) lines.push(t('radar.out', { names: out.map(({ name }) => name).join(', ') }));
    const here = seen.value;
    // What no radar sees is the same in all of the pictures, so that is not taken back and said again at each new one.
    if (here?.middle) lines.push(t('radar.unseen_here'));
    else if (here?.unseen) lines.push(t('radar.unseen_some'));
    else if (here && resting.value && state.value === 'ok' && !out.length && !here.wet && !here.blind)
        lines.push(t('radar.dry_here'));
    return lines;
});
const levelName = (heaviest: number) =>
    [t('radar.key.light'), t('radar.key.moderate'), t('radar.key.heavy')][heaviest - 1]!;
/** What the picture shows of precipitation, in words: that there is some in view, and how heavy it gets. */
const told = computed(() => {
    const here = seen.value;
    if (!here?.wet || here.middle || !resting.value || state.value === 'unavailable') return '';
    return t('radar.wet_here', { level: levelName(here.heaviest) });
});
const time = computed(() => {
    if (!drawn.value) return null;
    const { at } = drawn.value;
    return { at: clock(at), ago: t('radar.ago', { min: number(Math.max(1, Math.round((now.value - at) / 60_000))) }) };
});
/** What an older picture says that the handle rests on: who cannot see it is told of each, and not of the newest alone. */
const picked = shallowRef<(Seen & { of: Picture }) | null>(null);
let pickTurn = 0;
watch(
    () => [playing.value?.playing ? undefined : playing.value?.picture.url, props.view.box],
    async () => {
        const mine = ++pickTurn;
        const [it, box, middle] = [playing.value, props.view.box, props.view.centre()];
        if (!it || it.playing || it.picture.url === newest.value?.url || !box || !middle)
            return void (picked.value = null);
        const found = await readIn(it.picture, box, middle);
        if (mine === pickTurn) picked.value = found;
    },
);
/** The handle's picture in words: its time and, once it has been read, how heavy the precipitation gets or that there is none. */
function handleSays({ picture, playing }: Playing) {
    const time = clock(picture.at);
    const here = [picked.value, seen.value].find((one) => one?.of.url === picture.url);
    if (playing || !here || here.middle) return time;
    if (here.wet) return t('radar.then_wet', { time, level: levelName(here.heaviest) });
    const whole = !here.blind && !here.unseen && !outIn(shown.value.list!.out, props.view.box!).length;
    return whole ? t('radar.then_dry', { time }) : time;
}
/** The hour as the handle has it; nothing to move with one picture. */
const hour = computed(() => {
    const it = playing.value;
    return drawn.value && it && it.from < it.to ? { ...it, says: handleSays(it) } : null;
});
/** The map is so close that there is little to see of the rain. Asked anew when the map has come to rest. */
const close = computed(() => !!props.view.box && (props.view.camera()?.zoom ?? 0) > CLOSE);

/**
 * The hour is to be played through once, when all of it is here, there is something to see of it and
 * the strip is there with Pause.
 */
let once = false;
/** The server is not still fetching the hour: it then asks to be asked again at once. */
const whole = computed(() => !!shown.value.list && shown.value.list.next - now.value > 10_000);
watch(
    () => props.ui.radarOn,
    (on) => {
        once = on && !props.restored && !reducedMotion() && mayFetchAhead();
    },
    { immediate: true },
);
watch(
    () => props.on && !props.covered && whole.value && !!hour.value && !close.value,
    (ready) => {
        if (!ready || !once || document.hidden) return;
        once = false;
        void player.play(true);
    },
    // After the player has been given the hour.
    { immediate: true, flush: 'post' },
);
function toggle() {
    once = lost.value = false;
    if (playing.value?.playing) player.pause();
    else void player.play();
}
function pick(at: number) {
    once = lost.value = false;
    player.pick(at);
}
/** Nobody looks: it does not play on, and there is a newer picture when somebody does again. */
function hidden() {
    now.value = Date.now();
    if (document.hidden && playing.value) player.rest();
}
document.addEventListener('visibilitychange', hidden);
onBeforeUnmount(() => document.removeEventListener('visibilitychange', hidden));
// The strip steps aside, and with it Pause and the time: the newest picture is what lies there meanwhile.
watch(
    () => props.covered,
    (covered) => covered && playing.value && player.rest(),
);

/**
 * MET Norway is named once while its pictures can be there: in the strip's key, and without it among the
 * credits' words (`MapCredits.vue`).
 */
watch(
    () => props.on && state.value !== 'unavailable' && (props.covered || props.compact),
    (credit) => (props.ui.radarCredit = credit),
    { immediate: true },
);
onBeforeUnmount(() => {
    props.ui.radarCredit = false;
});

function hide() {
    props.ui.radarMode = 'hidden';
    focusTestId('map-radar-toggle');
}
function off() {
    props.ui.radarOn = false;
}
</script>

<template>
    <RadarStrip
        :stacked="ui.weatherOpen && !covered"
        :open="on && !covered"
        :compact="compact"
        :notes="notes"
        :told="told"
        :time="time"
        :hour="hour"
        :close="close"
        :photo="satellite"
        :cell="ui.yrCell"
        @play="toggle"
        @pick="pick"
        @hide="hide"
        @off="off"
        @wide="view.zoomTo(WIDE)"
    />
</template>
