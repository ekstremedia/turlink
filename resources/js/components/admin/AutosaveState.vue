<script setup lang="ts">
// Under a control that saves itself: "Saved" with Undo, or why it was not saved. Both regions are always there, so that
// a screen reader hears the words arrive.
import { computed } from 'vue';
import { errorText } from '../../account';
import { useI18n } from '../../i18n';

const props = defineProps<{
    previous: unknown;
    failure: string | null;
    /** The id of the line that says what is wrong, for the control's `aria-describedby`. */
    errorId: string;
}>();
defineEmits<{ undo: [] }>();

const i18n = useI18n();
const { t } = i18n;
const why = computed(() => errorText(i18n, props.failure ?? undefined));
</script>

<template>
    <p class="admin-saved" role="status">
        <template v-if="previous !== null">
            {{ t('admin.user.saved') }}
            <button type="button" class="admin-link" data-action="undo" @click="$emit('undo')">
                {{ t('admin.user.undo') }}
            </button>
        </template>
    </p>
    <p :id="errorId" class="field-error" role="alert">{{ why }}</p>
</template>
