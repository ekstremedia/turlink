<script setup vapor lang="ts">
// What full screen leaves of the walk (R38): a circle at the top left as a reminder that it goes on (`map-fullscreen-dot`: red
// while recording, the accent colour while paused, an empty ring while waiting for GPS), and beside it a people icon while the
// walk is shared live (`map-fullscreen-live`), because the bar and the sharing controls are out with the rest. They are signs and
// not buttons: a press on them is a press on the map. The region is always in the document and starts empty, so that a screen
// reader hears the walk's state when the bar's own live region has gone, and hears it change.
import { useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import AppIcon from '../ui/AppIcon.vue';
import type { ScreenUi } from './screen';

/** `live` is what the sharing says of itself ("Sharing the trip"), or null while the walk is not shared. */
const props = defineProps<{ ctl: Controller; ui: ScreenUi; live: string | null }>();
const { t } = useI18n();

const signs = useTemplateRef<HTMLElement>('signs');
const { shown, leaving } = useLeaving(() => {
    void props.ctl.state.recorder;
    const walk = props.ui.fullscreen ? props.ctl.numbers() : null;
    return walk && { status: walk.status, live: props.live };
}, signs);
</script>

<template>
    <div class="map-reminder" role="status">
        <div v-if="shown" ref="signs" class="map-reminder-signs comes" :inert="leaving">
            <span class="map-reminder-dot" data-testid="map-fullscreen-dot" :data-state="shown.status"
                ><span class="sr-only">{{ t(`map.status.${shown.status}`) }}</span></span
            >
            <span v-if="shown.live" class="map-reminder-live" data-testid="map-fullscreen-live"
                ><AppIcon name="users" :size="16" /><span class="sr-only">{{ shown.live }}</span></span
            >
        </div>
    </div>
</template>
