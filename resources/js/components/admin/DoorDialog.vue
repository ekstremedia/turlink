<script setup lang="ts">
// Asks who it is over a page of the panel, when the door has closed behind it (`admin-requests.ts`, which then sends the stopped
// request again). The page stays as it was, with all that was typed. `AdminShell.vue` has it on every page.
//
// It brings its own words, which come with the server's answer: few pages are ever open for two hours. The link for a
// forgotten password is on the confirm page alone: its answer is that page, and what was typed here would be lost.
import { router } from '@inertiajs/vue3';
import { nextTick, onBeforeUnmount, provide, ref, shallowRef, useTemplateRef } from 'vue';
import { adminRequest, keepTheDoor, openTheDoor, type Closed } from '../../admin-requests';
import { I18N_KEY, useI18n, withMessages } from '../../i18n';
import { useLeaving } from '../../motion';
import AppDialog from '../ui/AppDialog.vue';
import DoorForm from './DoorForm.vue';

const closed = shallowRef<Closed | null>(null);
const i18n = withMessages(useI18n(), () => closed.value?.messages ?? {});
provide(I18N_KEY, i18n);
const { t, path } = i18n;

/** The number of the question that is out; none is 0. The form is new for each, and gone with the dialog. */
const turn = ref(0);
let turns = 0;
const body = useTemplateRef<HTMLElement>('body');
const { shown } = useLeaving(() => turn.value, body);

/** Two requests that are stopped at once wait for the same answer. */
let asked: { answer: Promise<boolean>; give: (opened: boolean) => void } | null = null;

function ask(by: Closed) {
    if (!asked) {
        let give!: (opened: boolean) => void;
        const answer = new Promise<boolean>((resolve) => (give = resolve));
        asked = { answer, give };
        closed.value = by;
        turn.value = ++turns;
        // The dialog gives its focus to the cross. Here it is the way through that is wanted.
        void nextTick(() =>
            body.value?.querySelector<HTMLElement>('.admin-door-passkey button, [name="password"]')?.focus(),
        );
    }
    return asked.answer;
}

function finish(opened: boolean) {
    turn.value = 0;
    asked?.give(opened);
    asked = null;
}

keepTheDoor(ask);
// A visit that does not say how it is sent again (`behindTheDoor`) is pressed again, over a door that is open.
const unlisten = router.on('httpException', ({ detail: { response } }) => {
    if (response.status !== 423) return;
    void openTheDoor(response.data as unknown as Closed);
    return false;
});
onBeforeUnmount(() => {
    unlisten();
    finish(false);
});

async function send(password: string) {
    const { status, data } = await adminRequest('POST', path('/admin/confirm'), { password });
    if (status === 200) {
        finish(true);
        return null;
    }
    return status === 429 ? 'account.error.throttled' : (data.errors?.password?.[0] ?? 'error.generic');
}
</script>

<template>
    <AppDialog :open="turn > 0" :title="t('admin.confirm.title')" @close="finish(false)">
        <div v-if="shown" :key="shown" ref="body" class="admin-door" data-dialog="door">
            <p class="case-note">{{ t('admin.confirm.expired') }}</p>
            <DoorForm :passkeys="closed?.passkeys ?? false" :send="send" @opened="finish(true)" />
        </div>
    </AppDialog>
</template>
