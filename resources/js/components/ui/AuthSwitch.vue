<script setup lang="ts">
// The link below each account heading leads to the other form in the same language.
import type { PendingVisit } from '@inertiajs/core';
import { Link } from '@inertiajs/vue3';
import { useI18n } from '../../i18n';

defineProps<{ to: 'login' | 'register' }>();
const { t, path } = useI18n();

/** Tag just this visit, and only when app.ts has enabled motion. Older browsers keep the ordinary fade. */
function slide(visit: PendingVisit) {
    if (visit.viewTransition === true) {
        visit.viewTransition = (transition) => transition.types?.add('auth-switch');
    }
}
</script>

<template>
    <p class="enter-switch">
        <slot />
        <Link v-if="to === 'login'" class="quiet-link" :href="path('/logg-inn')" @before="slide">{{
            t('nav.login')
        }}</Link>
        <Link v-else class="quiet-link" :href="path('/opprett-konto')" @before="slide">{{ t('nav.register') }}</Link>
    </p>
</template>
