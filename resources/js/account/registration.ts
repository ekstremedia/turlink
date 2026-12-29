// ALTCHA v2 on registration only. The headless library needs neither access to the form nor interaction tracking.
import type { Challenge } from 'altcha/lib';
import workerUrl from 'altcha/workers/pbkdf2?url';

/** Request a new challenge on each press. Only the signup POST receives the resulting proof. */
export async function registrationProof(controller: AbortController): Promise<string> {
    const [response, { solveChallengeWorkers }] = await Promise.all([
        fetch('/api/auth/altcha', {
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        }),
        import('altcha/lib'),
    ]);
    if (!response.ok) throw new Error('No registration challenge');
    const { parameters, signature } = (await response.json()) as Challenge;
    // Bound the work on the device to the signup profile, even if the server sends unexpected parameters.
    if (
        typeof signature !== 'string' ||
        !signature ||
        parameters?.algorithm !== 'PBKDF2/SHA-256' ||
        parameters.cost !== 2000 ||
        parameters.keyLength !== 32 ||
        typeof parameters.keySignature !== 'string' ||
        !parameters.keySignature
    ) {
        throw new Error('Invalid registration challenge');
    }
    controller.signal.throwIfAborted();
    const challenge = { parameters, signature };
    const solution = await solveChallengeWorkers({
        challenge,
        controller,
        concurrency: Math.min(2, navigator.hardwareConcurrency || 1),
        createWorker: () => new Worker(workerUrl),
        timeout: 30_000,
    });
    if (!solution) throw new Error('Registration check interrupted');
    // The verifier does not need the worker's timing of this device.
    const { counter, derivedKey } = solution;
    return btoa(JSON.stringify({ challenge, solution: { counter, derivedKey } }));
}
