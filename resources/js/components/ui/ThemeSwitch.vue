<script setup vapor lang="ts">
// The button that switches between the dark and the light theme. It holds no state and no handler:
// the document's one inline script (resources/views/partials/theme.html) switches the theme for any
// `data-theme-switch` button and remembers the choice, the same on the landing page and here. Both
// icons and both names are in the markup, and the stylesheet shows the pair of the theme the button
// leads to (`when-dark`, `when-light` in base.css), so the name a screen reader reads is always right.
import { useI18n } from '../../i18n';
import AppIcon from './AppIcon.vue';

// `testid` is the button's test id where a page needs one (the map's `map-theme`).
defineProps<{ testid?: string }>();
const { t } = useI18n();
</script>

<template>
    <span class="theme-control">
        <button type="button" class="square" data-theme-switch :data-testid="testid">
            <span class="when-dark"
                ><AppIcon name="sun" :size="21" /><span class="sr-only">{{ t('nav.theme_light') }}</span></span
            >
            <span class="when-light"
                ><AppIcon name="moon" :size="21" /><span class="sr-only">{{ t('nav.theme_dark') }}</span></span
            >
        </button>
    </span>
</template>
