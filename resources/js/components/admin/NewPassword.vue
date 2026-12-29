<script setup lang="ts">
// A password the server just made, shown this once: whoever shows it holds it in memory only, so that leaving the page
// or closing the dialog is the end of it. One click selects it all.
import { useI18n } from '../../i18n';

defineProps<{ password: string }>();

const { t } = useI18n();
</script>

<template>
    <div class="admin-password" role="status">
        <span>{{ t('admin.password.label') }}</span>
        <code data-testid="new-password">{{ password }}</code>
        <p class="case-note">{{ t('admin.password.once') }}</p>
    </div>
</template>
