<script setup lang="ts">
// The link below each account heading leads to the other form in the same language.
import { Link } from '@inertiajs/vue3';
import { useI18n } from '../../i18n';

defineProps<{ to: 'login' | 'register' }>();
const { t, path } = useI18n();
</script>

<template>
    <p class="enter-switch">
        <slot />
        <Link v-if="to === 'login'" class="quiet-link" :href="path('/login')">{{ t('nav.login') }}</Link>
        <Link v-else class="quiet-link" :href="path('/register')">{{ t('nav.register') }}</Link>
    </p>
</template>
