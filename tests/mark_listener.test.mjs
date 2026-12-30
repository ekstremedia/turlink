/** Whom Mark’s tools talk to: the workspace, the served build and the process that listens, before a password is sent. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { requestLimit } from '../bin/agent/session.mjs';
import { agentDockerEnvironment } from './browser/agent-workspace.ts';
import { answered, markStdio, panelCommand, scenario } from './support/mark-scenario.mjs';

test('checks workspace, served build and the Docker port before sending credentials', async (t) => {
    const { origin, path, requests, command, configure, manifest, docker, run } = await scenario(t);
    await assert.rejects(command('ensure'), /DEV checkout/);
    configure(origin, 'production');
    await assert.rejects(command('ensure'), /DEV checkout/);
    configure('http://localhost');
    await assert.rejects(command('ensure'), /explicit port/);
    configure();
    writeFileSync(path('supervisor.conf'), 'directory=..\n');
    await assert.rejects(command('ensure'), /DEV checkout/);
    rmSync(path('supervisor.conf'));
    await assert.rejects(command('ensure', origin), /Usage/);
    await assert.rejects(command('ensure'), /npm run build/);
    assert.deepEqual(requests, []);
    manifest('assets/other.js');
    await assert.rejects(command('ensure'), /serving worktree/);
    manifest();
    if (!existsSync('/.dockerenv')) {
        for (const hostIp of ['0.0.0.0', '127.0.0.1']) {
            docker(resolve(path('..')), { hostIp });
            await assert.rejects(command('ensure'), /Docker.*another checkout/);
        }
        for (const unrelated of [
            { hostPort: 1024 },
            { hostIp: '::1' },
            { hostIp: '192.0.2.10' },
            { appPort: '8150/tcp' },
            { appPort: '8140/udp' },
        ]) {
            docker(resolve(path('..')), unrelated);
            assert.equal((await run('status')).status, 'unverified');
        }
    }
    assert.ok(requests.every((route) => ['/rediger-kart', '/account/me'].includes(route)));
    assert.ok(!existsSync(path('.env.agent-mcp')));
    assert.equal((await run('ensure')).created, true);
});

// Under `laravel dev` (and `npm run dev`) the app serves the modules of Vite's dev server, which `public/hot` names,
// and no build at all.
test('a checkout that runs Vite’s dev server is matched by the app that serves it', async (t) => {
    let served = 'http://[::1]:5173';
    const { path, configure, run, command } = await scenario(t, {
        respond(req, res) {
            if (req.url !== '/rediger-kart') return false;
            res.end(`<script type="module" src="${served}/@vite/client"></script>`);
            return true;
        },
    });
    configure();
    mkdirSync(path('public'), { recursive: true });
    await assert.rejects(command('ensure'), /npm run build/);
    writeFileSync(path('public/hot'), 'http://[::1]:5174');
    await assert.rejects(command('ensure'), /does not match the served build/);
    writeFileSync(path('public/hot'), `${served}\n`);
    assert.equal((await run('ensure')).created, true);
});

test('a live walk is offered from a site Vite’s dev server serves, with no build or an old map preview', async (t) => {
    const hot = 'http://[::1]:5173';
    const { path, configure, run, state, origin } = await scenario(t, {
        respond(req, res) {
            if (req.url !== '/rediger-kart') return false;
            res.end(`<script type="module" src="${hot}/@vite/client"></script>`);
            return true;
        },
    });
    configure();
    mkdirSync(path('public'), { recursive: true });
    writeFileSync(path('public/hot'), hot);
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const { tripId } = (await call('mark_walk', { action: 'start', route: 'configured' })).result;
    const offer = () => panelCommand(path('.'), origin, 'request-live', '--peer=walk_peer', `--trip-id=${tripId}`);

    assert.deepEqual(await offer(), answered('requested'));
    // A `make mark-map` build left behind is not what the dev server serves.
    mkdirSync(path('public/build'), { recursive: true });
    writeFileSync(path('public/build/manifest.json'), '{"resources/js/mark/replay.ts":{"file":"assets/preview.js"}}');
    assert.deepEqual(await offer(), answered('unchanged'));
});

// In the Docker stack APP_PORT publishes the app on one port while it listens on another inside the container, and
// compose gives it that address in place of `.env`'s.
test('in a container the tools follow compose’s address and dial the port the server listens on', async (t) => {
    const hosts = new Set();
    const { origin, path, state, configure, manifest, run } = await scenario(t, {
        respond: (req) => void hosts.add(req.headers.host),
    });
    const port = new URL(origin).port;
    const published = `http://localhost:${port === '8200' ? 8201 : 8200}`;
    state.published = published;
    configure('http://localhost:8140');
    manifest();
    // Stands for the container's marker file, which a test on the host cannot make.
    writeFileSync(
        path('in-container.mjs'),
        `import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const exists = fs.existsSync;
        fs.existsSync = (file) => file === '/.dockerenv' || exists(file);
        syncBuiltinESMExports();`,
    );
    const env = {
        APP_URL: published,
        SERVER_PORT: port,
        NODE_OPTIONS: `--import=${pathToFileURL(path('in-container.mjs')).href}`,
    };
    assert.equal((await run('ensure', env)).created, true);
    assert.deepEqual([...hosts], [new URL(published).host]);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'))), [published]);
    // The panel names the app it is a page of, which is compose's address and not `.env`'s.
    const panel = await promisify(execFile)(
        process.execPath,
        ['bin/agent/mark-panel.mjs', 'status', `--origin=${published}`],
        { cwd: path('.'), env: { ...process.env, ...agentDockerEnvironment(path('.')), ...env } },
    );
    assert.equal(JSON.parse(panel.stdout).setup, true);
});

test('outside a container the caller’s APP_URL and SERVER_PORT are not read', async (t) => {
    if (existsSync('/.dockerenv')) return t.skip('Host only');
    const { origin, path, configure, manifest, run } = await scenario(t);
    configure();
    manifest();
    assert.equal((await run('ensure', { APP_URL: 'http://localhost:8200', SERVER_PORT: '8201' })).created, true);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'))), [origin]);
});

test('a native listener from another checkout is refused even with the same frontend build', async (t) => {
    const { path, requests, command, configure, manifest } = await scenario(t, { otherCheckout: true });
    configure();
    manifest();
    await assert.rejects(command('ensure'), /native listener/);
    assert.deepEqual(requests, []);
    assert.ok(!existsSync(path('.env.agent-mcp')));
});

test('a forwarding process in this checkout cannot receive credentials by choosing the app’s argv', async (t) => {
    const { path, requests, command, configure, manifest, docker, run } = await scenario(t, { forwarder: true });
    configure();
    manifest();
    await assert.rejects(command('ensure'), /native listener/);
    assert.deepEqual(requests, []);
    assert.ok(!existsSync(path('.env.agent-mcp')));
    if (!existsSync('/.dockerenv')) {
        const alias = path('mount with trailing whitespace \n');
        symlinkSync(path('.'), alias);
        docker(alias);
        assert.equal((await run('ensure')).created, true);
    }
});

test('the conventional local debug binary can serve the checkout', async (t) => {
    const { configure, manifest, run } = await scenario(t, { debug: true });
    configure();
    manifest();
    assert.equal((await run('ensure')).created, true);
});

for (const owner of ['native', 'docker']) {
    test(`a ${owner} listener replaced during the anonymous probes receives no credentials`, async (t) => {
        if (owner === 'docker' && existsSync('/.dockerenv')) return t.skip('Docker host only');
        const { configure, manifest, path, docker, requests, command, replaceListener } = await scenario(t, {
            realListener: true,
            async respond(req) {
                if (req.url !== '/account/me' || req.headers.cookie) return;
                if (owner === 'docker') docker(path('.'), { id: 'second' });
                else await replaceListener();
            },
        });
        configure();
        manifest();
        if (owner === 'docker') docker(path('.'));
        await assert.rejects(command('ensure'), /listener|serving worktree/);
        assert.deepEqual(requests, ['/rediger-kart', '/account/me']);
        assert.ok(!existsSync(path('.env.agent-mcp')));
    });
}

for (const [during, expected] of Object.entries({
    login: ['/login'],
    challenge: ['/login', '/api/auth/altcha'],
    registration: ['/login', '/api/auth/altcha', '/register'],
    retry: ['/login', '/api/auth/altcha', '/register', '/login'],
    identity: ['/login', '/api/auth/altcha', '/register', '/login', '/account/me'],
})) {
    test(`a same-origin listener swap during ${during} receives no further credentials or cookies`, async (t) => {
        const { configure, manifest, requests, state, command, replaceListener } = await scenario(t, {
            realListener: true,
            async respond() {
                if (requests.length === expected.length + 2) await replaceListener();
            },
        });
        configure();
        manifest();
        state.concurrent = true;
        await assert.rejects(command('ensure'), /native listener/);
        assert.deepEqual(requests, ['/rediger-kart', '/account/me', ...expected]);
    });
}

test('Mark browser redemption refuses a replacement listener on the same origin', async (t) => {
    const { configure, manifest, path, origin, run, replaceListener, requests } = await scenario(t, {
        realListener: true,
    });
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const reply = await call('browser_login', { persona: 'mark', locale: 'nn', page: 'profile/edit' });
    assert.equal(reply.isError, false);
    assert.equal(reply.result.destination, origin + '/nn/profil/rediger');
    const before = requests.length;
    await replaceListener();
    const url = new URL(reply.result.url);
    const agent = new Agent({ proxyEnv: null });
    try {
        const response = await new Promise((resolve, reject) => {
            const req = request(
                {
                    agent,
                    hostname: '127.0.0.1',
                    port: url.port,
                    path: url.pathname,
                    headers: { Host: url.host },
                    signal: AbortSignal.timeout(requestLimit),
                },
                (res) => {
                    res.resume();
                    resolve(res);
                },
            );
            req.once('error', () => reject(new Error('Could not reach the private handoff listener.')));
            req.end();
        });
        assert.equal(response.statusCode, 404);
        assert.equal('set-cookie' in response.headers, false);
        assert.equal('location' in response.headers, false);
    } finally {
        agent.destroy();
    }
    assert.equal(requests.length, before);
});
