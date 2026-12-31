// The browser's side of passkeys (`resources/js/account/passkeys.ts`) against a stubbed `fetch` and
// `navigator.credentials`: how the server's JSON options become what the browser takes, what goes back as
// text, the CSRF header, the cancelled autofill request, and that every way a ceremony can fail is one
// reason the page has words for. A real authenticator over a real server is
// `tests/browser/passkeys.spec.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { confirmPassword } from '../../resources/js/account/confirm';
import {
    PasskeyError,
    addPasskey,
    approveAdminPasskey,
    autofillSupported,
    confirmWithPasskey,
    creationOptions,
    decode,
    encode,
    loginWithPasskey,
    passkeysSupported,
    requestOptions,
} from '../../resources/js/account/passkeys';

const path = (page: string) => `/en${page}`;

/** Bytes as an `ArrayBuffer`, the way a browser hands them over. */
const buffer = (...bytes: number[]) => new Uint8Array(bytes).buffer;
const bytesOf = (value: ArrayBuffer | ArrayBufferView) => [
    ...new Uint8Array(value instanceof ArrayBuffer ? value : value.buffer),
];

/** What the server sends to start adding a passkey (`passkeys::options`). */
const CREATION = {
    publicKey: {
        rp: { name: 'TurLink', id: 'turlink.no' },
        user: { id: encode(buffer(1, 2, 3)), name: 'mari@example.com', displayName: 'Mari Eksempel' },
        challenge: encode(buffer(250, 251, 252, 253)),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        timeout: 300000,
        excludeCredentials: [{ type: 'public-key', id: encode(buffer(9, 9)) }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        attestation: 'none',
    },
};

/** What the server sends to start a login (`passkey_sessions::options`). */
const REQUEST = {
    publicKey: {
        challenge: encode(buffer(7, 8, 9)),
        timeout: 300000,
        rpId: 'turlink.no',
        allowCredentials: [],
        userVerification: 'required',
    },
};

const SUMMARY = { id: 7, name: 'Passkey 1', created_at: '2026-12-17T12:00:00Z', last_used_at: null };

/** The credential a device gives `create`. */
function attestation() {
    return {
        id: 'AQID',
        rawId: buffer(1, 2, 3),
        type: 'public-key',
        response: { clientDataJSON: buffer(10, 11), attestationObject: buffer(12, 13, 14) },
    };
}

/** The credential a device gives `get`. */
function assertion(userHandle: ArrayBuffer | null = buffer(5, 5)) {
    return {
        id: 'AQID',
        rawId: buffer(1, 2, 3),
        type: 'public-key',
        response: {
            clientDataJSON: buffer(20),
            authenticatorData: buffer(21, 22),
            signature: buffer(23, 24, 25),
            userHandle,
        },
    };
}

/** A response of the stubbed server. */
const answer = (status: number, body: unknown = {}) =>
    ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    }) as Response;

let fetchStub: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;
let get: ReturnType<typeof vi.fn>;

/** The server answers these, in order, to the requests the helper sends. */
const serverSays = (...answers: Response[]) => answers.forEach((one) => fetchStub.mockResolvedValueOnce(one));
const sent = (index: number) => {
    const [url, init] = fetchStub.mock.calls[index] as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
};

beforeEach(() => {
    fetchStub = vi.fn();
    create = vi.fn();
    get = vi.fn();
    vi.stubGlobal('fetch', fetchStub);
    vi.stubGlobal('PublicKeyCredential', { isConditionalMediationAvailable: async () => true });
    Object.defineProperty(navigator, 'credentials', { value: { create, get }, configurable: true });
    document.cookie = 'XSRF-TOKEN=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
});
afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'credentials');
});

describe('base64url', () => {
    it('writes bytes without padding and with the url-safe alphabet', () => {
        expect(encode(buffer(251, 255, 190))).toBe('-_--');
        expect(encode(buffer(1))).toBe('AQ');
        expect(encode(buffer(1, 2))).toBe('AQI');
        expect(encode(buffer())).toBe('');
        expect(encode(null)).toBe('');
    });

    it('reads it back, with or without padding, whatever the length', () => {
        for (const bytes of [[], [1], [1, 2], [1, 2, 3], [250, 251, 252, 253], [255, 254, 253, 252, 251]]) {
            expect(bytesOf(decode(encode(buffer(...bytes))))).toEqual(bytes);
        }
        expect(bytesOf(decode('-_--'))).toEqual([251, 255, 190]);
    });
});

describe('the options the browser takes', () => {
    it('turns the ids and the challenge of a creation into bytes and leaves the rest as the server said', () => {
        const options = creationOptions(CREATION.publicKey);

        expect(bytesOf(options.challenge as ArrayBuffer)).toEqual([250, 251, 252, 253]);
        expect(bytesOf(options.user.id as ArrayBuffer)).toEqual([1, 2, 3]);
        expect(options.user.name).toBe('mari@example.com');
        expect(bytesOf(options.excludeCredentials![0]!.id as ArrayBuffer)).toEqual([9, 9]);
        expect(options.excludeCredentials![0]!.type).toBe('public-key');
        expect(options.rp).toEqual({ name: 'TurLink', id: 'turlink.no' });
        expect(options.authenticatorSelection).toEqual(CREATION.publicKey.authenticatorSelection);
        expect(options.attestation).toBe('none');
        expect(options.timeout).toBe(300000);
    });

    it('has nothing to exclude for an account without passkeys', () => {
        const { excludeCredentials: _, ...without } = CREATION.publicKey;

        expect(creationOptions(without).excludeCredentials).toBeUndefined();
    });

    it('turns the challenge of a login into bytes and names no credential', () => {
        const options = requestOptions(REQUEST.publicKey);

        expect(bytesOf(options.challenge as ArrayBuffer)).toEqual([7, 8, 9]);
        expect(options.allowCredentials).toEqual([]);
        expect(options.rpId).toBe('turlink.no');
        expect(options.userVerification).toBe('required');
    });
});

describe('what the browser can do', () => {
    it('knows a browser with WebAuthn from one without', () => {
        expect(passkeysSupported()).toBe(true);

        vi.stubGlobal('PublicKeyCredential', undefined);
        Reflect.deleteProperty(window, 'PublicKeyCredential');
        expect(passkeysSupported()).toBe(false);
    });

    it('is not supported with no credentials API either', () => {
        Object.defineProperty(navigator, 'credentials', { value: undefined, configurable: true });

        expect(passkeysSupported()).toBe(false);
    });

    it('offers autofill only where the browser says it can', async () => {
        expect(await autofillSupported()).toBe(true);

        vi.stubGlobal('PublicKeyCredential', { isConditionalMediationAvailable: async () => false });
        expect(await autofillSupported()).toBe(false);

        // An older browser has no such function, and one may throw.
        vi.stubGlobal('PublicKeyCredential', {});
        expect(await autofillSupported()).toBe(false);
        vi.stubGlobal('PublicKeyCredential', {
            isConditionalMediationAvailable: async () => {
                throw new Error('no');
            },
        });
        expect(await autofillSupported()).toBe(false);

        Reflect.deleteProperty(window, 'PublicKeyCredential');
        expect(await autofillSupported()).toBe(false);
    });
});

describe('adding a passkey', () => {
    it('asks the server, lets the device make it, and hands the answer back as text', async () => {
        serverSays(answer(200, CREATION), answer(201, { passkey: SUMMARY }));
        create.mockResolvedValueOnce(attestation());

        const passkey = await addPasskey(path);

        expect(passkey).toEqual(SUMMARY);
        expect(sent(0).url).toBe('/en/profile/passkeys/options');
        expect(sent(0).init.method).toBe('POST');
        expect(sent(0).headers).toMatchObject({ Accept: 'application/json', 'Content-Type': 'application/json' });
        // The device is given bytes, not text.
        const options = create.mock.calls[0]![0].publicKey;
        expect(bytesOf(options.challenge)).toEqual([250, 251, 252, 253]);
        expect(sent(1).url).toBe('/en/profile/passkeys');
        expect(sent(1).body).toEqual({
            credential: {
                id: 'AQID',
                rawId: 'AQID',
                type: 'public-key',
                response: { clientDataJSON: 'Cgs', attestationObject: 'DA0O' },
            },
        });
    });

    it('sends the name the person chose, and none when there is none', async () => {
        serverSays(answer(200, CREATION), answer(201, { passkey: SUMMARY }));
        create.mockResolvedValueOnce(attestation());

        await addPasskey(path, 'Pixel 9');

        expect(sent(1).body.name).toBe('Pixel 9');
    });

    it('sends the CSRF token the server keeps in a cookie, and none when there is no cookie', async () => {
        document.cookie = `XSRF-TOKEN=${encodeURIComponent('a b=c')}`;
        serverSays(answer(200, CREATION), answer(201, { passkey: SUMMARY }));
        create.mockResolvedValueOnce(attestation());
        await addPasskey(path);
        expect(sent(0).headers['X-XSRF-TOKEN']).toBe('a b=c');
        expect(sent(1).headers['X-XSRF-TOKEN']).toBe('a b=c');

        document.cookie = 'XSRF-TOKEN=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
        serverSays(answer(200, CREATION), answer(201, { passkey: SUMMARY }));
        create.mockResolvedValueOnce(attestation());
        await addPasskey(path);
        expect(sent(2).headers).not.toHaveProperty('X-XSRF-TOKEN');
    });

    it('is cancelled when the person cancels, and never asks the server to keep anything', async () => {
        serverSays(answer(200, CREATION));
        create.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' }));

        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'cancelled' });
        expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    it('is registered already when this device holds one of the account’s passkeys', async () => {
        serverSays(answer(200, CREATION));
        create.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'InvalidStateError' }));

        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'registered' });
        expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    it('is cancelled when the device gives nothing', async () => {
        serverSays(answer(200, CREATION));
        create.mockResolvedValueOnce(null);

        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'cancelled' });
    });

    it('is refused when the server refuses, at either step, with one reason', async () => {
        serverSays(answer(401));
        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'refused' });

        serverSays(answer(200, CREATION), answer(422, { errors: { credential: ['account.error.passkey'] } }));
        create.mockResolvedValueOnce(attestation());
        await expect(addPasskey(path)).rejects.toBeInstanceOf(PasskeyError);

        serverSays(answer(200, CREATION), answer(500));
        create.mockResolvedValueOnce(attestation());
        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'refused' });
    });

    it('is throttled on a 429, and offline when the server cannot be reached', async () => {
        serverSays(answer(429));
        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'throttled' });

        fetchStub.mockRejectedValueOnce(new TypeError('offline'));
        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'offline' });
    });
});

describe('logging in with a passkey', () => {
    it('asks at once from the button: no mediation, the answer as text, and the address to go to', async () => {
        serverSays(answer(200, REQUEST), answer(200, { redirect: '/en/profile' }));
        get.mockResolvedValueOnce(assertion());

        const redirect = await loginWithPasskey(path);

        expect(redirect).toBe('/en/profile');
        expect(sent(0).url).toBe('/en/login/passkey/options');
        const call = get.mock.calls[0]![0];
        expect(bytesOf(call.publicKey.challenge)).toEqual([7, 8, 9]);
        expect(call.mediation).toBeUndefined();
        expect(sent(1).url).toBe('/en/login/passkey');
        expect(sent(1).body).toEqual({
            credential: {
                id: 'AQID',
                rawId: 'AQID',
                type: 'public-key',
                response: { clientDataJSON: 'FA', authenticatorData: 'FRY', signature: 'FxgZ', userHandle: 'BQU' },
            },
        });
    });

    it('waits in the autofill with the page-owned signal when asked to', async () => {
        serverSays(answer(200, REQUEST), answer(200, { redirect: '/profile' }));
        get.mockResolvedValueOnce(assertion(null));
        const controller = new AbortController();

        await loginWithPasskey((page) => page, { conditional: true, signal: controller.signal });

        const call = get.mock.calls[0]![0];
        expect(call.mediation).toBe('conditional');
        expect(call.signal).toBe(controller.signal);
        // A device that gives no user handle sends none.
        expect(sent(1).body.credential.response.userHandle).toBeNull();
    });

    it('says "aborted" when the page cancels the wait itself, and "cancelled" when the person does', async () => {
        const controller = new AbortController();
        serverSays(answer(200, REQUEST));
        get.mockImplementationOnce(async () => {
            controller.abort();
            throw Object.assign(new Error('x'), { name: 'AbortError' });
        });
        await expect(loginWithPasskey(path, { conditional: true, signal: controller.signal })).rejects.toMatchObject({
            reason: 'aborted',
        });

        serverSays(answer(200, REQUEST));
        get.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
        await expect(loginWithPasskey(path)).rejects.toMatchObject({ reason: 'cancelled' });
    });

    it('is refused when the server refuses the answer, whatever its reason, and throttled on a 429', async () => {
        serverSays(answer(200, REQUEST), answer(422, { errors: { credential: ['account.error.passkey'] } }));
        get.mockResolvedValueOnce(assertion());
        await expect(loginWithPasskey(path)).rejects.toMatchObject({ reason: 'refused' });

        serverSays(answer(429));
        await expect(loginWithPasskey(path)).rejects.toMatchObject({ reason: 'throttled' });
        expect(get).toHaveBeenCalledTimes(1);

        serverSays(answer(200, REQUEST), answer(429));
        get.mockResolvedValueOnce(assertion());
        await expect(loginWithPasskey(path)).rejects.toMatchObject({ reason: 'throttled' });
    });

    it('says "banned" when the passkey was right and the account is closed', async () => {
        serverSays(answer(200, REQUEST), answer(422, { errors: { credential: ['account.error.banned'] } }));
        get.mockResolvedValueOnce(assertion());

        await expect(loginWithPasskey(path)).rejects.toMatchObject({ reason: 'banned' });
    });
});

describe('a recent sign-in before a passkey', () => {
    it('says "unconfirmed" on a 423 and asks the device for nothing', async () => {
        serverSays(answer(423, { message: 'account.error.confirm_again' }));

        await expect(addPasskey(path)).rejects.toMatchObject({ reason: 'unconfirmed' });
        expect(create).not.toHaveBeenCalled();
    });

    it('approves only through the separate admin approval routes in the current language', async () => {
        serverSays(answer(200, REQUEST), answer(200, {}));
        get.mockResolvedValueOnce(assertion());

        await approveAdminPasskey(path);

        expect([sent(0).url, sent(1).url]).toEqual(['/en/admin/confirm/approve/options', '/en/admin/confirm/approve']);
        expect(sent(1).body.credential.id).toBe('AQID');
    });

    it("confirms with a passkey on the profile's own two addresses", async () => {
        serverSays(answer(200, REQUEST), answer(200, {}));
        get.mockResolvedValueOnce(assertion());

        await confirmWithPasskey(path);

        expect([sent(0).url, sent(1).url]).toEqual([
            '/en/profile/confirm/passkey/options',
            '/en/profile/confirm/passkey',
        ]);
        expect(sent(1).body.credential.id).toBe('AQID');
    });

    it('can be told to stop waiting for the device', async () => {
        const controller = new AbortController();
        serverSays(answer(200, REQUEST));
        get.mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
            expect(signal).toBe(controller.signal);
            controller.abort();
            throw Object.assign(new Error('x'), { name: 'AbortError' });
        });

        await expect(confirmWithPasskey(path, controller.signal)).rejects.toMatchObject({ reason: 'aborted' });
        expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    it('sends the password with the CSRF token, and answers null once it is taken', async () => {
        document.cookie = 'XSRF-TOKEN=a%3D%3D';
        serverSays(new Response(null, { status: 204 }));

        await expect(confirmPassword(path, 'correct-horse')).resolves.toBeNull();

        expect(sent(0).url).toBe('/en/profile/confirm');
        expect(sent(0).body).toEqual({ password: 'correct-horse' });
        expect(fetchStub.mock.calls[0]![1].headers['X-XSRF-TOKEN']).toBe('a==');
    });

    it("answers the key of why not: the server's for the field, the limit, and one for anything else", async () => {
        for (const [response, key] of [
            [answer(422, { errors: { password: ['account.error.password_wrong'] } }), 'account.error.password_wrong'],
            [answer(429), 'account.error.throttled'],
            [answer(401), 'error.generic'],
            [answer(500), 'error.generic'],
            [answer(422, {}), 'error.generic'],
        ] as const) {
            serverSays(response);
            await expect(confirmPassword(path, 'x')).resolves.toBe(key);
        }

        fetchStub.mockRejectedValueOnce(new TypeError('offline'));
        await expect(confirmPassword(path, 'x')).resolves.toBe('error.generic');
    });
});
