// What a signed-in walker sends about a published route: a copy of it into their own library (the panel's menu) or a report (its
// messages). Who they are is asked again at each write, and nothing is sent for somebody else than the page was drawn for.
import type { I18n } from '../i18n';

/** Their session, or an error where it is another's by now or the routes may not be asked for (a walk begun in another tab). */
export async function contributor(viewer: number | undefined, may: () => Promise<boolean>, lifetime: AbortController) {
    const { libraryAccount } = await import('../route-library/account');
    const session = await libraryAccount(lifetime.signal, () => lifetime.abort());
    if (!session || session.id !== viewer || !(await may())) throw new Error();
    return session;
}

/** Why a write did not go through: the route has changed or is gone, or it may be tried again. */
export const refusalOf = (status: number, { t }: I18n): string =>
    t([404, 409, 412].includes(status) ? 'routes.community.changed' : 'routes.community.failed');
