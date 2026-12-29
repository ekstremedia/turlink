// What the pages of `/admin` share: the account as the server sends it, and how its moments are written. Days are
// Norwegian in the panel (the server counts by them), so its dates are too, wherever the administrator sits.
import { useI18n } from './i18n';
import type { IconName } from './icons';

/** An account as a row of the users table and as the head of its own page (`handlers/admin/users.rs`). */
export interface Account {
    id: number;
    name: string;
    username: string;
    email: string;
    created_at: string;
    last_seen_at: string | null;
    trips: number;
    status: 'open' | 'admin' | 'banned';
}

/** Whether the panel may change the account. It never changes an administrator's, one's own included (`users::editable`). */
export const isEditable = (account: Account) => account.status !== 'admin';

/** What can be done to an account besides editing it (`AccountActions.vue`). */
export type AccountAction = 'password' | 'sign-out' | 'ban' | 'unban' | 'delete';

interface Choice {
    action: AccountAction;
    label: string;
    icon: IconName;
    /** It takes something from the person that is not simply given back. */
    danger?: boolean;
}

/** The actions an account has now, in the order its page and its row's menu offer them. */
export function useAccountActions() {
    const { t } = useI18n();

    return (account: Account): Choice[] => {
        if (!isEditable(account)) return [];
        return [
            { action: 'password', label: t('admin.user.new_password'), icon: 'key-round' },
            { action: 'sign-out', label: t('admin.user.sign_out'), icon: 'log-out' },
            account.status === 'banned'
                ? { action: 'unban', label: t('admin.user.unban'), icon: 'lock-keyhole' }
                : { action: 'ban', label: t('admin.user.ban'), icon: 'ban', danger: true },
            { action: 'delete', label: t('admin.user.delete'), icon: 'trash-2', danger: true },
        ];
    };
}

/** Writes a moment as a day, or as a day and the time. */
export function useAdminDates() {
    const { date } = useI18n();
    const timeZone = 'Europe/Oslo';

    return {
        day: (value: string) => date(value, { dateStyle: 'medium', timeZone }),
        moment: (value: string) => date(value, { dateStyle: 'medium', timeStyle: 'short', timeZone }),
    };
}
