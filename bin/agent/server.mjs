/** TurLink project tools. Run with node bin/agent/server.mjs at the root of the worktree to inspect. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { checkPlan } from './checks.mjs';
import { commands, findExisting } from './discovery.mjs';
import { areas, guide, pendingReviews } from './guide.mjs';
import { digest } from './review.mjs';
import { frontend, handoff, LocalSessionError, login, markUsername, ready, workspace } from './session.mjs';

const server = new McpServer({ name: 'turlink', version: '1.2.0' });
const languages = ['nb', 'nn', 'en', 'es'];
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
// Docker can mount the files without the linked worktree's Git directory.
function checkout() {
    const git = (...args) =>
        execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    try {
        return {
            branch: git('branch', '--show-current'),
            commit: git('rev-parse', '--short', 'HEAD'),
            changed: git('status', '--short').split('\n').filter(Boolean).length,
            worktrees: git('worktree', 'list').split('\n'),
        };
    } catch {
        return { git: 'unavailable' };
    }
}

const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const failure = (error) => ({ ...result({ error }), isError: true });
const readOnly = { readOnlyHint: true, openWorldHint: false };

// Long-lived clients can survive a pull or checkout. Never use old handlers or dynamically execute new code.
const markModules = [
    'dev-friend',
    'mark-history',
    'mark-live',
    'mark-lock',
    'mark-peer',
    'mark-route',
    'mark-walk',
].map((name) => 'bin/agent/' + name + '.mjs');
const modules = ['server', 'session', 'checks', 'discovery', 'guide', 'review']
    .map((name) => 'bin/agent/' + name + '.mjs')
    .concat('bin/agent/registration.ts', 'tests/browser/served-build.ts');
const version = (path) => existsSync(path) && digest(readFileSync(path, 'utf8'));
const loaded = modules.map(version);
const markActions = [
    'status',
    'ensure',
    'demo',
    'request',
    'request-live',
    'reoffer-live',
    'accept',
    'decline',
    'cancel',
    'remove',
    'share',
    'withdraw',
    'inbox',
];
const markWalks = ['loop', 'out-and-back', 'private'];
const activeWalkActions = [
    'routes',
    'status',
    'start',
    'advance',
    'pause',
    'resume',
    'finish',
    'recover',
    'abandon',
    'stop-sharing',
];
const activeWalkRoutes = ['svellingen', 'terjerunden', 'trollstien', 'configured'];
const markPeerPattern = /^[a-z0-9_]{3,24}$/;
const matches = (actual, expected) =>
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((value, index) => actual[index] === value);

async function loadMark() {
    try {
        const versions = markModules.map(version);
        if (!versions.every(Boolean)) return;
        const helper = await import('./dev-friend.mjs');
        if (
            typeof helper.devFriend === 'function' &&
            typeof helper.openMarkBrowser === 'function' &&
            typeof helper.markWalkControl === 'function' &&
            matches(helper.activeWalkActions, activeWalkActions) &&
            matches(helper.activeWalkRoutes, activeWalkRoutes) &&
            matches(helper.markMcpActions, markActions) &&
            matches(helper.markWalkKeys, markWalks) &&
            helper.markPeerPattern instanceof RegExp &&
            helper.markPeerPattern.source === markPeerPattern.source &&
            helper.markPeerPattern.flags === markPeerPattern.flags
        )
            return { helper, versions };
    } catch {
        // An incomplete or incompatible optional helper must leave the base MCP available.
    }
}

const loadedMark = await loadMark();
const mark = loadedMark?.helper;

function register(name, schema, handle) {
    server.registerTool(name, schema, (args) => {
        let current;
        try {
            current =
                !modules.some((path, index) => version(path) !== loaded[index]) &&
                !loadedMark?.versions.some((fingerprint, index) => version(markModules[index]) !== fingerprint);
        } catch {
            // A removed or unreadable source also invalidates the loaded handler.
        }
        return current
            ? handle(args)
            : failure('TurLink MCP code changed. Restart this MCP server to load the current checkout.');
    });
}

register(
    'project_guide',
    {
        description:
            'Before designing a feature, find its existing code, tests, contract sections and what to reuse. Omit area for the directory.',
        inputSchema: z.strictObject({ area: z.enum(Object.keys(areas)).optional() }),
        annotations: readOnly,
    },
    ({ area }) => result(guide(area)),
);

register(
    'find_existing',
    {
        description:
            'Search this checkout for a literal helper, concept, route, test ID or decision. Returns file and line matches grouped by implementation, tests and docs.',
        inputSchema: z.strictObject({
            query: z
                .string()
                .trim()
                .min(3)
                .max(100)
                .refine((value) => !value.includes('\0') && !/[\r\n]/.test(value)),
        }),
        annotations: readOnly,
    },
    ({ query }) => result(findExisting(query)),
);

register(
    'project_commands',
    {
        description:
            'Look up existing Make targets, npm scripts and Mark MCP operations by name, task or scope. Includes destructive and production entries for reference only. Executes nothing.',
        inputSchema: z.strictObject({ filter: z.string().trim().min(1).max(80).optional() }),
        annotations: readOnly,
    },
    ({ filter }) => result(commands(filter, Boolean(mark))),
);

register(
    'check_plan',
    {
        description:
            'Before testing, map pending Git changes or proposed repo-relative paths to focused checks, required rebuilds, local prerequisites and the correct verification checkout. Executes no tests.',
        inputSchema: z.strictObject({
            files: z
                .array(
                    z
                        .string()
                        .min(1)
                        .max(240)
                        .regex(/^[\w.@-][\w.@/ -]*$/)
                        .refine((path) => !path.split('/').includes('..')),
                )
                .min(1)
                .max(100)
                .optional(),
        }),
        annotations: readOnly,
    },
    async ({ files }) => result(await checkPlan(files)),
);

register(
    'project_context',
    {
        description:
            'Check this worktree, commit, pending changes, built assets and local TurLink account endpoint before testing.',
        inputSchema: z.strictObject({}),
        annotations: readOnly,
    },
    async () => {
        const { kind, origin } = workspace();
        const [assets, available] = await Promise.all([frontend(origin), origin && ready(origin)]);
        return result({
            root: process.cwd(),
            tools: 'Use project_guide and find_existing before implementing. Use check_plan before testing and project_commands for Make and npm tasks.',
            ...checkout(),
            review: pendingReviews(),
            workspace: kind,
            assets,
            origin,
            accountEndpoint: origin ? (available ? 'ready' : 'unavailable') : 'disabled',
        });
    },
);

/** The address of each page `browser_login` can open. */
const PAGES = { profile: '/profil', 'profile/edit': '/profil/rediger' };

async function browserHandoff(session, locale, page) {
    const browser = new URL(session.origin);
    // An IPv6 process on localhost must never receive the cookie meant for the verified IPv4 listener.
    if (session.checkServer) browser.hostname = '127.0.0.1';
    const checkBrowser =
        session.checkServer &&
        (async (origin) => {
            if (origin !== browser.origin) throw new LocalSessionError('The verified browser destination changed.');
            await session.checkServer(session.origin);
        });
    // The profile header sets the account hint that the public map checks before requesting /account/me.
    const base = browser.origin + (locale === 'nb' ? '' : '/' + locale);
    const destination = base + PAGES[page];
    const url = await handoff(destination, session.cookie, undefined, checkBrowser);
    return {
        url,
        destination,
        username: session.username,
        expiresInSeconds: 60,
        mapUrl: base + '/kart',
        gpxUrl: base + '/rediger-kart',
    };
}

register(
    'browser_login',
    {
        description:
            'Sign in as a local synthetic user. Primary and secondary register if missing. Mark requires an existing local DEV Friend setup. Open url once in a fresh isolated Chrome DevTools MCP context. Wait for the profile before visiting mapUrl or gpxUrl in that context. Never share the link.',
        inputSchema: z.strictObject({
            persona: z.enum(mark ? ['primary', 'secondary', 'mark'] : ['primary', 'secondary']).default('primary'),
            locale: z.enum(languages).default('nb'),
            page: z.enum(['profile', 'profile/edit']).default('profile'),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ persona, locale, page }) => {
        try {
            if (persona === 'mark')
                return result(await mark.openMarkBrowser((session) => browserHandoff(session, locale, page)));
            const { origin } = workspace();
            if (!origin) return failure('Requires a DEV checkout with a local HTTP APP_URL and explicit port in .env.');
            if (!(await ready(origin)))
                return failure(
                    'Local TurLink did not answer /account/me as expected. Check APP_URL and the development server.',
                );
            const session = await login(origin, persona);
            if (session.error) return failure(session.error);
            return result(await browserHandoff(session, locale, page));
        } catch (error) {
            if (error instanceof LocalSessionError) return failure(error.message);
            return failure(
                'Cannot prepare the local session. Check .env.agent-mcp permissions and the development server.',
            );
        }
    },
);

if (mark)
    register(
        'mark_walk',
        {
            description:
                'Drive one synthetic GPS walk in local DEV. This tool leaves requests and sharing manual. Only a walking /admin/mark driver accepts requests and shares automatically. Use routes to list names, then start with a route and atPercent (0–99, default 50) to seed its history. Advance sends only due five-second fixes up to an absolute toPercent (0–100, default 100). Pause and resume add a break. Finish stops sharing and ends the walk. Use stop-sharing with the exact tripId to withdraw its live offer without ending the friendship or movement. Recover checks the saved trip. Abandon requires the exact tripId, withdraws the original walk’s live access and clears the conflicting local reservation. Use dev_friend for friendship actions.',
            inputSchema: z.strictObject({
                action: z.enum(activeWalkActions),
                route: z.enum(activeWalkRoutes).optional(),
                atPercent: z.number().min(0).max(99).optional(),
                toPercent: z.number().min(0).max(100).optional(),
                tripId: z.string().uuid().optional(),
            }),
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        },
        async ({ action, ...options }) => {
            try {
                return result(await mark.markWalkControl(action, options));
            } catch (error) {
                return failure(
                    error instanceof LocalSessionError
                        ? error.message
                        : 'Could not control Mark’s walk. Check status and the verified local app before retrying.',
                );
            }
        },
    );

if (mark)
    register(
        'dev_friend',
        {
            description:
                'Act as the simulated Mark in the serving local DEV checkout. Status checks setup and optionally one peer. Ensure prepares private walks. Other actions require one exact DEV username. Request is plain. Use request-live with liveTripId for the verified walk. For a fresh decision use reoffer-live with liveTripId and after from resolved mark_walk status. The recipient accepts in TurLink. Demo can send or accept a friend request and prepares two direct shares after friendship. Share and withdraw require a finished fixture key. Share accepts hideEndsM (0–2000 per end) and gpx (boolean).',
            inputSchema: z.strictObject({
                action: z.enum(markActions),
                peer: z.string().regex(markPeerPattern).optional(),
                liveTripId: z.string().uuid().optional(),
                after: z.string().uuid().optional(),
                walk: z.enum(markWalks).optional(),
                hideEndsM: z.int().min(0).max(2000).optional(),
                gpx: z.boolean().optional(),
            }),
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        },
        async ({ action, ...options }) => {
            try {
                const { available, ...outcome } = await mark.devFriend(action, options, { reportSetupProgress: true });
                const status = JSON.stringify({ action: 'status', peer: options.peer });
                const reply = result({
                    fixtureCounts: {},
                    fixtureCountsSource: 'unavailable',
                    ...outcome,
                    action,
                    ...(available && { available: available.filter((name) => markActions.includes(name)) }),
                    next: outcome.next ?? `Use dev_friend with ${status} to check the current setup.`,
                });
                return outcome.status === 'incomplete' ? { ...reply, isError: true } : reply;
            } catch (error) {
                return {
                    ...result({
                        action,
                        username: markUsername,
                        simulated: true,
                        status: 'failed',
                        fixtureCounts: {},
                        fixtureCountsSource: 'unavailable',
                        error:
                            error instanceof LocalSessionError
                                ? error.message
                                : 'Mark could not finish. Check the local app and private state files before retrying.',
                    }),
                    isError: true,
                };
            }
        },
    );

register(
    'gpx_fixtures',
    {
        description:
            'List synthetic GPX test cases or give one fixture name for its absolute upload path, expected result and measurements.',
        inputSchema: z.strictObject({ name: z.string().min(1).max(64).optional() }),
        annotations: readOnly,
    },
    ({ name }) => {
        const { fixtures } = json('tests/fixtures/manifest.json');
        if (!name) return result(Object.keys(fixtures));
        if (!Object.hasOwn(fixtures, name))
            return failure('Unknown fixture. Call gpx_fixtures without a name to list them.');
        const { path, purpose, expect, facts, bytes } = fixtures[name];
        return result({
            path: resolve(path),
            purpose,
            expect,
            facts,
            bytes,
            generate: existsSync(path) ? undefined : `node tests/fixtures/generate.mjs --only ${name}`,
        });
    },
);

register(
    'translations',
    {
        description:
            'Find UI text by key prefix in all four TurLink languages. Returns the first 20 matches and the total.',
        inputSchema: z.strictObject({ prefix: z.string().min(1).max(128) }),
        annotations: readOnly,
    },
    ({ prefix }) => {
        const texts = languages.map((code) => [code, json(`lang/${code}.json`)]);
        const keys = Object.keys(texts[0][1]).filter((key) => key.startsWith(prefix));
        return result({
            total: keys.length,
            matches: keys.slice(0, 20).map((key) => ({
                key,
                ...Object.fromEntries(texts.map(([code, messages]) => [code, messages[key] ?? null])),
            })),
        });
    },
);

await server.connect(new StdioServerTransport());
