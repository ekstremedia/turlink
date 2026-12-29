<script setup vapor lang="ts">
// The questions the map asks, one at a time (`controller.state.dialog`), each a modal `<dialog>` with the contract's ids:
// the guest's fourth trip (R9a), the first recording's hidden-zone offer (R20), moving the guest's trips into the account
// (R10a), a forgotten recording (R14), the one reminder after 30 minutes of pause (R13), a recording found after a long gap (R15)
// and "Remove everything from this device" (R23). The finish dialog is `FinishDialog.vue`, the leave question `LeaveDialog.vue`.
// Closing a question with Escape or the close button is always its harmless answer: nothing started, nothing deleted, the walk
// goes on (a paused walk stays paused).
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import { offersUpload } from '../../record/account';
import type { Controller } from '../../record/controller';
import type { UploadMode } from '../../record/types';
import AppDialog from '../ui/AppDialog.vue';

const props = defineProps<{ ctl: Controller }>();
const { t, number } = useI18n();

/** The question that is asked now. The finish dialog is the other component's. */
const asked = computed(() => (props.ctl.state.dialog?.kind === 'finish' ? null : props.ctl.state.dialog));
const account = computed(() => offersUpload(props.ctl.state.account));
const upload = ref<UploadMode>();
// Dismissal or a restriction from another tab must not silently apply a pending selection.
watch([asked, () => props.ctl.state.settings.upload], () => void (upload.value = undefined));

function startRecording(answer: 'add' | 'skip') {
    if (asked.value?.kind !== 'zone-offer') return;
    if (account.value && upload.value) props.ctl.setSetting('upload', upload.value);
    void props.ctl.answerZoneOffer(answer);
}
/** What is drawn: the same, and the last one until the dialog has faded. */
const { shown: dialog } = useLeaving(() => asked.value, useTemplateRef<HTMLElement>('content'));
const title = computed(() => {
    switch (dialog.value?.kind) {
        case 'guest-limit':
            return t('map.guest.limit_title');
        case 'zone-offer':
            return t('map.zone.offer_title');
        case 'adopt':
            if (!dialog.value.favourites) return t('map.adopt.title');
            return dialog.value.count ? t('map.adopt.title_both') : t('map.adopt.title_favourites');
        case 'still':
            return t('map.still.title');
        case 'resume':
            return t('map.resume.title');
        case 'paused-reminder':
            return t('map.paused.title');
        case 'remove-all':
            return t('map.settings.remove_all');
        default:
            return '';
    }
});

/** How many of the guest's favourites the sign-in question is about. */
const kept = computed(() => (dialog.value?.kind === 'adopt' ? (dialog.value.favourites?.ids.length ?? 0) : 0));

/** Escape, the close button and a click outside: the answer that changes least. */
function dismiss() {
    switch (asked.value?.kind) {
        case 'still':
            return void props.ctl.answerStill('continue');
        case 'resume':
            return void props.ctl.answerResume('continue');
        case 'adopt':
            return void props.ctl.answerAdopt(false);
        default:
            return props.ctl.closeDialog();
    }
}
</script>

<template>
    <AppDialog :open="asked !== null" :title="title" @close="dismiss">
        <div ref="content">
            <div v-if="dialog?.kind === 'guest-limit'" class="map-dialog" data-testid="map-guest-limit">
                <p>{{ t('map.guest.limit_body', { name: dialog.name }) }}</p>
                <button
                    type="button"
                    class="btn"
                    data-testid="map-guest-limit-export"
                    @click="props.ctl.answerGuestLimit('export')"
                >
                    {{ t('map.guest.export') }}
                </button>
                <button
                    type="button"
                    class="btn"
                    data-testid="map-guest-limit-signin"
                    @click="props.ctl.answerGuestLimit('signin')"
                >
                    {{ t('map.guest.signin') }}
                </button>
                <button
                    type="button"
                    class="btn primary"
                    data-testid="map-guest-limit-continue"
                    @click="props.ctl.answerGuestLimit('continue')"
                >
                    {{ t('map.guest.continue') }}
                </button>
            </div>

            <div v-else-if="dialog?.kind === 'zone-offer'" class="map-dialog" data-testid="map-zone-offer">
                <template v-if="account">
                    <p>{{ t('map.zone.upload_account') }}</p>
                    <label class="map-field">
                        <span>{{ t('map.settings.upload') }}</span>
                        <select
                            data-testid="map-offer-upload"
                            :value="upload ?? ctl.state.settings.upload"
                            @change="upload = ($event.target as HTMLSelectElement).value as UploadMode"
                        >
                            <option value="live">{{ t('map.settings.upload_live') }}</option>
                            <option value="after">{{ t('map.settings.upload_after') }}</option>
                            <option value="never">{{ t('map.settings.upload_never') }}</option>
                        </select>
                    </label>
                </template>
                <p v-else>{{ t('map.zone.upload_guest') }}</p>
                <p>{{ t('map.zone.offer_body') }}</p>
                <button
                    type="button"
                    class="btn primary"
                    data-testid="map-zone-offer-add"
                    @click="startRecording('add')"
                >
                    {{ t('map.zone.offer_add') }}
                </button>
                <button type="button" class="btn" data-testid="map-zone-offer-skip" @click="startRecording('skip')">
                    {{ t('map.zone.offer_skip') }}
                </button>
            </div>

            <div v-else-if="dialog?.kind === 'adopt'" class="map-dialog" data-testid="map-adopt">
                <p v-if="dialog.count === 1">{{ t('map.adopt.body_one', { count: number(1) }) }}</p>
                <p v-else-if="dialog.count">{{ t('map.adopt.body', { count: number(dialog.count) }) }}</p>
                <!-- The favourites go with the trips in a line of their own, or are the whole question. -->
                <p v-if="kept && dialog.count">{{ t('map.adopt.also', { count: number(kept) }) }}</p>
                <p v-else-if="kept === 1">{{ t('map.adopt.favourites_one', { count: number(1) }) }}</p>
                <p v-else-if="kept">{{ t('map.adopt.favourites', { count: number(kept) }) }}</p>
                <button
                    type="button"
                    class="btn primary"
                    data-testid="map-adopt-yes"
                    @click="props.ctl.answerAdopt(true)"
                >
                    {{ t('map.adopt.yes') }}
                </button>
                <button type="button" class="btn" data-testid="map-adopt-no" @click="props.ctl.answerAdopt(false)">
                    {{ t('map.adopt.no') }}
                </button>
            </div>

            <div v-else-if="dialog?.kind === 'still'" class="map-dialog" data-testid="map-still">
                <p>{{ t('map.still.body') }}</p>
                <button
                    type="button"
                    class="btn primary"
                    data-testid="map-still-continue"
                    @click="props.ctl.answerStill('continue')"
                >
                    {{ t('map.still.continue') }}
                </button>
                <button type="button" class="btn" data-testid="map-still-stop" @click="props.ctl.answerStill('stop')">
                    {{ t('map.still.stop') }}
                </button>
            </div>

            <div v-else-if="dialog?.kind === 'resume'" class="map-dialog" data-testid="map-resume">
                <p>{{ t('map.resume.body', { minutes: number(dialog.minutes) }) }}</p>
                <button
                    type="button"
                    class="btn primary"
                    data-testid="map-resume-continue"
                    @click="props.ctl.answerResume('continue')"
                >
                    {{ t('map.resume.continue') }}
                </button>
                <button type="button" class="btn" data-testid="map-resume-stop" @click="props.ctl.answerResume('stop')">
                    {{ t('map.resume.stop') }}
                </button>
            </div>

            <div v-else-if="dialog?.kind === 'paused-reminder'" class="map-dialog" data-testid="map-paused-reminder">
                <p>{{ t('map.paused.body') }}</p>
                <button
                    type="button"
                    class="btn primary"
                    data-testid="map-paused-continue"
                    @click="props.ctl.answerPausedReminder('continue')"
                >
                    {{ t('map.paused.continue') }}
                </button>
                <button
                    type="button"
                    class="btn"
                    data-testid="map-paused-finish"
                    @click="props.ctl.answerPausedReminder('finish')"
                >
                    {{ t('map.paused.finish') }}
                </button>
            </div>

            <div v-else-if="dialog?.kind === 'remove-all'" class="map-dialog">
                <p>{{ t('map.settings.remove_all_confirm') }}</p>
                <!-- The second sentence, as in the app (R23). -->
                <p>{{ t('map.settings.remove_all_favourites') }}</p>
                <button
                    type="button"
                    class="btn danger"
                    data-testid="map-remove-all-confirm"
                    @click="props.ctl.confirmRemoveAll()"
                >
                    {{ t('map.settings.remove_all') }}
                </button>
            </div>
        </div>
    </AppDialog>
</template>
