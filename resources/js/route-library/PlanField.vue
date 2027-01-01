<script setup lang="ts">
// One field of the library's forms: its label, whether it has to be filled in, and under it what is wrong and how to mend it.
// The slot is the field itself and takes what ties the two together: `<input v-bind="tied" …>`. A fault is read as the focus
// comes to the field, and at once when the focus is there already (Enter in the field), like the other forms' `FieldRow.vue`.
import { ref, useId, useTemplateRef, watch } from 'vue';
import SaidLine from '../components/ui/SaidLine.vue';
import { useI18n } from '../i18n';

const props = defineProps<{ label: string; required?: boolean; fault?: string | false }>();
const { t } = useI18n();
const id = useId();
const root = useTemplateRef<HTMLElement>('root');
const heard = ref(false);
watch(
    () => props.fault,
    (fault) => (heard.value = !!fault && !!root.value?.contains(document.activeElement)),
);
</script>

<template>
    <div ref="root" class="plan-field">
        <label>
            <span class="plan-label">
                {{ label }}
                <!-- `required` on the field says the same to a screen reader. -->
                <small v-if="required" aria-hidden="true">{{ t('community.editor.required') }}</small>
            </span>
            <slot
                :tied="{
                    required,
                    'aria-invalid': fault ? ('true' as const) : undefined,
                    'aria-describedby': fault ? id : undefined,
                }"
            />
        </label>
        <SaidLine :id="id" :text="fault" :role="heard ? 'alert' : undefined" class="field-error" />
    </div>
</template>
