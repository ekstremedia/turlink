<script setup vapor lang="ts">
// The line under a route's title: its facts, a dot between them. A grade is written in words; its colour is only an extra.
import type { Fact } from '../../routes/describe';

defineProps<{ facts: Fact[] }>();
</script>

<template>
    <span class="route-facts">
        <span v-for="(fact, at) in facts" :key="at">
            <!-- Elements only, so that no space of the template's own stands beside the dot. -->
            <span v-if="at" class="route-sep" aria-hidden="true"> · </span>
            <i v-if="fact.grade" class="route-grade" :data-grade="fact.grade" aria-hidden="true"></i>
            <span>{{ fact.text }}</span>
        </span>
    </span>
</template>
