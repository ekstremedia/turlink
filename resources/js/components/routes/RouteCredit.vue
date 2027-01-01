<script setup vapor lang="ts">
// Whose data a list or a preview shows (`routes/credit.ts`), in one sentence and the licence under it: the dataset, the source's
// name and that TurLink has processed it; an opened route says the day of the publication too (the map's credits do the same,
// `map/MapCredits.vue`). The dataset's word is a link that reads as the text round it. Both links open only when pressed, in a
// new tab and without a referrer.
import { computed } from 'vue';
import { useI18n } from '../../i18n';
import { catalogueDay, type Credit } from '../../routes/credit';

const props = defineProps<{ credit: Credit; dated?: boolean; added?: string; road?: string }>();
const { t, date } = useI18n();
const added = computed(() => catalogueDay(props.added));
// Both are calendar days. A traveller's time zone must not shift either date.
const format = (day: string) => date(day, { dateStyle: 'medium', timeZone: 'UTC' });
</script>

<template>
    <footer v-if="!credit.community" class="route-credit" data-testid="route-credit">
        <dl v-if="dated" class="route-dates">
            <div v-if="road" data-testid="route-details-road">
                <dt>{{ t('routes.details.road') }}</dt>
                <dd>{{ road }}</dd>
            </div>
            <div v-if="added" data-testid="route-details-added">
                <dt>{{ t('routes.details.added') }}</dt>
                <dd>{{ format(added) }}</dd>
            </div>
            <div v-if="credit.sourceDate" data-testid="route-details-updated">
                <dt>{{ t('routes.details.updated') }}</dt>
                <dd>{{ format(credit.sourceDate) }}</dd>
            </div>
        </dl>
        <p :data-testid="dated ? 'route-details-source' : undefined">
            <span v-if="dated">{{ t('routes.details.source') }} · </span>
            <a v-if="credit.datasetUrl" class="route-data" :href="credit.datasetUrl" target="_blank" rel="noreferrer"
                >Turrutebasen<span class="sr-only">&nbsp;{{ t('nav.new_tab') }}</span></a
            ><span v-else>Turrutebasen</span> {{ credit.attribution }}, {{ t('routes.credit.processed') }}.
        </p>
        <p v-if="credit.licenceUrl">
            <a class="route-licence" :href="credit.licenceUrl" target="_blank" rel="noreferrer"
                >CC BY 4.0<span class="sr-only">&nbsp;{{ t('nav.new_tab') }}</span></a
            >
        </p>
    </footer>
</template>
