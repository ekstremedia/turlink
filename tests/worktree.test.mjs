/** A site of its own for a worktree (`bin/worktree.sh`): in a scratch repository, with stubbed tools. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import {
    application,
    dbUrl,
    handMade,
    listen,
    roles,
    running,
    scratch,
    setting,
    write,
} from './support/worktree-scratch.mjs';

test('make worktree makes the branch and the worktree from origin/main and starts a site of its own', async (t) => {
    const { root, main, tool, git, ok, read, databases, base } = await scratch(t);
    // Exported in the caller's shell: none of it may reach the app, which would otherwise prefer it to .env, send
    // Git to another repository or psql to another server, or take a value the script uses away from it.
    const run = ok(tool, 'worktree', {
        args: ['name=gpx-preview'],
        extra: {
            DATABASE_URL: dbUrl('turlink'),
            APP_URL: 'https://turlink.no',
            DEV_LOGIN_USER: 'intruder',
            DEV_LOGIN_DOCKER: 'true',
            login_user: 'intruder',
            GIT_DIR: '/nonexistent',
            GIT_WORK_TREE: '/nonexistent',
            GIT_INDEX_FILE: '/nonexistent',
            PGHOSTADDR: '203.0.113.9',
            PGSERVICE: 'elsewhere',
            PGSERVICEFILE: '/nonexistent',
            NODE_ENV: 'production',
            CARGO_TARGET_DIR: '/nonexistent',
            CARGO_BUILD_TARGET_DIR: '/nonexistent',
            CARGO_BUILD_BUILD_DIR: '/nonexistent',
            CARGO_BUILD_TARGET: 'wasm32-unknown-unknown',
            dir: '/nonexistent',
            here: '/nonexistent',
            main: '/nonexistent',
            database: 'turlink',
            db_port: '1',
            port: '8140',
            psql_bin: '/nonexistent',
        },
    });
    const directory = join(root, 'turlink-web-gpx-preview');

    assert.equal(git(directory, 'branch', '--show-current'), 'feat/gpx-preview');
    assert.equal(git(directory, 'rev-parse', 'HEAD'), git(main, 'rev-parse', 'origin/main'));
    assert.throws(() => git(directory, 'rev-parse', '--abbrev-ref', 'feat/gpx-preview@{upstream}'));
    assert.equal(existsSync(join(directory, 'bin/worktree.sh')), false, 'origin/main has no script yet');

    assert.equal(statSync(join(directory, '.env')).mode & 0o777, 0o600);
    const port = Number(setting(directory, 'SERVER_PORT'));
    assert.equal(port, base);
    assert.equal(setting(directory, 'APP_URL'), `http://localhost:${port}`);
    assert.equal(setting(directory, 'REVERB_PORT'), String(port + 1000));
    assert.equal(setting(directory, 'DATABASE_URL'), dbUrl('turlink_wgpx_preview'));
    assert.equal(setting(directory, 'DATABASE_URL', '.env.testing'), dbUrl('turlink_wgpx_preview_test'));
    assert.deepEqual([setting(directory, 'REDIS_DB'), setting(directory, 'REDIS_CACHE_DB')], ['2', '3']);
    assert.equal(Buffer.from(setting(directory, 'APP_KEY').replace('base64:', ''), 'base64').length, 32);
    assert.equal(setting(directory, 'MAIL_HOST'), '127.0.0.1');
    assert.equal(setting(directory, 'FRIEND_MAIL_DEMO'), 'true');
    assert.equal(setting(directory, 'TILES_PATH'), join(main, 'storage/tiles'));
    assert.equal(setting(directory, 'SATELLITE_ENABLED'), 'false');
    assert.doesNotMatch(readFileSync(join(directory, '.env'), 'utf8'), /MAIN-CHECKOUT/);

    assert.deepEqual(databases().slice(3), ['turlink_wgpx_preview', 'turlink_wgpx_preview_test']);
    assert.equal(
        read('npm.log'),
        // Named, so that no `omit`, exported or in an .npmrc, leaves a part out.
        'turlink-web-gpx-preview ci --no-audit --no-fund --include=dev --include=optional --include=peer\n' +
            'turlink-web-gpx-preview run build\n',
    );
    // The two npm runs and cargo saw none of the shell's settings for them.
    assert.equal(read('settings.log'), '    \n'.repeat(3));
    assert.equal(read('cargo.log'), 'turlink-web-gpx-preview build --release --locked\n');
    const started = read('app.log').trim().split('\n').sort();
    assert.deepEqual(
        started,
        ['migrate', 'dev:accounts', '', 'queue:work', 'queue:work', 'reverb:start']
            .map((command) => `${command}|${dbUrl('turlink_wgpx_preview')}|unset`)
            .sort(),
    );
    assert.deepEqual(Object.keys(running(directory)).sort(), [...roles].sort());
    assert.equal(read('login.log'), '', 'the caller cannot turn on local login');

    assert.match(run.stdout, new RegExp(`site: http://localhost:${port} `));
    for (const secret of [
        setting(directory, 'APP_KEY'),
        setting(directory, 'REVERB_APP_SECRET'),
        'secret',
        '://turlink',
    ]) {
        assert.ok(!run.all.includes(secret), `printed ${secret}`);
    }
    // The password is never an argument of a command.
    assert.doesNotMatch(read('psql.log') + read('env.log'), /secret/);
    // Nor are the new secrets readable by others while .env is written.
    assert.match(read('modes.log'), /^(-rw-------\n)+$/);
});

test('a configured account is left alone unless the caller opts in to copying it', async (t) => {
    const { main, ok, tool, read } = await scratch(t);
    const env = join(main, '.env');
    writeFileSync(env, readFileSync(env, 'utf8') + 'PROD_SYNC_USER=walker\n');
    ok(tool, 'worktree', { args: ['name=trial'], extra: { with: 'account' } });
    ok(tool, 'site', { args: ['name=trial'] });
    assert.doesNotMatch(read('app.log'), /^copy/m);
    assert.equal(read('login.log'), '');
});

test('the administrator in .env gets the login button, and a running site restarts for it once', async (t) => {
    const { main, ok, tool, read, site } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    const env = join(main, '.env');
    writeFileSync(env, readFileSync(env, 'utf8') + 'TEST_ADMIN_USERNAME=boss\n');
    ok(tool, 'site', { args: ['name=trial'] });
    const after = running(directory);
    assert.notEqual(after.server, before.server);
    assert.equal(read('login.log'), 'server|boss|unset\n');
    ok(tool, 'site', { args: ['name=trial'] });
    assert.deepEqual(running(directory), after);

    const made = read('app.log').match(/^dev:accounts\|/gm).length;
    assert.equal(ok(tool, 'accounts', { args: ['name=trial'] }).stderr, '');
    assert.equal(read('app.log').match(/^dev:accounts\|.*turlink_wtrial\|unset$/gm).length, made + 1);
});

test('opting in on a running site restarts it with the local login', async (t) => {
    const { main, ok, tool, read, site } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    const env = join(main, '.env');
    writeFileSync(env, readFileSync(env, 'utf8') + 'PROD_SYNC_USER=walker\n');
    ok(tool, 'site', { args: ['name=trial', 'with=account'] });
    assert.notEqual(running(directory).server, before.server);
    assert.equal(read('login.log'), 'server|walker|unset\n');
});

test("a site gets the account of the main checkout's site, before it starts", async (t) => {
    const { root, main, ok, tool, read } = await scratch(t);
    const env = readFileSync(join(main, '.env'), 'utf8');
    writeFileSync(join(main, '.env'), `${env}PROD_SYNC_USER=walker\n`);
    // Either would send the copy to another server.
    const extra = { PGHOSTADDR: '203.0.113.9', PGSERVICE: 'elsewhere', PGSERVICEFILE: '/nonexistent' };
    const setup = ok(tool, 'worktree', { args: ['name=trial', 'with=account'], extra });
    const steps = read('app.log').trim().split('\n');
    assert.match(steps[0], /^migrate\|/);
    // From `turlink` into the site's own database and never the tests', the password in the environment alone.
    assert.equal(steps[1], 'copy turlink turlink_wtrial walker|turlink:secret@127.0.0.1:5440|');
    // After the copy, which leaves an account that is there alone.
    assert.match(steps[2], /^dev:accounts\|/);
    assert.equal(steps.length, 3 + roles.length);
    assert.equal(read('login.log'), 'server|walker|unset\n', 'only the server gets the copied account');
    assert.doesNotMatch(setup.all, /walker/);
    assert.doesNotMatch(readFileSync(join(root, 'turlink-web-trial/.env'), 'utf8'), /^PROD_SYNC_USER=|walker/m);
});

test('every site gets the accounts of the main checkout’s .env, and a later run brings what changed', async (t) => {
    const { main, ok, tool, read, site } = await scratch(t);
    const env = join(main, '.env');
    const before = readFileSync(env, 'utf8');
    const directory = site('trial');
    assert.equal(setting(directory, 'TEST_USER_PASSWORD'), undefined, 'the main checkout has none');
    assert.equal(setting(directory, 'TEST_USER_USERNAME'), 'testtestesen');

    const accounts = [
        'TEST_USER_PASSWORD="made up & | \\\\ 1"',
        'TEST_ADMIN_NAME="Åse Made Up"',
        'TEST_ADMIN_USERNAME=walker',
        'TEST_ADMIN_EMAIL=walker@example.com',
        "TEST_ADMIN_PASSWORD='made up 2'",
        'TEST_FRIEND_PASSWORD="made up 3"',
    ];
    writeFileSync(env, `${before}${accounts.join('\n')}\n`);
    const processes = running(directory);
    const again = ok(tool, 'site', { args: ['name=trial'] });
    const own = readFileSync(join(directory, '.env'), 'utf8').split('\n');
    // As they are written there, so that the app reads the same value.
    for (const line of accounts) assert.equal(own.filter((other) => other === line).length, 1, line);
    assert.equal(setting(directory, 'TEST_USER_USERNAME'), 'testtestesen', 'what the main checkout lacks stays');
    assert.equal(statSync(join(directory, '.env')).mode & 0o777, 0o600);
    assert.equal(read('app.log').match(/^dev:accounts\|/gm).length, 2);
    assert.notEqual(running(directory).server, processes.server, 'the login button needs a new server');
    assert.doesNotMatch(again.all + read('psql.log') + read('env.log'), /made up|Made Up|walker/);
});

test('weather and radar come along when the main checkout has them on, and only then', async (t) => {
    const { root, main, ok, tool } = await scratch(t);
    const env = join(main, '.env');
    const before = readFileSync(env, 'utf8');
    const agent = 'YR_USER_AGENT="made-up test@example.com"\n';
    const directory = join(root, 'turlink-web-trial');
    const switches = () => [setting(directory, 'YR_ENABLED'), setting(directory, 'RADAR_ENABLED')];

    writeFileSync(env, `${before}YR_ENABLED=true\nRADAR_ENABLED=true\n`);
    ok(tool, 'worktree', { args: ['name=trial'] });
    assert.deepEqual(switches(), ['false', 'false'], 'without a user agent nobody is asked');

    writeFileSync(env, `${before}${agent}RADAR_ENABLED=true\n`);
    ok(tool, 'site', { args: ['name=trial'] });
    assert.deepEqual(switches(), ['false', 'true']);

    writeFileSync(env, `${before}${agent}YR_ENABLED=true\nRADAR_ENABLED=true\n`);
    const run = ok(tool, 'site', { args: ['name=trial', 'with=warnings'] });
    assert.deepEqual(switches(), ['true', 'true']);
    assert.equal(setting(directory, 'WARNINGS_ENABLED'), 'true');
    assert.match(run.stdout, /verified: warnings,weather,radar/);
    assert.doesNotMatch(run.all, /test@example/);
});

test('a site whose branch cannot make the accounts starts without them, and says so', async (t) => {
    const { root, ok, tool, base } = await scratch(t);
    writeFileSync(join(root, 'accounts.fails'), '');
    const run = ok(tool, 'worktree', { args: ['name=older'] });
    assert.match(run.stdout, /note: the accounts in \.env are not all on this site/);
    assert.match(run.stdout, new RegExp(`site: http://localhost:${base} `));
});

// Run from a checkout whose script is older, a new site would quietly miss what its own branch copies.
test('the test user’s requests are added to a running site when the main checkout has an administrator', async (t) => {
    const { root, main, git, ok, tool, read } = await scratch(t);
    const script = join(main, 'bin/example-data.mjs');
    write(script, `#!/bin/sh\necho "review $*" >> "${root}/app.log"\n[ ! -f "${root}/review.fails" ]\n`, 0o755);
    git(main, 'add', 'bin');
    git(main, 'commit', '-q', '-m', 'Review requests');
    git(main, 'push', '-q', 'origin', 'main');
    ok(tool, 'worktree', { args: ['name=trial'] });
    assert.doesNotMatch(read('app.log'), /^review/m);

    const env = join(main, '.env');
    writeFileSync(env, `${readFileSync(env, 'utf8')}TEST_ADMIN_NAME=Boss\nTEST_ADMIN_USERNAME=boss\n`);
    ok(tool, 'site', { args: ['name=trial'] });
    assert.doesNotMatch(read('app.log'), /^review/m, 'the administrator is not filled in');
    writeFileSync(env, `${readFileSync(env, 'utf8')}TEST_ADMIN_EMAIL=boss@example.com\n`);
    // Nobody has a password in .env: the app makes them.
    assert.match(
        ok(tool, 'site', { args: ['name=trial'] }).stdout,
        /^passwords: make accounts name=trial, every address: make info name=trial$/m,
    );
    const directory = realpathSync(join(root, 'turlink-web-trial'));
    assert.ok(read('app.log').includes(`review turlink_wtrial ${directory}\n`));

    writeFileSync(join(root, 'review.fails'), '');
    const failed = ok(tool, 'site', { args: ['name=trial'] });
    assert.match(failed.stdout, /note: the example walks and requests are not all there/);
});

test("a site is filled by its own branch's scripts, wherever make is run", async (t) => {
    const { root, main, git, ok, tool, read } = await scratch(t);
    for (const what of ['account', 'routes']) {
        write(join(main, `bin/copy-${what}.sh`), `#!/bin/sh\necho "own ${what} $*" >> "${root}/app.log"\n`, 0o755);
    }
    git(main, 'add', 'bin');
    git(main, 'commit', '-q', '-m', 'Copy more');
    git(main, 'push', '-q', 'origin', 'main');
    writeFileSync(join(main, '.env'), `${readFileSync(join(main, '.env'), 'utf8')}PROD_SYNC_USER=walker\n`);

    ok(tool, 'worktree', { args: ['name=trial', 'with=account'] });
    ok(tool, 'site-routes', { args: ['name=trial'] });
    assert.deepEqual(read('app.log').match(/^(own |copy |routes ).*$/gm), [
        'own account turlink turlink_wtrial walker',
        'own routes turlink turlink_wtrial',
    ]);
});

test('a site starts without the account when it cannot be copied, and says so', async (t) => {
    const { root, main, ok, tool, read, base } = await scratch(t);
    const unnamed = ok(tool, 'worktree', { args: ['name=one', 'with=account'] });
    assert.match(unnamed.stdout, /note: no account is copied to this site; name yours as PROD_SYNC_USER/);
    assert.doesNotMatch(read('app.log'), /^copy/m);

    writeFileSync(join(main, '.env'), `${readFileSync(join(main, '.env'), 'utf8')}PROD_SYNC_USER=walker\n`);
    writeFileSync(join(root, 'copy.fails'), '');
    const failed = ok(tool, 'worktree', { args: ['name=two', 'with=account'] });
    assert.match(failed.stderr, /copy-account: refused/);
    assert.match(failed.stdout, /note: this site does not have your account; .*make site with=account tries again/);
    assert.match(failed.stdout, new RegExp(`site: http://localhost:${base + 1} `));
    assert.equal(read('login.log'), '', 'missing or failed copies leave local login off');
});

test("a site gets the marked routes only when asked, from the main checkout's site", async (t) => {
    const { root, tool, make, ok, read, site } = await scratch(t);
    const directory = site('trial');
    ok(tool, 'site', { args: ['name=trial'] });
    assert.doesNotMatch(read('app.log'), /^routes/m);

    // Either would send the copy to another server.
    const extra = { PGHOSTADDR: '203.0.113.9', PGSERVICE: 'elsewhere', PGSERVICEFILE: '/nonexistent' };
    const processes = running(directory);
    ok(tool, 'site-routes', { args: ['name=trial'], extra });
    // Then the site's own program draws the paths where its branch draws them another way.
    assert.deepEqual(read('app.log').match(/^routes.*$/gm), [
        'routes turlink turlink_wtrial|turlink:secret@127.0.0.1:5440|',
        `routes:tiles|${dbUrl('turlink_wtrial')}|unset`,
    ]);
    assert.deepEqual(running(directory), processes, 'the site runs on');

    writeFileSync(join(root, 'copy.fails'), '');
    const failed = make(tool, 'site-routes', { args: ['name=trial'] });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /copy-routes: refused/);
    assert.equal(read('app.log').match(/^routes:tiles/gm).length, 1, 'nothing is drawn after a copy that failed');
});

test('one command prepares weather and local routes, checks the map and can be repeated', async (t) => {
    const { root, main, tool, ok, read, base } = await scratch(t);
    const source = join(main, '.env');
    const agent = '"Trail Demo/1.0 (test@example.invalid)"';
    const original =
        readFileSync(source, 'utf8') +
        `YR_ENABLED=true\nYR_USER_AGENT=${agent}\nYR_USER_AGENT=ignored\nYR_OTHER=private\n`;
    writeFileSync(source, original);
    const args = ['name=trial', 'with=weather,routes'];
    const run = ok(tool, 'worktree', { args });
    const directory = join(root, 'turlink-web-trial');
    assert.equal(setting(directory, 'YR_ENABLED'), 'true');
    assert.equal(setting(directory, 'YR_USER_AGENT'), agent);
    assert.equal(setting(directory, 'WARNINGS_ENABLED'), 'false');
    assert.equal(setting(directory, 'RADAR_ENABLED'), 'false');
    assert.doesNotMatch(readFileSync(join(directory, '.env'), 'utf8'), /MAIN-CHECKOUT|YR_OTHER|ignored/);
    assert.equal(readFileSync(source, 'utf8'), original);
    assert.equal(statSync(join(directory, '.env')).mode & 0o777, 0o600);
    assert.doesNotMatch(run.all, /test@example|ignored|YR_OTHER/);
    assert.match(read('app.log'), /^migrate.*\ndev:accounts.*\nroutes turlink turlink_wtrial\|.*\nroutes:tiles\|/);
    assert.match(read('curl.log'), new RegExp(`:${base}/kart\\n`));
    assert.deepEqual(
        read('curl.log')
            .split('\n')
            .filter((url) => url.includes('/api/weather')),
        [`http://localhost:${base}/api/weather`, `http://localhost:${base}/api/weather/rain`],
    );
    assert.match(read('curl.log'), new RegExp(`:${base}/api/routes/map\\n`));
    assert.match(run.stdout, /verified: weather,routes/);
    const before = running(directory);
    ok(tool, 'site', { args });
    assert.deepEqual(running(directory), before);
});

test('adding options to a running site changes only that site and preserves other settings', async (t) => {
    const { main, tool, ok, site, read } = await scratch(t);
    const source = join(main, '.env');
    writeFileSync(source, readFileSync(source, 'utf8') + 'YR_USER_AGENT="Weather Demo"\n');
    const other = site('other');
    const neighbour = running(other);
    const directory = site('trial');
    const initial = running(directory);
    const key = setting(directory, 'APP_KEY');
    ok(tool, 'site', { args: ['name=trial', 'with=radar,warnings'] });
    assert.doesNotMatch(read('curl.log'), /\/api\/weather/);
    assert.equal(setting(directory, 'RADAR_ENABLED'), 'true');
    assert.equal(setting(directory, 'WARNINGS_ENABLED'), 'true');
    assert.equal(setting(directory, 'YR_USER_AGENT'), '"Weather Demo"');
    assert.equal(setting(directory, 'YR_ENABLED'), 'false');
    assert.notEqual(running(directory).server, initial.server);
    writeFileSync(source, readFileSync(source, 'utf8') + 'YR_ENABLED=true\n');
    ok(tool, 'site', { args: ['name=trial', 'with=weather'] });
    assert.equal(setting(directory, 'YR_ENABLED'), 'true');
    assert.equal(setting(directory, 'APP_KEY'), key);
    assert.equal(setting(directory, 'WARNINGS_ENABLED'), 'true');
    assert.equal(setting(other, 'YR_ENABLED'), 'false');
    assert.deepEqual(running(other), neighbour);
    assert.doesNotMatch(read('app.log'), /^routes/m);
});

test('a site can enable Satellite explicitly and verifies the switch without fetching imagery', async (t) => {
    const { root, tool, site, make, ok, read } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    ok(tool, 'site', { args: ['name=trial'] });
    assert.equal(setting(directory, 'SATELLITE_ENABLED'), 'false');
    assert.deepEqual(running(directory), before);

    const args = ['name=trial', 'with=satellite'];
    assert.match(ok(tool, 'site', { args }).stdout, /verified: satellite/);
    assert.equal(setting(directory, 'SATELLITE_ENABLED'), 'true');
    assert.equal(setting(directory, 'YR_ENABLED'), 'false');
    const restarted = running(directory);
    assert.notEqual(restarted.server, before.server);
    assert.match(read('curl.log'), /\/kart\n/);
    assert.doesNotMatch(read('curl.log'), /satellite|imagery|\/tiles\//i);

    writeFileSync(join(root, 'map.off'), '');
    const failed = make(tool, 'site', { args });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /does not have satellite enabled/);
    assert.deepEqual(running(directory), restarted, 'unchanged settings leave the site running');
});

test("a worktree uses the main checkout's published database ports, even from another checkout", async (t) => {
    const { main, tool, env, site, read, ok, make } = await scratch(t);
    const redis = env.TURLINK_REDIS_PORT;
    delete env.TURLINK_REDIS_PORT;
    writeFileSync(join(main, '.env'), `DB_PORT="15440" # this stack\nREDIS_PORT=${redis}\n`);
    const directory = site('trial');
    const database = dbUrl('turlink_wtrial').replace(':5440/', ':15440/');
    assert.equal(setting(directory, 'DATABASE_URL'), database);
    assert.equal(setting(directory, 'DATABASE_URL', '.env.testing'), database + '_test');
    assert.equal(setting(directory, 'REDIS_URL'), `redis://127.0.0.1:${redis}`);
    assert.match(read('psql.log'), /-p 15440 /);
    assert.doesNotMatch(read('psql.log'), /-p 5440 /);
    ok(tool, 'site-routes', { args: ['name=trial'] });
    assert.match(read('app.log'), /routes turlink turlink_wtrial\|.*:15440\|/);

    // Changing stacks must not silently move an existing site's databases.
    const before = readFileSync(join(directory, '.env'), 'utf8');
    writeFileSync(join(main, '.env'), `DB_PORT=15441\nREDIS_PORT=${redis}\n`);
    const moved = make(tool, 'site', { args: ['name=trial'] });
    assert.notEqual(moved.status, 0);
    assert.match(moved.stderr, /DATABASE_URL.*127\.0\.0\.1:15441/);

    const other = await listen();
    t.after(() => other.close());
    writeFileSync(join(main, '.env'), `DB_PORT=15440\nREDIS_PORT=${other.address().port}\n`);
    const stale = make(tool, 'site', { args: ['name=trial'] });
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /REDIS_URL/);
    assert.equal(readFileSync(join(directory, '.env'), 'utf8'), before);
    assert.equal(read('psql.log').match(/CREATE DATABASE/g).length, 2);
});

test('explicit worktree port overrides take precedence over the main checkout', async (t) => {
    const { main, env, site, read } = await scratch(t);
    writeFileSync(join(main, '.env'), 'DB_PORT=15440\nREDIS_PORT=1\n');
    env.TURLINK_DB_PORT = '25440';
    const directory = site('trial');
    assert.match(setting(directory, 'DATABASE_URL'), /:25440\/turlink_wtrial$/);
    assert.equal(setting(directory, 'REDIS_URL'), `redis://127.0.0.1:${env.TURLINK_REDIS_PORT}`);
    assert.match(read('psql.log'), /-p 25440 /);
    assert.doesNotMatch(read('psql.log'), /-p 15440 /);
});

test('invalid stack ports stop setup before a database is contacted or a worktree made', async (t) => {
    const { root, main, tool, env, make, read } = await scratch(t);
    delete env.TURLINK_REDIS_PORT;
    for (const line of ['DB_PORT=0', 'DB_PORT=65536', 'DB_PORT=54.*', 'REDIS_PORT=-1', 'REDIS_PORT=not-a-port']) {
        writeFileSync(join(main, '.env'), line + '\n');
        const refused = make(tool, 'worktree', { args: ['name=trial'] });
        assert.notEqual(refused.status, 0, line);
        assert.match(refused.stderr, new RegExp(line.split('=')[0]));
    }
    const override = make(tool, 'worktree', { args: ['name=trial'], extra: { TURLINK_DB_PORT: '123?4' } });
    assert.notEqual(override.status, 0);
    assert.match(override.stderr, /TURLINK_DB_PORT/);
    assert.equal(read('psql.log'), '');
    assert.equal(existsSync(join(root, 'turlink-web-trial')), false);
});

test('a second run changes nothing', async (t) => {
    const { tool, ok, read, site } = await scratch(t);
    const directory = site('trial');
    const before = {
        env: readFileSync(join(directory, '.env'), 'utf8'),
        testing: readFileSync(join(directory, '.env.testing'), 'utf8'),
        npm: read('npm.log'),
        cargo: read('cargo.log'),
        processes: running(directory),
    };
    ok(tool, 'worktree', { args: ['name=trial'], extra: { with: 'weather,routes' } });
    ok(tool, 'site', { args: ['name=trial'] });
    assert.equal(readFileSync(join(directory, '.env'), 'utf8'), before.env);
    assert.equal(readFileSync(join(directory, '.env.testing'), 'utf8'), before.testing);
    assert.equal(read('npm.log'), before.npm);
    assert.equal(read('cargo.log'), before.cargo.repeat(3), 'Cargo is asked each time what changed');
    assert.deepEqual(running(directory), before.processes);
    assert.equal(read('psql.log').match(/CREATE DATABASE/g).length, 2);
});

test('a site is built again when its code changed, and only the part that did', async (t) => {
    const { root, ok, tool, read, site } = await scratch(t);
    const directory = site('trial');
    const again = () => ok(tool, 'site', { args: ['name=trial'] });
    const builds = () => read('npm.log').match(/run build$/gm).length;
    const first = running(directory);

    // A file's time has whole seconds here.
    const later = new Date(Date.now() + 5000);
    const component = join(directory, 'resources/js/Changed.vue');
    write(component, '<template />\n');
    utimesSync(component, later, later);
    writeFileSync(join(directory, 'public/hot'), 'http://localhost:1\n');
    again();
    assert.equal(builds(), 2, 'a dev server that is gone does not count');

    const rust = running(directory);
    writeFileSync(join(root, 'application'), `${application(root)}# changed\n`);
    utimesSync(component, new Date(0), new Date(0));
    again();
    assert.equal(builds(), 2);
    assert.notEqual(running(directory).server, rust.server, 'the server runs what was built');
    assert.notEqual(rust.server, first.server);
});

test('make dev starts the site, and then the dev server unless one runs', async (t) => {
    const { ok, tool, read, site } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    const component = join(directory, 'resources/js/Changed.vue');
    write(component, '<template />\n');
    utimesSync(component, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    ok(tool, 'dev', { args: ['name=trial'] });
    assert.equal(read('npm.log').match(/run build$/gm).length, 1, 'Vite needs no build');
    assert.match(read('npm.log'), /^turlink-web-trial run dev:vite$/m);
    assert.deepEqual(running(directory), before);

    const vite = createServer().listen(0, '127.0.0.1');
    await once(vite, 'listening');
    t.after(() => vite.close());
    const address = `http://localhost:${vite.address().port}`;
    writeFileSync(join(directory, 'public/hot'), address);
    assert.match(
        ok(tool, 'dev', { args: ['name=trial'] }).stdout,
        new RegExp(`running for this site already: ${address}`),
    );
    assert.equal(read('npm.log').match(/dev:vite/g).length, 1);
});

test('make site-reset empties the site’s own database after asking, and fills it again', async (t) => {
    const { ok, make, tool, read, site } = await scratch(t);
    const directory = site('trial');
    const other = site('other');
    const photo = join(directory, 'storage/app/private/route-photos/1/full.avif');
    write(photo, 'made up');
    const before = running(directory);
    const neighbour = running(other);

    assert.notEqual(make(tool, 'site-reset', { args: ['name=trial'], input: 'n\n' }).status, 0);
    assert.deepEqual(running(directory), before);
    assert.doesNotMatch(read('psql.log'), /DROP/);

    const run = ok(tool, 'site-reset', { args: ['name=trial'], input: 'y\n' });
    assert.match(run.stdout, /dropped database turlink_wtrial\ncreated database turlink_wtrial\n/);
    assert.deepEqual(read('psql.log').match(/DROP DATABASE[^;]*?"[^"]+"/g), [
        'DROP DATABASE IF EXISTS "turlink_wtrial"',
    ]);
    assert.notEqual(running(directory).server, before.server);
    assert.deepEqual(running(other), neighbour);
    assert.ok(!existsSync(photo));
});

test("the main checkout's compiled dependencies are cloned, and never its binary", async (t) => {
    const { root, main, read, site } = await scratch(t);
    write(join(main, 'target/release/deps/libserde.rlib'), 'compiled');
    write(join(main, 'target/release/turlink-web'), '#!/bin/sh\nexit 1\n', 0o755);
    const directory = site('trial');

    // Only macOS has `cp -c`; anywhere else the build is cold.
    const cloned = process.platform === 'darwin';
    assert.equal(existsSync(join(directory, 'target/release/deps/libserde.rlib')), cloned);
    assert.equal(
        read('cargo.log'),
        (cloned
            ? 'turlink-web-trial clean --locked --release --target-dir target/clone.partial -p turlink-web -p turlink-core -p turlink-wasm\n'
            : '') + 'turlink-web-trial build --release --locked\n',
    );
    assert.equal(readFileSync(join(directory, 'target/release/turlink-web'), 'utf8'), application(root));
    assert.equal(existsSync(join(directory, 'target/clone.partial')), false);
});

// The clone is macOS's `cp -c`; a run that stops in the middle of it must leave nothing a rerun would trust.
test('a clone that stops halfway is not taken for a build', { skip: process.platform !== 'darwin' }, async (t) => {
    const { root, main, make, ok, tool } = await scratch(t);
    write(join(main, 'target/release/turlink-web'), `${application(root)}# another branch's build\n`, 0o755);
    // Stopped dead while copying: the shell that ran `cp` is killed once the files are there.
    write(
        join(root, 'stubs/cp'),
        `#!/bin/sh
/bin/cp "$@" || exit
if [ "$1" = -c ] && [ -f "${root}/cp.kills" ]; then rm "${root}/cp.kills"; kill -9 $PPID; fi
`,
        0o755,
    );
    for (const [name, stop] of [
        ['copying', 'cp.kills'],
        ['cleaning', 'clean.fails'],
    ]) {
        writeFileSync(join(root, stop), '');
        assert.notEqual(make(tool, 'worktree', { args: [`name=${name}`] }).status, 0, name);
        ok(tool, 'site', { args: [`name=${name}`] });
        const built = join(root, `turlink-web-${name}/target/release/turlink-web`);
        assert.equal(readFileSync(built, 'utf8'), application(root), name);
    }
});

test('a port and Redis numbers that are taken are passed over', async (t) => {
    const { root, main, ok, tool, base } = await scratch(t);
    // The first port is claimed by a stopped site, the second is listened on, the third's Reverb port too.
    write(join(main, '.env'), `export SERVER_PORT="${base}"\nREDIS_DB = 2\nREDIS_CACHE_DB='3' # cache\n`);
    const taken = [await listen(base + 1), await listen(base + 2 + 1000)];
    t.after(() => taken.forEach((server) => server.close()));
    ok(tool, 'worktree', { args: ['name=trial'] });
    const directory = join(root, 'turlink-web-trial');
    assert.equal(setting(directory, 'SERVER_PORT'), String(base + 3));
    assert.deepEqual([setting(directory, 'REDIS_DB'), setting(directory, 'REDIS_CACHE_DB')], ['4', '5']);
});

test('two setups at once do not pick the same port or Redis numbers', async (t) => {
    const { root, main, git, start } = await scratch(t);
    // Slow between picking and writing, so that the second setup would get there first.
    write(join(root, 'stubs/cp'), '#!/bin/sh\ncase "$2" in */.env.new) sleep 2 ;; esac\nexec /bin/cp "$@"\n', 0o755);
    const sites = ['one', 'two'].map((name) => {
        const directory = join(root, `turlink-web-${name}`);
        git(main, 'worktree', 'add', '-q', '-b', `feat/${name}`, directory);
        return { name, directory };
    });
    // Run from the worktree that has the script: the two made here do not.
    const runs = sites.map(({ name }) => start(join(root, 'turlink-web-tool'), 'site', { args: [`name=${name}`] }));
    for (const run of runs) assert.equal(await run.status, 0, run.output());
    for (const key of ['SERVER_PORT', 'REDIS_DB']) {
        assert.equal(new Set(sites.map(({ directory }) => setting(directory, key))).size, 2, key);
    }
});

test('a worktree that git was stopped while making is not set up', async (t) => {
    const { root, main, git, make, tool, read } = await scratch(t);
    const directory = join(root, 'turlink-web-half');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/half', directory);
    git(main, 'worktree', 'lock', '--reason', 'initializing', directory);
    const run = make(tool, 'worktree', { args: ['name=half'] });
    assert.notEqual(run.status, 0);
    // Another run may be making it this very moment: the removal is for when none is.
    assert.match(
        run.stderr,
        /git is still making .*, or was stopped while making it; wait, or if nothing is at work on it,.*git worktree remove --force --force/,
    );
    assert.equal(read('npm.log') + read('cargo.log') + read('app.log'), '');
});

test('a kept .env that shares Redis numbers or a Reverb port is told of it, and starts', async (t) => {
    const { root, main, git, ok, tool, base } = await scratch(t);
    const directory = join(root, 'turlink-web-hand');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/hand', directory);
    handMade(directory, { database: 'turlink_whand', port: base });
    const live = `BROADCAST_CONNECTION=reverb\nREVERB_PORT=${base + 1000}\nREDIS_DB=2\nREDIS_CACHE_DB=3`;
    const env = readFileSync(join(directory, '.env'), 'utf8').replace('BROADCAST_CONNECTION=log', live);
    writeFileSync(join(directory, '.env'), env);
    writeFileSync(join(main, '.env'), `REVERB_PORT=${base + 1000}\nREDIS_DB=3\n`);

    const run = ok(tool, 'site', { args: ['name=hand'] });
    assert.match(run.stdout, /note: another checkout uses Redis database 3 too \(REDIS_CACHE_DB\)/);
    assert.doesNotMatch(run.stdout, /Redis database 2 too/);
    assert.match(run.stdout, new RegExp(`note: another checkout's \\.env names Reverb port ${base + 1000} too`));
    assert.deepEqual(Object.keys(running(directory)).sort(), [...roles].sort());
});

test('make site keeps an .env that is there, and leaves Reverb off where live updates are off', async (t) => {
    const { root, main, git, ok, tool, base } = await scratch(t);
    const directory = join(root, 'turlink-web-254');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/hand-made', directory);
    handMade(directory, { database: 'turlink_w254', port: base + 7 });
    const before = readFileSync(join(directory, '.env'), 'utf8');

    const run = ok(tool, 'site', { args: ['name=254'] });
    assert.equal(readFileSync(join(directory, '.env'), 'utf8'), before);
    assert.equal(setting(directory, 'DATABASE_URL', '.env.testing'), dbUrl('turlink_w254_test'));
    assert.deepEqual(Object.keys(running(directory)).sort(), ['queue', 'server', 'updates']);
    assert.match(run.stdout, /live updates are off/);

    // Tests pointed at the shared database (the old advice): kept, said, and the database left alone.
    const testing = `DATABASE_URL=${dbUrl('turlink')}\n`;
    writeFileSync(join(directory, '.env.testing'), testing);
    assert.match(ok(tool, 'site', { args: ['name=254'] }).stdout, /does not name a database of this worktree's own/);
    assert.equal(readFileSync(join(directory, '.env.testing'), 'utf8'), testing);
});

test('make site without an .env refuses a database that is there, or a directory it cannot name one after', async (t) => {
    const { root, main, git, make, tool, read } = await scratch(t);
    const cases = [
        ['taken', /turlink_wtaken is there already/],
        ['v-2', /cannot name a database after turlink-web-v-2/],
    ];
    writeFileSync(join(root, 'databases'), 'postgres\nturlink\nturlink_wtaken\n');
    for (const [name, message] of cases) {
        const directory = join(root, `turlink-web-${name}`);
        git(main, 'worktree', 'add', '-q', '-b', `feat/${name}`, directory);
        const run = make(tool, 'site', { args: [`name=${name}`] });
        assert.notEqual(run.status, 0, name);
        assert.match(run.stderr, message);
        assert.equal(existsSync(join(directory, '.env')), false);
    }
    assert.doesNotMatch(read('psql.log'), /CREATE|DROP/);
    assert.equal(read('npm.log') + read('cargo.log') + read('app.log'), '');
});

test('make worktree makes nothing when every pair of Redis numbers is taken', async (t) => {
    const { root, main, git, make, tool } = await scratch(t);
    // One number of each of the seven pairs, held by four checkouts.
    for (const [index, [first, second]] of [
        [2, 4],
        [6, 8],
        [10, 12],
        [14, 0],
    ].entries()) {
        const directory = index ? join(root, `turlink-web-held${index}`) : main;
        if (index) git(main, 'worktree', 'add', '-q', '-b', `feat/held${index}`, directory);
        writeFileSync(join(directory, '.env'), `REDIS_DB=${first}\nREDIS_CACHE_DB=${second}\n`);
    }
    const run = make(tool, 'worktree', { args: ['name=trial'] });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /every pair of Redis database numbers is taken/);
    assert.equal(existsSync(join(root, 'turlink-web-trial')), false);
    assert.equal(git(main, 'branch', '--list', 'feat/trial'), '');
});

test('a private admin seed only reaches the matching loopback worktree database', async (t) => {
    const { main, tool, site, make, read } = await scratch(t);
    const seed = join(main, '.git/turlink-worktree-admin');
    const email = 'walker@example.test';
    write(seed, 'walker\t' + email + '\t$2y$12$' + 'x'.repeat(53) + '\n', 0o600);
    const directory = site('local-admin');
    assert.match(read('psql.log'), /-h 127\.0\.0\.1 .* -d turlink_wlocal_admin .* -f -/);
    assert.doesNotMatch(read('psql.log'), /walker|\$2y/);
    const env = join(directory, '.env');
    const local = readFileSync(env, 'utf8');
    for (const unsafe of [
        local.replace('SERVER_HOST=127.0.0.1', 'SERVER_HOST=0.0.0.0'),
        local.replace('http://localhost:', 'https://example.test:'),
        local.replace('turlink_wlocal_admin', 'turlink_wother'),
    ]) {
        writeFileSync(env, unsafe);
        const run = make(tool, 'site', { args: ['name=local-admin'] });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /local admin/);
        assert.ok(!run.all.includes(email));
    }
    assert.equal(read('psql.log').split(' -f -').length, 2);
});
