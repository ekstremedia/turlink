<script setup vapor lang="ts">
// The small set of actions that stay with the map. The same commands are searchable by name and keyboard.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { moveDock } from '../gpx/dock-motion';
import type { Editing, EditTool } from '../gpx/editing';
import { holdFocus } from '../focus';
import type { Track } from '../gpx/track';
import { useI18n } from '../i18n';
import type { IconName } from '../icons';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import PlaceButton from './trip-editor/PlaceButton.vue';
import TrimButton from './trip-editor/TrimButton.vue';
import WholeButton from './trip-editor/WholeButton.vue';
import RouteMenu from './RouteMenu.vue';
import '../tips';
import '../../css/edit-dock.css';

const props = defineProps<{ editing: Editing; track: Track }>();
const { t, number } = useI18n();
const { group, connection, grouping, curve, recorded } = props.editing;
const { tool, snapping, mapOnly, cancelDrag, selected, busy, routePart, routeMenu, routeCopy, heard } = props.editing;
const canMoveRoute = computed(() => !recorded && (!!props.track.pointCount || !!routeCopy.value));
const canMove = computed(
    () => canMoveRoute.value || (!!props.track.waypoints.length && (!recorded || !!props.editing.addPlace.value)),
);

function showRoutes(event: MouseEvent) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    if (routePart.value === null && props.track.starts.length) routePart.value = 0;
    const y = box.top > window.innerHeight / 2 ? box.top - 14 : Math.min(window.innerHeight / 2, box.bottom + 14);
    routeMenu.value = { x: box.left + box.width / 2 - 124, y };
}
const allTools: { id: EditTool; icon: IconName }[] = [
    { id: 'pan', icon: 'hand' },
    { id: 'select', icon: 'mouse-pointer-2' },
    { id: 'translate', icon: 'move' },
    { id: 'add', icon: 'circle-plus' },
    { id: 'draw', icon: 'pen-line' },
    { id: 'freehand', icon: 'stroke' },
];
const tools = computed(() =>
    recorded
        ? allTools.filter(
              ({ id }) => id === 'pan' || id === 'select' || (id === 'translate' && props.track.waypoints.length),
          )
        : allTools,
);
watch(
    () => props.track.waypoints.length,
    (count) => {
        if (!count && recorded && tool.value === 'translate') props.editing.setTool('select');
    },
);
const findingStart = computed(() => tool.value === 'pan' && !props.track.pointCount && !routeCopy.value);
const dock = useTemplateRef<HTMLDivElement>('dock');
watch([tool, grouping, findingStart], ([current], [previous]) => {
    if (dock.value) void moveDock(dock.value, current !== previous);
});
const toolLabel = (id: EditTool) => t(id === 'select' && grouping.value ? 'gpx.edit.group' : `gpx.edit.tool.${id}`);
/** The map history and selection shortcuts can share a name with another control. */
const mapAction = (key: string) => `${t(`gpx.edit.${key}`)} (${t('gpx.map.heading')})`;
const open = ref(false);
// On a phone the side tools cover a large part of a fitted walk. Leave the first view clear.
const expanded = ref(!window.matchMedia?.('(max-width: 720px)').matches);
// On narrow screens keep the full-size tools and give the pin its own labelled spot on the top bar.
const narrow = window.matchMedia?.('(max-width: 461px)');
const pinAbove = ref(narrow?.matches ?? false);
// Trim keeps its name at every width, and so leaves the dock a little earlier.
const tight = window.matchMedia?.('(max-width: 579px)');
const trimAbove = ref(tight?.matches ?? false);
// The dock of a file has no room for the whole route's button on the narrowest phones. A walk's shorter one always has.
const full = window.matchMedia?.('(max-width: 417px)');
const wholeAbove = ref(!recorded && (full?.matches ?? false));
function resize() {
    pinAbove.value = !!narrow?.matches;
    trimAbove.value = !!tight?.matches;
    wholeAbove.value = !recorded && !!full?.matches;
}
const widths = [narrow, tight, full];
for (const query of widths) query?.addEventListener?.('change', resize);
onBeforeUnmount(() => widths.forEach((query) => query?.removeEventListener?.('change', resize)));
// The panel says what the editor did. With the map alone, or in full screen, it is away and the map says it.
const filling = ref(false);
const fills = () => (filling.value = !!document.fullscreenElement);
onMounted(() => document.addEventListener('fullscreenchange', fills));
onBeforeUnmount(() => document.removeEventListener('fullscreenchange', fills));
// The Trim tool has the whole stage on a phone. The panel is back only as the cut is said, which a screen reader misses.
const { trimming, canTrim } = props.editing;
const stage = window.matchMedia?.('(max-width: 919px)');
const trimmed = ref(false);
watch([trimming, busy], ([open, working]) => {
    if (open) trimmed.value = !!stage?.matches;
    else if (working) trimmed.value = false;
});
// Reveal the available cuts on a phone at the first pick. Respect a later choice to hide them.
if (recorded && !expanded.value)
    watch(
        selected,
        (at) => {
            if (at !== null) expanded.value = true;
        },
        { once: true },
    );
const query = ref('');
const field = ref<HTMLInputElement>();
interface Action {
    key: string;
    icon: IconName;
    run: () => unknown;
    disabled: boolean;
    pressed?: boolean;
}

// The same eight places stay under the pointer. Only the action that fits the selection is offered.
const pointTools = computed<Action[]>(() => {
    const e = props.editing;
    const { starts, pointCount, edit } = props.track;
    const at = selected.value;
    const cut = e.correction?.value;
    const count = cut ? cut.last - cut.first + 1 : group.value.length + 1;
    const multiple = count > 1;
    const busyNow = busy.value > 0;
    const blocked = busyNow || at === null || multiple || !!cut;
    const last = at === pointCount - 1;
    const gap = at !== null && starts.includes(at + 1);
    const isolated = at !== null && starts.includes(at) && (gap || last);
    const joining = connection.value === 'join';
    const actions: Action[] = [
        {
            key: 'group',
            icon: 'group',
            pressed: grouping.value,
            run: e.toggleGrouping,
            disabled: busyNow || !pointCount,
        },
        multiple
            ? { key: 'smooth', icon: 'curve', run: e.smoothSelected, disabled: busyNow || joining }
            : {
                  key: 'curve',
                  icon: 'curve',
                  pressed: curve.value,
                  run: () => {
                      if (tool.value !== 'select') e.setTool('select');
                      grouping.value = false;
                      curve.value = !curve.value;
                  },
                  disabled: blocked || isolated,
              },
        { key: 'insert', icon: 'circle-plus', run: e.insertAfterSelected, disabled: blocked || last || gap },
        {
            key: 'connect',
            icon: 'link',
            run: joining ? e.connectSelected : e.toggleGrouping,
            disabled: busyNow || !connection.value,
        },
        gap
            ? { key: 'merge', icon: 'merge', run: e.mergeHere, disabled: blocked }
            : { key: 'split', icon: 'split', run: e.splitHere, disabled: blocked || last },
        {
            key: 'trim_start',
            icon: 'trim-start',
            run: () => e.trimStartHere(),
            disabled: blocked || at === 0 || (!!recorded && last),
        },
        {
            key: 'trim_end',
            icon: 'trim-end',
            run: () => e.trimEndHere(),
            disabled: blocked || last || (!!recorded && at === 0),
        },
        {
            key: multiple ? 'delete_selected' : 'delete',
            icon: 'trash-2',
            run: () => e.removeSelected(),
            disabled:
                busyNow ||
                !!cut?.trim ||
                (at === null && !cut) ||
                (!edit.drawn && pointCount - count < (recorded ? 2 : 1)),
        },
    ];
    return recorded
        ? actions.filter(({ key }) => ['group', 'trim_start', 'trim_end', 'delete_selected', 'delete'].includes(key))
        : actions;
});

const commands = computed(() => {
    if (!open.value) return [];
    const e = props.editing;
    const items = [
        ...tools.value.map(({ id, icon }) => ({
            key: 'tool.' + id,
            icon,
            run: () => e.setTool(id),
            disabled: id === 'translate' && !canMove.value,
        })),
        {
            key: 'snap',
            icon: 'magnet',
            run: () => (snapping.value = !snapping.value),
            disabled: tool.value === 'translate' || tool.value === 'freehand' || tool.value === 'pan',
        },
        { key: 'trim', icon: 'scissors', run: e.startTrim, disabled: !canTrim.value },
        ...pointTools.value,
        { key: 'undo', icon: 'undo-2', run: () => e.undo(), disabled: !props.track.edit.undo || busy.value > 0 },
        { key: 'redo', icon: 'redo-2', run: () => e.redo(), disabled: !props.track.edit.redo || busy.value > 0 },
        {
            key: 'clear',
            icon: 'eraser',
            run: e.clearDrawing,
            disabled: !props.track.edit.drawn || !props.track.pointCount || busy.value > 0,
        },
        {
            key: 'whole',
            icon: 'whole-route',
            run: () => e.map.value?.showWhole(),
            disabled: !props.track.pointCount && !props.track.waypoints.length && !props.track.routes.length,
        },
        {
            key: mapOnly.value ? 'panels' : 'focus',
            icon: 'expand-map',
            run: () => (mapOnly.value = !mapOnly.value),
            disabled: false,
        },
        { key: 'finish', icon: 'check', run: () => e.setOn(false), disabled: false },
    ] satisfies Action[];
    const available = recorded ? items.filter(({ key }) => !['snap', 'trim', 'clear', 'finish'].includes(key)) : items;
    const term = query.value.trim().toLocaleLowerCase();
    if (!term) return available.filter((c) => !c.disabled).slice(0, 5);
    // Trimming goes by several names.
    const words = (key: string) => t(`gpx.edit.${key}`) + (key === 'trim' ? ` ${t('gpx.edit.trim_words')}` : '');
    return available.filter((c) => words(c.key).toLocaleLowerCase().includes(term));
});
/** What the search found. The list changes under the field, where a screen reader does not look. */
const found = computed(() => {
    if (!query.value.trim()) return '';
    const count = commands.value.length;
    return count ? t('gpx.edit.hits', { count: number(count) }) : t('gpx.edit.no_hits');
});
async function show() {
    query.value = '';
    open.value = true;
    await nextTick();
    field.value?.focus();
}
/** A point edit can replace its own button, such as Split becoming Merge. Keep the keyboard on the map. */
function press(event: MouseEvent, action: Action) {
    void holdFocus(event.target, Promise.resolve(action.run()), ['[data-edit=tool-select]']);
}
function choose(command: (typeof commands.value)[number] | undefined) {
    if (!command || command.disabled) return;
    open.value = false;
    void command.run();
}
/** The button goes with the panels' return, so the keyboard moves on to the map's tools. */
function showPanels(event: MouseEvent) {
    mapOnly.value = false;
    void holdFocus(event.target, nextTick(), ['[data-edit=tool-select]']);
}
function searchKey(e: KeyboardEvent) {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    choose(commands.value.find((c) => !c.disabled));
}
function shortcuts(e: KeyboardEvent) {
    if (props.editing.placing.value) return;
    if (e.key.toLowerCase() !== 'k' || (!e.metaKey && !e.ctrlKey) || e.altKey || e.shiftKey) return;
    if (document.querySelector('dialog[open], .place-surface:popover-open') && !open.value) return;
    e.preventDefault();
    if (open.value) open.value = false;
    else void show();
}
onMounted(() => window.addEventListener('keydown', shortcuts, true));
onBeforeUnmount(() => window.removeEventListener('keydown', shortcuts, true));
</script>

<template>
    <div
        ref="dock"
        class="drawing-dock comes from-below"
        :class="{ 'finding-start': findingStart, recorded }"
        role="group"
        :aria-label="t('gpx.edit.map_tool')"
        data-edit="dock"
    >
        <button
            v-for="item in tools"
            :key="item.id"
            type="button"
            :data-edit="'tool-' + item.id"
            :disabled="item.id === 'translate' && !canMove"
            :aria-busy="(item.id === 'freehand' && tool === 'freehand' && !editing.inkReady.value) || undefined"
            :aria-label="toolLabel(item.id)"
            :data-caption="
                item.id === 'select' && tool === 'select'
                    ? t(grouping ? 'gpx.edit.tool.select' : 'gpx.edit.group')
                    : toolLabel(item.id)
            "
            :aria-pressed="tool === item.id"
            @click="editing.pressTool(item.id)"
        >
            <span v-if="item.id === 'select'" class="dock-pointer" :class="{ multiple: grouping }">
                <AppIcon name="mouse-pointer-2" />
                <AppIcon name="group" />
            </span>
            <AppIcon v-else :name="item.icon" />
            <b
                v-if="findingStart ? item.id === 'draw' : tool === item.id"
                aria-hidden="true"
                class="dock-selection"
            ></b>
            <span v-if="tool === item.id || (findingStart && item.id === 'draw')" class="dock-label">{{
                toolLabel(item.id)
            }}</span>
        </button>
        <PlaceButton v-if="!pinAbove" :editing="editing" />
        <TrimButton v-if="!recorded && !trimAbove" :editing="editing" />
        <i aria-hidden="true"></i>
        <button
            v-if="tool === 'translate' && !recorded"
            type="button"
            data-edit="route-menu"
            :aria-label="t('gpx.edit.route.menu')"
            :data-caption="t('gpx.edit.route.menu')"
            aria-haspopup="dialog"
            :aria-expanded="!!routeMenu"
            :disabled="busy > 0 || !canMoveRoute"
            @click="showRoutes"
        >
            <AppIcon name="route-cog" class="comes from-right" />
        </button>
        <button
            v-else-if="!recorded"
            type="button"
            :aria-pressed="snapping"
            :disabled="tool === 'freehand' || tool === 'pan'"
            data-edit="snap"
            :aria-label="t('gpx.edit.snap')"
            :data-caption="t('gpx.edit.snap')"
            @click="snapping = !snapping"
        >
            <AppIcon name="magnet" class="comes from-right" />
        </button>
        <WholeButton v-if="!wholeAbove" :editing="editing" :track="track" />
        <button
            type="button"
            data-edit="more"
            :data-caption="t('gpx.edit.more')"
            :aria-label="t('gpx.edit.more')"
            :aria-expanded="expanded"
            @click="expanded = !expanded"
        >
            <AppIcon name="panel-left" />
        </button>
        <div class="dock-surface" aria-hidden="true"></div>
        <span class="dock-outgoing" aria-hidden="true"></span>
    </div>
    <button
        v-if="cancelDrag"
        class="cancel-drag btn outline comes"
        type="button"
        data-edit="cancel"
        @click="cancelDrag()"
    >
        {{ t('gpx.edit.cancel') }}
    </button>
    <div v-else class="map-history">
        <PlaceButton v-if="pinAbove" :editing="editing" />
        <WholeButton v-if="wholeAbove" class="square" :editing="editing" :track="track" />
        <TrimButton v-if="!recorded && trimAbove" :editing="editing" />
        <button
            type="button"
            class="square"
            data-edit="map-undo"
            :aria-label="mapAction('undo')"
            :data-caption="t('gpx.edit.undo')"
            :disabled="busy > 0 || !track.edit.undo"
            @click="holdFocus($event.target, editing.undo(), ['[data-edit=map-redo]'])"
        >
            <AppIcon name="undo-2" />
        </button>
        <button
            type="button"
            class="square"
            data-edit="map-redo"
            :aria-label="mapAction('redo')"
            :data-caption="t('gpx.edit.redo')"
            :disabled="busy > 0 || !track.edit.redo"
            @click="holdFocus($event.target, editing.redo(), ['[data-edit=map-undo]'])"
        >
            <AppIcon name="redo-2" />
        </button>
        <button
            v-if="track.edit.drawn && !recorded"
            type="button"
            class="square"
            data-edit="map-clear"
            :aria-label="mapAction('clear')"
            :data-caption="t('gpx.edit.clear')"
            :disabled="busy > 0 || !track.pointCount"
            @click="holdFocus($event.target, editing.clearDrawing(), ['[data-edit=map-undo]'])"
        >
            <AppIcon name="eraser" />
        </button>
        <span v-if="group.length" class="map-count">{{ number(group.length + 1) }}</span>
    </div>
    <button v-if="mapOnly" type="button" class="panels-back comes" data-edit="panels" @click="showPanels">
        {{ t('gpx.edit.panels') }}
    </button>
    <div class="tool-edge">
        <div
            class="point-dock comes from-left"
            role="group"
            :inert="!expanded || !!cancelDrag"
            :aria-label="t('gpx.edit.more')"
            data-edit="side"
        >
            <button
                type="button"
                class="square"
                data-edit="search"
                :data-caption="t('gpx.edit.search')"
                :aria-label="t('gpx.edit.search')"
                aria-haspopup="dialog"
                aria-keyshortcuts="Control+K Meta+K"
                @click="show"
            >
                <AppIcon name="tool-search" :size="19" />
            </button>
            <button
                v-for="item in pointTools"
                :key="item.key"
                type="button"
                class="square"
                :class="{ ready: item.key === 'connect' && connection === 'join' }"
                :data-edit="item.key.replace('_', '-')"
                :aria-pressed="item.pressed"
                :data-caption="t(`gpx.edit.${item.key}`)"
                :aria-label="item.key === 'group' ? mapAction(item.key) : t(`gpx.edit.${item.key}`)"
                :disabled="item.disabled"
                @click="press($event, item)"
            >
                <AppIcon :name="item.icon" :size="19" />
            </button>
        </div>
    </div>
    <p role="status" class="sr-only" data-edit="map-announcement">{{ mapOnly || filling || trimmed ? heard : '' }}</p>
    <RouteMenu v-if="tool === 'translate' && !recorded" :editing="editing" :track="track" />
    <AppDialog :open="open" :title="t('gpx.edit.search')" @close="open = false">
        <div class="tool-search">
            <input
                ref="field"
                type="search"
                :value="query"
                @input="query = ($event.target as HTMLInputElement).value"
                :placeholder="t('gpx.edit.search')"
                :aria-label="t('gpx.edit.search')"
                @keydown="searchKey"
            />
            <div class="tool-results">
                <button v-for="c in commands" :key="c.key" type="button" :disabled="c.disabled" @click="choose(c)">
                    <AppIcon :name="c.icon" :size="18" />{{ t(`gpx.edit.${c.key}`) }}
                </button>
            </div>
            <p role="status" class="tool-found" :class="{ 'sr-only': commands.length }">{{ found }}</p>
        </div>
    </AppDialog>
</template>
