<script setup vapor lang="ts">
// TurLink's mark and name as a link home. A plain link on purpose: the landing page is not an
// Inertia page, so a client-side visit to it would not work.
defineProps<{ href: string; label: string }>();
</script>

<template>
    <a class="brand" :href="href" :aria-label="label">
        <svg aria-hidden="true" viewBox="0 0 50 40" fill="none">
            <path d="M2 34 19 5l9 15.5 5.7-9.5L47 34H31L19 14 7.5 34Z" fill="currentColor" />
            <path d="m30.5 25 3.2-5 5.5 9.4H33Z" fill="var(--logo-cut)" />
            <circle cx="39.5" cy="6.5" r="3.7" fill="currentColor" />
            <path
                d="M13 34c4.5-6.2 10.6-3.7 6.4-8.5-1.8-2 .2-3.6 2-4.7-1 1.9-.8 2.9.9 4.1 6.3 4.4.6 6.3-1.6 9.1Z"
                fill="currentColor"
            /></svg
        >TurLink</a
    >
</template>
