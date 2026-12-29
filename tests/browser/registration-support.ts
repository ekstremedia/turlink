/** Fresh signup proofs for the disposable browser fixtures that post directly to the app. */
import { expect, type Page } from '@playwright/test';
import { solveRegistration } from '../../bin/agent/registration';

/** Request a challenge from this page's app without following redirects to another service. */
export async function signupProof(page: Page): Promise<string> {
    const challenge = await page.request.get('/api/auth/altcha', { maxRedirects: 0 });
    expect(challenge.status()).toBe(200);
    return solveRegistration(await challenge.json());
}
