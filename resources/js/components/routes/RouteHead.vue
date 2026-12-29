<script setup vapor lang="ts">
// The head of what stands in the list's place (a preview, the chooser) is the panel's own (`map/panel-head.ts`): Back goes one
// step towards the list, the chooser's title stands in it, and a preview has the word of its Back there, with its star and "More"
// beside ✕. This says so while it stands, and draws nothing.
import { inject, onBeforeUnmount, watchEffect } from 'vue';
import { useI18n } from '../../i18n';
import { PANEL_HEAD, type PanelHead, type PanelMore, type PanelStar } from '../map/panel-head';

const props = defineProps<{
    title: string;
    testid: string;
    back: string;
    label?: string;
    word?: string;
    clear?: string;
    star?: PanelStar;
    more?: PanelMore;
}>();
const emit = defineEmits<{ back: [] }>();
const { t } = useI18n();

const head = inject(PANEL_HEAD)!;
let own: PanelHead | null = null;
watchEffect(() => {
    const { title, testid, back, word, star, more, clear } = props;
    head.value = own = {
        title,
        testid,
        back,
        word,
        star,
        more,
        clear,
        label: props.label ?? t('routes.back'),
        go: () => emit('back'),
    };
});
// The next one may stand already, as when the chooser gives way to a preview: only what is ours is taken down.
onBeforeUnmount(() => head.value === own && (head.value = null));
</script>

<template>
    <slot />
</template>
