<script setup vapor lang="ts">
// The two lists on a contributor's page turn independently.
import { useI18n } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';

defineProps<{ page: number; pages: number; label: string }>();
const emit = defineEmits<{ turn: [page: number] }>();
const { t, number } = useI18n();
</script>

<template>
    <nav v-if="pages > 1 || page > 1" class="author-pager" :aria-label="label">
        <button
            type="button"
            class="square"
            :disabled="page <= 1"
            :aria-label="t('contributor.previous')"
            @click="emit('turn', page - 1)"
        >
            <AppIcon name="chevron-right" class="author-prev" />
        </button>
        <span aria-live="polite">{{ t('contributor.page', { page: number(page), pages: number(pages) }) }}</span>
        <button
            type="button"
            class="square"
            :disabled="page >= pages"
            :aria-label="t('contributor.next')"
            @click="emit('turn', page + 1)"
        >
            <AppIcon name="chevron-right" />
        </button>
    </nav>
</template>
