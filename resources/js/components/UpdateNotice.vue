<script setup vapor lang="ts">
// Says that a new version of the tool is ready, and offers to use it now only when that costs the visitor nothing.
//
// The new version is installed in the background and WAITS: the service worker never replaces the files under a page
// that is running (`sw/handlers.ts`), because a trip that is open was made by the code that is loaded, and a new
// version would meet the old one's chunks half way. So the sentence is only information: it will be used the next time the
// tool is opened. The button is there when no trip is open, so that taking the new version in now loses nothing; with a
// trip open there is no button and the sentence is all (the edits a trip has are kept on the device and offered again
// after a reload, but that is the visitor's choice to make by reloading, not ours). If another tab of the tool is open the
// worker cannot take over, and the second sentence says so; if it simply did not answer in time, a
// third says that and to try again.
//
// The region is in the page from the start and only its text appears, so a screen reader announces the news.
import type { Offline } from '../gpx/offline';
import { useI18n } from '../i18n';

defineProps<{ offline: Offline; tripOpen: boolean }>();

const { t } = useI18n();

/**
 * Asks for the new version. `applyUpdate` never rejects; the catch is for a stand-in that does, so a click can
 * never leave an unhandled rejection.
 */
function use(offline: Offline) {
    void offline.applyUpdate().catch(() => {});
}
</script>

<template>
    <div class="update" data-update="area">
        <div role="status" data-update="notice">
            <p v-if="offline.updateReady.value" class="comes from-below">{{ t('gpx.update.ready') }}</p>
            <p v-if="offline.updateReady.value && offline.updateBlocked.value" class="warn comes from-below">
                {{ t('gpx.update.other_tabs') }}
            </p>
            <p v-if="offline.updateReady.value && offline.updateStalled.value" class="warn comes from-below">
                {{ t('gpx.update.no_answer') }}
            </p>
        </div>
        <button
            v-if="offline.updateReady.value && !tripOpen"
            type="button"
            class="btn outline comes from-below"
            data-update="apply"
            @click="use(offline)"
        >
            {{ t('gpx.update.apply') }}
        </button>
    </div>
</template>
