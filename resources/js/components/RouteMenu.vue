<script setup vapor lang="ts">
// The gear and a right-click open the same menu. Changing the route number also changes the highlighted line.
import { computed, nextTick, ref, watch } from 'vue';
import { holdFocus } from '../focus';
import type { Editing } from '../gpx/editing';
import type { Track } from '../gpx/track';
import { useI18n } from '../i18n';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ editing: Editing; track: Track }>();
const { t, number } = useI18n();
const { routePart, routeMenu, routeCopy, busy } = props.editing;
const count = computed(() => props.track.starts.length);
const part = computed(() => routePart.value ?? 0);
const keep = computed(() => !props.track.edit.drawn && count.value === 1);
const copied = ref(false);
watch([routeMenu, routePart], () => {
    copied.value = false;
});

// When there is room, open beside the line so the shape remains visible under the menu.
const position = computed(() => {
    const at = routeMenu.value;
    if (!at) return;
    const above = at.y > window.innerHeight / 2;
    return {
        left: `clamp(8px, ${at.x}px, 100vw - 256px)`,
        top: above ? 'auto' : `max(8px, ${at.y}px)`,
        bottom: above ? `max(8px, ${window.innerHeight - at.y}px)` : 'auto',
    };
});

function close() {
    routeMenu.value = null;
}
/** The arrow at the last route turns itself off, and the other one takes the keyboard. */
function step(event: MouseEvent, by: 1 | -1) {
    routePart.value = part.value + by;
    void holdFocus(event.target, nextTick(), [`[data-edit=route-${by > 0 ? 'previous' : 'next'}]`]);
}
/** The menu closes at once, and the gear it came from is off until the work is done. */
function leave(event: MouseEvent, work: Promise<unknown>) {
    void holdFocus(event.target, work, ['[data-edit=route-menu]', '[data-edit=tool-translate]']);
    close();
}
function copy() {
    props.editing.copyRoute();
    copied.value = true;
}
</script>

<template>
    <AppDialog
        pane
        :open="!!routeMenu"
        :title="t('gpx.edit.route.menu')"
        class="route-options"
        :style="position"
        @close="close"
    >
        <div class="route-actions" data-edit="route-actions">
            <div class="route-heading">
                <strong aria-live="polite" data-edit="route-number">{{
                    count
                        ? t('gpx.edit.route.number', { number: number(part + 1), count: number(count) })
                        : t('gpx.edit.route.menu')
                }}</strong>
                <template v-if="count > 1">
                    <button
                        type="button"
                        data-edit="route-previous"
                        :aria-label="t('gpx.edit.route.previous')"
                        :disabled="part === 0"
                        @click="step($event, -1)"
                    >
                        <AppIcon name="chevron-left" />
                    </button>
                    <button
                        type="button"
                        data-edit="route-next"
                        :aria-label="t('gpx.edit.route.next')"
                        :disabled="part >= count - 1"
                        @click="step($event, 1)"
                    >
                        <AppIcon name="chevron-right" />
                    </button>
                </template>
                <button type="button" :aria-label="t('nav.close')" @click="close">
                    <AppIcon name="x" :size="17" />
                </button>
            </div>
            <button
                v-if="count > 1"
                type="button"
                data-edit="route-all"
                @click="
                    routePart = null;
                    close();
                "
            >
                <AppIcon name="move" :size="17" />{{ t('gpx.edit.route.all') }}
            </button>
            <button type="button" data-edit="route-copy" :disabled="!count || busy > 0" @click="copy">
                <AppIcon :name="copied ? 'check' : 'copy'" :size="17" />{{
                    copied ? t('gpx.edit.route.copied') : t('gpx.edit.route.copy')
                }}
            </button>
            <button
                type="button"
                data-edit="route-paste"
                :disabled="!routeCopy || busy > 0"
                @click="leave($event, editing.pasteRoute())"
            >
                <AppIcon name="paste" :size="17" />{{ t('gpx.edit.route.paste') }}
            </button>
            <button
                type="button"
                data-edit="route-delete"
                class="remove"
                :disabled="!count || keep || busy > 0"
                @click="leave($event, editing.deleteRoute())"
            >
                <AppIcon name="trash-2" :size="17" />{{ t('gpx.edit.route.delete') }}
            </button>
            <p v-if="keep">{{ t('gpx.edit.route.keep') }}</p>
            <p role="status" class="sr-only">{{ copied ? t('gpx.edit.route.copied') : '' }}</p>
        </div>
    </AppDialog>
</template>
