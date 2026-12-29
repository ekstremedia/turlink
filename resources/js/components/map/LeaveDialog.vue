<script setup vapor lang="ts">
// "Leave the map?" (`map-leave`, R34): asked before a link that would leave the page while a walk is recorded or paused (the
// brand, Create route, the pages in the menu; the screen's one click handler finds them all, and lets the language links by,
// because the recording goes on in the new language), and before Log out, which ends the walk. Stay closes the question and
// changes nothing, and so do Escape and the close button, and the focus goes back to what asked (`ui.returnTo`); "Leave the map"
// (or "Log out") reports what was asked (`leave`) and the screen follows it. The walk is kept either way, and recovery after a
// reload (R13, R15) stays the safety net.
import { computed, nextTick, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import AppDialog from '../ui/AppDialog.vue';
import type { Leaving, ScreenUi } from './screen';

const props = defineProps<{ ui: ScreenUi }>();
const emit = defineEmits<{ leave: [what: Leaving] }>();
const { t } = useI18n();

const open = computed(() => props.ui.leaving !== null);
/** The question, kept in the dialog until it has faded. */
const { shown: asked } = useLeaving(() => props.ui.leaving, useTemplateRef<HTMLElement>('content'));
const loggingOut = computed(() => asked.value?.kind === 'logout');

/** Stay, Escape and the close button: nothing happens, and the focus goes back to where the question came from. */
function stay() {
    props.ui.leaving = null;
    const back = props.ui.returnTo;
    props.ui.returnTo = null;
    // After the dialog has closed: its own return of the focus goes to an element that was hidden when it opened.
    void nextTick(() => back?.focus());
}

function go() {
    const what = props.ui.leaving;
    props.ui.leaving = null;
    props.ui.returnTo = null;
    if (what) emit('leave', what);
}
</script>

<template>
    <AppDialog :open="open" :title="t('map.leave.title')" @close="stay">
        <div v-if="asked" ref="content" class="map-dialog" data-testid="map-leave">
            <p v-if="loggingOut">{{ t('map.leave.logout_body') }}</p>
            <p v-else>{{ t('map.leave.body') }}</p>
            <button type="button" class="btn primary" data-testid="map-leave-stay" @click="stay">
                {{ t('map.leave.stay') }}
            </button>
            <button v-if="loggingOut" type="button" class="btn" data-testid="map-leave-go" @click="go">
                {{ t('map.leave.logout_go') }}
            </button>
            <button v-else type="button" class="btn" data-testid="map-leave-go" @click="go">
                {{ t('map.leave.go') }}
            </button>
        </div>
    </AppDialog>
</template>
