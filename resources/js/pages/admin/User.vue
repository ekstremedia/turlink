<script setup lang="ts">
// One account's page in `/admin`: who they are, what they have and the apps and browsers they are signed in with.
// Nothing of their trips or whereabouts is here, only counts.
//
// An account that is not an administrator's can be changed: its texts and switches save themselves, and below them are
// the actions it shares with its row in the users table (`AccountActions.vue`).
import { Link, router } from '@inertiajs/vue3';
import { computed, useTemplateRef } from 'vue';
import type { AuthProps } from '../../account';
import AccountActions from '../../components/admin/AccountActions.vue';
import AdminShell from '../../components/admin/AdminShell.vue';
import AutosaveField from '../../components/admin/AutosaveField.vue';
import AutosaveSwitch from '../../components/admin/AutosaveSwitch.vue';
import { behindTheDoor } from '../../admin-requests';
import { useAccountActions, useAdminDates, type Account } from '../../admin';
import { useI18n, type LanguageLink } from '../../i18n';

/** One app or browser signed in to the account: what it is called, and when. */
interface SignIn {
    name: string | null;
    created_at: string;
    last_used_at: string | null;
}

const props = defineProps<
    {
        languages: LanguageLink[];
        account: Account;
        counts: { friends: number; passkeys: number; sign_ins: number };
        sign_ins: SignIn[];
        /** Whether the account may be changed here. */
        editable: boolean;
        settings: { accept_friend_requests: boolean; share_gpx: boolean };
        /** Why the account is banned, when an administrator wrote it down. */
        ban_note: string | null;
    } & AuthProps
>();

const { t, path, number } = useI18n();
const { day, moment } = useAdminDates();

const url = computed(() => path(`/admin/users/${props.account.id}`));

const details = computed(() =>
    [
        ...(props.editable
            ? []
            : [
                  ['name', t('account.field.name'), props.account.name],
                  ['username', t('account.field.username'), `@${props.account.username}`],
                  ['email', t('account.field.email'), props.account.email],
              ]),
        ['status', t('admin.users.status'), t(`admin.status.${props.account.status}`)],
        ...(props.ban_note ? [['note', t('admin.user.note'), props.ban_note]] : []),
        ['created', t('admin.users.created'), day(props.account.created_at)],
        [
            'last_seen',
            t('admin.users.last_seen'),
            props.account.last_seen_at ? moment(props.account.last_seen_at) : t('admin.users.never'),
        ],
        ['trips', t('admin.users.trips'), number(props.account.trips)],
        ['friends', t('admin.user.friends'), number(props.counts.friends)],
        ['passkeys', t('admin.user.passkeys'), number(props.counts.passkeys)],
        ['sign_ins', t('admin.user.sign_in_count'), number(props.counts.sign_ins)],
    ].map((row) => row as [string, string, string]),
);

const actionsOf = useAccountActions();
const actions = useTemplateRef('actions');
</script>

<template>
    <AdminShell :languages="languages">
        <Link class="admin-link" :href="path('/admin/brukere')">{{ t('admin.user.back') }}</Link>
        <p class="case-note">{{ t('admin.user.title') }}</p>
        <h1>{{ account.name }}</h1>
        <p v-if="!editable" class="case-note">{{ t('admin.user.protected') }}</p>
        <section v-else class="admin-form" :aria-label="t('admin.user.profile')">
            <AutosaveField
                :url="url"
                name="name"
                :label="t('account.field.name')"
                :value="account.name"
                :maxlength="95"
            />
            <AutosaveField
                :url="url"
                name="username"
                :label="t('account.field.username')"
                :value="account.username"
                :maxlength="24"
            />
            <AutosaveField
                :url="url"
                name="email"
                :label="t('account.field.email')"
                :value="account.email"
                :maxlength="255"
            />
            <AutosaveSwitch
                :url="url"
                name="accept_friend_requests"
                :label="t('admin.user.accept_friends')"
                :value="settings.accept_friend_requests"
            />
            <AutosaveSwitch
                :url="url"
                name="share_gpx"
                :label="t('admin.user.share_gpx')"
                :value="settings.share_gpx"
            />
        </section>
        <dl class="admin-details">
            <div v-for="[key, label, value] in details" :key="key" :data-detail="key">
                <dt>{{ label }}</dt>
                <dd>{{ value }}</dd>
            </div>
        </dl>
        <h2>{{ t('admin.user.sign_ins') }}</h2>
        <p v-if="!sign_ins.length" class="case-note">{{ t('admin.user.no_sign_ins') }}</p>
        <ul v-else class="admin-sign-ins">
            <li v-for="(signIn, index) in sign_ins" :key="index">
                <strong>{{ signIn.name ?? t('admin.user.unnamed') }}</strong>
                <span>{{ t('admin.user.signed_in') }}: {{ moment(signIn.created_at) }}</span>
                <span>
                    {{ t('admin.user.last_used') }}:
                    {{ signIn.last_used_at ? moment(signIn.last_used_at) : t('admin.users.never') }}
                </span>
            </li>
        </ul>
        <p v-if="counts.sign_ins > sign_ins.length" class="case-note">
            {{ t('admin.user.more', { count: number(sign_ins.length) }) }}
        </p>

        <template v-if="editable">
            <h2>{{ t('admin.user.actions') }}</h2>
            <div class="admin-actions">
                <!-- By their place: the one that closed the account is the one that opens it, and keeps the focus. -->
                <button
                    v-for="({ action, label, danger }, place) in actionsOf(account)"
                    :key="place"
                    type="button"
                    class="btn"
                    :class="danger ? 'danger' : 'outline'"
                    :data-action="action"
                    :aria-disabled="actions?.waiting === action"
                    @click="actions?.run(action, account)"
                >
                    {{ label }}
                </button>
            </div>
            <!-- A new password ends the sign-ins: the lists and counts are asked for again. -->
            <AccountActions
                ref="actions"
                @replaced="router.reload({ only: ['account', 'counts', 'sign_ins'], ...behindTheDoor() })"
            />
        </template>
    </AdminShell>
</template>
