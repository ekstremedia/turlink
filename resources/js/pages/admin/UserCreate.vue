<script setup lang="ts">
// Makes an account for someone. The server chooses the password and answers it once; it is kept in this component alone
// (`admin-requests.ts` says why this is not an Inertia visit). The administrator stays signed in as themself.
import { Link } from '@inertiajs/vue3';
import { nextTick, reactive, ref } from 'vue';
import { errorText, focusFirstInvalid, type AuthProps } from '../../account';
import { adminRequest } from '../../admin-requests';
import AccountFields from '../../components/AccountFields.vue';
import AdminShell from '../../components/admin/AdminShell.vue';
import NewPassword from '../../components/admin/NewPassword.vue';
import { focusFirst } from '../../focus';
import { useI18n, type LanguageLink } from '../../i18n';
import SaidLine from '../../components/ui/SaidLine.vue';

defineProps<{ languages: LanguageLink[] } & AuthProps>();

const i18n = useI18n();
const { t, path } = i18n;

const form = reactive({ name: '', username: '', email: '' });
const errors = ref<Record<string, string[] | undefined>>({});
/** What to say, in words, when the account was not made or may not have been. */
const failed = ref<string | null>(null);
const sending = ref(false);
/** The account just made, with its password. */
const made = ref<{ id: number; username: string; password: string } | null>(null);

const error = (field: string) => errorText(i18n, errors.value[field]?.[0]);

async function submit() {
    if (sending.value) return;
    sending.value = true;
    failed.value = null;
    // The same refusal twice is said twice.
    errors.value = {};
    const { status, data } = await adminRequest('POST', path('/admin/users'), { ...form });
    sending.value = false;
    errors.value = data.errors ?? {};
    if (status === 201) made.value = data as NonNullable<typeof made.value>;
    else if (status === 422) void focusFirstInvalid();
    // No answer, or a server that failed, says nothing about whether the account was made.
    else failed.value = status === 0 || status >= 500 ? t('admin.create.unknown') : t('admin.create.failed');
}

function again() {
    made.value = null;
    Object.assign(form, { name: '', username: '', email: '' });
    void nextTick(() => focusFirst(['.admin-form input']));
}
</script>

<template>
    <AdminShell :languages="languages">
        <Link class="admin-link" :href="path('/admin/brukere')">{{ t('admin.create.back') }}</Link>
        <h1>{{ t('admin.create.title') }}</h1>
        <SaidLine
            :text="made && t('admin.create.done', { username: `@${made.username}` })"
            role="status"
            class="mb-2"
        />
        <div v-if="made" class="admin-form">
            <NewPassword :password="made.password" />
            <Link class="btn primary full" :href="path(`/admin/brukere/${made.id}`)">{{ t('admin.create.open') }}</Link>
            <button type="button" class="btn outline full" @click="again">{{ t('admin.create.another') }}</button>
        </div>
        <form v-else class="admin-form" novalidate @submit.prevent="submit">
            <p class="case-note">{{ t('admin.create.intro') }}</p>
            <AccountFields
                v-model:name="form.name"
                v-model:username="form.username"
                v-model:email="form.email"
                :error="error"
            />
            <SaidLine :text="failed" class="field-error" role="alert" />
            <button type="submit" class="btn primary full" :aria-disabled="sending">
                {{ t('admin.create.submit') }}
            </button>
        </form>
    </AdminShell>
</template>
