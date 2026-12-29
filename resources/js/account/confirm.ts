// The password, asked for again in the profile's dialog before a passkey is added (`confirmations::store`). A plain
// request and no Inertia visit: the page stays as it is, and the new passkey follows on the same press.
import { csrfToken } from './passkeys';

/**
 * Sends the password. Answers `null` once the server has taken it, else the key of the text that says why not: one
 * of the server's own for the field, or `error.generic` for anything else.
 */
export async function confirmPassword(path: (page: string) => string, password: string): Promise<string | null> {
    const token = csrfToken();
    try {
        const response = await fetch(path('/profile/confirm'), {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                ...(token ? { 'X-XSRF-TOKEN': token } : {}),
            },
            body: JSON.stringify({ password }),
        });
        if (response.ok) return null;
        if (response.status === 429) return 'account.error.throttled';
        if (response.status !== 422) return 'error.generic';
        const { errors } = (await response.json()) as { errors?: { password?: string[] } };
        return errors?.password?.[0] ?? 'error.generic';
    } catch {
        return 'error.generic';
    }
}
