<script setup vapor lang="ts">
// What is said about the kept copy, under the list of ways to open a trip: what is kept and why (before a trip is
// open), and the one place that says what happened to it: restored, removed, or why it could not be opened or was thrown
// away. The status region is in the page from the start, whether or not there is anything to say, so a screen reader
// reads what is said in it. The problem is an alert, because the visitor asked for the copy and it did not come; it is
// added to the page when there is one, which alerts announce on their own. A `quiet` sentence ("saved") is on the screen
// elsewhere, so here it is only read out and takes no room.
//
// It comes after the rows in the markup, as it does on the screen (`RestoreOffer` is the rows).
import { nextTick, shallowRef, watch } from 'vue';
import type { SavedCopy } from '../gpx/saved';
import { useI18n } from '../i18n';
import SaidLine from './ui/SaidLine.vue';

const props = defineProps<{ keep: SavedCopy; open: boolean }>();

const { t } = useI18n();

const { stored, problem, announcement, said, quiet } = props.keep;

// As in the edit toolbar: a sentence equal to the last must still be read.
const heard = shallowRef(announcement.value);
watch(
    said,
    () => {
        heard.value = '';
        void nextTick(() => void (heard.value = announcement.value));
    },
    { flush: 'sync' },
);
</script>

<template>
    <div class="keep-notes" data-keep="notes">
        <p v-if="stored && !open" class="fine" data-keep="privacy">{{ t('gpx.keep.privacy') }}</p>
        <!-- Only there when there is something to say: an alert is read when it appears, and the viewer's own alert
             stays the only one on a page where nothing went wrong with keeping. -->
        <SaidLine :text="problem" role="alert" class="note error from-below" data-keep="problem" />
        <p
            role="status"
            tabindex="-1"
            class="note"
            :class="{ filled: heard && !quiet, 'sr-only': heard && quiet }"
            data-keep="announcement"
        >
            {{ heard }}
        </p>
    </div>
</template>
