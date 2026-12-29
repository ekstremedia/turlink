<script setup lang="ts">
// One message in place of a page. Only a mounted fallback asks for the decorative SVG and styles.
// The server inlines the same drawing for a dead share (shared_trip.html).
import drawing from '../../contour-heart.svg';
import styles from '../../css/contour-message.css?url';
</script>

<template>
    <div class="contour-message">
        <link rel="stylesheet" :href="styles" />
        <div class="walk-contours" aria-hidden="true">
            <svg width="0" viewBox="-2000 -2000 4000 4000">
                <use :href="drawing + '#rings'" />
                <use :href="drawing + '#halo'" />
                <use :href="drawing + '#heart'" />
            </svg>
        </div>
        <div class="walk-note"><slot /></div>
    </div>
</template>
