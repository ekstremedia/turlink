<script setup lang="ts">
// The name, the username and the address of an account, as an administrator gives them and as the person
// changes them. Register has rows of its own (`FieldRow.vue`) with the same lengths. The server has the rules (`src/rules.rs` and
// each form); the lengths here only stop the typing where it would refuse. `error` gives the text under a field. `own` is for the
// person's own account, whose details the browser may fill in; an administrator writes somebody else's.
import { useI18n } from '../i18n';
import TextField from './TextField.vue';

defineProps<{ error: (field: 'name' | 'username' | 'email') => string | undefined; own?: boolean }>();
const name = defineModel<string>('name', { required: true });
const username = defineModel<string>('username', { required: true });
const email = defineModel<string>('email', { required: true });
const { t } = useI18n();
</script>

<template>
    <TextField
        v-model="name"
        name="name"
        :label="t('account.field.name')"
        icon="user-round"
        :placeholder="t('account.placeholder.name')"
        :autocomplete="own ? 'name' : undefined"
        autocapitalize="words"
        :maxlength="95"
        :error="error('name')"
    />
    <TextField
        v-model="username"
        name="username"
        :label="t('account.field.username')"
        icon="at-sign"
        :placeholder="t('account.placeholder.username')"
        :autocomplete="own ? 'username' : undefined"
        :maxlength="24"
        :error="error('username')"
    />
    <TextField
        v-model="email"
        name="email"
        type="email"
        :label="t('account.field.email')"
        icon="mail"
        :placeholder="t('account.placeholder.email')"
        :autocomplete="own ? 'email' : undefined"
        :error="error('email')"
    />
</template>
