<script setup lang="ts">
// The frame of every page of `/admin`: the site header, the panel's own menu, the page (the default slot) and the
// language links. A new module adds one entry to `modules`. The panel's styles are `admin.css`, imported here so that
// they are fetched with its chunks and the site's stylesheet does not grow.
import '../../../css/admin.css';
import { Link, usePage } from '@inertiajs/vue3';
import { computed } from 'vue';
import { useI18n, type LanguageLink } from '../../i18n';
import LanguageSwitcher from '../LanguageSwitcher.vue';
import SiteHeader from '../SiteHeader.vue';
import AppIcon from '../ui/AppIcon.vue';
import AppNotice from '../ui/AppNotice.vue';

defineProps<{ languages: LanguageLink[] }>();

const i18n = useI18n();
const { t, path } = i18n;
const page = usePage();

// What a change just did (`admin.notice.*`, flashed by the server).
const notice = computed(() => {
    const key = page.flash?.notice;
    return typeof key === 'string' && i18n.has(key) ? t(key) : null;
});

const modules = computed(() => {
    // The server sends Mark's entry, label and all, on a developer's own site alone.
    const mark = page.props.mark_menu as string | undefined;
    return [
        { href: path('/admin'), label: t('admin.nav.overview'), icon: 'gauge' as const },
        { href: path('/admin/users'), label: t('admin.nav.users'), icon: 'user-round' as const },
        {
            href: path('/admin/reviews'),
            label: t('admin.nav.reviews') + (page.props.pending_reviews ? ` (${page.props.pending_reviews})` : ''),
            icon: 'route' as const,
        },
        { href: path('/admin/actions'), label: t('admin.nav.log'), icon: 'history' as const },
        ...(mark ? [{ href: path('/admin/mark'), label: mark, icon: 'route' as const }] : []),
    ];
});
const current = computed(() => page.url.split('?')[0]!);
/** A module is open on its own page and on the pages under it; the overview, which is above them all, only on its own. */
const open = (href: string) =>
    current.value === href || (href !== path('/admin') && current.value.startsWith(`${href}/`));
</script>

<template>
    <div class="admin">
        <SiteHeader />
        <main class="admin-main wrap">
            <nav class="admin-nav" :aria-label="t('admin.nav.label')">
                <Link
                    v-for="module in modules"
                    :key="module.href"
                    :href="module.href"
                    :aria-current="open(module.href) ? 'page' : undefined"
                    ><AppIcon :name="module.icon" :size="18" />{{ module.label }}</Link
                >
            </nav>
            <slot />
        </main>
        <footer class="wrap">
            <LanguageSwitcher :languages="languages" />
        </footer>
        <AppNotice :text="notice" :occasion="page.flash" />
    </div>
</template>
