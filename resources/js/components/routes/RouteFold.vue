<script setup vapor lang="ts">
// One row of the trip panel that opens in place: a sign, what it holds, a quiet line under it and a chevron, at least 56 px. What
// it holds eases in under it and the rows after it glide to make room (`motion-places.ts`), so it has to stand among them, as
// their sibling. As a `strip` it is the warning over "Follow": tinted, with an edge in front. A `plain` one has no more to say
// and is no button. Its title is a heading of the panel. `{testid}` is the row and `{testid}-toggle` its button.
import { nextTick, ref, useId, useTemplateRef } from 'vue';
import type { IconName } from '../../icons';
import { reducedMotion } from '../../motion';
import { foldSection } from '../../motion-places';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{
    icon: IconName;
    title: string;
    line?: string;
    testid: string;
    strip?: boolean;
    plain?: boolean;
}>();
const section = useTemplateRef<HTMLElement>('section');
const body = useId();
const open = ref(false);
/** What opened may stand under the panel's edge, on a phone most often: it is brought into sight, the row's own words with it. */
async function turn(to: boolean) {
    if (to === open.value) return;
    void foldSection(section.value, () => (open.value = to));
    emit('turned', to);
    if (!to) return;
    await nextTick();
    section.value?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}
/** It tells who holds something open on the map that it has closed. */
const emit = defineEmits<{ turned: [open: boolean] }>();
defineExpose({ show: () => turn(true) });
</script>

<template>
    <section ref="section" class="route-fold" :class="{ 'is-strip': props.strip }" :data-testid="props.testid">
        <h3 v-if="!props.plain">
            <button
                type="button"
                class="route-fold-row"
                :aria-expanded="open"
                :aria-controls="body"
                :data-testid="`${props.testid}-toggle`"
                @click="turn(!open)"
            >
                <AppIcon :name="props.icon" />
                <span class="route-fold-words">
                    <span>{{ props.title }}</span>
                    <small v-if="props.line">{{ props.line }}</small>
                </span>
                <AppIcon class="route-fold-turn" name="chevron-down" :size="18" />
            </button>
        </h3>
        <div v-else class="route-fold-row">
            <AppIcon :name="props.icon" />
            <div class="route-fold-words">
                <h3>{{ props.title }}</h3>
                <small v-if="props.line">{{ props.line }}</small>
            </div>
        </div>
        <slot name="action" />
        <div v-if="!props.plain" :id="body" class="route-fold-body comes from-above" :inert="!open"><slot /></div>
    </section>
</template>
