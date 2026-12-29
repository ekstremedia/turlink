// Keep the registration proof local. No external services or account fields are needed to run ALTCHA.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { registrationProof } from '../../resources/js/account/registration';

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
