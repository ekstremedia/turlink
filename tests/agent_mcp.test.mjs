/** Drive the project MCP over stdio, with a disposable checkout and loopback app for sign-in tests. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { areas, guide } from '../bin/agent/guide.mjs';
import { handoff } from '../bin/agent/session.mjs';
import { agentDockerEnvironment, agentWorkspace } from './browser/agent-workspace.ts';
import { checkSignupProof, signupChallenge } from './support/registration.mjs';

async function connect(t, { markFixture, nodeArgs = [] } = {}) {
    const cwd = agentWorkspace();
    markFixture?.(resolve(cwd, 'bin/agent'));
    const client = new Client({ name: 'test', version: '1' });
    t.after(async () => {
        await client.close();
        rmSync(cwd, { recursive: true, force: true });
    });
    const config = (file) => JSON.parse(readFileSync(file, 'utf8')).mcpServers.turlink;
    const entry = config('.mcp.json');
    assert.deepEqual(entry, config('.agents/mcp_config.json'));
    // A test must never inspect the developer's Docker daemon.
    writeFileSync(
        resolve(cwd, 'bin/docker'),
        '#!/bin/sh\nif [ "$1" = context ]; then echo unix:///test.sock; else cat mount; fi\n',
        { mode: 0o755 },
    );
    await client.connect(
        new StdioClientTransport({
            ...entry,
            args: [...nodeArgs, ...entry.args],
            cwd,
            env: agentDockerEnvironment(cwd),
        }),
    );
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const read = async (...args) => {
        const reply = await call(...args);
        assert.ok(!reply.isError, reply.content[0].text);
        return JSON.parse(reply.content[0].text);
    };
    const env = (url, mode = 'local') => writeFileSync(resolve(cwd, '.env'), `APP_ENV=${mode}\nAPP_URL=${url}\n`);
    return { cwd, env, call, read, client };
}

async function app(t, respond) {
    const server = createServer(respond);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
}

test('a missing signup solver stops only the registration of a test account, and says what to do', async (t) => {
    // A checkout that has pulled, but not installed.
    const missing = `import { registerHooks } from 'node:module';
        registerHooks({ resolve(name, context, next) {
            if (!name.startsWith('altcha')) return next(name, context);
            throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' });
        } });`;
    const origin = await app(t, async (req, res) => {
        if (req.url === '/account/me') return res.writeHead(401).end('{"message":"api.error.unauthenticated"}');
        if (req.url === '/api/auth/altcha') return res.end(JSON.stringify(await signupChallenge()));
        assert.equal(req.url, '/login');
        const key = 'account.error.credentials';
        res.writeHead(422).end(JSON.stringify({ message: key, errors: { email: [key] } }));
    });
    const { env, read, call } = await connect(t, {
        nodeArgs: ['--import', `data:text/javascript,${encodeURIComponent(missing)}`],
    });
    env(origin);
    await read('project_guide');
    const reply = await call('browser_login');
    assert.ok(reply.isError);
    assert.match(reply.content[0].text, /Run npm ci/);
});

test('project tools discover synthetic fixtures and bounded translations without a running app', async (t) => {
    const { read, call, client, cwd } = await connect(t);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
        'browser_login',
        'check_plan',
        'dev_friend',
        'find_existing',
        'gpx_fixtures',
        'mark_walk',
        'project_commands',
        'project_context',
        'project_guide',
        'translations',
    ]);
    const inputs = tools.find(({ name }) => name === 'dev_friend').inputSchema.properties;
    assert.equal(inputs.liveTripId.type, 'string');
    assert.equal(inputs.after.type, 'string');
    for (const action of ['request-live', 'reoffer-live']) assert.ok(inputs.action.enum.includes(action));
    assert.ok(
        tools.find(({ name }) => name === 'mark_walk').inputSchema.properties.action.enum.includes('stop-sharing'),
    );
    const context = await read('project_context');
    assert.equal(context.root, cwd);
    assert.equal(context.workspace, 'BLOCKED');
    assert.equal(context.accountEndpoint, 'disabled');
    assert.ok((await read('gpx_fixtures')).includes('loop'));
    const fixture = await read('gpx_fixtures', { name: 'loop' });
    assert.equal(statSync(fixture.path).size, fixture.bytes);
    assert.equal(fixture.expect, 'ok');
    for (const name of ['../.env', '__proto__']) assert.ok((await call('gpx_fixtures', { name })).isError);
    const texts = await read('translations', { prefix: 'common.language' });
    assert.deepEqual(Object.keys(texts.matches[0]), ['key', 'nb', 'nn', 'en', 'es']);
    assert.equal(texts.matches[0].en, 'Language');
    assert.equal((await read('translations', { prefix: 'account.' })).matches.length, 20);
    assert.equal((await read('translations', { prefix: 'missing.' })).total, 0);
});

test('the base MCP loads when the Mark helper is absent, outdated or broken', async (t) => {
    for (const [name, markFixture] of [
        ['absent', (root) => rmSync(resolve(root, 'mark-peer.mjs'))],
        [
            'CLI-only',
            (root) =>
                writeFileSync(
                    resolve(root, 'dev-friend.mjs'),
                    'export function devFriend() {}\nexport function pinMarkServer() {}',
                ),
        ],
        [
            'wrong actions',
            (root) => {
                const file = resolve(root, 'dev-friend.mjs');
                writeFileSync(file, readFileSync(file, 'utf8').replace("'withdraw',", "'reset',"));
            },
        ],
        [
            'wrong scope',
            (root) => {
                const file = resolve(root, 'mark-peer.mjs');
                writeFileSync(
                    file,
                    readFileSync(file, 'utf8').replace(
                        'export const markPeerPattern = /^[a-z0-9_]{3,24}$/;',
                        'export const markPeerPattern = /.*/;',
                    ),
                );
            },
        ],
        [
            'failed import',
            (root) => writeFileSync(resolve(root, 'mark-peer.mjs'), 'throw new Error("broken optional helper")'),
        ],
    ]) {
        await t.test(name, async (t) => {
            const { call, read, client } = await connect(t, { markFixture });
            const { tools } = await client.listTools();
            assert.ok(!tools.some(({ name }) => name === 'dev_friend'));
            const login = tools.find(({ name }) => name === 'browser_login');
            assert.deepEqual(login.inputSchema.properties.persona.enum, ['primary', 'secondary']);
            assert.ok((await read('gpx_fixtures')).includes('loop'));
            assert.ok((await call('browser_login', { persona: 'mark' })).isError);
        });
    }
});

test('dev_friend limits stdio inputs and flags the actions that can change local state', async (t) => {
    const { cwd, env, call, client } = await connect(t);
    env('http://127.0.0.1:8888');
    const tool = (await client.listTools()).tools.find(({ name }) => name === 'dev_friend');
    assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    assert.match(tool.description, /Demo can send or accept a friend request/);
    const { action, walk, hideEndsM, gpx } = tool.inputSchema.properties;
    assert.deepEqual(action.enum, [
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
    ]);
    assert.deepEqual(walk.enum, ['loop', 'out-and-back', 'private']);
    assert.equal(hideEndsM.type, 'integer');
    assert.equal(gpx.type, 'boolean');
    for (const args of [
        { action: 'reset' },
        { action: 'route' },
        { action: 'walk' },
        { action: 'request', peer: 'walk_peer', cross: true },
        { action: 'request', peer: 'walk_peer', liveTripId: '42c6bdfd-09c8-4fe7-89de-6c45bedc8036' },
        { action: 'request-live', peer: 'walk_peer' },
        { action: 'reoffer-live', peer: 'walk_peer', liveTripId: '42c6bdfd-09c8-4fe7-89de-6c45bedc8036' },
        { action: 'inbox', peer: 'someone@example.com' },
        { action: 'status', peer: 'MARK_SKOG' },
        { action: 'share', peer: 'walk_peer', walk: 'arbitrary' },
        { action: 'share', peer: 'walk_peer', walk: 'loop', hideEndsM: 2001 },
        { action: 'share', peer: 'walk_peer', walk: 'loop', hideEndsM: 0.5 },
        { action: 'share', peer: 'walk_peer', walk: 'loop', gpx: 'on' },
        { action: 'withdraw', peer: 'walk_peer', walk: 'loop', gpx: true },
        { action: 'ensure', peer: 'walk_peer' },
        { action: 'demo' },
        { action: 'share', peer: 'walk_peer' },
    ]) {
        const reply = await call('dev_friend', args);
        assert.ok(reply.isError, JSON.stringify(args));
        assert.doesNotMatch(reply.content[0].text, /serving worktree/);
    }
    for (const file of ['.env.agent-mcp', '.env.mark-state', '.env.mark-state.lock'])
        assert.ok(!existsSync(resolve(cwd, file)));
});

test('mark_walk discovers bounded route and action choices without an app', async (t) => {
    const { client, call, read } = await connect(t);
    const tool = (await client.listTools()).tools.find(({ name }) => name === 'mark_walk');
    assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    assert.match(tool.description, /Abandon .*withdraws .*live access .*clears/);
    const catalog = await read('mark_walk', { action: 'routes' });
    assert.equal(catalog.defaultRoute, 'trollstien');
    assert.equal(catalog.defaultAtPercent, 50);
    assert.deepEqual(catalog.routes, tool.inputSchema.properties.route.enum);
    for (const args of [
        { action: 'start', route: '../file.gpx' },
        { action: 'start', atPercent: 100 },
        { action: 'advance', toPercent: 101 },
        { action: 'status', atPercent: 50 },
        { action: 'run' },
    ])
        assert.ok((await call('mark_walk', args)).isError);
});

test('context checks the served frontend against this checkout before a browser visit', async (t) => {
    const { cwd, env, read } = await connect(t);
    const origin = await app(t, (req, res) => {
        if (req.url === '/rediger-kart') return res.end('<script src="/build/assets/app.js"></script>');
        res.writeHead(401).end('{"message":"api.error.unauthenticated"}');
    });
    env(origin);
    const folder = resolve(cwd, 'public/build');
    mkdirSync(folder, { recursive: true });
    const build = (file) =>
        writeFileSync(resolve(folder, 'manifest.json'), JSON.stringify({ 'resources/js/app.ts': { file } }));
    build('assets/app.js');
    const context = await read('project_context');
    assert.equal(context.assets, 'matches');
    assert.equal(context.accountEndpoint, 'ready');
    build('assets/other.js');
    assert.match((await read('project_context')).assets, /could not match/);
});

test('workspace, origin and arguments are checked on each call before any network access', async (t) => {
    let requests = 0;
    const origin = await app(t, (_, res) => {
        requests++;
        res.writeHead(302, { Location: origin + '/login' }).end();
    });
    const { cwd, env, call } = await connect(t);
    const refused = async (args) => assert.ok((await call('browser_login', args)).isError);
    await refused();
    env(origin, 'production');
    await refused();
    for (const url of [
        'https://turlink.no',
        'http://localhost:8140@other.invalid',
        origin + '/path',
        'http://localhost:80',
        'http://localhost:65536',
    ]) {
        env(url);
        await refused();
    }
    env(origin);
    for (const args of [
        { page: '//evil.invalid' },
        { locale: 'de' },
        { persona: 'admin' },
        { email: 'someone@example.com' },
        { url: origin },
    ])
        await refused(args);
    const supervisor = resolve(cwd, 'supervisor.conf');
    writeFileSync(supervisor, 'directory=.\n');
    await refused();
    env('https://turlink.no', 'production');
    await refused();
    env(origin);
    writeFileSync(supervisor, 'directory=..\n');
    await refused();
    rmSync(supervisor);
    assert.equal(requests, 0);
    await refused();
    assert.equal(requests, 1);
    assert.ok(!existsSync(resolve(cwd, '.env.agent-mcp')));
});

test('Mark MCP calls refuse blocked, unbuilt and mismatched serving checkouts before login', async (t) => {
    const { cwd, env, call } = await connect(t);
    let requests = 0;
    const origin = await app(t, (_req, res) => {
        requests++;
        res.end();
    });
    const cases = [
        ['browser_login', { persona: 'mark' }],
        ['dev_friend', { action: 'ensure' }],
    ];
    const refuse = async (expected) => {
        for (const [name, args] of cases) {
            const reply = await call(name, args);
            assert.ok(reply.isError);
            assert.match(reply.content[0].text, expected);
            assert.doesNotMatch(reply.content[0].text, /https?:\/\/|turlink_session/);
        }
    };
    env(origin, 'production');
    await refuse(/Requires a DEV checkout/);
    env(origin);
    await refuse(/no local build/);
    mkdirSync(resolve(cwd, 'public/build'), { recursive: true });
    writeFileSync(resolve(cwd, 'public/build/manifest.json'), '{"resources/js/app.ts":{"file":"assets/app.js"}}');
    writeFileSync(
        resolve(cwd, 'mount'),
        JSON.stringify({ '8140/tcp': [{ HostPort: new URL(origin).port, HostIp: '127.0.0.1' }] }) +
            '\n' +
            JSON.stringify(resolve(cwd, '..')) +
            '\nother',
    );
    await refuse(existsSync('/.dockerenv') ? /verify this checkout/ : /Docker is serving another checkout/);
    assert.equal(requests, 0);
    assert.ok(!existsSync(resolve(cwd, '.env.agent-mcp')));
});

test('a throttled login or mismatched account never releases a link, echoes a response or registers', async (t) => {
    const paths = [];
    let throttled = true;
    const origin = await app(t, (req, res) => {
        paths.push(req.url);
        if (req.url === '/account/me') {
            if (!req.headers.cookie) return res.writeHead(401).end('{"message":"api.error.unauthenticated"}');
            return res.end('{"user":{"email":"private@example.com"}}');
        }
        if (throttled)
            return res
                .writeHead(422)
                .end('{"message":"account.error.throttled","errors":{"email":["account.error.throttled"]}}');
        res.writeHead(302, { 'Set-Cookie': 'turlink_session=private' }).end();
    });
    const { env, call } = await connect(t);
    env(origin);
    for (throttled of [true, false]) {
        const reply = await call('browser_login');
        assert.ok(reply.isError);
        assert.doesNotMatch(JSON.stringify(reply), /private|http:|turlink_session/);
    }
    assert.deepEqual(paths, ['/account/me', '/login', '/account/me', '/login', '/account/me']);
});

test('a closed registration switch says where to open it instead of blaming the app', async (t) => {
    const origin = await app(t, (req, res) => {
        if (req.url === '/account/me') return res.writeHead(401).end('{"message":"api.error.unauthenticated"}');
        if (req.url === '/api/auth/altcha') return res.writeHead(404).end();
        assert.equal(req.url, '/login');
        const key = 'account.error.credentials';
        res.writeHead(422).end(JSON.stringify({ message: key, errors: { email: [key] } }));
    });
    const { env, call } = await connect(t);
    env(origin);
    for (const persona of ['primary', 'secondary']) {
        const reply = await call('browser_login', { persona });
        assert.ok(reply.isError);
        assert.match(reply.content[0].text, /Registration is closed\. Open it on \/admin\./);
    }
});

test('separate personas get stable credentials and only the verified session reaches the browser', async (t) => {
    let account;
    const origin = await app(t, async (req, res) => {
        if (req.url === '/api/auth/altcha') return res.end(JSON.stringify(await signupChallenge()));
        if (req.url === '/account/me') {
            if (!req.headers.cookie) return res.writeHead(401).end('{"message":"api.error.unauthenticated"}');
            assert.equal(req.headers.cookie, 'turlink_session=example');
            return res.end(JSON.stringify({ user: account }));
        }
        let body = '';
        for await (const chunk of req) body += chunk;
        const fields = Object.fromEntries(new URLSearchParams(body));
        if (req.url === '/login') {
            if (account?.email !== fields.email)
                return res
                    .writeHead(422)
                    .end('{"message":"account.error.credentials","errors":{"email":["account.error.credentials"]}}');
            assert.equal(fields.password, account.password);
        } else {
            assert.equal(req.url, '/register');
            await checkSignupProof(fields.altcha);
            account = { ...fields, id: 7 };
        }
        res.writeHead(302, { 'Set-Cookie': ['turlink_browser=long', 'turlink_session=example; HttpOnly'] }).end();
    });
    const { env, read, cwd } = await connect(t);
    env(origin);
    const first = await read('browser_login');
    assert.equal(first.destination, origin + '/profil');
    assert.equal(statSync(resolve(cwd, '.env.agent-mcp')).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(first).includes(account.password));
    const redirect = await fetch(first.url, { redirect: 'manual' });
    assert.equal(redirect.status, 303);
    assert.equal(redirect.headers.get('location'), first.destination);
    assert.deepEqual(redirect.headers.getSetCookie(), ['turlink_session=example; Path=/; HttpOnly; SameSite=Lax']);
    assert.equal(redirect.headers.get('cache-control'), 'no-store');
    assert.equal(redirect.headers.get('referrer-policy'), 'no-referrer');
    const again = await read('browser_login', { locale: 'nn', page: 'profile/edit' });
    assert.equal(again.username, first.username);
    assert.equal(again.destination, origin + '/nn/profil/rediger');
    assert.equal(again.mapUrl, origin + '/nn/kart');
    assert.equal(again.gpxUrl, origin + '/nn/rediger-kart');
    const other = await read('browser_login', { persona: 'secondary' });
    assert.notEqual(first.username, other.username);
});

/** Send a request without redirect following, including a deliberately wrong Host header. */
function visit(url, options) {
    return new Promise((resolve, reject) => {
        const req = request(url, options, (res) => {
            res.resume();
            resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
    });
}

test('the loopback redirect refuses another host, method, path, reuse and expiry', async () => {
    const destination = 'http://127.0.0.1:8140/profil';
    const url = await handoff(destination, 'turlink_session=test');
    assert.equal(await visit(url, { headers: { Host: 'elsewhere.invalid' } }), 404);
    assert.equal(await visit(url, { method: 'POST' }), 404);
    assert.equal(await visit(url + 'x'), 404);
    assert.equal(await visit(url), 303);
    await assert.rejects(visit(url), { code: 'ECONNREFUSED' });
    const expired = await handoff(destination, 'turlink_session=test', 10);
    await delay(30);
    await assert.rejects(visit(expired), { code: 'ECONNREFUSED' });
});

test('the guide points at real code, tests and current section lines', async (t) => {
    const { cwd, read, call } = await connect(t);
    const directory = await read('project_guide');
    assert.ok(guide('core').code.includes('crates/turlink-core/src/hours.rs'));
    assert.ok(guide('core').tests.includes('crates/turlink-core/tests/hours.rs'));
    assert.ok(guide('trips').code.includes('src/models/trip_hour.rs'));
    assert.ok(guide('trips').tests.includes('tests/trip_hours.rs'));
    assert.ok(guide('trips').tests.includes('tests/api_stats.rs'));
    assert.ok(guide('trips').code.includes('src/http/handlers/api/stats.rs'));
    assert.ok(guide('core').code.includes('crates/turlink-core/src/energy.rs'));
    assert.match(guide('accounts').reuse, /weight_kg and height_cm/);
    assert.ok(guide('trips').code.includes('resources/js/pages/account/Stats.vue'));
    assert.ok(guide('trips').code.includes('resources/js/components/stats/WalkRidge.vue'));
    assert.ok(guide('trips').code.includes('resources/js/components/WalkSummary.vue'));
    assert.match(guide('recording').reuse, /finished event/);
    assert.ok(guide('trips').tests.includes('tests/stats_page.rs'));
    assert.ok(guide('trips').tests.includes('tests/unit/stats.test.ts'));
    assert.ok(guide('trips').tests.includes('tests/browser/stats.spec.ts'));
    assert.deepEqual(directory.areas, Object.keys(areas));
    for (const key of directory.areas) {
        const guideEntry = guide(key);
        for (const path of [...guideEntry.code, ...guideEntry.tests]) assert.ok(statSync(path).isFile(), path);
        for (const ref of guideEntry.references) {
            assert.ok(ref.line > 0, JSON.stringify(ref));
            assert.doesNotMatch(ref.path, /^(plans\/|\.\.\/)/, 'the guide names only what this repository has');
        }
    }
    mkdirSync(resolve(cwd, 'docs'));
    for (const name of ['agent-tools', 'app-api', 'getting-started', 'map-screen', 'privacy', 'web-map'])
        copyFileSync(`docs/${name}.md`, resolve(cwd, `docs/${name}.md`));
    copyFileSync('CONTRIBUTING.md', resolve(cwd, 'CONTRIBUTING.md'));
    for (const area of ['accounts', 'sharing']) {
        assert.ok(guide(area).code.includes('src/account_mail.rs'));
        assert.ok(guide(area).tests.includes('tests/account_mail.rs'));
    }
    assert.ok(guide('sharing').code.includes('src/http/handlers/api/contributed_routes.rs'));
    assert.ok(guide('testing').code.includes('tests/browser/motion-support.ts'));
    assert.ok(guide('ui').code.includes('resources/js/components/ui/AppToast.vue'));
    assert.ok(guide('ui').code.includes('resources/css/toast.css'));
    assert.ok(guide('ui').code.includes('resources/css/theme.css'));
    assert.ok(guide('sharing').code.includes('resources/js/components/WalkContours.vue'));
    assert.match(guide('sharing').reuse, /prepareWalk.*live-prepare.*start_at_first_point/);
    assert.match(guide('sharing').reuse, /checkingOwner.*uploadCandidate.*live-upload-once/);
    assert.ok(guide('map').code.includes('resources/js/components/map/FollowDetails.vue'));
    for (const area of ['map', 'catalogue']) {
        assert.ok(guide(area).code.includes('resources/js/routes/follow-profile.ts'));
        assert.ok(guide(area).tests.includes('tests/unit/follow-profile.test.ts'));
    }
    assert.ok(guide('translations').code.includes('resources/js/language.ts'));
    assert.ok(guide('translations').code.includes('resources/views/landing.html'));
    assert.ok(guide('translations').code.includes('resources/views/partials/languages.html'));
    assert.ok(guide('translations').tests.includes('tests/browser/plain-languages.spec.ts'));
    assert.match(guide('pages').reuse, /header.*language flag.*theme icon/);
    assert.match(guide('translations').reuse, /details menus.*current flag.*Norwegian/);
    assert.ok(guide('tiles').code.includes('resources/js/components/map/SatellitePrivacy.vue'));
    assert.match(guide('tiles').reuse, /personvern#satellite/);
    assert.ok(guide('ui').code.includes('resources/js/pages/Error.vue'));
    assert.match(guide('ui').reuse, /Home and Map.*404/);
    assert.ok(guide('ui').tests.includes('tests/browser/gpx.spec.ts'));
    assert.ok(guide('ui').code.includes('resources/contour-heart.svg'));
    assert.match(guide('ui').reuse, /WalkContours/);
    for (const area of ['ui', 'pages']) {
        assert.ok(guide(area).code.includes('resources/css/page-contours.css'));
        assert.ok(guide(area).code.includes('resources/views/partials/page_contours.html'));
        assert.ok(guide(area).code.includes('src/http/handlers/landing.rs'));
        assert.ok(guide(area).code.includes('resources/css/landing.css'));
        assert.ok(guide(area).tests.includes('tests/landing.rs'));
        assert.match(guide(area).reuse, /front page.*ridge photographs free of contour lines/);
        assert.match(guide(area).reuse, /CONTOUR_HEART/);
    }
    assert.match(guide('ui').reuse, /opacity.*make-contour-heart\.mjs/);
    assert.match(guide('ui').reuse, /About.*locked.*teknologi/);
    assert.match(guide('pages').reuse, /legal.*ridge/);
    assert.ok(guide('radar').code.includes('resources/js/components/map/MapTools.vue'));
    assert.ok(guide('radar').code.includes('resources/js/components/map/MapCredits.vue'));
    assert.ok(guide('radar').references.some(({ path }) => path === 'docs/design.md'));
    assert.match(guide('radar').reuse, /phones.*12 px.*dock.*scale.*credits/);
    assert.match(guide('radar').reuse, /radarMode.*hidden.*rain.*credit.*cloud/);
    assert.match(guide('radar').reuse, /radarOn/);
    assert.match(guide('radar').reuse, /turlink-radar.*paused/);
    assert.match(guide('radar').reuse, /yrCell.*without coordinates/);
    assert.ok(guide('radar').code.includes('resources/js/weather/forget.ts'));
    for (const area of ['radar', 'warnings']) {
        assert.ok(guide(area).code.includes('resources/js/components/map/screen.ts'));
        assert.match(guide(area).reuse, /useSlowMapLoad/);
    }
    assert.match(guide('weather').reuse, /mapWeatherPlace.*saved zone/);
    assert.match(guide('weather').reuse, /unreadable.*no request/);
    assert.match(guide('weather').reuse, /outingWeatherPlace.*Yr.*reachesWeatherCell/);
    assert.match(guide('weather').reuse, /Yr.*without coordinates/);
    for (const area of ['weather', 'radar']) {
        assert.ok(guide(area).code.includes('resources/css/map-tokens.css'));
        assert.ok(guide(area).code.includes('resources/css/weather-box.css'));
        assert.ok(guide(area).code.includes('resources/css/radar.css'));
        assert.ok(guide(area).code.includes('resources/js/components/map/WeatherHost.vue'));
        assert.ok(guide(area).code.includes('resources/js/components/map/RadarOnMap.vue'));
        assert.ok(guide(area).tests.includes('tests/browser/radar.spec.ts'));
        assert.match(guide(area).reuse, /744 px.*forecast above.*radar.*scroll/);
        assert.match(guide(area).reuse, /12 px below the collapsed chip/);
        assert.ok(guide(area).code.includes('resources/js/components/map/weather-grow.ts'));
        assert.ok(guide(area).code.includes('resources/js/components/map/WeatherRain.vue'));
        assert.match(guide(area).reuse, /320 ms.*fade at the dock/);
        assert.match(guide(area).reuse, /\.map-yr/);
    }
    for (const area of ['map', 'ui', 'weather', 'radar']) {
        const entry = guide(area);
        assert.ok(entry.references.some(({ path, heading }) => path === 'docs/design.md' && heading === 'The rules'));
        assert.ok(entry.tests.includes('tests/browser/radar.spec.ts'));
    }
    assert.match(guide('ui').reuse, /AppToast/);
    assert.match(guide('ui').reuse, /useToasts/);
    assert.match(guide('ui').reuse, /openDialog/);
    assert.ok(guide('ui').code.includes('resources/js/components/ui/clipboard.ts'));
    assert.match(guide('ui').reuse, /useClipboardFeedback/);
    assert.match(guide('testing').reuse, /pressAndHold/);
    assert.match(guide('testing').reuse, /restoreLiveMap/);
    assert.ok(guide('gpx').tests.includes('tests/browser/route-library.spec.ts'));
    assert.ok(guide('gpx').code.includes('resources/js/components/PublishRoute.vue'));
    assert.ok(guide('gpx').code.includes('resources/views/app.html'));
    assert.ok(guide('gpx').code.includes('resources/css/studio.css'));
    assert.match(guide('gpx').reuse, /welcome panel.*compact upload row/);
    assert.match(guide('gpx').reuse, /join_gaps/);
    assert.ok(guide('gpx').code.includes('resources/js/route-library/WalkDate.vue'));
    assert.match(guide('gpx').reuse, /walked_on/);
    assert.ok(guide('gpx').code.includes('resources/js/route-library/Suggestions.vue'));
    assert.match(guide('gpx').reuse, /PlacePicker/);
    assert.match(guide('catalogue').reuse, /can_contact/);
    assert.match(guide('catalogue').reuse, /routes:close hides only the national catalogue/);
    assert.match(guide('admin').reuse, /approve_selected/);
    assert.match(guide('admin').reuse, /submitted route snapshots and report locations/);
    assert.ok(guide('admin').code.includes('resources/js/pages/admin/Actions.vue'));
    assert.match(guide('catalogue').reuse, /walker_path/);
    assert.match(guide('catalogue').reuse, /GET \/api\/routes\/walkers/);
    assert.ok(guide('catalogue').code.includes('src/support/route_catalogue/tiles/labels.rs'));
    assert.ok(guide('catalogue').code.includes('resources/js/routes/on-map.ts'));
    assert.ok(guide('catalogue').tests.includes('tests/unit/route-walkers.test.ts'));
    assert.ok(guide('testing').tests.includes('tests/fixtures/api/walker-map.json'));
    assert.ok(guide('trips').code.includes('database/migrations/2026_12_26_180000_keep_point_moves.rs'));
    assert.match(guide('recording').reuse, /corrections\?cleanup=1/);
    assert.ok(guide('catalogue').code.includes('src/http/handlers/api/community_routes.rs'));
    assert.ok(guide('admin').tests.includes('tests/admin_reviews.rs'));
    assert.ok(guide('admin').code.includes('src/community_mail.rs'));
    assert.ok(guide('admin').code.includes('src/community_mail/preview.rs'));
    assert.ok(guide('admin').code.includes('resources/js/components/admin/ReviewMap.vue'));
    assert.match(guide('accounts').reuse, /sessions::check_login/);
    assert.ok(guide('accounts').code.includes('src/http/handlers/local_sessions.rs'));
    assert.ok(guide('accounts').tests.includes('tests/local_login.rs'));
    assert.match(guide('worktrees').reuse, /DEV_LOGIN_USER/);
    assert.ok(guide('accounts').code.includes('resources/views/mail/base.html'));
    assert.ok(guide('accounts').code.includes('resources/views/mail/security.html'));
    for (const area of ['accounts', 'passkeys']) {
        assert.ok(guide(area).code.includes('src/support/security_mail.rs'));
        assert.match(guide(area).reuse, /security_mail/);
    }
    assert.ok(guide('gpx').tests.includes('tests/components/RouteLibraryList.test.ts'));
    assert.match(guide('offline').reuse, /RouteLibrary/);
    const worktrees = await read('project_guide', { area: 'worktrees' });
    assert.ok(worktrees.code.includes('bin/worktree.sh'));
    assert.ok(worktrees.code.includes('bin/copy-account.sh'));
    assert.ok(worktrees.code.includes('bin/copy-routes.sh'));
    assert.ok(worktrees.tests.includes('tests/worktree.test.mjs'));
    assert.ok(worktrees.references.some(({ heading }) => heading === 'A site for a worktree'));
    assert.match(worktrees.reuse, /Never copy another checkout’s \.env/);
    assert.match(worktrees.reuse, /create new workspace.*one clear task in the conversation/);
    assert.match(worktrees.reuse, /make worktree name=route-weather with=weather,routes/);
    assert.match(worktrees.reuse, /make site with=satellite/);
    assert.match(worktrees.reuse, /make site with=weather,radar.*served switches.*422 without coordinates/);
    assert.match(worktrees.reuse, /Never use make routes-sync/);
    assert.match(worktrees.reuse, /project_context .* before browser_login/);
    assert.match(worktrees.reuse, /run it only for a worktree you made, or when the maintainer asks/);
    const accounts = await read('project_guide', { area: 'accounts' });
    assert.ok(accounts.references.some(({ heading }) => heading === 'Rules a change must keep'));
    assert.match(accounts.reuse, /X-Deletion-Owner/);
    assert.match(accounts.reuse, /X-Expected-Account/);
    const recording = await read('project_guide', { area: 'recording' });
    assert.ok(recording.code.includes('resources/js/record/library.ts'));
    assert.ok(recording.code.includes('resources/js/record/types.ts'));
    assert.ok(recording.code.includes('resources/js/record/publication.ts'));
    assert.ok(recording.code.includes('resources/js/record/dispatch.ts'));
    assert.match(recording.reuse, /Remove saved originals and queue the account delete in one transaction/);
    assert.match(recording.reuse, /points Retry-After with its owner/);
    assert.match(recording.reuse, /later walks can still renew or withdraw/);
    assert.match(recording.reuse, /memory cannot persist a server-only delete/);
    assert.match(recording.reuse, /ordinary upload permit/);
    assert.match(recording.reuse, /tilted 3D view's getBounds/);
    assert.match(recording.reuse, /regionForServer/);
    assert.match(recording.reuse, /discarded event.*trips\.trackDelete/);
    assert.match(recording.reuse, /turlink-radar/);
    assert.match(recording.reuse, /live grant, cancellation and permit/);
    assert.match(recording.reuse, /newer committed decision/);
    assert.match(recording.reuse, /Bind Stop to the exact decision/);
    assert.match(recording.reuse, /confirmation UUID/);
    assert.match(recording.reuse, /permit before every renewal/);
    assert.match(recording.reuse, /exact recorder and clientId/);
    assert.ok(recording.tests.includes('tests/unit/library.test.ts'));
    assert.ok(recording.tests.includes('tests/browser/friends.spec.ts'));
    assert.ok(accounts.code.includes('src/models/deleted_credential.rs'));
    assert.ok(accounts.code.includes('src/http/handlers/gravatars.rs'));
    assert.ok(accounts.code.includes('src/support/gravatar.rs'));
    assert.ok(accounts.code.includes('resources/js/components/UserAvatar.vue'));
    assert.ok(accounts.tests.includes('tests/browser/admin-reviews.spec.ts'));
    assert.ok(accounts.code.includes('src/config/gravatar.rs'));
    assert.match(accounts.reuse, /Gravatar requires a verified email and explicit import/);
    assert.ok(accounts.code.includes('src/http/handlers/email_verifications.rs'));
    assert.ok(accounts.tests.includes('tests/email_verification.rs'));
    assert.ok(guide('pages').code.includes('resources/views/legal.html'));
    assert.ok(guide('pages').code.includes('src/console/privacy.rs'));
    assert.match(guide('pages').reuse, /privacy:check/);
    assert.ok(guide('pages').references.some(({ heading }) => heading === 'Rules a change must keep'));
    assert.ok(guide('tooling').references.some(({ heading }) => heading === 'Backup'));
    assert.ok(guide('tooling').references.some(({ heading }) => heading === 'Changes that need something extra'));
    assert.ok(guide('pages').code.includes('src/http/handlers/well_known.rs'));
    assert.match(guide('tiles').reuse, /SATELLITE_ENABLED/);
    assert.ok(recording.code.includes('resources/js/components/map/MapDialogs.vue'));
    assert.ok(guide('map').code.includes('resources/js/record/satellite.ts'));
    assert.ok(guide('map').references.some(({ heading }) => heading === 'The screen'));
    assert.ok(guide('map').tests.includes('tests/browser/satellite.spec.ts'));
    assert.ok(accounts.tests.includes('tests/conditional_friends.rs'));
    assert.ok(accounts.tests.includes('tests/browser/friends.spec.ts'));
    assert.match(accounts.reuse, /POST \/logout/);
    const sharing = await read('project_guide', { area: 'sharing' });
    assert.ok(sharing.references.some(({ heading }) => heading === 'Who can read a trip'));
    assert.match(sharing.reuse, /TripPolicy::reading/);
    assert.match(sharing.reuse, /TripPolicy::live/);
    assert.match(sharing.reuse, /source, epoch and projection_version/);
    assert.ok(sharing.code.includes('src/models/live_walk.rs'));
    assert.ok(sharing.code.includes('src/models/live_projection.rs'));
    assert.ok(sharing.references.some(({ heading }) => heading === 'Live recorder and display projection'));
    assert.ok(sharing.code.includes('src/http/handlers/api/live_walks.rs'));
    assert.ok(sharing.references.some(({ heading }) => heading === 'Live consent for one walk'));
    assert.match(sharing.reuse, /activity_for/);
    assert.match(sharing.reuse, /visibility before every activity page/);
    assert.match(sharing.reuse, /activity writes, including CSRF resends/);
    assert.ok(sharing.code.includes('resources/js/record/api.ts'));
    assert.ok(sharing.tests.includes('tests/unit/account-api.test.ts'));
    assert.match(sharing.reuse, /socket eligibility/);
    assert.match(sharing.reuse, /expected_grants/);
    assert.match(sharing.reuse, /overlapping coverage at commit/);
    const tooling = await read('project_guide', { area: 'tooling' });
    assert.ok(tooling.references.some(({ heading }) => heading === 'Keeping the guide current'));
    assert.match(tooling.reuse, /hashed session/);
    assert.match(tooling.reuse, /expiry_pending/);
    assert.ok(sharing.code.includes('src/http/handlers/activity.rs'));
    assert.ok(sharing.code.includes('src/http/handlers/friend_invitations.rs'));
    assert.ok(sharing.tests.includes('tests/smtp.rs'));
    assert.ok(sharing.references.some(({ heading }) => heading === 'Welcome and friend request emails'));
    assert.ok(sharing.code.includes('resources/js/components/RecentActivity.vue'));
    assert.ok(sharing.tests.includes('tests/unit/trips-model.test.ts'));
    assert.ok(sharing.tests.includes('tests/sharing.rs'));
    assert.ok(sharing.code.includes('resources/js/components/FriendsView.vue'));
    assert.ok(sharing.code.includes('resources/js/pages/account/Profile.vue'));
    const map = await read('project_guide', { area: 'map' });
    assert.ok(map.code.includes('resources/js/components/map/RequestBadge.vue'));
    assert.match(map.reuse, /friend-request-toast/);
    assert.ok(map.code.includes('resources/js/components/map/FriendsHost.vue'));
    assert.ok(map.code.includes('resources/js/map-icons.ts'));
    assert.ok(map.code.includes('resources/js/map/friends-overlay.ts'));
    assert.ok(map.code.includes('resources/js/record/withdrawals.ts'));
    assert.ok(map.code.includes('resources/css/map-tokens.css'));
    assert.ok(map.tests.includes('tests/design_sources.test.mjs'));
    assert.ok(map.tests.includes('tests/unit/live-friends.test.ts'));
    assert.ok(sharing.code.includes('resources/js/components/LiveWalks.vue'));
    assert.ok(sharing.code.includes('src/models/public_route.rs'));
    assert.ok(sharing.code.includes('resources/js/record/public-route.ts'));
    assert.ok(sharing.tests.includes('tests/browser/public-walk.spec.ts'));
    assert.match(sharing.reuse, /public_short_code/);
    assert.match(sharing.reuse, /TripPolicy::walk_card.*public_preview/);
    assert.ok(sharing.code.includes('src/support/walk_card.rs'));
    assert.ok(sharing.code.includes('resources/js/components/PublicWalkFriend.vue'));
    assert.ok(sharing.code.includes('resources/js/components/LanguageDisclosure.vue'));
    assert.ok(sharing.tests.includes('tests/components/PublicWalkFriend.test.ts'));
    assert.match(sharing.reuse, /X-Live-Viewer/);
    assert.match(sharing.reuse, /exact friendship_id/);
    assert.match(sharing.reuse, /TripPolicy::accepted_offer/);
    assert.match(sharing.reuse, /ask_matching and change_matching public/);
    assert.match(map.reuse, /across visible account tabs/);
    assert.match(map.reuse, /retries and connection recovery/);
    assert.match(map.reuse, /Mark session refusals on headers/);
    assert.match(map.reuse, /exact deferred receipt/);
    assert.match(map.reuse, /share account Retry-After across tabs/);
    assert.match(map.reuse, /map.trips.delete_storage/);
    assert.match(map.reuse, /audience inspections through final dispatch/);
    assert.match(map.reuse, /denied marker even with queued reads/);
    assert.match(map.reuse, /explicit replacement and expiry/);
    assert.match(map.reuse, /owner inspections independently/);
    assert.match(map.reuse, /map-live-share.*live-upload-settings.*map-live-model-retry/);
    assert.match(guide('recording').reuse, /uploadThisWalk.*uploadsOnce/);
    assert.match(map.reuse, /Preserve Hide across audience edits/);
    assert.match(map.reuse, /selected trail across epochs without moving/);
    assert.match(map.reuse, /scheduled checks over GPS updates/);
    assert.match(map.reuse, /Retire only the removed friendship/);
    assert.match(map.reuse, /ignore late completions/);
    assert.match(map.reuse, /Hide only that source locally/);
    assert.match(map.reuse, /late renderer installations/);
    assert.match(map.reuse, /on refusal headers and before logout/);
    assert.ok(map.references.some(({ heading }) => heading === 'Friends on the map'));
    assert.match(map.reuse, /createMapViewer/);
    assert.match(map.reuse, /Never call setStyle/);
    assert.match(map.reuse, /ignores kart3d-\* and the contour sources/);
    assert.ok(map.code.includes('resources/js/map/live-map.ts'));
    assert.ok(map.code.includes('resources/js/map/terrain-fade.ts'));
    assert.match(map.reuse, /terrainFade.*reduced motion/);
    assert.match(map.reuse, /ReviewController.*ReviewCard/);
    assert.ok(map.tests.includes('tests/browser/polish.spec.ts'));
    assert.ok(map.tests.includes('tests/unit/live-map-3d.test.ts'));
    assert.ok(map.tests.includes('tests/browser/live-3d.spec.ts'));
    assert.ok(map.references.some(({ heading }) => heading === 'Dependencies'));
    assert.ok(map.code.includes('resources/js/components/map/FinishDialog.vue'));
    assert.ok(map.code.includes('resources/js/components/map/MapNotes.vue'));
    assert.ok(map.tests.includes('tests/browser/friends.spec.ts'));
    assert.match(map.reuse, /map-friends/);
    assert.match(map.reuse, /pending heat reads/);
    assert.ok(map.references.some(({ heading }) => heading === 'The heatmap'));
    assert.match(map.reuse, /regionForServer.*heatFits.*64 tiles/);
    assert.match(map.reuse, /trips\.uploaded.*delete/);
    for (const file of ['trips/heat-trails', 'map/heat-layers', 'map/layer-fade']) {
        assert.ok(map.code.includes(`resources/js/${file}.ts`));
        assert.ok(map.tests.includes(`tests/unit/${file.split('/')[1]}.test.ts`));
    }
    writeFileSync(resolve(cwd, 'docs/app-api.md'), '# New revision\n\n### Reading a trip now\n');
    const revised = await read('project_guide', { area: 'sharing' });
    assert.equal(revised.references[0].line, 3);
    assert.equal(revised.references[1].missingHeading, 'Friends and blocks');
    assert.ok((await call('project_guide', { area: '../.env' })).isError);
});

test('mark-map refuses an untrusted checkout before replacing the ordinary assets', (t) => {
    const cwd = agentWorkspace();
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    copyFileSync('Makefile', resolve(cwd, 'Makefile'));
    writeFileSync(resolve(cwd, '.env'), 'APP_ENV=production\nAPP_URL=https://example.com\n');
    const result = spawnSync('make', ['mark-map'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires a local DEV checkout/);
    assert.doesNotMatch(result.stdout, /build:wasm|vp build/);
});

test('literal search ranks helpers, separates tests from contracts and ignores secrets and untracked files', async (t) => {
    const { cwd, read, call } = await connect(t);
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '--quiet', '--template=');
    for (const dir of ['docs', 'src', 'crates/demo/tests']) mkdirSync(resolve(cwd, dir), { recursive: true });
    for (const path of ['docs/contract.md', 'SECURITY.md', 'src/AGENTS.md', 'crates/demo/tests/cut.rs', '.env.example'])
        writeFileSync(resolve(cwd, path), 'insideCut\n');
    for (let i = 0; i < 8; i++) writeFileSync(resolve(cwd, `src/cut${i}.rs`), '// insideCut\n');
    git('add', 'docs', 'src', 'crates', 'SECURITY.md', '.env.example');
    writeFileSync(resolve(cwd, 'src/cut3.rs'), 'pub fn insideCutExtra() {}\n');
    writeFileSync(resolve(cwd, 'src/cut7.rs'), '// insideCut\npub fn insideCut() {}\n');
    writeFileSync(resolve(cwd, 'src/private.rs'), 'insideCut\n');
    const found = await read('find_existing', { query: 'INSIDECUT' });
    assert.equal(found.files, 12);
    assert.equal(found.code.length, 4);
    assert.equal(found.code[0].path, 'src/cut7.rs');
    assert.equal(found.code[0].line, 2);
    assert.equal(found.tests[0].path, 'crates/demo/tests/cut.rs');
    assert.deepEqual(found.docs.map(({ path }) => path).sort(), ['SECURITY.md', 'docs/contract.md', 'src/AGENTS.md']);
    writeFileSync(resolve(cwd, 'src/cut0.rs'), 'impl Policy {\n    pub fn reading() {}\n}\n');
    writeFileSync(resolve(cwd, 'src/cut1.rs'), 'impl Policy {\n}\nimpl Other {\n    pub fn reading() {}\n}\n');
    writeFileSync(resolve(cwd, 'src/cut2.rs'), 'Policy::reading();\n');
    const method = await read('find_existing', { query: 'Policy::reading' });
    assert.equal(method.files, 2);
    assert.equal(method.code[0].path, 'src/cut0.rs');
    assert.equal(method.code[0].line, 2);
    for (const query of ['.*[', '--help', '$(touch surprise)'])
        assert.equal((await read('find_existing', { query })).files, 0);
    assert.ok(!existsSync(resolve(cwd, 'surprise')));
    for (const query of ['ab', 'one\ntwo', 'a'.repeat(101)])
        assert.ok((await call('find_existing', { query })).isError);
});

test('commands come from the current definitions without evaluating the Makefile or npm scripts', async (t) => {
    const { cwd, read } = await connect(t);
    for (const file of ['Makefile', 'package.json']) copyFileSync(file, resolve(cwd, file));
    const catalog = await read('project_commands');
    const make = readFileSync('Makefile', 'utf8');
    const targets = make.match(/^\.PHONY: ([^\\]+)\\\n\s*(.+)$/m);
    assert.deepEqual(
        catalog.make.sort(),
        (targets[1] + targets[2])
            .trim()
            .split(/\s+/)
            .filter((name) => !name.endsWith('-only'))
            .sort(),
    );
    assert.deepEqual(catalog.npm, Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).scripts));
    assert.deepEqual(catalog.mcp, ['browser_login persona=mark', 'dev_friend', 'mark_walk']);
    const walkRisk = (await read('project_commands', { filter: 'mark_walk' }))[0].risk;
    assert.match(walkRisk, /Abandon .*withdraws .*live access .*clears/);
    const markRisk = (await read('project_commands', { filter: 'dev_friend' }))[0].risk;
    assert.match(markRisk, /Request, accept and demo/);
    assert.match(markRisk, /reduce hidden ends or enable GPX/);
    assert.match(markRisk, /remove and withdraw/);
    assert.equal((await read('project_commands', { filter: 'make clean' }))[0].risk, 'deletes data');
    const setup = await read('project_commands', { filter: 'with=weather,routes' });
    assert.deepEqual(
        setup.map((entry) => entry.command),
        ['make worktree', 'make site'],
    );
    for (const entry of setup) {
        assert.match(entry.risk, /weather settings.*local routes.*restart that site/);
        assert.match(entry.risk, /with=account/);
    }
    const removal = (await read('project_commands', { filter: 'make worktree-remove' }))[0];
    assert.match(removal.risk, /^deletes data.*only for a worktree you made or when the maintainer asks/);
    assert.equal((await read('project_commands', { filter: 'make test' }))[0].scope, 'docker');
    const [update] = await read('project_commands', { filter: 'make update-web' });
    assert.equal(update.scope, 'docker');
    assert.match(update.description, /NO_PULL=1/);
    assert.match(update.risk, /restarts the Docker web server/);
    assert.equal((await read('project_commands', { filter: 'prod-assets' }))[0].scope, 'production');
    assert.equal((await read('project_commands', { filter: 'make verify' }))[0].scope, 'development');
    const marks = await read('project_commands', { filter: 'make mark' });
    const command = (name) => marks.find((item) => item.command === 'make ' + name);
    const [mark, status, route, repair, reset, apply] = [
        'mark',
        'mark-status',
        'mark-route',
        'mark-repair',
        'mark-reset',
        'mark-reset-apply',
    ].map(command);
    assert.match(command('mark-request').risk, /plain/);
    // What an operator runs of the trail catalogue runs on whichever checkout it is, and each says what it changes.
    const routes = await read('project_commands', { filter: 'make routes-' });
    assert.ok(routes.length >= 12);
    for (const item of routes) {
        assert.equal(item.scope, 'environment-dependent', item.command);
        const reads = ['make routes-status', 'make routes-find'].includes(item.command);
        assert.equal(Boolean(item.risk), !reads, item.command);
    }
    assert.equal(command('mark-request-live'), undefined);
    assert.equal(command('mark-reoffer-live'), undefined);
    assert.equal(command('mark-inbox').risk, undefined);
    assert.match(command('mark-map').risk, /local frontend assets/);
    assert.match(command('mark-seen').risk, /account-wide/);
    assert.match(command('mark-remove').risk, /both directions/);
    assert.ok(marks.every((item) => item.scope === 'development'));
    for (const entry of [mark, status, route, repair, reset, apply]) assert.match(entry.description, /simulated/);
    assert.equal(mark.scope, 'development');
    assert.equal(mark.risk, 'can create a local synthetic account and trips');
    assert.equal(status.scope, 'development');
    assert.equal(status.risk, undefined);
    assert.ok([route, repair, reset].every(({ scope, risk }) => scope === 'development' && risk));
    assert.match(reset.risk, /preview/);
    assert.equal(apply.scope, 'development');
    assert.match(apply.risk, /deletes approved/);
    assert.match((await read('project_commands', { filter: 'make tiles' }))[0].description, /--dry-run/);
    writeFileSync(resolve(cwd, 'Makefile'), 'X := $(shell touch ran)\npreview:\n\ttouch ran\n');
    writeFileSync(resolve(cwd, 'package.json'), '{"scripts":{"preview":"touch ran"}}');
    assert.deepEqual(
        (await read('project_commands', { filter: 'preview' })).map((x) => x.command),
        ['make preview', 'npm run preview'],
    );
    assert.ok(!existsSync(resolve(cwd, 'ran')));
});

test('Make and the command list both require an explicit maintainer file', async (t) => {
    const { cwd } = await connect(t);
    for (const file of ['Makefile', 'package.json']) copyFileSync(file, resolve(cwd, file));
    const path = resolve(cwd, 'local.mk');
    writeFileSync(path, 'local-task:\n\t@echo "ran"\n');
    for (const [file, found] of [
        ['', false],
        [path, true],
    ]) {
        const options = { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, TURLINK_MAINTAINER_MK: file } };
        const list = "import { commands } from './bin/agent/discovery.mjs'; console.log(commands().make)";
        assert.equal(
            execFileSync(process.execPath, ['--input-type=module', '-e', list], options).includes('local-task'),
            found,
        );
        assert.equal(spawnSync('make', ['-n', 'local-task'], options).status === 0, found);
    }
});

test('check_plan handles staging, renames, new files and proposed changes while respecting the workspace guard', async (t) => {
    const { cwd, env, read, call } = await connect(t);
    assert.equal((await read('check_plan')).blocked, true);
    env('https://turlink.no', 'production');
    assert.equal((await read('check_plan', { files: ['lang/nb.json'] })).blocked, true);
    env('http://localhost:8140');
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '--quiet', '--template=');
    mkdirSync(resolve(cwd, 'lang-fixture'));
    mkdirSync(resolve(cwd, 'src/models'), { recursive: true });
    writeFileSync(resolve(cwd, 'src/models/trip_cut.rs'), '// test\n');
    git('add', 'src');
    git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        'Test',
    );
    git('mv', 'src/models/trip_cut.rs', 'lang-fixture/a file.rs');
    writeFileSync(resolve(cwd, 'src/models/passkey.rs'), '// test');
    writeFileSync(resolve(cwd, 'mount'), JSON.stringify(resolve(cwd, '..')));
    const plan = await read('check_plan');
    assert.equal(plan.source, 'git status');
    assert.ok(plan.areas.includes('sharing'));
    assert.ok(plan.areas.includes('passkeys'));
    assert.ok(plan.focused.includes('cargo test --test sharing'));
    assert.equal(plan.fullCheckCommand, 'make verify');
    assert.match(plan.fullCheck, /only when the maintainer explicitly asks/);
    assert.equal(plan.beforeCommit, undefined);
    assert.ok(!JSON.stringify(plan).includes('APP_URL'));
    const proposed = (files) => read('check_plan', { files });
    const finder = await proposed(['resources/js/components/map/MapFinder.vue']);
    assert.ok(finder.areas.includes('catalogue'));
    assert.ok(finder.focused.includes('npm run test:components -- tests/components/RouteFinderMap.test.ts'));
    assert.ok(finder.focused.includes('npm run test:browser -- --project=app tests/browser/route-finder.spec.ts'));
    const routeCredit = await proposed(['resources/js/components/routes/RouteCredit.vue']);
    assert.ok(routeCredit.areas.includes('catalogue'));
    assert.ok(routeCredit.focused.includes('npm run test:components -- tests/components/RouteFinderPreview.test.ts'));
    const chip = await proposed(['resources/js/components/map/WeatherChip.vue']);
    assert.ok(chip.focused.includes('npm run test:browser -- --project=app tests/browser/route-finder.spec.ts'));
    const friendMail = await proposed(['src/support/friend_mail.rs', 'resources/js/components/FriendInvitation.vue']);
    assert.ok(friendMail.areas.includes('sharing'));
    assert.ok(friendMail.focused.includes('cargo test --test smtp'));
    assert.ok(friendMail.focused.some((command) => command.includes('tests/browser/updates.spec.ts')));
    if (!existsSync('/.dockerenv')) {
        assert.equal(plan.docker, 'another checkout');
        writeFileSync(resolve(cwd, 'mount'), JSON.stringify(cwd));
        const local = await proposed(['Makefile']);
        assert.equal(local.docker, 'this checkout');
        assert.equal(local.fullCheckCommand, 'docker compose exec -T turlink make verify');
    }
    const login = await proposed(['src/http/handlers/local_sessions.rs']);
    assert.ok(login.focused.includes('cargo test --test local_login'));
    const compose = await proposed(['docker-compose.yml']);
    assert.ok(compose.rebuild.some((step) => step.includes('Recreate') && step.includes('Compose')));
    const mark = () => proposed(['bin/agent/mark-history.mjs']);
    const missing = await mark();
    const build = missing.focused.indexOf('npm run build:wasm');
    assert.ok(build >= 0);
    for (const file of ['dev_friend', 'mark_route'])
        assert.ok(missing.focused.indexOf(`node --test tests/${file}.test.mjs`) > build);
    assert.ok(missing.notes.some((note) => note.includes('build:wasm') && note.includes('Mark')));
    mkdirSync(resolve(cwd, 'resources/wasm'), { recursive: true });
    writeFileSync(resolve(cwd, 'resources/wasm/turlink_core.wasm'), '');
    const ready = await mark();
    assert.ok(!ready.focused.includes('npm run build:wasm'));
    assert.ok(!ready.notes.some((note) => note.includes('build:wasm')));
    const mcp = await proposed(['bin/agent/server.mjs']);
    assert.ok(mcp.focused.includes('node --test tests/agent_mcp.test.mjs'));
    assert.ok(mcp.notes.some((note) => note.includes('Mark MCP') && note.includes('isolated')));
    const fields = await proposed(['tests/components/autofill.ts']);
    for (const suite of ['Account', 'Friends', 'ShareSheet', 'MapScreen'])
        assert.ok(fields.focused.includes(`npm run test:components -- tests/components/${suite}.test.ts`));
    for (const file of [
        'bin/agent/mark-walk.mjs',
        'resources/css/friends.css',
        'resources/js/trips/live-distance.ts',
        'resources/js/components/map/LiveFriendHost.vue',
        'resources/js/components/map/LiveFriendPanel.vue',
        'resources/js/components/FriendWalk.vue',
        'resources/js/map/directions.ts',
    ]) {
        const walking = await proposed([file]);
        assert.ok(walking.focused.includes('npm run test:browser -- --project=app tests/browser/admin-mark.spec.ts'));
    }
    const preview = await proposed(['resources/js/mark/replay.ts']);
    assert.ok(preview.focused.includes('npm run test:components -- tests/unit/mark-replay.test.ts'));
    assert.ok(preview.focused.includes('npm run test:components -- tests/unit/mark-overlay.test.ts'));
    assert.ok(preview.focused.includes('npm run test:components -- tests/components/MarkReplay.test.ts'));
    assert.ok(preview.focused.includes('npm run build && npm run test:bundle'));
    const mapOnly = await proposed(['resources/js/pages/Map.vue']);
    assert.ok(mapOnly.focused.includes('npm run test:components -- tests/unit/updates.test.ts'));
    assert.ok(mapOnly.focused.includes('npm run test:browser -- --project=app tests/browser/updates.spec.ts'));
    const updates = await proposed(['src/routes/channels.rs', 'docker/entrypoint.sh']);
    assert.ok(updates.focused.includes('cargo test --test updates'));
    assert.ok(updates.focused.includes('npm run test:browser -- --project=app tests/browser/updates.spec.ts'));
    assert.ok(updates.rebuild.some((step) => step.includes('DEV image')));
    const panel = await proposed(['src/routes/admin.rs']);
    assert.ok(panel.areas.includes('admin'));
    for (const suite of ['admin', 'admin_pages', 'admin_accounts', 'bans'])
        assert.ok(panel.focused.includes(`cargo test --test ${suite}`), suite);
    assert.ok(panel.focused.includes('npm run test:browser -- --project=app tests/browser/admin.spec.ts'));
    const role = await proposed(['deployment/postgres/mcp-role.sql']);
    assert.ok(role.areas.includes('tooling'));
    assert.ok(role.focused.includes('node --test tests/mcp_role.test.mjs'));
    const privacy = await proposed(['docs/privacy.md']);
    assert.deepEqual(privacy.areas, ['accounts', 'trips', 'sharing', 'catalogue', 'photos', 'pages', 'tooling']);
    assert.ok(privacy.focused.includes('npm run test:components -- tests/components/ReportDialog.test.ts'));
    assert.deepEqual(privacy.rebuild, []);
    const photos = await proposed(['src/support/route_photo_image.rs']);
    assert.ok(photos.areas.includes('photos'));
    assert.ok(photos.focused.includes('cargo test --test community'));
    assert.ok(!photos.focused.some((command) => command.includes('cargo test --test community/')));
    assert.ok(photos.focused.includes('npm run test:components -- tests/unit/route-photo-prepare.test.ts'));
    assert.ok(photos.focused.includes('npm run test:browser -- --project=app tests/browser/route-photos.spec.ts'));
    const eligibility = await proposed(['src/http/handlers/api/mark_preview.rs']);
    assert.ok(eligibility.focused.includes('cargo test --test sharing'));
    assert.ok(eligibility.focused.includes('npm run test:browser -- --project=app tests/browser/agent-mcp.spec.ts'));
    const direct = await proposed(['src/http/handlers/api/trip_friend_share.rs', 'bin/agent/mark-peer.mjs']);
    assert.ok(direct.focused.includes('cargo test --test conditional_friends'));
    assert.ok(direct.focused.includes('node --test tests/mark_peer.test.mjs'));
    const ordinary = await proposed(['src/http/handlers/api/trip_shares.rs']);
    assert.ok(ordinary.focused.includes('npm run test:browser -- --project=app tests/browser/agent-mcp.spec.ts'));
    const contract = await proposed(['docs/app-api.md']);
    assert.deepEqual(contract.areas, [
        'accounts',
        'trips',
        'sharing',
        'map',
        'weather',
        'warnings',
        'radar',
        'catalogue',
        'photos',
        'gpx',
        'pages',
        'admin',
    ]);
    assert.ok(contract.focused.includes('cargo test --test admin_reviews'));
    assert.ok(contract.review.changed.sharing.some((ref) => ref.includes('Reading a trip')));
    assert.ok(contract.notes.some((note) => note.includes('test:guide')));
    const forecast = await proposed(['resources/js/weather/place.ts', 'src/support/ground.rs']);
    assert.ok(forecast.areas.includes('weather'));
    assert.ok(forecast.focused.includes('cargo test --test weather'));
    assert.ok(forecast.focused.includes('npm run test:components -- tests/unit/weather-place.test.ts'));
    assert.ok(forecast.focused.includes('npm run test:browser -- --project=app tests/browser/weather.spec.ts'));
    const terrain = await proposed(['resources/js/map/terrain-fade.ts']);
    assert.ok(terrain.focused.includes('npm run test:components -- tests/unit/live-map-3d.test.ts'));
    assert.ok(terrain.focused.includes('npm run test:browser -- --project=app tests/browser/live-3d.spec.ts'));
    const slow = await proposed(['resources/js/components/map/screen.ts']);
    for (const spec of ['radar', 'warnings', 'polish']) {
        assert.ok(slow.focused.includes(`npm run test:browser -- --project=app tests/browser/${spec}.spec.ts`));
    }
    const framework = await proposed(['Cargo.toml', 'Cargo.lock', 'src/config/app.rs']);
    assert.ok(framework.focused.includes('cargo tree --locked -i laravel-rust --depth 1'));
    assert.ok(framework.focused.includes('cargo test --locked --lib config::app::tests'));
    const text = await proposed(['lang/nn.json', 'lang/es.json']);
    assert.deepEqual(text.areas, ['translations']);
    assert.equal(text.focused.filter((cmd) => cmd.includes('locales')).length, 1);
    assert.match(text.rebuild[0], /Rust binary/);
    // Whoever adds a page, in any of the usual places, or changes a title is told of the rules for being found (docs/seo.md).
    for (const file of [
        'src/routes/web.rs',
        'src/routes/pages.rs',
        'resources/js/pages/New.vue',
        'resources/views/new.html',
    ]) {
        const page = await proposed([file]);
        assert.ok(page.areas.includes('pages'), file);
        assert.ok(page.focused.includes('cargo test --test public_pages'), file);
    }
    assert.ok(text.focused.includes('cargo test --test public_pages'));
    for (const file of ['src/routes/api.rs', 'src/routes/live.rs']) {
        assert.ok(!(await proposed([file])).areas.includes('pages'), file);
    }
    const history = await proposed(['resources/changelog.json']);
    assert.match(history.rebuild[0], /Rust binary/);
    assert.ok(history.focused.includes('node --test tests/changelog.test.mjs'));
    assert.ok(history.focused.includes('cargo test --lib handlers::changelog'));
    assert.ok(history.focused.includes('cargo test --test public_pages'));
    const view = await proposed(['resources/views/landing.html']);
    assert.deepEqual(view.rebuild, ['Restart the server to clear cached templates.']);
    for (const test of ['landing', 'languages']) assert.ok(view.focused.includes(`cargo test --test ${test}`));
    for (const spec of ['front-page', 'plain-languages', 'theme', 'accessibility', 'phones'])
        assert.ok(view.focused.includes(`npm run test:browser -- --project=app tests/browser/${spec}.spec.ts`), spec);
    const trails = await proposed(['resources/js/trips/heat-trails.ts']);
    assert.ok(trails.areas.includes('map'));
    for (const name of ['heat-trails', 'heat-layers', 'layer-fade', 'trips-model', 'controller', 'sync'])
        assert.ok(trails.focused.includes(`npm run test:components -- tests/unit/${name}.test.ts`));
    assert.ok(trails.focused.includes('npm run test:browser -- --project=app tests/browser/trips.spec.ts'));
    const contours = await proposed(['resources/views/partials/page_contours.html']);
    assert.deepEqual(contours.rebuild, view.rebuild);
    assert.ok(contours.focused.includes('cargo test --test tech_stack'));
    const generator = await proposed(['bin/make-contour-heart.mjs']);
    assert.match(generator.rebuild[0], /node bin\/make-contour-heart/);
    assert.ok(generator.focused.includes('cargo test --test landing'));
    assert.ok(generator.focused.includes('npm run test:browser -- --project=app tests/browser/front-page.spec.ts'));
    const design = await proposed(['docs/design.md']);
    assert.ok(design.focused.includes('npm run test:browser -- --project=app tests/browser/radar.spec.ts'));
    for (const file of ['resources/contour-heart.svg', 'resources/css/contour-message.css']) {
        const art = await proposed([file]);
        assert.deepEqual(
            art.areas.filter((area) => ['ui', 'sharing'].includes(area)),
            ['sharing', 'ui'],
        );
        assert.match(art.rebuild[0], /Rust binary/);
        assert.match(art.rebuild[1], /npm run build/);
    }
    const styles = await proposed(['resources/css/tokens.css']);
    assert.equal(styles.rebuild.length, 2);
    for (const name of [
        'quiet',
        'summit',
        'theme',
        'landing',
        'about',
        'changelog',
        'legal',
        'tech-stack',
        'page-contours',
    ]) {
        const sheet = await proposed([`resources/css/${name}.css`]);
        assert.match(sheet.rebuild[0], /Rust binary/, name);
        assert.ok(sheet.focused.includes('cargo test --test public_pages'), name);
    }
    const photo = await proposed(['public/images/ridge-sunset-phone.webp']);
    assert.ok(photo.areas.includes('ui'));
    assert.ok(photo.focused.includes('npm run test:browser -- --project=app tests/browser/polish.spec.ts'));
    assert.ok(photo.focused.includes('npm run test:browser -- --project=app tests/browser/front-page.spec.ts'));
    const rules = await proposed(['src/AGENTS.md', 'resources/AGENTS.md']);
    assert.deepEqual(rules.rebuild, [], 'rules for agents are in no build');
    for (const area of ['accounts', 'trips', 'ui']) assert.ok(rules.areas.includes(area), area);
    const core = await proposed(['crates/turlink-core/src/recorded.rs']);
    assert.ok(core.rebuild.some((step) => step.includes('WebAssembly')));
    assert.ok(core.focused.includes('cargo test -p turlink-core'));
    assert.ok(core.focused.some((cmd) => cmd.includes('record.spec.ts')));
    for (const files of [[], ['/tmp/file'], ['../outside'], ['tests/foo;touch surprise.rs']])
        assert.ok((await call('check_plan', { files })).isError);
});

test('check_plan asks for Safari’s engine when the motion, the theme or the map’s layout changes', async (t) => {
    const { env, read } = await connect(t);
    env('http://localhost:8140');
    const webkit = 'TURLINK_WEBKIT=1 npm run test:browser -- --project=webkit';
    for (const file of [
        'bin/make-contour-heart.mjs',
        'resources/contour-heart.svg',
        'resources/css/account.css',
        'resources/js/components/ui/AppDialog.vue',
        'resources/js/components/map/MapScreen.vue',
        'resources/js/motion.ts',
        'resources/js/motion-places.ts',
        'tests/browser/motion-support.ts',
        'tests/browser/motion.spec.ts',
        'tests/browser/map-layout.spec.ts',
        'tests/browser/theme.spec.ts',
        'tests/browser/plain-languages.spec.ts',
        'resources/views/partials/languages.html',
        'tests/browser/front-page.spec.ts',
        'resources/views/partials/changing_words.html',
        'resources/views/partials/summit.html',
        'resources/views/partials/page_contours.html',
        'resources/views/partials/theme.html',
        'resources/views/about.html',
        'resources/views/landing.html',
    ]) {
        const { focused, notes } = await read('check_plan', { files: [file] });
        assert.ok(focused.includes(webkit), file);
        const note = notes.find((text) => text.includes('npx playwright install webkit'));
        assert.match(note ?? '', /once.*npm run build.*cargo build --release --locked/, file);
    }
    const other = await read('check_plan', { files: ['resources/js/gpx/geo.ts', 'tests/browser/map.spec.ts'] });
    assert.ok(!other.focused.includes(webkit));
    assert.ok(!other.notes.some((text) => text.includes('webkit')));
});

test('check_plan says how to get psql when the MCP PATH has none', async (t) => {
    const { cwd, env, read } = await connect(t);
    env('http://localhost:8140');
    // Stand in for the shell that looks `psql` up, so that what this machine has does not matter.
    const psql = async (found) => {
        writeFileSync(
            resolve(cwd, 'bin/bash'),
            `#!/bin/sh\n[ "$2" = 'command -v psql' ] && exit ${found ? 0 : 1}\nexec /bin/bash "$@"\n`,
            { mode: 0o755 },
        );
        const { notes } = await read('check_plan', { files: ['Makefile'] });
        return notes.filter((note) => note.includes('psql'));
    };

    const [note, ...others] = await psql(false);
    assert.deepEqual(others, []);
    assert.match(note, /brew install libpq/);
    assert.ok(note.includes('PATH="/opt/homebrew/opt/libpq/bin:$PATH"'), note);
    assert.match(note, /sync_prod/);
    assert.deepEqual(await psql(true), []);
});

test('the guide checks same-path changes and only records explicitly reviewed areas', async (t) => {
    const { cwd, read } = await connect(t);
    const local = (path) => resolve(cwd, path);
    // Use copies of the guide inputs, keeping the simulated Supervisor and shared read-only test fixtures.
    for (const area of Object.values(areas)) {
        for (const ref of [...area.code, ...area.tests, ...area.docs]) {
            const [path] = ref.split('#');
            if (existsSync(local(path))) continue;
            mkdirSync(resolve(local(path), '..'), { recursive: true });
            copyFileSync(path, local(path));
        }
    }
    const record = 'bin/agent/reviewed.json';
    const snapshot = () => readFileSync(local(record), 'utf8');
    const run = (...args) =>
        spawnSync(process.execPath, ['bin/agent/check-guide.mjs', ...args], { cwd, encoding: 'utf8' });
    const review = (...names) => run('--reviewed', ...names);
    // Only the simulated workspace guard differs from the reviewed checkout.
    assert.equal(review('tooling').status, 0);
    assert.equal(run().status, 0);
    const initial = snapshot();
    const docs = 'docs/app-api.md';
    const original = readFileSync(docs, 'utf8');
    const sharing = () => read('project_guide', { area: 'sharing' });
    const before = await sharing();
    assert.equal(before.review, undefined);
    writeFileSync(local(docs), '# Other changes\n\n' + original + '\n## Unrelated\n');
    assert.equal(run().status, 0);
    assert.equal((await sharing()).references[0].line, before.references[0].line + 2);
    writeFileSync(local(docs), original.replace(/### Reading a trip.*\n/, '$&New policy.\n'));
    const source = 'resources/js/record/zones.ts';
    writeFileSync(local(source), '// Different implementation\n');
    const stale = run();
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /docs\/app-api.md#Reading a trip/);
    assert.ok(stale.stderr.includes(source));
    assert.deepEqual((await sharing()).review.changed, { sharing: ['docs/app-api.md#Reading a trip'] });
    for (const args of [[], ['typo'], ['sharing', 'all'], ['../.env'], ['ui']]) assert.equal(review(...args).status, 1);
    assert.equal(snapshot(), initial);
    assert.equal(review('sharing').status, 1);
    assert.equal((await sharing()).review, undefined);
    assert.deepEqual((await read('project_guide')).review.changed, { recording: [source], map: [source] });
    assert.equal(review('recording').status, 1);
    assert.deepEqual((await read('project_guide')).review.changed, { map: [source] });
    assert.equal(review('map').status, 0);
    assert.equal(run().status, 0);
    const updated = snapshot();

    writeFileSync(local(docs), original + '\n### Reading a trip twice\n');
    assert.ok((await sharing()).references[0].ambiguousHeading);
    assert.match(review('sharing').stderr, /ambiguous/);
    rmSync(local(docs));
    assert.ok((await sharing()).references[0].missingFile);
    assert.equal(review('sharing').status, 1);
    writeFileSync(local(docs), original);
    rmSync(local(source));
    assert.match(review('sharing', 'recording').stderr, /missing/);
    assert.equal(snapshot(), updated);
});

test('a connected MCP follows the active branch in its own checkout', async (t) => {
    const { cwd, read } = await connect(t);
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '--quiet', '--template=', '--initial-branch=first');
    git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'Test',
    );
    assert.equal((await read('project_context')).branch, 'first');
    git('switch', '-c', 'second');
    const context = await read('project_context');
    assert.equal(context.root, cwd);
    assert.equal(context.branch, 'second');
});

test('a long-lived client requests a restart when loaded code changes', async (t) => {
    for (const [module, markAvailable] of [
        ['mark-route.mjs', true],
        ['mark-walk.mjs', true],
        // Loaded through dev-friend, and shared with the administrators' panel.
        ['mark-lock.mjs', true],
        ['guide.mjs', true],
        ['guide.mjs', false],
        ['registration.ts', true],
    ]) {
        await t.test(`${module} with Mark ${markAvailable ? 'available' : 'absent'}`, async (t) => {
            const { cwd, call, read } = await connect(t, {
                markFixture: markAvailable ? undefined : (root) => rmSync(resolve(root, 'mark-peer.mjs')),
            });
            assert.ok((await read('project_guide')).areas.includes('accounts'));
            writeFileSync(resolve(cwd, 'bin/agent', module), 'throw new Error("must never run")');
            const tools = [
                ['project_guide', {}],
                ['browser_login', {}],
            ];
            if (markAvailable) tools.push(['browser_login', { persona: 'mark' }], ['dev_friend', { action: 'status' }]);
            for (const [name, args] of tools) {
                const reply = await call(name, args);
                assert.ok(reply.isError);
                assert.match(reply.content[0].text, /Restart/);
            }
        });
    }
});
