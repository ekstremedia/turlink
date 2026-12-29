/** Signed, low-counter signup challenges for the disposable loopback apps used in Node tests. */
import assert from 'node:assert/strict';
import { createChallenge, pbkdf2, verifySolution } from 'altcha/lib';

const signing = {
    deriveKey: pbkdf2.deriveKey,
    hmacSignatureSecret: 'synthetic-challenge',
    hmacKeySignatureSecret: 'synthetic-key',
};

/** Give each registration attempt a fresh nonce, with the same work profile as TurLink. */
export async function signupChallenge() {
    return createChallenge({
        ...signing,
        algorithm: 'PBKDF2/SHA-256',
        cost: 2000,
        counter: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
    });
}

/** The client must solve the challenge from this loopback app without disclosing device timing. */
export async function checkSignupProof(encoded) {
    const { challenge, solution } = JSON.parse(Buffer.from(encoded, 'base64').toString());
    assert.deepEqual(Object.keys(solution).sort(), ['counter', 'derivedKey']);
    assert.ok((await verifySolution({ ...signing, challenge, solution })).verified);
}
