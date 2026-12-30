/** Local web sessions for isolated agent browsers. No database access or application-side login shortcut. */
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { checkServedBuild } from '../../tests/browser/served-build.ts';
import { solveRegistration } from './registration.ts';

const loopbackAgent = new Agent({ proxyEnv: null });

/** How long the local app has to answer a request, in ms: a busy machine can stall for seconds. */
export const requestLimit = 15_000;

/** Check again on each call. A long-running MCP client can outlive a change of checkout or .env. */
export function workspace() {
    const [kind, url] = execFileSync('bash', ['-c', '. bin/lib/workspace.sh; workspace_kind; read_env APP_URL'], {
        encoding: 'utf8',
    }).split('\n');
    return { kind, origin: kind === 'DEV' ? loopbackOrigin(stackSetting('APP_URL') || url) : undefined };
}

/**
 * What the Docker stack gives the app in its environment, which wins over `.env` for the app and so for its tools:
 * `APP_URL` is the published address and follows `APP_PORT`, while the server listens on `SERVER_PORT` inside the
 * container. Outside a container the caller's environment is never read: it could hold another site's settings.
 */
function stackSetting(name) {
    return existsSync('/.dockerenv') ? process.env[name] : undefined;
}

/** The port of this machine on which the app at `origin` listens. */
export function listenerPort(origin) {
    return Number(stackSetting('SERVER_PORT') || new URL(origin).port);
}

function loopbackOrigin(url) {
    const match = /^http:\/\/(localhost|127\.0\.0\.1):([1-9]\d{3,4})\/?$/.exec(url);
    const port = Number(match?.[2]);
    if (port >= 1024 && port <= 65535) return new URL(url).origin;
}

/** A safe diagnostic for callers that cannot display HTTP bodies or headers. */
export class LocalSessionError extends Error {
    /** A fixed diagnostic and, when known, the status of the refused response. */
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

/** Only the parsed wait time from a 429 response may appear in a partial result. */
export class LocalThrottle extends LocalSessionError {
    /** Convert Retry-After seconds or an HTTP date into fixed, local advice. */
    constructor(header) {
        const seconds = /^\d{1,8}$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000);
        super(
            Number.isFinite(seconds) && seconds >= 0
                ? `Local TurLink throttled the request (HTTP 429). Retry after ${seconds} seconds.`
                : 'Local TurLink throttled the request (HTTP 429). Wait for the rate limit to reset before retrying.',
            429,
        );
    }
}

/** Pin the socket to loopback even with a proxy or custom resolver. HTTP requests never follow redirects. */
async function localRequest(
    origin,
    path,
    { form, cookie, json, checkServer, signal, method = form ? 'POST' : 'GET' } = {},
) {
    if (!origin || loopbackOrigin(origin) !== origin) throw new LocalSessionError('Expected a pinned loopback origin.');
    const { host } = new URL(origin);
    const headers = { Host: host, Accept: path === '/rediger-kart' ? 'text/html' : 'application/json' };
    const body = form ? new URLSearchParams(form).toString() : json === undefined ? undefined : JSON.stringify(json);
    if (body !== undefined) {
        headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
        headers['Content-Length'] = Buffer.byteLength(body);
    }
    if (cookie) headers.Cookie = cookie;
    if (method !== 'GET') {
        headers['Sec-Fetch-Site'] = 'same-origin';
        headers.Origin = origin;
    }
    const maxBytes = path.startsWith('/account/') ? 2 * 1024 * 1024 : 65536;
    // Check after all state writes and serialization, immediately before opening the connection.
    // A stopped caller opens none, and asks no program who listens.
    signal?.throwIfAborted();
    await checkServer?.(origin, { openingRequest: true, signal });
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const req = request({
            agent: loopbackAgent,
            hostname: '127.0.0.1',
            port: listenerPort(origin),
            path,
            headers,
            method,
            signal: AbortSignal.any([AbortSignal.timeout(requestLimit), ...(signal ? [signal] : [])]),
        });
        const disconnected = (status) =>
            reject(
                new LocalSessionError('Local TurLink did not finish the request within the connection limits.', status),
            );
        let responseStatus;
        req.on('error', () => disconnected(responseStatus));
        req.on('close', () => {
            if (responseStatus === undefined) disconnected();
        });
        req.on('upgrade', (_res, socket) => {
            reject(new LocalSessionError('Local TurLink attempted to upgrade the HTTP connection.'));
            socket.destroy();
        });
        req.on('response', (res) => {
            const status = res.statusCode;
            responseStatus = status;
            const chunks = [];
            let bytes = 0;
            res.on('error', () => disconnected(status));
            res.on('close', () => {
                if (!res.complete) disconnected(status);
            });
            const stop = (message) => {
                reject(new LocalSessionError(message, status));
                res.destroy();
            };
            if (status === 429) {
                reject(new LocalThrottle(res.headers['retry-after']));
                res.destroy();
                return;
            }
            if (status >= 300 && status < 400 && res.headers.location) {
                const target = URL.parse(res.headers.location, origin);
                if (target?.origin !== origin || target.username || target.password)
                    return stop('Local TurLink attempted to redirect to a different origin.');
            }
            res.on('data', (chunk) => {
                bytes += chunk.length;
                if (bytes > maxBytes) return stop('Local TurLink returned an oversized response.');
                chunks.push(chunk);
            });
            res.on('end', () =>
                resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
            );
        });
        req.end(body);
    });
}

function parseJson(body, status) {
    try {
        return JSON.parse(body);
    } catch {
        throw new LocalSessionError('Local TurLink did not return valid JSON.', status);
    }
}

/**
 * Send JSON using a verified session, limited to the pinned origin’s account routes.
 * @param {string} origin
 * @param {{ origin: string, cookie: string, accountId: number, checkServer?: (origin: string, options?: { openingRequest?: boolean, signal?: AbortSignal }) => Promise<void>, signal?: AbortSignal }} session
 * @param {string} path
 * @param {{ method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', json?: Record<string, unknown> }} [options]
 */
export async function accountJson(origin, session, path, { method = 'GET', json } = {}) {
    const target = URL.parse(path, origin);
    if (
        !target ||
        target.origin !== origin ||
        !target.pathname.startsWith('/account/') ||
        target.username ||
        target.password ||
        target.hash ||
        session.origin !== origin ||
        !session.cookie ||
        !Number.isSafeInteger(session.accountId) ||
        session.accountId < 1 ||
        !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
        (method === 'GET' && json !== undefined)
    )
        throw new LocalSessionError('Expected a same-origin account request with a verified session.');
    const { status, body } = await localRequest(origin, target.pathname + target.search, {
        method,
        json,
        cookie: session.cookie,
        checkServer: session.checkServer,
        signal: session.signal,
    });
    if (status >= 300 && status < 400) throw new LocalSessionError('Local TurLink redirected the account request.');
    return { status, data: body ? parseJson(body, status) : undefined };
}

/** A healthy local account endpoint recognises an anonymous request before we send any credentials. */
export async function ready(origin, { strict = false, signal } = {}) {
    try {
        const guest = await localRequest(origin, '/account/me', { signal });
        return guest.status === 401 && JSON.parse(guest.body).message === 'api.error.unauthenticated';
    } catch (error) {
        if (strict && error instanceof LocalSessionError) throw error;
        return false;
    }
}

/**
 * The address of Vite's dev server while one runs (`npm run dev`, `laravel dev`), else `''`: `public/hot` names it,
 * and the app then serves its modules instead of whatever build is left in `public/build`.
 */
export function devServer() {
    return existsSync('public/hot') ? readFileSync('public/hot', 'utf8').trim().replace(/\/+$/, '') : '';
}

/** Use the same build check as Playwright. A shared Docker port can be serving another worktree. */
export async function frontend(origin, { strict = false, signal } = {}) {
    // An app of this checkout is one that serves the dev server's modules, while that runs.
    const hot = devServer();
    const manifest = ['public/build/manifest.json', 'public/build/.vite/manifest.json'].find(existsSync);
    if (!hot && !manifest) return 'not built';
    if (!origin) return 'built locally';
    try {
        const { status, body } = await localRequest(origin, '/rediger-kart', { signal });
        if (!hot) checkServedBuild({ manifest: readFileSync(manifest, 'utf8'), baseURL: origin, status, html: body });
        else if (status !== 200 || !body.includes(`"${hot}/@vite/client"`))
            return 'could not match the local build to /rediger-kart';
        return 'matches';
    } catch (error) {
        if (strict && error instanceof LocalSessionError) throw error;
        return 'could not match the local build to /rediger-kart';
    }
}

/** Read an owner-only regular file without following links or opening a pipe. */
export function privateFile(file, maxBytes) {
    let fd;
    try {
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw new LocalSessionError(`Check the permissions on ${file}.`);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > maxBytes)
            throw new LocalSessionError(`Expected a private 0600 file at ${file}.`);
        return readFileSync(fd);
    } finally {
        closeSync(fd);
    }
}

/** The fixed handle identifies the synthetic Mark persona to local testers. */
export const markUsername = 'mark_skog';
const markRecovery = 'Use the original worktree and seed, or select a fresh disposable database in a fresh worktree.';

/** A checkout keeps one private seed. A different app port or persona gets a different identity. */
function identity(origin, persona, createSeed) {
    const file = '.env.agent-mcp';
    if (createSeed) {
        try {
            writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    const seed = persona === 'mark' ? privateFile(file, 32) : readFileSync(file);
    if (!seed) return undefined;
    if (seed.length !== 32) throw new LocalSessionError('Invalid seed in .env.agent-mcp.');
    const derive = (field) => createHmac('sha256', seed).update(`${origin}/${persona}/${field}`).digest('hex');
    if (persona === 'mark')
        return {
            name: 'Mark Skog',
            username: markUsername,
            email: `mark_${derive('email').slice(0, 32)}@example.com`,
            password: derive('password'),
        };
    const username = `agent_${derive('username').slice(0, 16)}`;
    return { name: `TurLink MCP ${persona}`, username, email: `${username}@example.com`, password: derive('password') };
}

function definitiveRefusal(status) {
    return status >= 400 && status < 500 && status !== 408 && status !== 422;
}

// Only the registration form's own validation errors rule out a concealed uniqueness collision.
const registrationErrors = new Set([
    'name_required',
    'name_long',
    'name_chars',
    'username_required',
    'username_format',
    'email_required',
    'email_format',
    'password_required',
    'password_short',
    'password_long',
]);

// These forms only act on one error per field. A second uniqueness error can accompany the first.
function formErrors(reply) {
    if (reply.status !== 422) return;
    const data = parseJson(reply.body);
    const errors = data?.errors;
    if (!errors || typeof errors !== 'object' || Array.isArray(errors) || Object.keys(data).length !== 2) return;
    const messages = Object.values(errors);
    if (!messages.every((list) => Array.isArray(list) && list.length === 1 && typeof list[0] === 'string')) return;
    if (messages.length === 1 && data.message === messages[0][0]) return errors;
    if (messages.length === 2 && messages.some(([key]) => data.message === key + ' (and 1 more error)')) return errors;
}

function loginError(reply) {
    const errors = formErrors(reply);
    if (errors && Object.keys(errors).length === 1) return errors.email?.[0];
}

function registrationResult(reply) {
    const errors = formErrors(reply);
    if (!errors) return;
    const fields = Object.entries(errors);
    if (
        fields.every(
            ([field, [key]]) => (field === 'username' || field === 'email') && key === `account.error.${field}_taken`,
        )
    )
        return 'collision';
    const [field, [key]] = fields[0];
    if (fields.length === 1 && field === 'altcha' && key === 'account.error.altcha') return 'refused';
    if (
        fields.length === 1 &&
        key.startsWith(`account.error.${field}_`) &&
        registrationErrors.has(key.slice('account.error.'.length))
    )
        return 'refused';
}

/**
 * Sign in through the ordinary form. Only the specific bad-credentials refusal can trigger registration. `signal`
 * cuts off the requests, and stays with the session for the ones made with it.
 */
export async function login(
    origin,
    persona,
    { provision = true, createSeed = provision, checkServer, beforeRegister, registrationRefused, signal } = {},
) {
    if (persona === 'mark' && !checkServer) throw new LocalSessionError('Mark requires a verified local listener.');
    if (checkServer && !existsSync('.env.agent-mcp')) await checkServer(origin, { signal });
    const account = identity(origin, persona, createSeed);
    if (!account)
        return provision
            ? { error: `Missing .env.agent-mcp. ${markRecovery}` }
            : { unverified: true, missingSeed: true };
    const { email, password, username } = account;
    const signIn = () => localRequest(origin, '/login', { form: { email, password }, checkServer, signal });
    let response = await signIn();
    let created = false;
    let registrationRace = false;
    let insertFailed = false;
    if (loginError(response) === 'account.error.credentials') {
        if (!provision) return { unverified: true };
        // Only the developer site's existing Mark setup can register while public signup is closed (no challenge).
        // Finish this read before recording that a registration may have been sent.
        const challenge = await localRequest(origin, '/api/auth/altcha', { checkServer, signal });
        if (challenge.status === 200) {
            try {
                account.altcha = await solveRegistration(parseJson(challenge.body), signal);
            } catch (error) {
                signal?.throwIfAborted();
                throw new LocalSessionError(
                    error?.code === 'ERR_MODULE_NOT_FOUND'
                        ? 'The signup solver (altcha) is not installed. Run npm ci, then restart this tool.'
                        : 'Could not complete the local registration challenge.',
                );
            }
        } else if (challenge.status !== 404) {
            throw new LocalSessionError(`Registration challenge failed (HTTP ${challenge.status}).`, challenge.status);
        } else if (persona !== 'mark') {
            return { error: 'Registration is closed. Open it on /admin.' };
        }
        signal?.throwIfAborted();
        beforeRegister?.();
        try {
            response = await localRequest(origin, '/register', { form: account, checkServer, signal });
        } catch (error) {
            if (error instanceof LocalSessionError && definitiveRefusal(error.status)) registrationRefused?.();
            throw error;
        }
        created = [302, 303].includes(response.status);
        if (!created) {
            const result = registrationResult(response);
            // The app's switch refuses before anything is looked up, so no account was made.
            const closed = formErrors(response)?.email?.[0] === 'account.error.registration_closed';
            if (closed || result === 'refused' || definitiveRefusal(response.status)) registrationRefused?.();
            // Simultaneous registrations can both pass validation. The losing INSERT answers 500.
            insertFailed = persona === 'mark' && response.status === 500;
            registrationRace = result === 'collision' || insertFailed;
            if (closed) return { error: 'Registration is closed. Open it on /admin.' };
            if (!registrationRace)
                return { error: `Registration failed (HTTP ${response.status}). Check the local app.` };
            response = await signIn();
        }
    }
    const cookie = response.headers['set-cookie']?.find((line) => line.startsWith('turlink_session='))?.split(';')[0];
    if (![302, 303].includes(response.status) || !cookie) {
        const refusal = loginError(response);
        if (refusal === 'account.error.throttled')
            return { error: 'Local TurLink throttled sign-in. Retry in one minute.' };
        if (insertFailed) return { error: 'Registration failed (HTTP 500). Check the local app.' };
        if (registrationRace && refusal === 'account.error.credentials') registrationRefused?.();
        if (persona === 'mark' && refusal === 'account.error.credentials')
            return { error: `Could not verify Mark’s credentials. ${markRecovery}` };
        return { error: `Sign-in failed (HTTP ${response.status}). Check the local session settings and rate limits.` };
    }
    const me = await localRequest(origin, '/account/me', { cookie, checkServer, signal });
    const profile = me.status === 200 && parseJson(me.body);
    const user = profile?.user;
    if (user?.email !== email || user.username !== username || !Number.isSafeInteger(user.id) || user.id < 1)
        return {
            error: `The session did not match the synthetic account.${persona === 'mark' ? ' ' + markRecovery : ''}`,
        };
    return {
        origin,
        username,
        cookie,
        accountId: user.id,
        created,
        registrationRace,
        checkServer,
        signal,
        ...(persona === 'mark' && {
            markAccount: { invites: profile.settings?.accept_friend_requests, badges: profile.badges },
        }),
    };
}

/** Recheck that a cached local Mark session still belongs to the verified account. */
export async function verifyMarkSession(origin, session) {
    const expected = identity(origin, 'mark', false);
    if (!expected)
        throw new LocalSessionError('Mark’s private seed changed. Restart the walk driver after checking setup.');
    const { status, data } = await accountJson(origin, session, '/account/me');
    if (
        status !== 200 ||
        data?.user?.id !== session.accountId ||
        data.user.username !== expected.username ||
        data.user.email !== expected.email
    )
        throw new LocalSessionError(
            'Mark’s browser session changed or expired. Check status before resuming the walk.',
        );
}

/** A one-use loopback redirect. The browser gets only the verified session, never the 400-day cookie that keeps a browser signed in. */
export async function handoff(destination, cookie, ttl = 60000, checkServer) {
    const url = new URL(destination);
    const { origin } = url;
    await checkServer?.(origin);
    const path = '/' + randomBytes(32).toString('hex');
    const expires = Date.now() + ttl;
    let used = false;
    const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Connection', 'close');
        if (
            used ||
            Date.now() >= expires ||
            req.method !== 'GET' ||
            req.headers.host !== url.host ||
            req.url !== path
        ) {
            res.writeHead(404).end();
            return;
        }
        used = true;
        server.close();
        try {
            // Mark's listener can change between returning the URL and opening it in a browser.
            await checkServer?.(origin);
        } catch {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(303, {
            'Set-Cookie': `${cookie}; Path=/; HttpOnly; SameSite=Lax`,
            Location: destination,
        }).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url.port = String(server.address().port);
    url.pathname = path;
    server.unref();
    const timer = setTimeout(() => server.close(), ttl);
    timer.unref();
    server.once('close', () => clearTimeout(timer));
    return url.href;
}
