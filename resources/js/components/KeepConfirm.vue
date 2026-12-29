<script setup vapor lang="ts">
// The question asked before the kept copy of a trip is removed: a dialog that names the file, says that the copy and the
// kept map tiles go and that it cannot be undone, with "Cancel" and a destructive "Remove". It is the one question for
// both places that offer the removal: the welcome panel's "Continue editing" row (`RestoreOffer`) and the export
// dialog's button (`TripExport`). The parent owns `open` and does the removing when `confirm` comes.
import { useI18n } from '../i18n';
import AppDialog from './ui/AppDialog.vue';

defineProps<{ open: boolean; name: string }>();
const emit = defineEmits<{ close: []; confirm: [] }>();

const { t } = useI18n();
</script>

<template>
    <AppDialog :open="open" :title="t('gpx.keep.confirm.title')" @close="emit('close')">
        <p class="case-note" data-keep="confirm-text">{{ t('gpx.keep.confirm.text', { name }) }}</p>
        <div class="row confirm">
            <button type="button" class="btn outline" data-keep="confirm-cancel" @click="emit('close')">
                {{ t('gpx.keep.confirm.cancel') }}
            </button>
            <button type="button" class="btn danger" data-keep="confirm-remove" @click="emit('confirm')">
                {{ t('gpx.keep.confirm.remove') }}
            </button>
        </div>
    </AppDialog>
</template>
