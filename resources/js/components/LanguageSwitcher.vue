<script setup vapor lang="ts">
// The language links stay usable in a new tab. A normal press updates this page in place.
import { changeLanguage } from '../language';
import { useI18n, type LanguageLink } from '../i18n';

defineProps<{ languages: LanguageLink[] }>();

const i18n = useI18n();
const { t } = i18n;
</script>

<template>
    <nav class="languages" :aria-label="t('common.language')">
        <ul>
            <li v-for="language in languages" :key="language.code">
                <a
                    :href="language.href"
                    :hreflang="language.code"
                    @click="changeLanguage($event)"
                    :lang="language.code"
                    :aria-current="language.code === i18n.locale ? 'page' : undefined"
                    >{{ language.name }}</a
                >
            </li>
        </ul>
    </nav>
</template>
