// An administrator for the specs that need the panel: an account made through the real form, made one with the
// command that does it, and through the door of `/admin`. It needs the suite's throwaway database
// (`readMarker`: `admin:grant` needs its address).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { readMarker } from './database';

const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => {
    const text = nb[key];
    if (text === undefined) throw new Error(`no text ${key} in nb`);
    return text;
};

/** Makes an account an administrator, with the command that does it. */
export function grant(username: string, database = readMarker()!.url) {
    execFileSync('target/release/turlink-web', ['admin:grant', username], {
        env: { ...process.env, DATABASE_URL: database },
    });
}

/**
 * Registers an account through the form, makes it an administrator and opens the door of `/admin`. A spec with a
 * server of its own passes that server's database.
 */
export async function administrator(page: Page, database = readMarker()!.url) {
    const username = await register(page, t, { name: 'Ada Administrator' });

    grant(username, database);
    // Registration uses a unique external address. Open the panel from the actual local browser.
    await page.context().setExtraHTTPHeaders({});
    await page.goto('/admin');
    await expect(page).toHaveURL('/admin');
    return { username, email: `${username}@example.com` };
}
