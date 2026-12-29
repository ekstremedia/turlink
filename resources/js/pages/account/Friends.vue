<script setup lang="ts">
// Keep the initial private lists on the standalone page. The map fetches them only when its panel opens.
import '../../../css/profile-frame.css';
import '../../../css/friends-page.css';
import { Link } from '@inertiajs/vue3';
import QuietShell from '../../components/QuietShell.vue';
import FriendsView from '../../components/FriendsView.vue';
import { useI18n, type LanguageLink } from '../../i18n';
import type { FriendsApi } from '../../trips/friends';

const { path, t } = useI18n();

defineProps<{
    languages: LanguageLink[];
    viewerId: number;
    friendships: unknown[];
    blocks: unknown[];
    api?: FriendsApi;
}>();
</script>

<template>
    <QuietShell summit class="profile friends-page" :languages="languages">
        <template #link>
            <Link :href="path('/profile')" class="quiet-link">{{ t('nav.profile') }}</Link>
        </template>
        <FriendsView :viewer-id="viewerId" :friendships="friendships" :blocks="blocks" :api="api" />
    </QuietShell>
</template>
