<script setup lang="ts">
// "Forgot your password?" under a field that asks a signed-in person for it (`password_links::store`). The link goes to
// the account's own address, and the line under the button says which one. The page stays as it is, what was typed
// included, and a press that fails says so in the same place.
import { router, usePage } from '@inertiajs/vue3';
import { ref } from 'vue';
import { heldVisit } from '../account';
import { useI18n } from '../i18n';

const { t, path } = useI18n();
const page = usePage();
const sending = ref(false);
/** The address the server says it sent to, once it has answered. */
const sentTo = ref<string | null>(null);
const failed = ref<'account.error.throttled' | 'error.generic' | null>(null);

/** Both failures are kept from Inertia, which would put its error page where the person was typing. */
function fail(key: NonNullable<typeof failed.value>) {
    failed.value = key;
    return false;
}

function send() {
    const held = heldVisit();
    sending.value = true;
    // The last words go before the new try: a live region reads a change, not a text that was already there.
    sentTo.value = null;
    failed.value = null;
    router.post(
        path('/profile/password-link'),
        {},
        {
            preserveScroll: true,
            onStart: held.onStart,
            onSuccess: () => {
                const address = page.flash?.password_link;
                sentTo.value = typeof address === 'string' ? address : null;
            },
            onHttpException: (response) => fail(response.status === 429 ? 'account.error.throttled' : 'error.generic'),
            onNetworkError: () => fail('error.generic'),
            onFinish: () => {
                sending.value = false;
                held.onFinish();
            },
        },
    );
}
</script>

<template>
    <div class="row justify-end">
        <button type="button" class="btn field-aside" data-action="forgot" :disabled="sending" @click="send">
            {{ t('account.forgot.title') }}
        </button>
    </div>
    <!-- The region is there from the start: a screen reader announces a change in it, not its arrival. -->
    <div role="status">
        <!-- An address may be one long word, wider than a phone. -->
        <p v-if="sentTo" class="case-note wrap-anywhere comes from-above">
            {{ t('account.forgot.sent_own', { email: sentTo }) }}
        </p>
        <p v-else-if="failed" class="field-error comes from-above">{{ t(failed) }}</p>
    </div>
</template>
