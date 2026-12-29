<script setup vapor lang="ts">
// One setting of My profile: a row that is the label of its own control, with a native list laid over it (`options`) or a switch
// at its end. Why a change was refused eases in under the row, tied to the control.
import { ref, useId } from 'vue';
import { useLeaving } from '../motion';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{
    name: string;
    label: string;
    options?: { value: number | null; label: string }[];
    error?: string;
}>();
const value = defineModel<number | boolean | null>({ required: true });

const errorId = `${useId()}-error`;
const reason = ref<HTMLElement | null>(null);
const { shown, leaving } = useLeaving(() => props.error, reason);
</script>

<template>
    <li>
        <label class="me-row">
            <span>{{ label }}</span>
            <template v-if="options">
                <select
                    v-model="value"
                    :name="name"
                    :aria-invalid="error ? 'true' : undefined"
                    :aria-describedby="error ? errorId : undefined"
                >
                    <option v-for="option in options" :key="String(option.value)" :value="option.value">
                        {{ option.label }}
                    </option>
                </select>
                <AppIcon name="chevron-right" :size="17" />
            </template>
            <input
                v-else
                v-model="value"
                class="switch"
                type="checkbox"
                role="switch"
                :name="name"
                :aria-invalid="error ? 'true' : undefined"
                :aria-describedby="error ? errorId : undefined"
            />
        </label>
        <p v-if="shown" :id="errorId" ref="reason" class="field-error comes from-above" role="alert" :inert="leaving">
            {{ shown }}
        </p>
    </li>
</template>
