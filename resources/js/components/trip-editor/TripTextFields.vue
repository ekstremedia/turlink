<script setup lang="ts">
// The owner page and both draft editors share the same labels and character limits.
import { useI18n } from '../../i18n';
const { t } = useI18n();
defineProps<{ required: boolean; disabled: boolean }>();
const name = defineModel<string>('name', { required: true });
const description = defineModel<string>('description', { required: true });
</script>
<template>
    <label
        >{{ t('trip.page.name')
        }}<input
            :value="name"
            @input="name = ($event.target as HTMLInputElement).value"
            data-testid="walk-name"
            maxlength="120"
            :disabled="disabled"
            :required="required"
    /></label>
    <label
        >{{ t('trip.page.description')
        }}<textarea
            :value="description"
            @input="description = ($event.target as HTMLTextAreaElement).value"
            :aria-label="t('trip.page.description')"
            rows="5"
            data-testid="walk-description"
            maxlength="4000"
            :disabled="disabled"
            :placeholder="t('trip.page.hint')"
        ></textarea>
    </label>
</template>
