<script setup lang="ts">
// Use the marker bundle already installed by MapCanvas. As in ShareHost, keep dynamic components out of Vapor's first load.
import type { Component } from 'vue';

// As the only child, the panel receives the screen and live viewer through attribute fallthrough.
defineProps<{ profile: Component }>();
</script>

<template>
    <component :is="profile" />
</template>
