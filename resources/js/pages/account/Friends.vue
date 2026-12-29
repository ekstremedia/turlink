<script setup lang="ts">
// Keep the initial private lists on the standalone page. The map fetches them only when its panel opens.
import AccountShell from '../../components/AccountShell.vue';
import FriendsView from '../../components/FriendsView.vue';
import type { LanguageLink } from '../../i18n';
import type { FriendsApi } from '../../trips/friends';

defineProps<{
    languages: LanguageLink[];
    viewerId: number;
    friendships: unknown[];
    blocks: unknown[];
    api?: FriendsApi;
}>();
</script>

<template>
    <AccountShell :languages="languages">
        <FriendsView :viewer-id="viewerId" :friendships="friendships" :blocks="blocks" :api="api" />
    </AccountShell>
</template>
