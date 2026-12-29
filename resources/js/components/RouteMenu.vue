<script setup vapor lang="ts">
// The gear and a right-click open the same menu. Changing the route number also changes the highlighted line.
import { computed, ref, watch } from 'vue';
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
                        @click="routePart = part - 1"
                    >
                        <AppIcon name="chevron-left" />
                    </button>
                    <button
                        type="button"
                        data-edit="route-next"
                        :aria-label="t('gpx.edit.route.next')"
                        :disabled="part >= count - 1"
                        @click="routePart = part + 1"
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
                @click="
                    editing.pasteRoute();
                    close();
                "
            >
                <AppIcon name="paste" :size="17" />{{ t('gpx.edit.route.paste') }}
            </button>
            <button
                type="button"
                data-edit="route-delete"
                class="remove"
                :disabled="!count || keep || busy > 0"
                @click="
                    editing.deleteRoute();
                    close();
                "
            >
                <AppIcon name="trash-2" :size="17" />{{ t('gpx.edit.route.delete') }}
            </button>
            <p v-if="keep">{{ t('gpx.edit.route.keep') }}</p>
        </div>
    </AppDialog>
</template>
