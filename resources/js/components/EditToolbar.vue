<script setup vapor lang="ts">
// The editing tools of the open trip, the "Edit track" panel: a title with undo and redo,
// a line that says what the chosen tool does, the selected point (position, previous and next, precise moves) and "Done".
// The map hosts point actions when available. Overview keeps the live region mounted for announcements and
// the before-and-after figures in the slot. History and suggested fixes belong to Edit.
//
// Everything a pointer can do on the map has a button or a key here, so editing needs no mouse: the selected
// point is a focusable group where the arrow keys nudge it a metre (ten with Shift) and Delete, Insert, PageUp
// and PageDown remove it, add a point after it and select the previous or next one. The same actions are buttons
// (big enough to press with a finger), the numbers of the point are written beside them, and what each edit
// did, or why it was refused, is said in a live region. The state and the actions are the editor's
// (`gpx/editing.ts`); this only shows them.
import { computed, nextTick, shallowRef, watch } from 'vue';
import '../edit-icons';
import '../tips';
import '../../css/point-tools.css';
import { DRAW_STEP_M, type Direction, type EditTool, type Editing } from '../gpx/editing';
import { holdFocus } from '../focus';
import { MARK_HEIGHT_COMPUTED, MARK_INSERTED, MARK_MOVED, type Track } from '../gpx/track';
import RouteDetails from './trip-editor/RouteDetails.vue';
import { useI18n } from '../i18n';
import type { IconName } from '../icons';
import { formattersFor } from '../units';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ track: Track; editing: Editing }>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });

const { on, tool, selected, announcement, said, busy, breakNext, curve, group, grouping, docked } = props.editing;

// A live region is read when its text changes, so a sentence equal to the last (a second nudge north) would be
// silent. Each sentence said empties the region first and puts the text back on the next tick.
const heard = shallowRef(announcement.value);
watch(
    said,
    () => {
        heard.value = '';
        void nextTick(() => void (heard.value = announcement.value));
    },
    { flush: 'sync' },
);

/** A coordinate as the page's language writes numbers (a decimal comma in Bokmål), to about a metre. */
const degrees = (value: number) => number(value, { minimumFractionDigits: 5, maximumFractionDigits: 5 });

/**
 * Does an edit for the button that was pressed and keeps the keyboard on it: the buttons turn themselves off while an edit
 * is made, which would drop the focus to the top of the page (`focus.ts`). Where a button stays off (undo, with nothing
 * left to undo) the focus goes to `instead`, then to the Overview/Edit switch in the toolbar.
 */
const press = (event: Event, work: Promise<unknown>, instead: string[] = []) =>
    holdFocus(event.target, work, [...instead, '[data-edit="toggle"]']);

/**
 * "Done": editing is off, and the focus goes to the toolbar's Edit button, since the button that had it is gone with the tools.
 */
function finish() {
    props.editing.setOn(false);
    void nextTick(() => document.querySelector<HTMLElement>('[data-edit="toggle"]')?.focus());
}

/** The map's tools, in the order they stand, each with its icon. */
const tools: Array<{ tool: EditTool; icon: IconName }> = [
    { tool: 'pan', icon: 'hand' },
    { tool: 'select', icon: 'mouse-pointer-2' },
    { tool: 'translate', icon: 'move' },
    { tool: 'add', icon: 'circle-plus' },
    { tool: 'draw', icon: 'pen-line' },
];

/** What the chosen tool does, in a line under the tools. */
const tip = computed(() => {
    if (tool.value === 'pan') return t('gpx.draw.pan_hint');
    if (tool.value === 'select')
        return window.matchMedia?.('(pointer: coarse)').matches ? t('gpx.edit.touch_tip') : t('gpx.edit.intro');
    if (tool.value === 'translate')
        return props.track.starts.length > 1 ? t('gpx.edit.route.several') : t('gpx.edit.tip.translate');
    if (tool.value === 'add') return t('gpx.edit.tip.add');
    if (tool.value === 'freehand')
        return t(props.editing.joinFrom.value !== null ? 'gpx.edit.connect_tip' : 'gpx.edit.tip.freehand');
    return t('gpx.draw.intro');
});

/** How much of a route there is, while drawing: its points and its length (never a length for a route with none). */
const drawn = computed(() => {
    const count = props.track.pointCount;
    const points =
        count === 1
            ? t('gpx.trip.points_one', { count: units.count(1) })
            : t('gpx.trip.points', { count: units.count(count) });
    const distance = props.track.totals?.distanceM ?? null;
    return distance === null ? points : `${points} · ${units.distance(distance)}`;
});

/** The arrows in the order of a compass, with the glyph each is written with. */
const nudges: Array<{ direction: Direction; glyph: string }> = [
    { direction: 'west', glyph: '←' },
    { direction: 'north', glyph: '↑' },
    { direction: 'south', glyph: '↓' },
    { direction: 'east', glyph: '→' },
];

/** What is known of the selected point, in words: where it is, and what was done to it. */
const point = computed(() => {
    const at = selected.value;
    if (at === null || at >= props.track.pointCount) return null;
    const marks = props.track.marks?.[at] ?? 0;
    const said = [
        marks & MARK_MOVED ? t('gpx.edit.mark.moved') : null,
        marks & MARK_INSERTED ? t('gpx.edit.mark.inserted') : null,
        marks & MARK_HEIGHT_COMPUTED ? t('gpx.edit.mark.height_computed') : null,
    ].filter((text) => text !== null);
    const order = { number: number(at + 1), count: number(props.track.pointCount) };
    const lat = degrees(props.track.lat[at]!);
    const lon = degrees(props.track.lon[at]!);
    return {
        title: t('gpx.edit.point_number', order),
        text: t('gpx.edit.point', { ...order, lat, lon }),
        coordinates: `${lat}° · ${lon}°`,
        marks: said.join(', '),
    };
});

/** The next point drawn starts a segment of its own (or does not any more). */
const toggleBreak = () => void (breakNext.value = !breakNext.value);

const canUndo = computed(() => props.track.edit.undo > 0);
const canRedo = computed(() => props.track.edit.redo > 0);
/** The point buttons wait while no point is selected, and while an edit is being made (the next would read the old trip). */
const whole = computed(() => tool.value === 'translate');
const multiple = computed(() => group.value.length > 0);
// The active pointer can have the same visible label as this inspector shortcut.
const groupLabel = computed(() => `${t('gpx.edit.group')} (${t('gpx.edit.heading')})`);
const { connection } = props.editing;
const blocked = computed(() => (whole.value ? !props.track.pointCount : selected.value === null) || busy.value > 0);
</script>

<template>
    <section
        v-if="track.edit.editable"
        class="editor"
        :class="{ on }"
        :aria-label="on ? t('gpx.edit.heading') : undefined"
        data-edit="toolbar"
    >
        <div v-if="on" class="edit-title">
            <h2 id="gpx-edit-heading">{{ t('gpx.edit.heading') }}</h2>
            <div class="history" role="group" :aria-label="t('gpx.edit.history')">
                <button
                    type="button"
                    :disabled="!canUndo"
                    :aria-keyshortcuts="'Control+Z Meta+Z'"
                    data-edit="undo"
                    @click="press($event, editing.undo(), ['[data-edit=redo]'])"
                >
                    <AppIcon name="undo-2" :size="19" /><span class="label">{{ t('gpx.edit.undo') }}</span>
                </button>
                <button
                    type="button"
                    :disabled="!canRedo"
                    :aria-keyshortcuts="'Control+Shift+Z Meta+Shift+Z Control+Y'"
                    data-edit="redo"
                    @click="press($event, editing.redo(), ['[data-edit=undo]'])"
                >
                    <AppIcon name="redo-2" :size="19" /><span class="label">{{ t('gpx.edit.redo') }}</span>
                </button>
                <button
                    v-if="track.edit.drawn"
                    type="button"
                    :disabled="busy > 0 || !track.pointCount"
                    data-edit="clear"
                    @click="press($event, editing.clearDrawing(), ['[data-edit=undo]'])"
                >
                    <AppIcon name="eraser" :size="18" /><span class="label">{{ t('gpx.edit.clear') }}</span>
                </button>
                <button
                    v-else
                    type="button"
                    :disabled="!canUndo"
                    data-edit="reset"
                    @click="press($event, editing.reset())"
                >
                    <AppIcon name="rotate-ccw" :size="18" /><span class="label">{{ t('gpx.edit.reset') }}</span>
                </button>
            </div>
        </div>

        <div v-if="on" class="edit-tools comes from-below" data-edit="tools">
            <div v-if="!docked" class="pills tools" role="group" :aria-label="t('gpx.edit.map_tool')">
                <button
                    v-for="item in tools"
                    :key="item.tool"
                    type="button"
                    :aria-pressed="tool === item.tool"
                    :data-edit="`tool-${item.tool}`"
                    @click="editing.pressTool(item.tool)"
                >
                    <AppIcon :name="item.tool === 'select' && grouping ? 'group' : item.icon" :size="17" />
                    <span>{{
                        t(item.tool === 'select' && grouping ? 'gpx.edit.group' : `gpx.edit.tool.${item.tool}`)
                    }}</span>
                </button>
            </div>
            <p v-if="(!point && !grouping) || tool !== 'select'" class="edit-tip" data-edit="tip">{{ tip }}</p>
            <button
                v-if="!docked && !point && tool === 'select' && track.pointCount"
                class="btn outline"
                type="button"
                data-edit="group"
                :aria-label="groupLabel"
                :aria-pressed="grouping"
                @click="editing.toggleGrouping()"
            >
                <AppIcon name="group" :size="17" />{{ t('gpx.edit.group') }}
            </button>
            <p v-if="grouping && !multiple" class="edit-tip">
                {{ t(docked && connection === 'pick' ? 'gpx.edit.connect_tip' : 'gpx.edit.box_tip') }}
            </p>

            <!-- Drawing: a click on the map adds a point at the end; these are the same without a pointer. -->
            <div
                v-if="tool === 'draw'"
                class="draw-tools"
                role="group"
                :aria-label="t('gpx.draw.group')"
                data-edit="draw"
            >
                <p class="draw-info" data-edit="draw-info">{{ drawn }}</p>
                <div class="row">
                    <button
                        type="button"
                        class="btn outline"
                        :disabled="busy > 0"
                        data-edit="draw-centre"
                        @click="press($event, editing.drawAtCentre())"
                    >
                        {{ t('gpx.draw.at_centre') }}
                    </button>
                    <button
                        type="button"
                        class="btn outline"
                        :aria-pressed="breakNext"
                        :disabled="track.pointCount === 0"
                        data-edit="draw-break"
                        @click="toggleBreak()"
                    >
                        {{ t('gpx.draw.new_segment') }}
                    </button>
                </div>
                <div class="row" role="group" :aria-label="t('gpx.draw.step_group')">
                    <button
                        v-for="nudge in nudges"
                        :key="nudge.direction"
                        type="button"
                        class="square outline"
                        :disabled="busy > 0 || track.pointCount === 0"
                        :aria-label="t(`gpx.draw.step.${nudge.direction}`, { metres: number(DRAW_STEP_M) })"
                        :data-edit="`draw-${nudge.direction}`"
                        @click="press($event, editing.drawStep(nudge.direction))"
                    >
                        <span aria-hidden="true">{{ nudge.glyph }}</span>
                    </button>
                </div>
            </div>

            <!-- The selected point is one control for the keyboard: Tab reaches it, and the keys act on the point. -->
            <div
                role="group"
                tabindex="0"
                :aria-label="whole ? t('gpx.edit.tool.translate') : t('gpx.edit.point_group')"
                class="inspection"
                :class="{ empty: whole ? !track.pointCount : selected === null }"
                data-edit="point"
                @keydown="editing.pointKey($event)"
            >
                <template v-if="multiple">
                    <div class="point-nav">
                        <strong data-edit="selection-count" role="status">{{
                            t('gpx.edit.selected_count', { count: number(group.length + 1) })
                        }}</strong>
                        <button
                            type="button"
                            class="square"
                            data-edit="clear-selection"
                            :aria-label="t('gpx.edit.clear_selection')"
                            @click="editing.select(null)"
                        >
                            <AppIcon name="x" :size="18" />
                        </button>
                    </div>
                    <div v-if="!docked" class="shape-actions">
                        <button
                            v-if="connection === 'join'"
                            type="button"
                            data-edit="connect"
                            :disabled="blocked"
                            @click="press($event, editing.connectSelected(), ['[data-edit=undo]'])"
                        >
                            <AppIcon name="link" :size="17" />{{ t('gpx.edit.connect') }}
                        </button>
                        <button
                            v-else
                            type="button"
                            data-edit="smooth"
                            :disabled="blocked"
                            @click="press($event, editing.smoothSelected())"
                        >
                            <AppIcon name="curve" :size="17" />{{ t('gpx.edit.smooth') }}
                        </button>
                        <button
                            type="button"
                            class="remove"
                            data-edit="delete"
                            :disabled="blocked"
                            @click="press($event, editing.removeSelected(), ['[data-edit=undo]'])"
                        >
                            <AppIcon name="trash-2" :size="17" />{{ t('gpx.edit.delete_selected') }}
                        </button>
                    </div>
                </template>
                <div v-else-if="!whole" class="point-nav">
                    <div class="point-readout" data-edit="readout" :title="point?.text">
                        <template v-if="point">
                            <span class="sr-only">{{ point.text }}</span>
                            <strong aria-hidden="true" data-edit="point-number">{{ point.title }}</strong>
                            <span aria-hidden="true" data-edit="coordinates">{{ point.coordinates }}</span>
                            <span v-if="point.marks" class="marks" data-edit="marks">{{ point.marks }}</span>
                        </template>
                        <template v-else>{{ t('gpx.edit.no_point') }}</template>
                    </div>
                    <button
                        type="button"
                        class="square"
                        :disabled="selected === null"
                        :aria-label="t('gpx.edit.previous')"
                        data-edit="previous"
                        @click="editing.select(Math.max(0, (selected ?? 0) - 1))"
                    >
                        <AppIcon name="chevron-left" />
                    </button>
                    <button
                        type="button"
                        class="square"
                        :disabled="selected === null"
                        :aria-label="t('gpx.edit.next')"
                        data-edit="next"
                        @click="editing.select(Math.min(track.pointCount - 1, (selected ?? 0) + 1))"
                    >
                        <AppIcon name="chevron-right" />
                    </button>
                </div>
                <div v-if="!docked && !whole && !multiple" class="shape-actions">
                    <template v-if="selected !== null && tool === 'select'">
                        <button
                            type="button"
                            data-edit="group"
                            :aria-label="groupLabel"
                            :aria-pressed="grouping"
                            @click="editing.toggleGrouping()"
                        >
                            <AppIcon name="group" :size="16" />{{ t('gpx.edit.group') }}
                        </button>
                        <button
                            type="button"
                            data-edit="curve"
                            :aria-pressed="curve"
                            @click="
                                curve = !curve;
                                grouping = false;
                                group = [];
                            "
                        >
                            <AppIcon name="curve" :size="16" />{{ t('gpx.edit.curve') }}
                        </button>
                        <i aria-hidden="true" class="divider"></i>
                    </template>
                    <button
                        type="button"
                        :disabled="blocked"
                        data-edit="insert"
                        :aria-label="t('gpx.edit.insert')"
                        @click="press($event, editing.insertAfterSelected())"
                    >
                        <AppIcon name="circle-plus" :size="18" />
                    </button>
                    <button
                        type="button"
                        class="remove"
                        :disabled="blocked"
                        data-edit="delete"
                        :aria-label="t('gpx.edit.delete')"
                        @click="press($event, editing.removeSelected())"
                    >
                        <AppIcon name="trash-2" :size="18" />
                    </button>
                </div>
                <button
                    v-if="!docked && connection === 'pick'"
                    type="button"
                    class="btn pick-end"
                    data-edit="pick-end"
                    :aria-pressed="grouping"
                    @click="editing.toggleGrouping()"
                >
                    <AppIcon name="link" :size="17" />{{ t(grouping ? 'gpx.edit.connect_tip' : 'gpx.edit.connect') }}
                </button>
                <div class="nudge-row">
                    <span>{{ t('gpx.edit.step') }}</span>
                    <button
                        v-for="nudge in nudges"
                        :key="nudge.direction"
                        type="button"
                        class="square"
                        :disabled="blocked"
                        :aria-label="t(`gpx.edit.nudge.${nudge.direction}`, { metres: number(1) })"
                        :data-edit="`nudge-${nudge.direction}`"
                        @click="press($event, editing.nudge(nudge.direction))"
                    >
                        <span aria-hidden="true">{{ nudge.glyph }}</span>
                    </button>
                </div>
                <div v-if="!docked && !whole && !multiple" class="edits">
                    <button
                        type="button"
                        :disabled="blocked"
                        data-edit="trim-start"
                        @click="press($event, editing.trimStartHere())"
                    >
                        <AppIcon name="scissors" :size="16" />{{ t('gpx.edit.trim_start') }}
                    </button>
                    <button
                        type="button"
                        :disabled="blocked"
                        data-edit="trim-end"
                        @click="press($event, editing.trimEndHere())"
                    >
                        <AppIcon name="scissors" :size="16" />{{ t('gpx.edit.trim_end') }}
                    </button>
                </div>
                <details v-if="!docked && !whole && !multiple" class="point-parts">
                    <summary data-edit="parts">
                        {{ t('gpx.edit.parts') }}<AppIcon name="chevron-down" :size="16" />
                    </summary>
                    <button
                        type="button"
                        :disabled="blocked"
                        :aria-keyshortcuts="'S'"
                        data-edit="split"
                        @click="press($event, editing.splitHere())"
                    >
                        <AppIcon name="split" :size="16" />{{ t('gpx.edit.split') }}
                    </button>
                    <button
                        type="button"
                        :disabled="blocked"
                        :aria-keyshortcuts="'M'"
                        data-edit="merge"
                        @click="press($event, editing.mergeHere())"
                    >
                        <AppIcon name="merge" :size="16" />{{ t('gpx.edit.merge') }}
                    </button>
                </details>
            </div>
            <details class="edit-shortcuts">
                <summary>{{ t('gpx.edit.keyboard') }}</summary>
                <p class="keys">{{ t('gpx.edit.intro') }}</p>
                <p class="keys">{{ t('gpx.edit.handle_keys') }}</p>
                <p class="keys">{{ t('gpx.edit.keys') }}</p>
            </details>
        </div>

        <!-- There from the start, so a screen reader announces what appears in it. -->
        <!-- That editing is off is plain to see: only a screen reader is told. -->
        <p
            role="status"
            class="announcement"
            :class="{
                'sr-only':
                    heard === t('gpx.edit.off') || heard === t('gpx.edit.on') || heard === t('gpx.draw.pan_hint'),
            }"
            data-edit="announcement"
        >
            {{ heard }}
        </p>

        <RouteDetails v-if="on" :track="track" :editing="editing" />
        <slot />

        <div v-if="on && (tool !== 'pan' || track.pointCount)" class="edit-end comes from-below">
            <button type="button" class="btn primary full" data-edit="finish" @click="finish()">
                <AppIcon name="check" :size="17" />{{ t('gpx.edit.finish') }}
            </button>
        </div>
    </section>
</template>
