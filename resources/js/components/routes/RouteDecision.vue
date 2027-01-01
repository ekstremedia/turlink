<script setup vapor lang="ts">
// What an administrator does with a new route that waits for a reviewer, where its button to follow it will stand
// (`RoutePreview.vue`): publish the version on show, or open it in the review queue, which is also where one is declined.
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';

const props = defineProps<{
    id: string;
    /** The version that was read here. The server refuses when the sender has sent another since. */
    version: string;
    /** Only the individual review shows the words that would go out with the photos. */
    hasPhotoTexts?: boolean;
    /** Brings what is true now to the page, before the button can be pressed again. */
    decided: (stale: boolean) => Promise<unknown>;
}>();
const { t, path } = useI18n();
const queue = computed(() => path('/admin/turforslag') + '?route=' + encodeURIComponent(props.id));
const busy = ref(false);
const problem = ref('');
let gone = false;
onBeforeUnmount(() => (gone = true));

async function approve() {
    if (busy.value) return;
    busy.value = true;
    problem.value = '';
    try {
        const { adminRequest } = await import('../../admin-requests');
        if (gone) return;
        const { status } = await adminRequest('POST', path('/admin/reviews/routes'), {
            ids: [Number(props.version)],
            action: 'approve_selected',
        });
        if (gone) return;
        if (status === 409) problem.value = t('routes.review.stale');
        else if (status !== 200) problem.value = t('routes.review.failed');
        if (status === 200 || status === 409) await props.decided(status === 409);
    } catch {
        problem.value = t('routes.review.failed');
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <div class="route-decision" data-testid="route-decision">
        <!-- Never `disabled`: it keeps the focus while it rests, and a press then does nothing. -->
        <button
            v-if="!hasPhotoTexts"
            type="button"
            class="btn primary full"
            data-testid="route-approve"
            :aria-disabled="busy"
            @click="approve"
        >
            {{ t('routes.review.approve') }}
        </button>
        <a class="btn outline full" data-testid="route-in-queue" :href="queue" target="_blank" rel="noopener">
            <AppIcon name="shield-check" :size="19" />{{ t('routes.community.admin') }}
        </a>
        <SaidLine :text="problem" role="alert" />
    </div>
</template>
