/** ALTCHA for the local Node clients, including the disposable browser fixtures that use the API directly. */
import type { Challenge } from 'altcha/lib';

/** Solve only TurLink's signed signup profile. A stopped caller never continues to registration. */
export async function solveRegistration(challenge: Challenge, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const parameters = challenge?.parameters;
    if (
        parameters?.algorithm !== 'PBKDF2/SHA-256' ||
        parameters.cost !== 2000 ||
        parameters.keyLength !== 32 ||
        ![challenge.signature, parameters.keySignature].every(
            (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
        ) ||
        ![parameters.keyPrefix, parameters.nonce, parameters.salt].every(
            (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value),
        )
    ) {
        throw new Error('Unsupported signup challenge.');
    }
    // Loaded here so that a checkout missing the package still starts the MCP server.
    const { pbkdf2, solveChallenge } = await import('altcha/lib');
    signal?.throwIfAborted();
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
        const solution = await solveChallenge({ challenge, controller, deriveKey: pbkdf2.deriveKey, timeout: 15_000 });
        signal?.throwIfAborted();
        if (!solution) throw new Error('Signup challenge timed out.');
        const { counter, derivedKey } = solution;
        return Buffer.from(JSON.stringify({ challenge, solution: { counter, derivedKey } })).toString('base64');
    } finally {
        signal?.removeEventListener('abort', stop);
    }
}
