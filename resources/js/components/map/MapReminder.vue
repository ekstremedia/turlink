<script setup vapor lang="ts">
// What full screen leaves of the walk (R38): a circle at the top left as a reminder that it goes on (`map-fullscreen-dot`: red
// while recording, the accent colour while paused, an empty ring while waiting for GPS), and beside it a people icon while the
// walk is shared live (`map-fullscreen-live`), because the bar and the sharing controls are out with the rest. They are signs and
// not buttons: a press on them is a press on the map.
//
// The two sentences before them are the walk's voice, in full screen and out of it: what it does (waiting for GPS, recording,
// paused) and what the sharing says. They are always in the document and start empty, because a screen reader passes over a
// region that is born with its words, and the bar, the walk's sheet and the sharing's own line come and go. So those have no
// live region of their own, and each change is heard once. Numbers never stand here: they tick.
import { computed, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import AppIcon from '../ui/AppIcon.vue';
import type { ScreenUi } from './screen';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    /** What the sharing says of itself ("Sharing the trip"), or null while the walk is not shared. */
    live: string | null;
    /** What is heard of the sharing: the same, or that it could not be reached or is about to stop. */
    said: string | null;
}>();
const { t } = useI18n();

const status = computed(() => {
    void props.ctl.state.recorder;
    return props.ctl.numbers()?.status;
});

const signs = useTemplateRef<HTMLElement>('signs');
const { shown, leaving } = useLeaving(
    () => props.ui.fullscreen && status.value && { status: status.value, live: props.live },
    signs,
);
</script>

<template>
    <div class="map-reminder">
        <p class="sr-only" role="status" data-testid="map-said">{{ status && t(`map.status.${status}`) }}</p>
        <p class="sr-only" role="status" data-testid="map-live-said">{{ said }}</p>
        <div v-if="shown" ref="signs" class="map-reminder-signs comes" :inert="leaving" aria-hidden="true">
            <span class="map-reminder-dot" data-testid="map-fullscreen-dot" :data-state="shown.status"></span>
            <span v-if="shown.live" class="map-reminder-live" data-testid="map-fullscreen-live"
                ><AppIcon name="users" :size="16"
            /></span>
        </div>
    </div>
</template>
