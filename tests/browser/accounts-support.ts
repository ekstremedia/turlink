// How a spec makes an account: through the real form, each from an address of its own. Registering is limited to 20 an hour
// for an address, and the whole suite runs from one; the server takes the address from `X-Forwarded-For` when the request
// comes over the loopback (`src/app.rs`, `trust_proxies`). `tests/accounts.rs` proves the limit itself.
import { expect, test, type Page } from '@playwright/test';

export const PASSWORD = 'correct horse battery';
const run = Date.now().toString(36);
let made = 0;

/** The three blocks kept for documentation (RFC 5737): 768 addresses that are nobody's. */
const BLOCKS = ['192.0.2', '198.51.100', '203.0.113'];

/**
 * The address a worker registers its `made`th account from. Each of 32 workers has every 32nd address, so no two workers
 * hand out the same one, and a worker has 24 before it repeats.
 */
export function documentationAddress(worker: number, made: number) {
    const index = (worker % 32) + 32 * (made % 24);
    return `${BLOCKS[Math.floor(index / 256)]}.${index % 256}`;
}

/** Who to register; what is left out is made up, with a username no other test has (at most 24 characters). */
export interface Someone {
    name?: string;
    username?: string;
    /** The language prefix of the site (`/es`), for a form in another language than Bokmål. */
    prefix?: string;
}

/**
 * Registers an account through the form and leaves the page signed in (the device keeps the hint). `texts` reads a text of
 * the form's language. Every later request of the context carries the address too. Returns the username.
 */
export async function register(page: Page, texts: (key: string) => string, someone: Someone = {}) {
    const worker = test.info().workerIndex;
    await page.context().setExtraHTTPHeaders({ 'X-Forwarded-For': documentationAddress(worker, made) });
    const { name = 'Kari Kartleser', username = `t${run}${made.toString(36)}w${worker}`, prefix = '' } = someone;
    made++;
    await page.goto(`${prefix}/opprett-konto`);
    // Set the chosen username first so leaving the name does not start an unnecessary availability check.
    await page.getByLabel(texts('account.field.username'), { exact: true }).fill(username);
    await page.getByLabel(texts('account.field.name'), { exact: true }).fill(name);
    await page.getByLabel(texts('account.field.email'), { exact: true }).fill(`${username}@example.com`);
    // Exact: the show-password button is named "Show password" and also contains the field's label.
    await page.getByLabel(texts('account.field.password'), { exact: true }).fill(PASSWORD);
    const terms = page.locator('input[name="terms_version"]');
    if (await terms.count()) await terms.check();
    await page.getByRole('button', { name: texts('account.register.submit') }).click();
    // The password's hash takes a whole core by design, and on a busy machine it waits for one.
    await expect(page).toHaveURL(`${prefix}/profil`, { timeout: 30_000 });
    return username;
}
