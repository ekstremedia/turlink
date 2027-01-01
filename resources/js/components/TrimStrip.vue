<script setup vapor lang="ts">
// Where to cut the start and the end off a track: a profile over the slider with what is cut shaded, a handle for each end,
// a step back and on for each, and what is kept and lost. It takes a track and two
// ends and gives back two ends; it knows nothing of trips, shares or the server, and cuts nothing.
//
// `fixes` is the track. Pass a new array for a new track (a `shallowRef`, not a deeply reactive one: it may hold 20,000
// fixes). `v-model:from` and `v-model:to` are the indices of the new first and last fix, both kept. **`null` is an end that is
// not cut**: the component never gives the number of the first or the last fix, so a handle put back gives `null` again, and a
// caller sends what it gets without working anything out. The two never cross, and at least two fixes are kept.
//
// With `suggest`, a track opens with the end's suggestion taken, when the core has one.
//
// Exposed: `measured`, the core's numbers for the two ends (`TrimMeasure`), or `null` while the core is on its way or when
// it cannot be had; and `losses`, the name and the words of each end that is cut, for a dialog that says what goes.
//
// The handles are two native ranges on one track, so a finger, a mouse and a screen reader move them. Only their thumbs take
// the pointer, and each thumb lies outside its end (the start's before it, the end's after it), so the two never cover each
// other. A range counts time or distance, but the keys and the buttons step one fix.
import { computed, nextTick, ref, shallowRef, toRaw, watch } from 'vue';
import '../../css/trim.css';
import { useI18n } from '../i18n';
import { distanceKmText, metresText, runningTimeText } from '../record/format';
import { PROFILE_HEIGHT, PROFILE_WIDTH } from '../record/profile';
import { openTrimmer, type TrimFix, type TrimNumbers, type Trimmer } from '../record/trim';
import { nearestFix, trimAxis, trimProfile } from '../record/trim-axis';
import SaidLine from './ui/SaidLine.vue';

type End = 'from' | 'to';

const props = defineProps<{ fixes: readonly TrimFix[]; suggest?: boolean }>();
const from = defineModel<number | null>('from', { required: true });
const to = defineModel<number | null>('to', { required: true });
const { t, number } = useI18n();

const track = computed(() => toRaw(props.fixes));
const axis = computed(() => trimAxis(track.value));
const profile = computed(() => trimProfile(track.value, axis.value));

const last = computed(() => track.value.length - 1);
const within = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
/** The fix each handle stands at. */
const start = computed(() => within(from.value ?? 0, 0, last.value - 1));
const end = computed(() => within(to.value ?? last.value, start.value + 1, last.value));

const trimmer = shallowRef<Trimmer | null>(null);
const failed = ref(false);
watch(
    track,
    async (fixes) => {
        trimmer.value = null;
        failed.value = false;
        if (fixes.length < 2) return;
        try {
            const opened = await openTrimmer(fixes);
            if (fixes !== track.value) return;
            trimmer.value = opened;
            const { to } = opened.suggested;
            if (props.suggest && to !== null) move('to', to);
        } catch {
            if (fixes === track.value) failed.value = true;
        }
    },
    { immediate: true },
);
const measured = computed(() => trimmer.value?.measure(start.value, end.value) ?? null);

const current = (which: End) => (which === 'from' ? start.value : end.value);
/** How far each handle may go: one fix stays between them. */
const limits = (which: End): [number, number] =>
    which === 'from' ? [0, end.value - 1] : [start.value + 1, last.value];
const clamped = (which: End, index: number) => within(index, ...limits(which));

function move(which: End, index: number) {
    const next = clamped(which, index);
    if (next === current(which)) return;
    const uncut = next === (which === 'from' ? 0 : last.value);
    (which === 'from' ? from : to).value = uncut ? null : next;
}

/** A twentieth of the slider on from the fix `index`, and at least one fix. */
function page(index: number, way: 1 | -1): number {
    const { at, total } = axis.value;
    const there = nearestFix(axis.value, at[index]! + (way * total) / 20);
    return way > 0 ? Math.max(there, index + 1) : Math.min(there, index - 1);
}

function key(which: End, event: KeyboardEvent) {
    const now = current(which);
    let next: number;
    switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowDown':
            next = now - 1;
            break;
        case 'ArrowRight':
        case 'ArrowUp':
            next = now + 1;
            break;
        case 'PageDown':
            next = page(now, -1);
            break;
        case 'PageUp':
            next = page(now, 1);
            break;
        case 'Home':
            next = 0;
            break;
        case 'End':
            next = last.value;
            break;
        default:
            return;
    }
    // The range would step a millisecond or a metre of its own.
    event.preventDefault();
    move(which, next);
}

/** A pointer is on a handle: the range then holds the pointer's place, which is left alone until it lets go. */
let held = false;
const settle = (which: End, input: HTMLInputElement) => (input.value = String(axis.value.at[current(which)]));

async function slide(which: End, event: Event) {
    const input = event.target as HTMLInputElement;
    const value = input.valueAsNumber;
    const now = current(which);
    const there = axis.value.at[now]!;
    let next = nearestFix(axis.value, value);
    // A screen reader's own step can be shorter than the way to the next fix: it must still move one.
    if (!held && next === now && value !== there) next = now + Math.sign(value - there);
    move(which, next);
    if (held) return;
    await nextTick();
    settle(which, input);
}

function release(which: End, event: Event) {
    held = false;
    settle(which, event.target as HTMLInputElement);
}

const distance = (metres: number) => distanceKmText(metres, number);
const time = (seconds: number | null) => (seconds === null ? '–' : runningTimeText(seconds * 1000));

const kept = computed(() => {
    const numbers = measured.value?.kept;
    return {
        distance: numbers ? distance(numbers.distanceM) : '–',
        time: time(numbers?.durationS ?? null),
        ascent: metresText(numbers?.ascentM ?? null, number),
    };
});

/** What an end loses, in one line; a number the track does not have is left out. */
function lostText(numbers: TrimNumbers): string {
    const figures = [
        distance(numbers.distanceM),
        numbers.durationS === null ? null : time(numbers.durationS),
        numbers.ascentM === null ? null : metresText(numbers.ascentM, number),
    ];
    // A no-break space before each dot: a line that wraps never begins with one.
    return t('trim.lost', { figures: figures.filter((figure) => figure !== null).join('\u00a0· ') });
}

/** Everything each end shows. */
const ends = computed(() =>
    (['from', 'to'] as const).map((which) => {
        const now = current(which);
        const numbers = measured.value;
        const [low, high] = limits(which);
        const first = which === 'from';
        const uncut = now === (first ? 0 : last.value);
        // How far into the track the handle stands.
        const along = numbers && numbers.lostStart.distanceM + (first ? 0 : numbers.kept.distanceM);
        return {
            which,
            name: first ? t('trim.from') : t('trim.to'),
            handle: first ? t('trim.from_handle') : t('trim.to_handle'),
            backLabel: first ? t('trim.from_back') : t('trim.to_back'),
            onLabel: first ? t('trim.from_on') : t('trim.to_on'),
            index: now,
            value: axis.value.at[now]!,
            reading: along === null ? undefined : t('trim.at', { distance: distance(along) }),
            atLow: now <= low,
            atHigh: now >= high,
            lost: uncut ? t('trim.nothing') : numbers ? lostText(first ? numbers.lostStart : numbers.lostEnd) : '–',
        };
    }),
);

/** What the last press on a step button came to. The handles say where they stand themselves, and a drag is not read out. */
const said = ref('');
async function step(which: End, by: 1 | -1) {
    const before = current(which);
    move(which, before + by);
    await nextTick();
    if (current(which) === before) return;
    const { name, lost } = ends.value.find((one) => one.which === which)!;
    said.value = `${name}. ${lost}`;
}

const percent = (value: number) => `${((value / axis.value.total) * 100).toFixed(3)}%`;

/** What each cut end loses, as said under it, for a caller that asks before it cuts. */
const losses = computed(() =>
    ends.value
        .filter((one) => one.index !== (one.which === 'from' ? 0 : last.value))
        .map(({ name, lost }) => ({ name, lost })),
);
defineExpose({ measured, losses });
</script>

<template>
    <div v-if="fixes.length > 1" class="trim" role="group" :aria-label="t('trim.label')" data-testid="trim">
        <div class="trim-summary">
            <p>{{ t('trim.kept') }}</p>
            <dl>
                <div>
                    <dt>{{ t('trim.distance') }}</dt>
                    <dd data-testid="trim-kept-distance">{{ kept.distance }}</dd>
                </div>
                <div>
                    <dt>{{ t('trim.time') }}</dt>
                    <dd data-testid="trim-kept-time">{{ kept.time }}</dd>
                </div>
                <div>
                    <dt>{{ t('trim.ascent') }}</dt>
                    <dd data-testid="trim-kept-ascent">{{ kept.ascent }}</dd>
                </div>
            </dl>
        </div>
        <div class="trim-track">
            <div class="trim-profile" data-testid="trim-profile" :data-of="profile.of ?? 'none'">
                <svg
                    v-if="profile.of"
                    role="img"
                    :aria-label="profile.of === 'speed' ? t('trim.profile_speed') : t('trim.profile_height')"
                    :viewBox="`0 0 ${PROFILE_WIDTH} ${PROFILE_HEIGHT}`"
                    preserveAspectRatio="none"
                >
                    <path class="trim-area" :d="profile.area" />
                    <path class="trim-line" :d="profile.line" vector-effect="non-scaling-stroke" />
                </svg>
                <i
                    class="trim-shade from"
                    data-testid="trim-shade-from"
                    aria-hidden="true"
                    :style="{ width: percent(axis.at[start]!) }"
                ></i>
                <i
                    class="trim-shade to"
                    data-testid="trim-shade-to"
                    aria-hidden="true"
                    :style="{ width: percent(axis.total - axis.at[end]!) }"
                ></i>
            </div>
            <input
                v-for="one in ends"
                :key="one.which"
                type="range"
                :class="['trim-handle', one.which]"
                :data-testid="`trim-handle-${one.which}`"
                :data-index="one.index"
                min="0"
                :max="axis.total"
                step="any"
                :value="one.value"
                :aria-label="one.handle"
                :aria-valuetext="one.reading"
                @pointerdown="held = true"
                @pointerup="release(one.which, $event)"
                @pointercancel="release(one.which, $event)"
                @change="release(one.which, $event)"
                @input="slide(one.which, $event)"
                @keydown="key(one.which, $event)"
            />
        </div>
        <div class="trim-ends">
            <div
                v-for="one in ends"
                :key="one.which"
                :class="['trim-end', one.which]"
                role="group"
                :aria-label="one.name"
                :data-testid="`trim-end-${one.which}`"
            >
                <span class="trim-name">{{ one.name }}</span>
                <div class="trim-steps">
                    <!-- `aria-disabled`, not `disabled`: a button that reaches the end keeps the focus. -->
                    <button
                        type="button"
                        class="square"
                        :data-testid="`trim-${one.which}-back`"
                        :aria-label="one.backLabel"
                        :title="one.backLabel"
                        :aria-disabled="one.atLow"
                        @click="step(one.which, -1)"
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h14" /></svg>
                    </button>
                    <button
                        type="button"
                        class="square"
                        :data-testid="`trim-${one.which}-on`"
                        :aria-label="one.onLabel"
                        :title="one.onLabel"
                        :aria-disabled="one.atHigh"
                        @click="step(one.which, 1)"
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h14M12 5v14" /></svg>
                    </button>
                </div>
                <p class="trim-lost" :data-testid="`trim-lost-${one.which}`">{{ one.lost }}</p>
            </div>
        </div>
        <p class="sr-only" role="status" data-testid="trim-said">{{ said }}</p>
        <SaidLine
            :text="(failed || (trimmer && !measured)) && t('trim.failed')"
            class="trim-failed"
            role="alert"
            data-testid="trim-failed"
        />
    </div>
</template>
