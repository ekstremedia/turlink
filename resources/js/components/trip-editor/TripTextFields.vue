<script setup lang="ts">
// The owner page and both draft editors share the same labels and character limits.
import { nextTick, ref, useId, useTemplateRef, watch } from 'vue';
import { keepInSight } from '../../focus';
import { useI18n } from '../../i18n';
import SaidLine from '../ui/SaidLine.vue';
const { t } = useI18n();
const props = defineProps<{ required: boolean; disabled: boolean }>();
const name = defineModel<string>('name', { required: true });
const description = defineModel<string>('description', { required: true });
const id = useId();
const input = useTemplateRef<HTMLInputElement>('input');
const missing = ref(false);
/** Read at once where the focus already is (Enter in the field), and elsewhere as the focus comes to the field, as in `TextField`. */
const heard = ref(false);
watch(name, (now) => now.trim() && (missing.value = false));

/** Whether the form can be saved. A walk without a name cannot: the field says so, and has the keyboard. */
function check() {
    if (!props.required || name.value.trim()) return true;
    void refuse();
    return false;
}
/** Takes the message away first, so that the same refusal twice is said twice (`SaidLine`), and shows all of it in a low window. */
async function refuse() {
    missing.value = false;
    await nextTick();
    heard.value = document.activeElement === input.value;
    missing.value = true;
    await nextTick();
    const field = input.value;
    if (!field) return;
    field.focus();
    void keepInSight(field, document.getElementById(id) ?? field);
}
defineExpose({ check });
</script>
<template>
    <div>
        <label
            >{{ t('trip.page.name')
            }}<input
                ref="input"
                :value="name"
                @input="name = ($event.target as HTMLInputElement).value"
                data-testid="walk-name"
                maxlength="120"
                :disabled="disabled"
                :required="required"
                :aria-invalid="missing ? 'true' : undefined"
                :aria-describedby="missing ? id : undefined"
        /></label>
        <SaidLine
            :id="id"
            :text="missing && t('trip.page.name_missing')"
            :role="heard ? 'alert' : undefined"
            class="field-error"
        />
    </div>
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
