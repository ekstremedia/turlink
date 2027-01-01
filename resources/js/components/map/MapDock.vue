<script setup vapor lang="ts">
// The three actions (`map-dock`): Find routes (always opens the list, a double press being one, is tinted while it
// is open, and carries the number of trips friends have shared, R7), Record trip (the main button: amber, a record mark, the same
// in both themes) and Create route, which on the web opens the `/rediger-kart` tool with a new route to draw (`#draw`, in the page's
// language: a link, so it asks first while a walk is kept, R34). It is one half of the bar; the walk (`MapController.vue`) is the
// other, in the same place, and the two trade places (R43). `on` is whether it is the actions' turn: not while a walk is recorded
// or paused, in the review, or while a zone is being placed.
import { routeSelection } from '../../routes/selection';
import { computed, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { badgeText } from '../../record/format';
import AppIcon from '../ui/AppIcon.vue';
import { secondPress } from './double-press';
import { fetchRouteFinderAhead } from './route-finder-source';
import { waitingText } from './screen';

const props = defineProps<{ ctl: Controller; on: boolean }>();
const i18n = useI18n();
const { t, path } = i18n;

const root = useTemplateRef<HTMLElement>('root');
const { shown, leaving } = useLeaving(() => props.on, root);
/** The finder is open: the button is tinted, and always leads to the list. */
const finding = computed(() => props.ctl.state.panel === 'finder');
const shared = computed(() => {
    const account = props.ctl.state.account;
    return account.kind === 'account' ? account.me.badges.shared_trips : 0;
});
/** The last press on Find routes that acted: when, and whether it opened the finder. */
let acted = { at: -Infinity, opened: false };
/** The second press of a double one. Not once something else has closed or opened the finder since. */
const repeated = (event: MouseEvent) => finding.value === acted.opened && secondPress(event, acted.at);
/** Nor does it take the focus from where the first one left it. */
function second(event: MouseEvent) {
    if (repeated(event)) event.preventDefault();
}
function find(event: MouseEvent) {
    if (repeated(event)) return;
    acted = { at: event.timeStamp, opened: true };
    routeSelection(props.ctl).find();
    props.ctl.openPanel('finder');
}
</script>

<template>
    <nav
        v-if="shown"
        ref="root"
        class="map-dock comes from-below"
        :inert="leaving"
        data-testid="map-dock"
        :aria-label="t('map.dock.label')"
    >
        <button
            type="button"
            class="map-act"
            data-testid="map-find"
            :aria-expanded="finding"
            @pointerover="fetchRouteFinderAhead(path)"
            @focusin="fetchRouteFinderAhead(path)"
            @mousedown="second"
            @click="find"
        >
            <AppIcon name="search" :size="21" /><span>{{ t('nav.find') }}</span>
            <span v-if="shared" class="map-badge" data-testid="map-find-badge" aria-hidden="true">{{
                badgeText(shared)
            }}</span>
            <span v-if="shared" class="sr-only">, {{ waitingText(i18n, shared) }}</span>
        </button>
        <button
            type="button"
            class="map-record"
            :data-testid="leaving ? undefined : 'map-record'"
            @click="props.ctl.pressRecord()"
        >
            <i class="map-record-mark" aria-hidden="true"></i><span>{{ t('map.record.start') }}</span>
        </button>
        <a class="map-act" data-testid="map-draw" :href="`${path('/rediger-kart')}#draw`">
            <AppIcon name="pencil" :size="21" /><span>{{ t('map.dock.draw') }}</span>
        </a>
    </nav>
</template>
