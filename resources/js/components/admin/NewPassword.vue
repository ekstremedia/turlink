<script setup lang="ts">
// A password the server just made, shown this once: whoever shows it holds it in memory only, so that leaving the page
// or closing the dialog is the end of it. One click selects it all. The button that asked for it is gone as it comes, so it
// gets the focus and is read out: the password is its name.
import { nextTick, onMounted, useId, useTemplateRef } from 'vue';
import { focusFirst } from '../../focus';
import { useI18n } from '../../i18n';

defineProps<{ password: string }>();

const { t } = useI18n();
const id = useId();
const box = useTemplateRef<HTMLElement>('box');
// After the dialog it may have opened with, which gives the focus to its first button.
onMounted(() => nextTick(() => focusFirst([() => box.value])));
</script>

<template>
    <div
        ref="box"
        class="admin-password"
        role="group"
        :aria-labelledby="`${id}-label ${id}-password`"
        :aria-describedby="`${id}-once`"
    >
        <span :id="`${id}-label`">{{ t('admin.password.label') }}</span>
        <code :id="`${id}-password`" data-testid="new-password">{{ password }}</code>
        <p :id="`${id}-once`" class="case-note">{{ t('admin.password.once') }}</p>
    </div>
</template>
