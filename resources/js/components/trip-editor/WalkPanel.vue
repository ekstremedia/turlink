<script setup lang="ts">
// The same profile, map and point selection as a file. A range is staged only when the walker chooses its action.
import { computed, inject, nextTick, ref, useId, watch, watchEffect } from 'vue';
import { giveFocus, holdFocus } from '../../focus';
import type { Editing } from '../../gpx/editing';
import type { Suggestion, Track } from '../../gpx/track';
import { useI18n } from '../../i18n';
import { formattersFor } from '../../units';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import RouteDetails from './RouteDetails.vue';
import { walkDraft } from './walk-draft';

const props = defineProps<{ editing: Editing; track: Track; suggestions: Suggestion[]; moreSuggestions: boolean }>();
const draft = inject(walkDraft)!;
const { originalCount, step, dirty, canRestore, stale, range, pendingCut } = draft;
const { selected, group, busy, focusedSuggestion, docked, heard } = props.editing;
const { t, number } = useI18n();
const units = formattersFor({ number, t });
const mode = ref<'trim' | 'remove' | 'spikes' | null>(null);
const first = ref(0);
const last = ref(0);
const max = computed(() => props.track.pointCount - 1);
const disabled = computed(() => busy.value > 0 || stale.value || props.editing.placing.value);
const span = computed(() => last.value - first.value + 1);
const selectedCount = computed(() => (selected.value === null ? 0 : group.value.length + 1));
const showError = ref(-1);
const controls = ref<HTMLElement>();
const id = useId();
let anchor: number | null = null;
let settingSelection = false;

// Shade the points that would disappear, in the active graph's distance coordinates.
watchEffect(() => {
    const length = props.track.distance[max.value];
    const offset = (index: number) => (100 * (props.track.distance[index] ?? 0)) / (length || 1) + '%';
    const run = mode.value === 'spikes' ? props.suggestions[showError.value] : undefined;
    const from = run?.first ?? first.value;
    const to = run ? run.first + run.count - 1 : last.value;
    range.value =
        run || mode.value === 'trim' || mode.value === 'remove'
            ? { first: from, last: to, start: offset(from), end: offset(to), trim: mode.value === 'trim' }
            : null;
});

function choose(next: NonNullable<typeof mode.value>) {
    if (props.editing.tool.value === 'translate') props.editing.setTool('select');
    if (group.value.length) props.editing.select(selected.value);
    mode.value = mode.value === next ? null : next;
    first.value = next === 'trim' ? 0 : (selected.value ?? Math.floor(max.value / 2));
    last.value = next === 'trim' ? max.value : first.value;
    focusedSuggestion.value = null;
    showError.value = -1;
    anchor = selected.value;
    if (mode.value) void nextTick(() => controls.value?.scrollIntoView({ block: 'nearest' }));
}
// A pair of presses on either the profile or the line defines the range in either direction.
watch(
    selected,
    (at) => {
        if (settingSelection || !mode.value) return;
        if (at === null || mode.value === 'spikes') {
            anchor = null;
            focusedSuggestion.value = null;
            mode.value = null;
            return;
        }
        if (mode.value === 'trim') {
            if (Math.abs(at - first.value) <= Math.abs(last.value - at)) first.value = at;
            else last.value = at;
        } else {
            first.value = Math.min(anchor ?? at, at);
            last.value = Math.max(anchor ?? at, at);
            anchor = anchor === null ? at : null;
        }
    },
    { flush: 'sync' },
);
watch(group, (points) => {
    if (points.length) mode.value = null;
});
function move(edge: 'first' | 'last', event: Event) {
    const i = (event.target as HTMLInputElement).valueAsNumber;
    if (edge === 'first') {
        first.value = i;
        last.value = Math.max(i, last.value);
    } else {
        last.value = i;
        first.value = Math.min(i, first.value);
    }
    anchor = null;
    settingSelection = true;
    props.editing.select(i);
    settingSelection = false;
}
function focusError(i: number) {
    showError.value = i;
    const at = props.suggestions[i]?.first ?? null;
    focusedSuggestion.value = at;
    settingSelection = true;
    props.editing.select(at);
    settingSelection = false;
}
function correctErrors() {
    const runs = showError.value < 0 ? props.suggestions : [props.suggestions[showError.value]!];
    return draft.remove(runs.flatMap((run) => Array.from({ length: run.count }, (_, i) => run.first + i)));
}
watch(
    () => props.track.lat,
    () => {
        mode.value = null;
        showError.value = -1;
    },
);

/** Where the keyboard can go on when what it stood on is gone: the button of the tool that was open, or the chosen point. */
const places = (tool: typeof mode.value) => [
    ...(tool ? [`[data-testid="fix-${tool}"]`] : []),
    '[data-testid="fix-selection"]',
    '[data-testid="fix-trim"]',
];
/** Every button is off while the line is worked out, and a tool closes when it has been used. */
const press = (event: Event, work: Promise<unknown>) => holdFocus(event.target, work, places(mode.value));
/** To the point before or after. At either end the button that leads on goes off. */
const walkTo = (event: Event, by: 1 | -1) => press(event, Promise.resolve(props.editing.step(by)));
function key(event: KeyboardEvent) {
    // The point, or the points, may go with the key. What is inside the box keeps the focus itself.
    if (!props.editing.pointKey(event) || event.target !== event.currentTarget) return;
    void props.editing.settled().then(async () => {
        await nextTick();
        giveFocus(places(null));
    });
}
/** The ways a point moves with one press, in the order of the file editor's buttons and with its words. */
const nudges = [
    ['west', '←'],
    ['north', '↑'],
    ['south', '↓'],
    ['east', '→'],
] as const;
</script>

<template>
    <section class="walk-panel" data-testid="walk-panel" :aria-label="t('trip.page.correct')">
        <div class="walk-stat" role="status">
            <strong>{{ units.distance(track.distance[max] ?? 0) }}</strong>
            <span v-if="step">{{ t('trip.page.survive', { count: number(track.pointCount) }) }}</span>
            <span v-else>{{ t('gpx.trip.points', { count: number(originalCount) }) }}</span>
        </div>
        <SaidLine :text="dirty && t('walk.edit.preview')" role="status" class="walk-preview-note" />
        <!-- What an arrow or "Undo" did is seen on the map. -->
        <p class="sr-only" role="status" data-testid="walk-said">{{ heard }}</p>
        <div
            v-if="selected !== null && !mode"
            class="walk-pick"
            data-testid="fix-selection"
            role="group"
            tabindex="0"
            :aria-labelledby="id + 'point'"
            :aria-describedby="id + 'keys'"
            @keydown="key"
        >
            <div>
                <strong :id="id + 'point'">{{
                    group.length
                        ? t('gpx.edit.selected_count', { count: number(selectedCount) })
                        : t('gpx.edit.point_number', { number: number(selected + 1), count: number(track.pointCount) })
                }}</strong>
                <span v-if="!group.length"
                    >{{ units.distance(track.distance[selected]!) }} ·
                    {{ number(track.lat[selected]!, { maximumFractionDigits: 5 }) }}° ·
                    {{ number(track.lon[selected]!, { maximumFractionDigits: 5 }) }}°</span
                >
            </div>
            <template v-if="!group.length">
                <button
                    type="button"
                    class="square"
                    :aria-label="t('gpx.edit.previous')"
                    :title="t('gpx.edit.previous')"
                    :disabled="disabled || selected === 0"
                    @click="walkTo($event, -1)"
                >
                    <AppIcon name="chevron-left" :size="18" />
                </button>
                <button
                    type="button"
                    class="square"
                    :aria-label="t('gpx.edit.next')"
                    :title="t('gpx.edit.next')"
                    :disabled="disabled || selected === max"
                    @click="walkTo($event, 1)"
                >
                    <AppIcon name="chevron-right" :size="18" />
                </button>
            </template>
            <button
                v-if="!docked"
                class="btn outline"
                type="button"
                :disabled="disabled || track.pointCount - selectedCount < 2"
                @click="press($event, editing.removeSelected())"
            >
                {{ t('walk.edit.remove') }}
            </button>
            <div v-if="!group.length" class="nudge-row">
                <span>{{ t('gpx.edit.step') }}</span>
                <button
                    v-for="[direction, glyph] in nudges"
                    :key="direction"
                    type="button"
                    class="square"
                    :data-edit="`nudge-${direction}`"
                    :aria-label="t(`gpx.edit.nudge.${direction}`, { metres: number(1) })"
                    :title="t(`gpx.edit.nudge.${direction}`, { metres: number(1) })"
                    :disabled="disabled"
                    @click="press($event, editing.nudge(direction))"
                >
                    <span aria-hidden="true">{{ glyph }}</span>
                </button>
            </div>
            <span :id="id + 'keys'" hidden>{{ t('walk.edit.keys') }}</span>
        </div>
        <p v-else-if="editing.tool.value === 'translate'" class="walk-pick-hint">{{ t('walk.edit.translate') }}</p>
        <p v-else-if="!mode" class="walk-pick-hint">
            {{ t('walk.edit.pick') }} <span>{{ t('walk.edit.touch') }}</span>
        </p>
        <div class="correction-modes">
            <button
                v-for="key in ['trim', 'remove', 'spikes'] as const"
                :key="key"
                type="button"
                :data-testid="'fix-' + key"
                :aria-pressed="mode === key"
                :disabled="disabled"
                @click="choose(key)"
            >
                <AppIcon :name="key === 'trim' ? 'scissors' : key === 'remove' ? 'trash-2' : 'route'" :size="17" />
                {{
                    key === 'trim'
                        ? t('trip.page.cut')
                        : key === 'remove'
                          ? t('trip.page.remove_part')
                          : t('trip.page.gps')
                }}
                <b v-if="key === 'spikes'">{{ number(suggestions.length) }}{{ moreSuggestions ? '+' : '' }}</b>
            </button>
        </div>
        <div v-if="mode === 'spikes'" ref="controls" class="walk-adjust comes from-below">
            <p v-if="!suggestions.length">{{ t('trip.page.no_errors') }}</p>
            <template v-else>
                <div class="walk-runs" role="group" :aria-label="t('trip.page.gps')">
                    <button type="button" :aria-pressed="showError === -1" @click="focusError(-1)">
                        {{ t('trip.page.all_errors') }}
                    </button>
                    <button
                        v-for="(run, i) in suggestions"
                        :key="run.first"
                        type="button"
                        :aria-pressed="showError === i"
                        @click="focusError(i)"
                    >
                        {{ units.distance(track.distance[run.first]!) }}
                    </button>
                </div>
                <p v-if="moreSuggestions">{{ t('walk.edit.more_errors') }}</p>
                <button
                    class="btn outline"
                    type="button"
                    data-testid="fix-errors"
                    :disabled="disabled"
                    @click="press($event, correctErrors())"
                >
                    {{ t('walk.edit.errors') }}
                </button>
            </template>
        </div>
        <div v-else-if="mode" ref="controls" class="walk-adjust comes from-below">
            <p>{{ t(mode === 'trim' ? 'trip.page.keep' : 'trip.page.choose') }}</p>
            <label v-for="edge in ['first', 'last'] as const" :key="edge">
                {{ t(`trip.page.${edge}`) }}
                <strong>{{ units.distance(track.distance[edge === 'first' ? first : last]!) }}</strong>
                <input
                    type="range"
                    :data-testid="'fix-' + edge"
                    :aria-label="t(`trip.page.${edge}`)"
                    :aria-valuetext="units.distance(track.distance[edge === 'first' ? first : last]!)"
                    min="0"
                    :max="max"
                    :value="edge === 'first' ? first : last"
                    :disabled="disabled"
                    @input="move(edge, $event)"
                />
            </label>
            <button
                type="button"
                class="btn outline"
                data-testid="fix-apply"
                :disabled="
                    disabled || (mode === 'trim' ? span < 2 || span === track.pointCount : track.pointCount - span < 2)
                "
                @click="press($event, draft.remove({ first, last, keep: mode === 'trim' }))"
            >
                {{ mode === 'trim' ? t('walk.edit.keep') : t('walk.edit.cut') }}
            </button>
        </div>
        <!-- Why "Save" is off, which names it too (`WalkCorrection.vue`). Under the tool, so that the sliders stand still. -->
        <SaidLine
            id="walk-apply-first"
            :text="pendingCut && t('walk.edit.apply_first')"
            role="status"
            class="walk-pick-hint"
        />
        <RouteDetails :editing="editing" :track="track" :walk="draft" />
        <button
            v-if="canRestore && !step"
            class="btn outline"
            type="button"
            data-testid="fix-undo"
            :disabled="disabled || pendingCut"
            @click="press($event, draft.save(true))"
        >
            <AppIcon name="undo-2" :size="17" />{{ t('trip.page.undo_line') }}
        </button>
    </section>
</template>
