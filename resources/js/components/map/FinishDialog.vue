<script setup vapor lang="ts">
// The finish dialog (R37), opened by Finish and closed by Back, its close button and Escape: its title, the height
// profile of the walk so far (not drawn before two fixes have a height: many devices give none), the four numbers two
// by two (live: the walk goes on recording behind it; not announced), a name field (empty to begin with, up to 120
// characters, its placeholder the name the trip gets otherwise: the day's name as the device makes it, and a line under
// it says an empty field gets the place and the date), Save trip (ends the walk, R13), Download GPX (the device's
// original, hidden fixes included) and a row with Discard (the danger colour) and Back. Discard asks once, as a second
// step of the same dialog (`map-discard-dialog`: what goes and from where, Discard, Back). With fewer than two fixes
// only the note, Discard and Back. A Save that cannot be written stays here with `map-finish-error`, and Download still
// works. A typed name is the person's: the server never replaces it (R16).
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { useDialogDraft } from '../../dialog-draft';
import { focusFirst } from '../../focus';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { TRIP_NAME_MAX, numbersText } from '../../record/format';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import HeightProfile from './HeightProfile.vue';

const props = defineProps<{ ctl: Controller; now: number }>();
const { t, number } = useI18n();

const state = props.ctl.state;
const asked = computed(() => (state.dialog?.kind === 'finish' ? state.dialog : null));
const numbers = computed(() => {
    void state.recorder;
    return props.ctl.numbers(props.now);
});
const text = computed(() => (numbers.value ? numbersText(numbers.value, number) : null));
const root = useTemplateRef<HTMLElement>('root');
/**
 * What is drawn: the dialog with the walk's numbers, and the last of both until it has faded (a saved walk has no numbers left).
 */
const { shown: dialog } = useLeaving(
    () =>
        asked.value && {
            ...asked.value,
            text: text.value,
            profile: numbers.value?.profile.state === 'drawn' ? numbers.value.profile : null,
            tooShort: (numbers.value?.fixes ?? 0) < 2,
        },
    root,
);
const confirming = computed(() => dialog.value?.step === 'discard');
const title = computed(() => (confirming.value ? t('map.finish.discard_title') : t('map.finish.title')));

// Keep the current recording's name through Back, Escape and the discard question.
const typed = ref('');
const names = useDialogDraft<string>(() => (typed.value = ''));
const recording = computed(() => state.recorder.trip?.uuid);
watch(asked, (open, was) => {
    const uuid = recording.value;
    if (open && !was) typed.value = (uuid && names.get(uuid)) ?? '';
    if (!open && was && uuid) names.keep(uuid, typed.value);
});
watch(recording, () => names.reset());
watch(dialog, (open) => {
    if (!open) typed.value = '';
});
// The question and the form replace one another under the focus: in the question it is on the safe answer, and back in the form
// on the button that asked. Not when both go with the dialog, which gives the focus back itself.
watch(confirming, (now) => {
    if (!asked.value) return;
    const next = now ? 'map-discard-back' : 'map-finish-discard';
    void nextTick(() => focusFirst([() => root.value?.querySelector<HTMLElement>(`[data-testid="${next}"]`)]));
});

async function save() {
    await props.ctl.saveFinish(typed.value);
}
</script>

<template>
    <AppDialog :open="asked !== null" :title="title" @close="props.ctl.closeDialog()">
        <div ref="root">
            <SaidLine
                :text="state.notes.finishFailed && t('map.error.storage')"
                class="map-error"
                role="alert"
                data-testid="map-finish-error"
            />
            <div v-if="dialog?.text && !confirming" class="map-dialog comes" data-testid="map-finish-dialog">
                <HeightProfile v-if="dialog.profile" :profile="dialog.profile" />
                <dl class="map-stats map-stats-dialog">
                    <div>
                        <dt>{{ t('map.numbers.time') }}</dt>
                        <dd data-testid="map-finish-time">{{ dialog.text.time }}</dd>
                    </div>
                    <div>
                        <dt>{{ t('map.numbers.distance') }}</dt>
                        <dd data-testid="map-finish-distance">{{ dialog.text.distance }}</dd>
                    </div>
                    <div>
                        <dt>{{ t('map.numbers.ascent') }}</dt>
                        <dd data-testid="map-finish-ascent">{{ dialog.text.ascent }}</dd>
                    </div>
                    <div>
                        <dt>{{ t('map.numbers.height') }}</dt>
                        <dd data-testid="map-finish-height">{{ dialog.text.height }}</dd>
                    </div>
                </dl>

                <p v-if="dialog.tooShort" class="map-small" data-testid="map-finish-note">
                    {{ t('map.finish.too_short') }}
                </p>
                <form v-else class="map-dialog map-finish-form" @submit.prevent="save">
                    <label class="field map-name">
                        <span>{{ t('map.finish.name') }}</span>
                        <span class="control">
                            <input
                                v-model="typed"
                                type="text"
                                data-testid="map-finish-name"
                                :maxlength="TRIP_NAME_MAX"
                                :placeholder="props.ctl.walkName()"
                                autocomplete="off"
                                class="keeper-ignore"
                                data-1p-ignore="true"
                                data-bwignore="true"
                                data-lpignore="true"
                                aria-describedby="map-finish-name-hint"
                            />
                        </span>
                    </label>
                    <p id="map-finish-name-hint" class="map-small">{{ t('map.finish.name_hint') }}</p>
                    <button type="submit" class="btn primary full" data-testid="map-finish-save">
                        <AppIcon name="save" />{{ t('map.finish.save') }}
                    </button>
                    <button
                        type="button"
                        class="btn outline full"
                        data-testid="map-finish-gpx"
                        @click="props.ctl.downloadWalk(typed)"
                    >
                        <AppIcon name="download" />{{ t('map.finish.gpx') }}
                    </button>
                </form>

                <div class="map-finish-row">
                    <button
                        type="button"
                        class="map-quiet map-discard"
                        data-testid="map-finish-discard"
                        @click="props.ctl.requestDiscard()"
                    >
                        {{ t('map.finish.discard') }}
                    </button>
                    <button
                        type="button"
                        class="map-quiet"
                        data-testid="map-finish-back"
                        @click="props.ctl.closeFinish()"
                    >
                        {{ t('map.finish.back') }}
                    </button>
                </div>
            </div>

            <div
                v-else-if="dialog && dialog.step === 'discard'"
                class="map-dialog comes from-right"
                data-testid="map-discard-dialog"
            >
                <p>
                    {{
                        dialog.where === 'account'
                            ? t('map.finish.discard_body_account')
                            : t('map.finish.discard_body_device')
                    }}
                </p>
                <button
                    type="button"
                    class="btn danger full"
                    data-testid="map-discard-confirm"
                    @click="props.ctl.confirmDiscard()"
                >
                    {{ t('map.finish.discard') }}
                </button>
                <button
                    type="button"
                    class="btn outline full"
                    data-testid="map-discard-back"
                    @click="props.ctl.closeFinish()"
                >
                    {{ t('map.finish.back') }}
                </button>
            </div>
        </div>
    </AppDialog>
</template>
