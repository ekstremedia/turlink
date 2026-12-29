// The hint, the remembered id and the generation that every login and logout makes bigger (`resources/js/account.ts`). The map
// page reads them to tell whether the answer of `/account/me` that came back is still about the person who is signed in.
import { beforeEach, describe, expect, it } from 'vite-plus/test';
import { accountGeneration, rememberAccount, rememberAccountId, rememberedAccountId } from '../../resources/js/account';

beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.account;
});

describe('the generation of the signed-in account', () => {
    it('starts at 0 and grows with every login and every logout, in any tab', () => {
        expect(accountGeneration()).toBe(0);
        rememberAccount(true);
        expect(accountGeneration()).toBe(1);
        rememberAccount(false);
        expect(accountGeneration()).toBe(2);
    });

    it('does not grow when a page only says again what is true (every account page sets the hint on load)', () => {
        rememberAccount(true);
        const before = accountGeneration();
        rememberAccount(true);
        rememberAccount(true);
        expect(accountGeneration()).toBe(before);
        rememberAccount(false);
        const after = accountGeneration();
        rememberAccount(false);
        expect(accountGeneration()).toBe(after);
    });

    it('grows when the login or register page forgets an id that was remembered, and not when there was none', () => {
        rememberAccount(true);
        rememberAccountId(null);
        const none = accountGeneration();
        rememberAccountId(null);
        expect(accountGeneration()).toBe(none);

        rememberAccountId(7);
        // The map page writing the answer it confirmed is not a change of account.
        expect(accountGeneration()).toBe(none);
        rememberAccountId(null);
        expect(accountGeneration()).toBe(none + 1);
    });

    it('makes a logout and a login as someone else tell apart from nothing having happened', () => {
        rememberAccount(true);
        rememberAccountId(7);
        const sent = accountGeneration();

        rememberAccount(false);
        rememberAccount(true);
        // The hint is set again and nobody's id is written yet: the same as before, but for the generation.
        expect(rememberedAccountId()).toBeNull();
        expect(accountGeneration()).not.toBe(sent);
    });
});
