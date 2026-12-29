// Keep the registration proof local. No external services or account fields are needed to run ALTCHA.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { availableUsername, registrationProof } from '../../resources/js/account/registration';

const solve = vi.hoisted(() => vi.fn<typeof import('altcha/lib').solveChallengeWorkers>());
vi.mock('altcha/lib', () => ({ solveChallengeWorkers: solve }));
const request = vi.fn<typeof fetch>();
const parameters = {
    algorithm: 'PBKDF2/SHA-256',
    cost: 2000,
    keyLength: 32,
    keySignature: 'synthetic-key',
    keyPrefix: 'de',
    salt: 'ab',
    nonce: 'cd',
};
const challenge = { parameters, signature: 'synthetic' };
const solution = { counter: 7, derivedKey: 'de01' };

beforeEach(() => {
    vi.stubGlobal('fetch', request.mockReset());
    solve.mockReset();
});

afterEach(() => vi.unstubAllGlobals());

describe('the registration check', () => {
    it('asks only our site without sending cookies, a referrer or form data, and returns just the proof', async () => {
        request.mockResolvedValueOnce(Response.json({ ...challenge, extra: 'ignored' }));
        solve.mockResolvedValueOnce({ ...solution, time: 143 });
        const controller = new AbortController();
        const proof = await registrationProof(controller);
        expect(request).toHaveBeenCalledExactlyOnceWith('/api/auth/altcha', {
            cache: 'no-store',
            credentials: 'omit',
            mode: 'same-origin',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            signal: expect.any(AbortSignal),
        });
        expect(solve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ challenge, controller }));
        expect(JSON.parse(atob(proof))).toEqual({ challenge, solution });
    });

    it('starts no worker when the challenge is refused, unsigned or unsupported', async () => {
        for (const response of [
            new Response(null, { status: 429 }),
            Response.json({ parameters }),
            Response.json({ ...challenge, parameters: { ...parameters, algorithm: 'unsupported' } }),
            Response.json({ ...challenge, parameters: { ...parameters, cost: 2001 } }),
            Response.json({ ...challenge, parameters: { ...parameters, keyLength: 64 } }),
            Response.json({ ...challenge, parameters: { ...parameters, keySignature: undefined } }),
        ]) {
            request.mockResolvedValueOnce(response);
            await expect(registrationProof(new AbortController())).rejects.toThrow();
        }
        expect(solve).not.toHaveBeenCalled();
    });

    it('produces no payload after the page closed or a worker timed out', async () => {
        request.mockResolvedValueOnce(Response.json(challenge)).mockResolvedValueOnce(Response.json(challenge));
        const controller = new AbortController();
        const pending = registrationProof(controller);
        controller.abort();
        await expect(pending).rejects.toThrow();
        expect(solve).not.toHaveBeenCalled();

        solve.mockResolvedValueOnce(null);
        await expect(registrationProof(new AbortController())).rejects.toThrow();
    });
});

describe('registration username suggestions', () => {
    it.each([
        ['aasenord', 'aasenord'],
        ['aasenord', 'aasenord0482'],
        ['abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrst9854'],
    ])('sends only %s and a fresh proof in the POST body and accepts %s', async (candidate, username) => {
        request.mockResolvedValueOnce(Response.json(challenge)).mockResolvedValueOnce(Response.json({ username }));
        solve.mockResolvedValueOnce(solution);
        await expect(availableUsername(candidate, new AbortController())).resolves.toBe(username);
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenNthCalledWith(1, '/api/auth/altcha', expect.any(Object));
        expect(request).toHaveBeenNthCalledWith(2, '/api/auth/username', {
            method: 'POST',
            cache: 'no-store',
            credentials: 'omit',
            mode: 'same-origin',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            signal: expect.any(AbortSignal),
            body: JSON.stringify({ username: candidate, altcha: btoa(JSON.stringify({ challenge, solution })) }),
        });
    });

    it('never sends names, addresses, invalid candidates or a check without a solution', async () => {
        for (const candidate of ['Åse Nord', 'test@example.com', 'aa', 'a'.repeat(25)]) {
            await expect(availableUsername(candidate, new AbortController())).rejects.toThrow();
        }
        expect(request).not.toHaveBeenCalled();
        request.mockResolvedValueOnce(Response.json(challenge));
        solve.mockResolvedValueOnce(null);
        await expect(availableUsername('aasenord', new AbortController())).rejects.toThrow();
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('rejects a refusal or an unrelated, malformed or overlong username', async () => {
        for (const response of [
            new Response(null, { status: 429 }),
            Response.json({ username: 'anothername' }),
            Response.json({ username: 'aasenord123' }),
            Response.json({ username: 'aasenord12345' }),
            Response.json({ username: 'aasenord１２３４' }),
            Response.json({ username: 'aasenord+123' }),
            Response.json({ username: ['aasenord'] }),
        ]) {
            request.mockResolvedValueOnce(Response.json(challenge)).mockResolvedValueOnce(response);
            solve.mockResolvedValueOnce(solution);
            await expect(availableUsername('aasenord', new AbortController())).rejects.toThrow();
        }
    });
});
