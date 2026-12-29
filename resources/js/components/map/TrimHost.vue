<script setup lang="ts">
// Where the trimmer stands in the review's controller, once "Trim turen" is pressed. It and its texts are fetched then, not
// before (`trim-source.ts`), and a fetch that fails is said once, in the toast. A virtual-DOM component for the same reason as
// `ShareHost.vue`: a Vapor `<component :is>` costs every page's first file.
import { onBeforeUnmount, onMounted, shallowRef, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { MapView } from '../../map/view';
import type { Controller } from '../../record/controller';
import type { ScreenUi } from './screen';
import { trimSource } from './trim-source';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; uuid: string }>();

const page = useI18n();
const { source } = usePanelTexts(page);
const loadTexts = source(() => trimSource.texts(page.path('/map/trim-texts')));
const Panel = shallowRef<Component | null>(null);
let gone = false;

onMounted(async () => {
    try {
        const [module] = await Promise.all([trimSource.component(), loadTexts()]);
        if (gone) return;
        Panel.value = module.default;
    } catch {
        if (gone) return;
        props.ui.say(page.t('map.trips.trim_failed'));
        props.ctl.trips.setTrimming();
    }
});
onBeforeUnmount(() => (gone = true));
</script>

<template>
    <component :is="Panel" v-if="Panel" :ctl="props.ctl" :ui="props.ui" :view="props.view" :uuid="props.uuid" />
</template>
