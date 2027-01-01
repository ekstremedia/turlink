<script setup vapor lang="ts">
// Sharing defaults and optional measurements on My profile. Each edit saves independently (`account/settings.ts`).
import { computed, nextTick, reactive, watch } from 'vue';
import { errorText, hideText, lifeText, type Settings } from '../account';
import { PRESET_DAYS, PRESET_HIDE, useSettings, withCurrent, type SettingName } from '../account/settings';
import { useI18n } from '../i18n';
import SettingRow from './SettingRow.vue';

const props = defineProps<{ settings: Settings; viewerId: number }>();
const emit = defineEmits<{ saved: [] }>();

const i18n = useI18n();
const { t } = i18n;
const { shown, refused, saves, change } = useSettings(props.settings, props.viewerId);
watch(saves, () => emit('saved'));

type Measurement = 'weight_kg' | 'height_cm';
const measurements = computed(
    () =>
        [
            { name: 'weight_kg', label: t('account.settings.weight') },
            { name: 'height_cm', label: t('account.settings.height') },
        ] as const,
);

const formatted = (value?: number | null) => (value == null ? '' : i18n.number(value));
/** What a field was left with. It stays there when it is refused, so that it can be corrected and not typed again. */
const typed = reactive<Partial<Record<Measurement, string>>>({});

/** Accept either decimal separator on a phone. Only an empty field removes a saved value. */
async function measure(name: Measurement, event: Event) {
    const field = event.target as HTMLInputElement;
    const text = field.value.trim().replace(',', '.');
    const value = text ? Number(text) : null;
    const weight = name === 'weight_kg';
    const valid =
        value === null ||
        (weight
            ? /^\d{1,3}(?:\.\d)?$/.test(text) && value >= 10 && value <= 500
            : /^\d{1,3}$/.test(text) && value >= 50 && value <= 280);
    typed[name] = valid ? formatted(value) : field.value;
    if (!valid) {
        // The reason goes and comes, so that a screen reader says it at every try.
        delete refused[name];
        await nextTick();
        refused[name] = 'measurement-invalid';
        return;
    }
    field.value = typed[name];
    delete refused[name];
    if ((shown[name] ?? null) !== value) change(name, value);
}

// The lists hold the value the account came with, whatever is chosen now, so that it can be chosen again.
const hideOptions = withCurrent(PRESET_HIDE, shown.share_hide_ends_m);
const lifeOptions = [...withCurrent(PRESET_DAYS, shown.share_link_days), null];
const rows = computed<
    { name: Exclude<SettingName, Measurement>; label: string; options?: { value: number | null; label: string }[] }[]
>(() => [
    {
        name: 'share_hide_ends_m',
        label: t('account.settings.hide_ends'),
        options: hideOptions.map((metres) => ({ value: metres, label: hideText(i18n, metres) })),
    },
    {
        name: 'share_link_days',
        label: t('account.settings.link_days'),
        options: lifeOptions.map((days) => ({ value: days, label: lifeText(i18n, days) })),
    },
    { name: 'accept_friend_requests', label: t('account.settings.friends') },
]);

/** The server's reason in words; what the page has no words for is said as something that went wrong. */
function reason(name: SettingName) {
    const problem = refused[name];
    if (problem === 'measurement-invalid')
        return name === 'weight_kg' ? t('account.settings.weight_invalid') : t('account.settings.height_invalid');
    return problem && errorText(i18n, i18n.has(problem) ? problem : 'error.generic');
}
</script>

<template>
    <div class="me-settings">
        <section class="me-section me-sharing" aria-labelledby="sharing-title">
            <div class="me-section-head">
                <h2 id="sharing-title">{{ t('account.settings.title') }}</h2>
            </div>
            <ul class="me-rows">
                <SettingRow
                    v-for="row in rows"
                    :key="row.name"
                    v-bind="row"
                    :model-value="shown[row.name]"
                    :error="reason(row.name)"
                    @update:model-value="change(row.name, $event as never)"
                />
            </ul>
        </section>
        <section
            id="body-measurements"
            class="me-section me-measurements"
            aria-labelledby="measurements-title"
            tabindex="-1"
        >
            <div class="me-section-head">
                <h2 id="measurements-title">{{ t('account.settings.measurements') }}</h2>
            </div>
            <p id="measurements-hint">{{ t('account.settings.measurements_hint') }}</p>
            <ul class="me-rows">
                <li v-for="field in measurements" :key="field.name">
                    <label class="me-row">
                        <span>{{ field.label }}</span>
                        <span class="control">
                            <input
                                type="text"
                                :name="field.name"
                                :inputmode="field.name === 'weight_kg' ? 'decimal' : 'numeric'"
                                autocomplete="off"
                                class="keeper-ignore"
                                data-1p-ignore="true"
                                data-bwignore="true"
                                data-lpignore="true"
                                :value="typed[field.name] ?? formatted(shown[field.name])"
                                :aria-invalid="refused[field.name] ? 'true' : undefined"
                                :aria-describedby="refused[field.name] ? field.name + '-error' : 'measurements-hint'"
                                @change="measure(field.name, $event)"
                            />
                        </span>
                    </label>
                    <p
                        v-if="refused[field.name]"
                        :id="field.name + '-error'"
                        class="field-error comes from-above"
                        role="alert"
                    >
                        {{ reason(field.name) }}
                    </p>
                </li>
            </ul>
        </section>
    </div>
</template>
