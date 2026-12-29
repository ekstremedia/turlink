<script setup lang="ts">
// The place on the map screen where the share sheet is made, once someone asks for it (the review's menu, "Share"). The sheet is
// a piece of its own (`ShareSheet.vue`) and so are its texts (`/map/share-texts`): the map page is the same document for everyone
// and most visitors, guests among them, never share, so neither is in the page's first load nor in its document. Both are fetched
// here, at the moment of the question, and the sheet is drawn once both are in. Until then nothing is drawn, and the press has
// already closed the menu; a fetch that fails (offline) is said once, to the screen, which says it in the toast.
//
// It is a virtual-DOM component on purpose: a Vapor `<component :is>` for a piece that loads later costs every page's first file
// 2.4 KB (`tests/bundle/gpx.test.mjs`), and this one is a handful of lines. The sheet's texts are laid over the page's for what
// it renders (`withMessages`): the page's own (`nav.close` of the dialog) stay.
import { onBeforeUnmount, onMounted, shallowRef, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { ShareApi } from '../../trips/shares';
import { shareSheetSource, textsOnce, twice } from './share-sheet-source';

/** `open` is false while the sheet eases out: whoever draws this keeps it until another trip is asked for. */
const props = withDefaults(defineProps<{ uuid: string; api: ShareApi; open?: boolean }>(), { open: true });
const emit = defineEmits<{ close: []; failed: [] }>();

const page = useI18n();
const { source } = usePanelTexts(page);
const loadTexts = source(() => twice(() => textsOnce(page.path('/map/share-texts'))));
const Sheet = shallowRef<Component | null>(null);
let gone = false;

onMounted(async () => {
    try {
        const [module] = await Promise.all([twice(() => shareSheetSource.component()), loadTexts()]);
        // The question was withdrawn (the review moved on, the page was left) while it was on its way.
        if (gone) return;
        Sheet.value = module.default;
    } catch {
        if (!gone) emit('failed');
    }
});
onBeforeUnmount(() => (gone = true));
</script>

<template>
    <component :is="Sheet" v-if="Sheet" :uuid="props.uuid" :api="props.api" :open="props.open" @close="emit('close')" />
</template>
