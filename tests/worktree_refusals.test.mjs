/** What `bin/worktree.sh` refuses, stops and waits for: in a scratch repository, with stubbed tools. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
    application,
    checkout,
    dbUrl,
    handMade,
    install,
    listen,
    processes,
    roles,
    running,
    scratch,
    until,
    write,
} from './support/worktree-scratch.mjs';

test('site processes survive the agent closing the setup command’s process group', async (t) => {
    const { site } = await scratch(t);
    const directory = site('trial');
    const group = (pid) => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)]));
    const parent = group(process.pid);
    const children = running(directory);
    assert.equal(Object.keys(children).length, roles.length);
    for (const pid of Object.values(children)) assert.notEqual(group(pid), parent);
});

test("stop ends one worktree's processes and leaves another's alone; status says what runs", async (t) => {
    const { tool, ok, site, base } = await scratch(t);
    const first = site('first');
    const second = site('second');
    const others = running(second);
    assert.equal(Object.keys(others).length, 4);

    const status = ok(tool, 'site-status', { args: ['name=first'] }).stdout;
    assert.match(status, new RegExp(`address   http://localhost:${base}\n`));
    assert.match(status, /database  turlink_wfirst \(tests: turlink_wfirst_test\)/);
    for (const role of roles) assert.match(status, new RegExp(`running   ${role} \\(${running(first)[role]}\\)`));
    assert.doesNotMatch(status, /secret|base64/);

    ok(tool, 'site-stop', { args: ['name=first'] });
    assert.deepEqual(running(first), {});
    assert.deepEqual(running(second), others);
    assert.match(ok(tool, 'site-status', { args: ['name=first'] }).stdout, /running   nothing/);
    assert.match(ok(tool, 'site-stop', { args: ['name=first'] }).stdout, /nothing is running/);

    // Stopped and started again, on the same port.
    ok(tool, 'site', { args: ['name=first'] });
    assert.equal(Object.keys(running(first)).length, 4);
});

test('info says where a site and its mail are, and which other sites run', async (t) => {
    const { root, main, tool, site, ok, base } = await scratch(t);
    const directory = site('trial');
    site('other');
    ok(tool, 'site-stop', { args: ['name=other'] });
    const info = (cwd, args = []) => ok(cwd, 'info', { args }).stdout;
    // The stand-in for the binary opens no port.
    const server = await listen(base);
    t.after(() => server.close());
    writeFileSync(join(root, 'mail.on'), '');

    const shown = info(tool, ['name=trial']);
    assert.ok(shown.includes(`feat/trial\n  ${directory}\n`));
    assert.match(shown, new RegExp(`Site +● http://localhost:${base}\n`));
    assert.match(shown, new RegExp(`Reviews +http://localhost:${base}/admin/turforslag\n`));
    assert.match(shown, /Passwords +make accounts name=trial\n/);
    assert.match(shown, /Mail +● http:\/\/localhost:8025\/mailpit\/search\?q=tag%3Aturlink\n/);
    assert.match(shown, /Database +turlink_wtrial on 127\.0\.0\.1:5440/);
    assert.match(shown, /Map +weather on, radar on, warnings on, satellite on\n/);
    assert.match(shown.split('Other sites\n')[1], new RegExp(`  ○ http://localhost:${base + 1} +feat/other\n`));
    assert.doesNotMatch(shown, /base64|MAIN-CHECKOUT/);
    assert.ok(!shown.includes('\u001b'), 'colours are for a terminal');

    // From the main checkout about its own, the Docker stack, and in a worktree that has none.
    install(root, main);
    rmSync(join(root, 'mail.on'));
    const stack = info(main);
    assert.match(stack, /Site +[●○] http:\/\/localhost:8140/);
    assert.match(stack, /Mail +○ no mail catcher/);
    assert.match(stack, new RegExp(`  ● http://localhost:${base} +feat/trial\n`));
    assert.match(info(tool), /Site +none yet: make site\n/);
});

test('a worktree starts no Docker stack of its own', async (t) => {
    const { root, tool, make, main } = await scratch(t);
    const log = join(root, 'docker.log');
    write(join(root, 'stubs/docker'), `#!/bin/sh\necho "$*" >> "${log}"\n`, 0o755);
    install(root, main);
    write(join(main, 'bin/lib/services-banner.sh'), 'services_banner() { :; }\n');
    for (const target of ['up', 'rebuild']) {
        const run = make(tool, target);
        assert.notEqual(run.status, 0, target);
        assert.match(run.stderr, /make site[^]*make info/, target);
        assert.ok(!existsSync(log), target);
    }
    const started = make(main, 'up');
    assert.equal(started.status, 0, started.all);
    assert.equal(readFileSync(log, 'utf8'), 'compose up -d\n');
});

test('status shows only served map switches and only asks this running server on localhost', async (t) => {
    const { root, tool, site, ok, read, base } = await scratch(t);
    const directory = site('trial');
    const args = ['name=trial'];
    const status = () => ok(tool, 'site-status', { args }).stdout;
    const env = join(directory, '.env');
    const settings = readFileSync(env, 'utf8').replace(/^APP_URL=.*/m, 'APP_URL=https://example.invalid');
    writeFileSync(env, settings);
    writeFileSync(join(root, 'map.off'), '');
    const shown = status();
    assert.match(shown, /weather=off radar=on warnings=off satellite=off/);
    assert.doesNotMatch(shown, /private-body/);
    assert.ok(read('curl.log').endsWith(`http://localhost:${base}/kart\n`));

    writeFileSync(join(root, 'map.fails'), '');
    assert.match(status(), /weather=unknown/);
    const before = read('curl.log');
    writeFileSync(env, settings.replace(/^SERVER_PORT=.*/m, 'SERVER_PORT=8150@example.invalid'));
    assert.match(status(), /weather=unknown/);
    writeFileSync(env, settings);
    ok(tool, 'site-stop', { args });
    assert.match(status(), /running   nothing/);
    assert.equal(read('curl.log'), before);
});

test('make site refuses an .env that is not a site of its own, and does nothing', async (t) => {
    const { root, main, git, make, tool, read, base, databases } = await scratch(t);
    const directory = join(root, 'turlink-web-hand');
    const neighbour = join(root, 'turlink-web-neighbour');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/hand', directory);
    git(main, 'worktree', 'add', '-q', '-b', 'feat/neighbour', neighbour);
    handMade(neighbour, { database: 'turlink_wneighbour', port: base + 1 });
    const own = { database: 'turlink_whand', port: base };
    const cases = [
        [{ ...own, database: 'turlink' }, /a database of its own/],
        [{ ...own, database: 'turlink_test' }, /a database of its own/],
        [{ ...own, database: 'laravel' }, /a database of its own/],
        [{ ...own, url: 'postgres://u:p@db.example.com:5432/turlink_whand' }, /a database of its own/],
        [{ ...own, url: dbUrl('turlink_whand') + '?host=db.example.com' }, /a database of its own/],
        // Another server than the stack's, which is where the database would be made and dropped.
        [{ ...own, url: 'postgres://turlink:secret@127.0.0.1:5432/turlink_whand' }, /a database of its own/],
        [{ ...own, url: 'postgres://turlink:secret@localhost/turlink_whand' }, /a database of its own/],
        // What is wrong with a port is mended in place: moving .env aside would strand its database.
        [{ ...own, port: 8140 }, /SERVER_PORT of its own.*; set another SERVER_PORT in \.env$/m],
        [{ ...own, port: null }, /SERVER_PORT of its own.*; set another SERVER_PORT in \.env$/m],
        [{ ...own, mode: 'production' }, /not a development one/],
        [{ ...own, database: 'turlink_wneighbour' }, /turlink_wneighbour, which another checkout/],
        [{ ...own, port: base + 1 }, /port \d+, which another checkout.*set another SERVER_PORT/],
    ];
    for (const [env, message] of cases) {
        handMade(directory, env);
        const run = make(tool, 'site', { args: ['name=hand'] });
        assert.notEqual(run.status, 0, `accepted ${JSON.stringify(env)}`);
        assert.match(run.stderr, message);
    }
    assert.doesNotMatch(read('psql.log'), /CREATE|DROP/);
    assert.deepEqual(databases(), ['postgres', 'turlink', 'turlink_1']);
    assert.equal(read('npm.log') + read('cargo.log') + read('app.log'), '');
});

test('a port that something else listens on starts nothing', async (t) => {
    const { root, main, git, make, tool, read, base } = await scratch(t);
    const directory = join(root, 'turlink-web-hand');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/hand', directory);
    handMade(directory, { database: 'turlink_whand', port: base });
    const other = await listen(base);
    t.after(() => other.close());
    const run = make(tool, 'site', { args: ['name=hand'] });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /something else listens on port/);
    assert.deepEqual(running(directory), {});
    assert.match(read('app.log'), /^migrate\|.*\ndev:accounts\|.*\n$/, 'no process of the site was started');
});

test('make worktree refuses before it makes anything', async (t) => {
    const { root, main, git, make, tool, env } = await scratch(t);
    const nothingWasMade = (message) => {
        assert.equal(git(main, 'worktree', 'list').split('\n').length, 2, message);
        assert.equal(git(main, 'branch', '--list', 'feat/*').split('\n').length, 1, message);
    };
    const refuses = (name, message, extra) => {
        const run = make(tool, 'worktree', { args: [`name=${name}`], extra });
        assert.notEqual(run.status, 0, `accepted '${name}'`);
        assert.match(run.stderr, message, name);
        nothingWasMade(name);
    };

    for (const name of [
        'GPX',
        'a b',
        '../x',
        'x/y',
        'a_b',
        '-a',
        'a-',
        'x;true',
        "x'y",
        'a-1',
        'a-test',
        'a'.repeat(41),
    ]) {
        refuses(name, /is no name for a worktree/);
    }
    refuses('', /name= is empty/);
    assert.match(make(tool, 'worktree').stderr, /name the worktree/);

    writeFileSync(join(root, 'databases'), 'postgres\nturlink\nturlink_wtaken\nturlink_wused_test\n');
    refuses('taken', /turlink_wtaken is there already/);
    refuses('used', /turlink_wused_test is there already/);

    write(join(root, 'turlink-web-occupied/file'), 'x');
    refuses('occupied', /is not a worktree of this repository/);

    refuses('trial', /Redis .* does not answer.*make up/s, { TURLINK_REDIS_PORT: '1' });
    writeFileSync(join(root, 'postgres.down'), '');
    refuses('trial', /Postgres .* does not answer.*make up/s);
    rmSync(join(root, 'postgres.down'));

    // A PATH with everything the script uses except psql.
    const tools = join(root, 'tools');
    mkdirSync(tools);
    for (const name of [
        'awk',
        'bash',
        'basename',
        'dirname',
        'env',
        'git',
        'grep',
        'head',
        'make',
        'sed',
        'sh',
        'tr',
    ]) {
        const found = execFileSync('sh', ['-c', `command -v ${name}`], { env, encoding: 'utf8' }).trim();
        symlinkSync(found, join(tools, name));
    }
    refuses('trial', /psql is not installed/, { PATH: tools });
});

test('make worktree leaves a same-name site on another branch or detached commit alone', async (t) => {
    const { tool, site, git, make, read } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    const log = read('app.log');
    for (const args of [['-c', 'fix/something-else'], ['--detach']]) {
        git(directory, 'switch', ...args);
        const run = make(tool, 'worktree', { args: ['name=trial'] });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /not on feat\/trial.*make site name=trial/);
        assert.equal(read('app.log'), log);
        assert.deepEqual(running(directory), before);
    }
});

test('setup rejects unknown options and unavailable weather before making or changing a site', async (t) => {
    const { root, main, tool, site, make, read } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    const original = readFileSync(join(directory, '.env'), 'utf8');
    const source = join(main, '.env');
    const defaults = readFileSync(source, 'utf8');
    for (const [options, settings, error] of [
        ['weather,typo', '', /with=/],
        ['routes,,weather', '', /with=/],
        ['weather', 'YR_ENABLED=false\nYR_ENABLED=true\nYR_USER_AGENT=private', /YR_ENABLED/],
        ['weather', 'YR_ENABLED=true\nYR_USER_AGENT=""\nYR_USER_AGENT=private', /YR_USER_AGENT/],
        ['radar', '', /YR_USER_AGENT/],
    ]) {
        writeFileSync(source, defaults + settings);
        const run = make(tool, 'worktree', { args: ['name=new', `with=${options}`] });
        assert.notEqual(run.status, 0, options);
        assert.match(run.stderr, error);
        assert.doesNotMatch(run.all, /private/);
        assert.equal(existsSync(join(root, 'turlink-web-new')), false);
    }
    assert.notEqual(make(tool, 'site', { args: ['name=trial', 'with=weather'] }).status, 0);
    assert.equal(readFileSync(join(directory, '.env'), 'utf8'), original);
    assert.deepEqual(running(directory), before);
    assert.doesNotMatch(read('app.log'), /^routes/m);
});

test('a long build uses the weather settings that passed the initial check', async (t) => {
    const { root, main, tool, start, read } = await scratch(t);
    const source = join(main, '.env');
    const original = readFileSync(source, 'utf8');
    writeFileSync(source, original + 'YR_ENABLED=true\nYR_USER_AGENT="Weather Demo"\n');
    writeFileSync(join(root, 'npm.holds'), '');
    const run = start(tool, 'worktree', { args: ['name=trial', 'with=weather'] });
    await until(() => read('npm.log').includes(' ci '));
    writeFileSync(source, original);
    rmSync(join(root, 'npm.holds'));
    assert.equal(await run.status, 0, run.output());
    assert.match(read('turlink-web-trial/.env'), /^YR_USER_AGENT="Weather Demo"$/m);
    assert.doesNotMatch(run.output(), /Weather Demo/);
});

test('weather setup requires both local handlers even when the map advertises weather', async (t) => {
    const { root, main, tool, make } = await scratch(t);
    const source = join(main, '.env');
    writeFileSync(source, readFileSync(source, 'utf8') + 'YR_ENABLED=true\nYR_USER_AGENT="Weather Demo"\n');
    const args = ['name=trial', 'with=weather'];
    for (const [file, endpoint] of [
        ['weather.off', '/api/weather'],
        ['rain.off', '/api/weather/rain'],
    ]) {
        writeFileSync(join(root, file), '');
        const failed = make(tool, 'worktree', { args });
        assert.notEqual(failed.status, 0);
        assert.ok(failed.stderr.includes(endpoint), failed.stderr);
        assert.match(failed.stderr, /404/);
        assert.doesNotMatch(failed.stdout, /verified:|^site: /m);
        rmSync(join(root, file));
    }
});

test('a failed route copy or missing map feature cannot be reported as ready', async (t) => {
    const { root, tool, site, make, ok } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    writeFileSync(join(root, 'home.fails'), '');
    const failedHome = make(tool, 'site', { args: ['name=trial'] });
    assert.notEqual(failedHome.status, 0);
    assert.match(failedHome.stderr, /home page/);
    assert.doesNotMatch(failedHome.stdout, /^site: /m);
    rmSync(join(root, 'home.fails'));
    for (const [file, feature, message] of [
        ['copy.fails', 'routes', /copy-routes: refused/],
        ['tiles.fails', 'routes', /could not draw the paths/],
        ['tiles.missing', 'routes', /api\/routes\/map/],
        ['map.off', 'warnings', /warnings/],
    ]) {
        writeFileSync(join(root, file), '');
        const args = ['name=trial', `with=${feature}`];
        const failed = make(tool, 'site', { args });
        assert.notEqual(failed.status, 0, file);
        assert.match(failed.stderr, message);
        assert.doesNotMatch(failed.stdout, /^site: /m);
        if (feature === 'routes') assert.deepEqual(running(directory), before);
        rmSync(join(root, file));
        ok(tool, 'site', { args });
    }
});

test('every command refuses the main checkout', async (t) => {
    // A shell would expand the dollar sign and start the wrong path.
    const { root, main, make, read } = await scratch(t, 'worktree-$site-');
    install(root, main);
    // Even with a site's .env, and a process from its binary as production's checkout would have.
    handMade(main, { database: 'turlink_wmain', port: 20001 });
    const binary = join(main, 'target/release/turlink-web');
    write(binary, application(root), 0o755);
    const server = spawn(binary, { stdio: 'ignore' });
    await once(server, 'spawn');
    const before = running(main);
    assert.equal(before.server, server.pid);
    for (const target of ['site', 'site-reset', 'dev', 'site-routes', 'site-stop', 'site-status', 'worktree-remove']) {
        const run = make(main, target, { input: 'y\n' });
        assert.notEqual(run.status, 0, target);
        assert.match(run.stderr, /this is the main checkout/, target);
    }
    assert.deepEqual(running(main), before);
    assert.doesNotMatch(read('psql.log'), /DROP|CREATE/);
});

test('every command refuses a machine that runs TurLink natively', async (t) => {
    const { root, tool, make, read, site } = await scratch(t);
    const directory = site('trial');
    const before = running(directory);
    const log = read('psql.log');
    writeFileSync(join(root, 'native.conf'), `directory=${join(root, 'live')}\n`);
    for (const target of [
        'worktree',
        'site',
        'site-reset',
        'dev',
        'site-routes',
        'site-stop',
        'site-status',
        'info',
        'worktree-remove',
    ]) {
        const run = make(tool, target, { args: ['name=trial'], input: 'y\n' });
        assert.notEqual(run.status, 0, target);
        assert.match(run.stderr, /This host runs TurLink natively/, target);
    }
    assert.deepEqual(running(directory), before);
    assert.equal(read('psql.log'), log);
    assert.ok(existsSync(directory));
});

test('a second run in a worktree is refused while the first works, and allowed once it has ended', async (t) => {
    const { root, tool, start, make, ok, read } = await scratch(t);
    const directory = join(root, 'turlink-web-trial');
    writeFileSync(join(root, 'npm.holds'), '');
    const first = start(tool, 'worktree', { args: ['name=trial'] });
    await until(() => read('npm.log').includes(' ci '));
    const refuses = () => {
        for (const target of ['site', 'site-reset', 'dev', 'site-routes', 'site-stop', 'worktree-remove']) {
            const run = make(tool, target, { args: ['name=trial'], input: 'y\n' });
            assert.notEqual(run.status, 0, target);
            assert.match(run.stderr, /another .* is working on .*turlink-web-trial; wait/, target);
        }
    };
    refuses();
    assert.equal(read('cargo.log'), '');
    rmSync(join(root, 'npm.holds'));
    assert.equal(await first.status, 0, first.output());

    // The site runs on, and its processes do not hold the lock.
    const processes = running(directory);
    assert.equal(Object.keys(processes).length, 4);
    ok(tool, 'site', { args: ['name=trial'] });
    assert.deepEqual(running(directory), processes);

    // A removal holds it while its question waits.
    const removal = start(tool, 'worktree-remove', { args: ['name=trial'] });
    await until(() => removal.output().includes('Remove all this?'));
    refuses();
    removal.child.stdin.end('n\n');
    await removal.status;
    ok(tool, 'site-stop', { args: ['name=trial'] });
});

// Git and Cargo can leave a helper running (`core.fsmonitor`, `sccache`), which would keep the lock with it.
test('a helper that Git or the build leaves running does not keep the worktree locked', async (t) => {
    const { root, main, tool, git, make, ok, read } = await scratch(t);
    write(join(root, 'helper'), '#!/bin/sh\nwhile :; do sleep 0.2; done\n', 0o755);
    const leaveOne = (note) => `"${root}/helper" </dev/null >/dev/null 2>&1 &\necho ${note} >> "${root}/helpers.log"`;

    const build = '[ "$1" = build ] || exit 0';
    const cargo = read('stubs/cargo');
    assert.ok(cargo.includes(build));
    write(join(root, 'stubs/cargo'), cargo.replace(build, `${build}\n${leaveOne('cargo')}`), 0o755);
    ok(tool, 'site');
    assert.match(read('helpers.log'), /cargo/);
    ok(tool, 'site-stop');

    // Git asks the hook when it reads the index, which `worktree-remove` does under the lock. A failing hook only
    // makes Git look for itself.
    write(join(root, 'fsmonitor'), `#!/bin/sh\n${leaveOne('git')}\nexit 1\n`, 0o755);
    git(main, 'config', 'core.fsmonitor', join(root, 'fsmonitor'));
    const removal = make(tool, 'worktree-remove', { input: 'n\n' });
    assert.match(removal.all, /nothing was removed/);
    assert.match(read('helpers.log'), /git/);
    assert.ok(processes(`${root}/helper`).length >= 2, 'the helpers are still running');
    ok(tool, 'site-stop');
});

// A crate that is missed would come out of the clone as the main checkout built it.
test('every crate of the workspace is cleaned from the cloned build', () => {
    const source = (file) => readFileSync(new URL(file, checkout), 'utf8');
    const crate = (file) => /^\[package\][^[]*?^name = "([^"]+)"/m.exec(source(file))[1];
    const members = /^members = \[([^\]]*)\]/m.exec(source('Cargo.toml'))[1].matchAll(/"([^"]+)"/g);
    const crates = [crate('Cargo.toml'), ...[...members].map(([, path]) => crate(`${path}/Cargo.toml`))];
    const cleaned = /cargo clean .*/.exec(source('bin/worktree.sh'))[0].matchAll(/ -p (\S+)/g);
    assert.deepEqual([...cleaned].map(([, name]) => name).sort(), crates.sort());
});

// Read from the sources: a stop that runs into the limit takes a minute.
test('stopping waits longer than the container gives a worker to finish', () => {
    const source = (file) => readFileSync(new URL(file, checkout), 'utf8');
    const given = [...source('docker/supervisor/supervisord.conf').matchAll(/^stopwaitsecs=(\d+)$/gm)];
    const [, tries, pause] =
        /attempt < (\d+); attempt\+\+\)\); do\n\s*\[ -n "\$\(running\)" \] \|\| return 0\n\s*sleep ([\d.]+)/.exec(
            source('bin/worktree.sh'),
        );
    assert.ok(tries * pause > Math.max(...given.map(([, seconds]) => Number(seconds))));
});

test('make context names make site in a worktree without an .env, and nowhere else', async (t) => {
    const { root, main, tool, ok } = await scratch(t);
    const hint = 'No site here yet. If the task needs one: make site';
    assert.match(ok(tool, 'context').stdout, new RegExp(`Workspace: BLOCKED \\(${tool}\\)\n${hint}\n`));
    handMade(tool, { database: 'turlink_wtool', port: 20002 });
    assert.doesNotMatch(ok(tool, 'context').stdout, /No site here/);
    install(root, main);
    rmSync(join(main, '.env'));
    assert.doesNotMatch(ok(main, 'context').stdout, /No site here/);
    // A machine that runs TurLink natively has no such site to offer.
    rmSync(join(tool, '.env'));
    writeFileSync(join(root, 'native.conf'), `directory=${join(root, 'live')}\n`);
    assert.doesNotMatch(ok(tool, 'context').stdout, /No site here/);
});
