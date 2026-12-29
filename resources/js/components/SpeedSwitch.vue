<script setup vapor lang="ts">
// The one choice the visitor has about units: whether a speed is read as kilometres an hour or as a pace
// (minutes a kilometre). It changes the average in the totals and the speed graph, and nothing else.
//
// Two native radio buttons in a group: Tab reaches the group, the arrow keys choose, and a screen reader
// says which is on and how many there are, with no script of our own for any of it. They are drawn as a
// segmented control (`.speed-switch` in studio.css): each label is the 44 px target, the chosen one is
// marked by `:has(:checked)`, and the keyboard focus shows on the label because the input itself is not on screen.
import { formattersFor, type SpeedStyle } from '../units';
import { useI18n } from '../i18n';

defineProps<{ current: SpeedStyle }>();
const emit = defineEmits<{ choose: [style: SpeedStyle] }>();

const { t, number } = useI18n();
// The unit in a choice's label comes from the units module, like every other unit on the page: the texts
// name the choice ("Fart") and a second unit system changes no text.
const units = formattersFor({ t, number });
const choices: SpeedStyle[] = ['speed', 'pace'];
</script>

<template>
    <fieldset class="speed-switch" data-speed="switch">
        <legend class="sr-only">{{ t('gpx.speed_style.label') }}</legend>
        <span aria-hidden="true" class="muted-line">{{ t('gpx.speed_style.label') }}</span>
        <div class="segmented">
            <label v-for="choice in choices" :key="choice">
                <input
                    type="radio"
                    class="sr-only"
                    name="gpx-speed-style"
                    :value="choice"
                    :checked="current === choice"
                    @change="emit('choose', choice)"
                />
                {{ t(`gpx.speed_style.${choice}`) }} ({{ units.speedUnit(choice) }})
            </label>
        </div>
    </fieldset>
</template>
