<script setup lang="ts">
// Only visitors to a protected walk need this form. The link and the password travel separately.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from '../i18n';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ code: string }>();
const emit = defineEmits<{ opened: [token: string]; gone: [] }>();
const { t } = useI18n();
// Keep the password out of reactive state. A successful check grants this page a separate, memory-only credential.
const password = ref<HTMLInputElement>();
const unlocking = ref(false);
const failure = ref<'wrong' | 'limited' | 'failed'>();
let pending: AbortController | undefined;
function reset() {
    pending?.abort();
    pending = undefined;
    if (password.value) password.value.value = '';
    unlocking.value = false;
}
onMounted(() => {
    document.addEventListener('visibilitychange', reset);
    window.addEventListener('pagehide', reset);
});
onBeforeUnmount(() => {
    reset();
    document.removeEventListener('visibilitychange', reset);
    window.removeEventListener('pagehide', reset);
});
async function unlock() {
    const field = password.value;
    if (!field?.value || document.hidden || pending) return;
    const request = new AbortController();
    pending = request;
    failure.value = undefined;
    unlocking.value = true;
    const limit = window.setTimeout(() => request.abort(), 10_000);
    try {
        const body = JSON.stringify({ password: field.value });
        field.value = '';
        const response = await fetch('/api/public-walk/unlock', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer ' + props.code,
                Accept: 'application/json',
                'Content-Type': 'application/json',
            },
            body,
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            signal: request.signal,
        });
        if (pending !== request) return;
        if (response.status === 401 || response.status === 422) failure.value = 'wrong';
        else if (response.status === 429) failure.value = 'limited';
        else if (response.status === 403 || response.status === 404) emit('gone');
        else {
            if (!response.ok) throw Error();
            const token = (await response.json()).access_token;
            if (pending !== request) return;
            if (typeof token !== 'string' || !/^[A-Za-z0-9]{64}$/.test(token)) throw Error();
            emit('opened', token);
        }
    } catch {
        if (pending === request) failure.value = 'failed';
    } finally {
        clearTimeout(limit);
        if (pending === request) {
            pending = undefined;
            unlocking.value = false;
            if (failure.value) field.focus();
        }
    }
}
</script>
<template>
    <form class="walk-unlock comes" autocomplete="off" @submit.prevent="unlock">
        <h1>{{ t('walk.title') }}</h1>
        <label class="field" :class="{ invalid: failure === 'wrong' }" for="walk-password">
            {{ t('walk.password') }}
            <span class="control">
                <AppIcon name="lock-keyhole" :size="18" />
                <input
                    id="walk-password"
                    ref="password"
                    type="password"
                    required
                    autocomplete="off"
                    :readonly="unlocking"
                    :aria-invalid="failure === 'wrong'"
                    :aria-describedby="failure ? 'walk-unlock-error' : undefined"
                    @input="failure = undefined"
                />
            </span>
        </label>
        <span v-if="failure" id="walk-unlock-error" class="field-error" role="alert">
            <template v-if="failure === 'wrong'">{{ t('walk.password_wrong') }}</template>
            <template v-else-if="failure === 'limited'">{{ t('account.error.throttled') }}</template>
            <template v-else>{{ t('walk.unlock_failed') }}</template>
        </span>
        <!-- Not `disabled`, which would drop the focus. A second press does nothing while the first is asked about. -->
        <button type="submit" class="btn primary full" :aria-disabled="unlocking || undefined">
            {{ unlocking ? t('walk.unlocking') : t('walk.unlock') }}
        </button>
        <p class="sr-only" role="status">{{ unlocking ? t('walk.unlocking') : '' }}</p>
    </form>
</template>
