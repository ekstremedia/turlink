// The browser's side of passkeys: the server's WebAuthn options (JSON, binary values as base64url without
// padding: `docs/passkeys.md`) become what `navigator.credentials` takes, and what it gives goes back as JSON.
//
// Nothing here holds a text: a failure is a `PasskeyError` with a reason, and the page says it in its own words
// (`account.error.passkey`, `account.error.passkey_exists`, `account.error.throttled`, `account.error.banned`, `error.generic`).
// Every reason but `aborted` is something to tell the person; `aborted` is the page's own doing (it cancelled the autofill
// request to start the button's).

/** Why a ceremony did not finish. */
export type PasskeyFailure =
    /** The server refused the answer (unknown, expired or reused ceremony, wrong origin, ...): one message for all. */
    | 'refused'
    /** The passkey was right, and an administrator has closed the account. */
    | 'banned'
    /** Adding: this device already holds a passkey of the account, so neither another try nor the password is the answer. */
    | 'registered'
    /** The person cancelled, the device timed out, or no authenticator could do it. */
    | 'cancelled'
    /** No answer came: the connection is gone. */
    | 'offline'
    /** Too many tries from this address. */
    | 'throttled'
    /** Adding asks who it is again: the last sign-in is too long ago (the server's `423`). */
    | 'unconfirmed'
    /** The page stopped the request itself. */
    | 'aborted';

/**
 * What `addPasskey` and `loginWithPasskey` throw: the one reason the ceremony did not finish, and no text. The
 * server's answer and the browser's own error are deliberately not carried (`refused` says the same for every
 * server refusal but a closed account's), so a page cannot show more than the server meant to tell.
 */
export class PasskeyError extends Error {
    constructor(readonly reason: PasskeyFailure) {
        super(reason);
        this.name = 'PasskeyError';
    }
}

/** A passkey as the profile lists it (`Passkey::summary`). */
export interface PasskeySummary {
    id: number;
    name: string;
    created_at: string;
    last_used_at: string | null;
}

/** The address of a page-relative route in the page's language (`useI18n().path`). */
type Path = (page: string) => string;

/** Whether this browser can make and use passkeys at all: with it missing, the page shows neither button nor section. */
export function passkeysSupported(): boolean {
    return typeof window !== 'undefined' && 'PublicKeyCredential' in window && Boolean(navigator.credentials);
}

/** Whether the email field can offer the saved passkeys in its autofill (`autocomplete="... webauthn"`). */
export async function autofillSupported(): Promise<boolean> {
    if (!passkeysSupported()) return false;
    try {
        return (await PublicKeyCredential.isConditionalMediationAvailable?.()) === true;
    } catch {
        return false;
    }
}

const ALPHABET = /[-_]/g;

/** `base64url` text (no padding) to the bytes it stands for. */
export function decode(text: string): ArrayBuffer {
    const base64 = text.replace(ALPHABET, (character) => (character === '-' ? '+' : '/'));
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes.buffer;
}

/** Bytes as `base64url` text without padding. */
export function encode(buffer: ArrayBuffer | null | undefined): string {
    if (!buffer) return '';
    let binary = '';
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The members of a WebAuthn options object that name a credential by id: each id is bytes, not text. */
interface Descriptor {
    id: string;
    type: PublicKeyCredentialType;
    transports?: AuthenticatorTransport[];
}

const descriptors = (list: Descriptor[] | undefined) =>
    list?.map((item) => ({ ...item, id: decode(item.id) }) as PublicKeyCredentialDescriptor);

/** The server's creation options as `navigator.credentials.create` takes them. */
export function creationOptions(json: Record<string, any>): PublicKeyCredentialCreationOptions {
    return {
        ...json,
        challenge: decode(json.challenge),
        user: { ...json.user, id: decode(json.user.id) },
        excludeCredentials: descriptors(json.excludeCredentials),
    } as PublicKeyCredentialCreationOptions;
}

/** The server's request options as `navigator.credentials.get` takes them. */
export function requestOptions(json: Record<string, any>): PublicKeyCredentialRequestOptions {
    return {
        ...json,
        challenge: decode(json.challenge),
        allowCredentials: descriptors(json.allowCredentials),
    } as PublicKeyCredentialRequestOptions;
}

/** What the server wants of a finished registration: the ids, the client data and the attestation, as text. */
function attestationJson(credential: PublicKeyCredential) {
    const response = credential.response as AuthenticatorAttestationResponse;
    return {
        id: credential.id,
        rawId: encode(credential.rawId),
        type: credential.type,
        response: {
            clientDataJSON: encode(response.clientDataJSON),
            attestationObject: encode(response.attestationObject),
        },
    };
}

/** What the server wants of a finished login: the ids, the client data, the signature and who it was for. */
function assertionJson(credential: PublicKeyCredential) {
    const response = credential.response as AuthenticatorAssertionResponse;
    return {
        id: credential.id,
        rawId: encode(credential.rawId),
        type: credential.type,
        response: {
            clientDataJSON: encode(response.clientDataJSON),
            authenticatorData: encode(response.authenticatorData),
            signature: encode(response.signature),
            userHandle: response.userHandle ? encode(response.userHandle) : null,
        },
    };
}

/** The CSRF token the server keeps in a cookie for scripts (`PreventRequestForgery`), as Axios would send it back. */
export function csrfToken(): string | null {
    const cookie = document.cookie.split('; ').find((entry) => entry.startsWith('XSRF-TOKEN='));
    return cookie ? decodeURIComponent(cookie.slice('XSRF-TOKEN='.length)) : null;
}

/** A JSON request to the server and the JSON it answers; a refusal is thrown as the reason the page can say. */
async function post<T>(url: string, body?: unknown): Promise<T> {
    const token = csrfToken();
    let response: Response;
    try {
        response = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                ...(token ? { 'X-XSRF-TOKEN': token } : {}),
            },
            body: JSON.stringify(body ?? {}),
        });
    } catch {
        throw new PasskeyError('offline');
    }
    if (response.status === 429) throw new PasskeyError('throttled');
    if (response.status === 423) throw new PasskeyError('unconfirmed');
    if (!response.ok) {
        // The one refusal with words of its own: the passkey was right and the account is closed.
        const closed = (await response.text().catch(() => '')).includes('account.error.banned');
        throw new PasskeyError(closed ? 'banned' : 'refused');
    }
    return (await response.json()) as T;
}

/** Runs `ask` (a call of `navigator.credentials`) and turns a cancelled or failed one into a `PasskeyError`. */
async function ask(call: () => Promise<Credential | null>, signal?: AbortSignal): Promise<PublicKeyCredential> {
    try {
        const credential = await call();
        if (credential) return credential as PublicKeyCredential;
    } catch (error) {
        if (error instanceof PasskeyError) throw error;
        // NotAllowedError (cancelled or timed out), AbortError, ...
    }
    throw new PasskeyError(signal?.aborted ? 'aborted' : 'cancelled');
}

/**
 * Adds a passkey to the signed-in account: asks the server for options, lets the device make the credential
 * (fingerprint, face or PIN) and hands the answer back. Resolves with the passkey as the profile lists it.
 */
export async function addPasskey(path: Path, name?: string): Promise<PasskeySummary> {
    const { publicKey } = await post<{ publicKey: Record<string, any> }>(path('/profile/passkeys/options'));
    const credential = await ask(() =>
        navigator.credentials.create({ publicKey: creationOptions(publicKey) }).catch((error: unknown) => {
            // What the browser answers when an authenticator holds one of `excludeCredentials`.
            throw (error as Error)?.name === 'InvalidStateError' ? new PasskeyError('registered') : error;
        }),
    );
    const { passkey } = await post<{ passkey: PasskeySummary }>(path('/profile/passkeys'), {
        credential: attestationJson(credential),
        ...(name ? { name } : {}),
    });
    return passkey;
}

/** The two requests of a ceremony that signs a challenge, at `at` and `at/options`, and the server's answer. */
async function signed<T>(
    path: Path,
    at: string,
    { conditional = false, signal }: { conditional?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
    const { publicKey } = await post<{ publicKey: Record<string, any> }>(path(`${at}/options`));
    const credential = await ask(
        () =>
            navigator.credentials.get({
                publicKey: requestOptions(publicKey),
                ...(conditional ? { mediation: 'conditional' as const } : {}),
                signal,
            }),
        signal,
    );
    return post<T>(path(at), { credential: assertionJson(credential) });
}

/**
 * Logs in with a passkey. `conditional` waits in the email field's autofill (no dialog until the person
 * picks a passkey there, and `signal` cancels the wait); without it the browser asks at once, which is what
 * the button does. Resolves with the address to go to.
 *
 * `at` is where the two requests of the ceremony go: the login page's, or `/admin/confirm/passkey`, where a
 * signed-in administrator confirms with the same kind of answer.
 */
export async function loginWithPasskey(
    path: Path,
    {
        conditional = false,
        signal,
        at = '/login/passkey',
    }: { conditional?: boolean; signal?: AbortSignal; at?: string } = {},
): Promise<string> {
    const { redirect } = await signed<{ redirect: string }>(path, at, { conditional, signal });
    return redirect;
}

/**
 * Says who the signed-in person is with one of the account's passkeys, so that another can be added. `signal`
 * takes the device's question away again.
 */
export async function confirmWithPasskey(path: Path, signal?: AbortSignal): Promise<void> {
    await signed(path, '/profile/confirm/passkey', { signal });
}
