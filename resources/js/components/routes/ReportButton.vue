<script setup lang="ts">
// Both entry points open this preview's draft. Load the placement tools only on interest.
import { nextTick, ref, shallowRef, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import type { PreviewAnswer } from '../../routes/contract';
import type { Zone } from '../../record/types';
import AppIcon from '../ui/AppIcon.vue';

defineProps<{
    preview: PreviewAnswer;
    viewer?: number;
    may: () => Promise<boolean>;
    zonesNow?: () => Promise<readonly Zone[] | null>;
}>();
const { t, path } = useI18n();
const ReportDialog = shallowRef<typeof import('../../route-photos/RoutePhotos.vue').ReportDialog>();
const writing = ref(false);
const sent = ref(false);
const unavailable = ref(false);
const opener = useTemplateRef<HTMLButtonElement>('reportButton');
async function prepareReport() {
    try {
        ReportDialog.value = (await import('../../route-photos/RoutePhotos.vue')).ReportDialog;
        unavailable.value = false;
    } catch {
        unavailable.value = true;
    }
}
/** Both the panel button and the menu open the same in-memory draft. */
async function report() {
    sent.value = false;
    writing.value = true;
    if (!ReportDialog.value) await prepareReport();
}
async function closeReport(submitted: boolean) {
    sent.value = submitted;
    writing.value = false;
    await nextTick();
    opener.value?.focus();
}
defineExpose({ report });
</script>

<template>
    <button
        v-if="viewer"
        ref="reportButton"
        type="button"
        class="btn outline full route-report"
        data-testid="route-report-open"
        aria-haspopup="dialog"
        @pointerenter="prepareReport"
        @focus="prepareReport"
        @click="report"
    >
        <AppIcon name="message-square" :size="19" />{{ t('routes.community.button') }}
    </button>
    <a v-else class="btn outline full route-report" :href="path('/logg-inn')" data-testid="route-report-signin">
        <AppIcon name="message-square" :size="19" />{{ t('routes.community.signin') }}
    </a>
    <p v-if="sent" role="status" data-testid="route-report-sent">{{ t('routes.community.sent') }}</p>
    <p v-if="unavailable && writing" role="alert">{{ t('routes.community.failed') }}</p>
    <component
        v-if="ReportDialog && viewer"
        :is="ReportDialog"
        :open="writing"
        :preview="preview"
        :viewer="viewer"
        :zones-now="zonesNow"
        :may="may"
        @close="closeReport"
    />
</template>
