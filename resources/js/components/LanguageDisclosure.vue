<script setup vapor lang="ts">
// The language links stay usable in a new tab. A normal press updates this page in place.
import { ref, useTemplateRef } from 'vue';
import { changeLanguage } from '../language';
import { useI18n, type LanguageLink } from '../i18n';
import { closeWhenLeft } from './map/dismiss';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ languages: LanguageLink[] }>();
const i18n = useI18n();
const { t } = i18n;

const root = useTemplateRef<HTMLDetailsElement>('root');
/** The browser opens and closes it; this follows (`toggle`), so that it can be closed from here. */
const open = ref(false);
const focusOut = closeWhenLeft(root, open);

function escape(event?: KeyboardEvent) {
    // Escape can arrive before the browser delivers the first toggle event.
    if (!root.value?.open) return;
    // The next Escape belongs to the page behind the menu.
    event?.preventDefault();
    event?.stopPropagation();
    root.value.open = open.value = false;
    root.value.querySelector('summary')?.focus();
}
</script>

<template>
    <details
        ref="root"
        class="lang"
        :open="open"
        @toggle="open = ($event.target as HTMLDetailsElement).open"
        @focusout="focusOut"
        @keydown.esc="escape"
    >
        <summary class="square" :title="t('common.language')">
            <span class="sr-only"
                >{{ t('common.language') }}:
                {{ props.languages.find((language) => language.code === i18n.locale)?.name }}</span
            >
        </summary>
        <ul>
            <li v-for="language in props.languages" :key="language.code">
                <a
                    :href="language.href"
                    :hreflang="language.code"
                    @click="changeLanguage($event, escape)"
                    :lang="language.code"
                    :aria-current="language.code === i18n.locale ? 'page' : undefined"
                    >{{ language.name }}<AppIcon v-if="language.code === i18n.locale" name="check" :size="17"
                /></a>
            </li>
        </ul>
    </details>
</template>
