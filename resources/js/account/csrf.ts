/** The CSRF token the server keeps in a cookie for scripts (`PreventRequestForgery`), as Axios would send it back. */
export function csrfToken(): string | null {
    const cookie = document.cookie.split('; ').find((entry) => entry.startsWith('XSRF-TOKEN='));
    return cookie ? decodeURIComponent(cookie.slice('XSRF-TOKEN='.length)) : null;
}
