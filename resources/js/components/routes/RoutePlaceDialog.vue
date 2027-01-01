<script setup vapor lang="ts">
// One public place, opened from either its marker or its row. Only the external button shares coordinates.
import { useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { showPosition } from '../../map/directions';
import { useLeaving } from '../../motion';
import PlaceIcon from '../PlaceIcon.vue';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{
    place?: { name: string; kind: string; note: string | null; lang?: string; lat: number; lon: number };
}>();
const emit = defineEmits<{ close: []; zoom: [] }>();
const { t, number } = useI18n();
const { shown } = useLeaving(() => props.place, useTemplateRef<HTMLElement>('body'));
const coordinate = (value: number) => number(value, { minimumFractionDigits: 5, maximumFractionDigits: 5 });
</script>

<template>
    <AppDialog
        class="route-place-dialog"
        data-testid="route-place-dialog"
        :open="!!place"
        :title="shown?.name ?? ''"
        @close="emit('close')"
    >
        <div v-if="shown" ref="body" class="route-place-body">
            <div class="route-place-kind">
                <PlaceIcon :kind="shown.kind" badge />
                <span>
                    <strong v-if="shown.name !== t(`trip.story.${shown.kind}`)">{{
                        t(`trip.story.${shown.kind}`)
                    }}</strong>
                    {{ coordinate(shown.lat) }}° · {{ coordinate(shown.lon) }}°
                </span>
            </div>
            <p v-if="shown.note" :lang="shown.lang">{{ shown.note }}</p>
            <slot />
            <div class="route-place-actions">
                <button type="button" class="btn primary" data-testid="route-place-zoom" @click="emit('zoom')">
                    <AppIcon name="locate" :size="18" />{{ t('map.tools.zoom_in') }}
                </button>
                <button
                    type="button"
                    class="btn outline"
                    data-testid="route-place-google"
                    :aria-label="t('routes.preview.google_tab')"
                    :title="t('routes.preview.google_tab')"
                    @click="showPosition(shown)"
                >
                    {{ t('routes.preview.google') }} <span aria-hidden="true">↗</span>
                </button>
            </div>
        </div>
    </AppDialog>
</template>
