<script setup lang="ts">
// Both the public report and guarded review show only thumbnails until a photo is opened.
import { ref } from 'vue';
import { useI18n } from '../../i18n';
const props = defineProps<{ ids: string[]; review?: boolean }>();
const { t, path } = useI18n();
const selected = ref('');
const source = (id: string, size: string) =>
    (props.review ? path('/admin/reviews/report-photos/') : '/api/routes/report-photos/') + id + '/' + size;
</script>

<template>
    <div class="report-photos">
        <button
            v-for="(id, index) in ids"
            :key="id"
            type="button"
            :aria-expanded="selected === id"
            @click="selected = selected === id ? '' : id"
        >
            <img
                loading="lazy"
                :src="source(id, 'thumbnail')"
                :alt="t('community.photos.photo', { number: index + 1, total: ids.length })"
            />
        </button>
        <img
            v-if="selected && ids.includes(selected)"
            class="comes"
            :src="source(selected, 'image')"
            :alt="t('community.photos.photo', { number: ids.indexOf(selected) + 1, total: ids.length })"
        />
    </div>
</template>

<style scoped>
.report-photos {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-block: 8px;
}
.report-photos button {
    padding: 0;
    border-radius: var(--radius);
    overflow: hidden;
    width: min(28%, 84px);
    min-width: 44px;
    aspect-ratio: 1;
    background: var(--raised);
}
.report-photos button[aria-expanded='true'] {
    outline: 2px solid var(--accent);
}
.report-photos button img {
    width: 100%;
    height: 100%;
    object-fit: cover;
}
.report-photos > img {
    width: 100%;
    max-height: 55dvh;
    object-fit: contain;
}
</style>
