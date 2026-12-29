// ALTCHA v2 on registration only. The headless library needs neither access to the form nor interaction tracking.
import type { Challenge } from 'altcha/lib';
import workerUrl from 'altcha/workers/pbkdf2?url';

/** Neither the challenge nor the availability check needs to know the browser's session or previous page. */
function anonymousRequest(controller: AbortController): RequestInit {
    return {
        cache: 'no-store',
        credentials: 'omit',
        mode: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    };
}

/** Each username check and each registration takes a separate, single-use proof. */
export async function registrationProof(controller: AbortController): Promise<string> {
    const [response, { solveChallengeWorkers }] = await Promise.all([
        fetch('/api/auth/altcha', anonymousRequest(controller)),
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

/** Check only the proposed handle. A taken one may come back with four digits in the space left for them. */
export async function availableUsername(username: string, controller: AbortController): Promise<string> {
    if (!/^[a-z0-9]{3,24}$/.test(username)) throw new Error('Invalid username candidate');
    const altcha = await registrationProof(controller);
    controller.signal.throwIfAborted();
    const response = await fetch('/api/auth/username', {
        ...anonymousRequest(controller),
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, altcha }),
    });
    if (response.status !== 200) throw new Error('No username suggestion');
    const { username: suggestion } = (await response.json()) as { username?: unknown };
    if (suggestion === username) return username;
    const prefix = username.slice(0, 20);
    if (
        typeof suggestion === 'string' &&
        suggestion.startsWith(prefix) &&
        /^[0-9]{4}$/.test(suggestion.slice(prefix.length))
    ) {
        return suggestion;
    }
    throw new Error('Unexpected username suggestion');
}
