<script setup lang="ts">
// One action beside the messages opens the draft for this preview. Load the placement tools only on interest.
import { nextTick, ref, shallowRef, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import type { PreviewAnswer } from '../../routes/contract';
import type { Zone } from '../../record/types';
import SaidLine from '../ui/SaidLine.vue';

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
</script>

<template>
    <button
        v-if="viewer"
        ref="reportButton"
        type="button"
        class="route-report"
        data-testid="route-report-open"
        aria-haspopup="dialog"
        @pointerenter="prepareReport"
        @focus="prepareReport"
        @click="report"
    >
        {{ t('routes.community.button') }}
    </button>
    <a
        v-else
        class="route-report"
        :href="path('/logg-inn')"
        data-testid="route-report-signin"
        :aria-label="t('routes.community.button') + ' · ' + t('routes.community.signin')"
    >
        {{ t('routes.community.button') }}
    </a>
    <SaidLine :text="sent && t('routes.community.sent')" role="status" data-testid="route-report-sent" />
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
