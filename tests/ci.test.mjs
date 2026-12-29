/** Exercise GitHub's job conditions locally, before a push can spend runner minutes. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Evaluator, Lexer, Parser, data } from '@actions/expressions';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const { updates } = parse(readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8'));
const updater = (ecosystem) => updates.find((entry) => entry['package-ecosystem'] === ecosystem);

test('Dependabot bundles routine updates and security fixes separately without opting into CI', () => {
    for (const update of updates) {
        assert.equal(update.schedule.interval, 'monthly');
        assert.ok(!update.labels?.includes('ci'));
        const limit = update['open-pull-requests-limit'];
        assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= 3, update['package-ecosystem']);
    }
    for (const ecosystem of ['cargo', 'npm', 'github-actions']) {
        const update = updater(ecosystem);
        assert.equal(update.directory, '/');
        const groups = Object.values(update.groups);
        const routine = groups.find((group) => (group['applies-to'] ?? 'version-updates') === 'version-updates');
        const security = groups.find((group) => group['applies-to'] === 'security-updates');
        if (ecosystem === 'github-actions') assert.deepEqual(routine.patterns, ['*']);
        else assert.deepEqual(routine['update-types'].toSorted(), ['minor', 'patch']);
        assert.deepEqual(security?.['update-types']?.toSorted(), ['minor', 'patch'], ecosystem);
    }
});

test('the framework and cache stay on one release series and deliberate pins get their own review', () => {
    const cargo = updater('cargo');
    for (const name of ['laravel-rust', 'laravel-rust-cache']) {
        const rule = cargo.ignore.find((dependency) => dependency['dependency-name'] === name);
        assert.deepEqual(rule?.['update-types']?.toSorted(), [
            'version-update:semver-major',
            'version-update:semver-minor',
        ]);
    }
    assert.ok(cargo.groups['cargo-minor-patch']['exclude-patterns'].includes('laravel-yr'));
    for (const pin of ['kart3d', 'vue']) {
        assert.ok(updater('npm').groups['npm-minor-patch']['exclude-patterns'].includes(pin));
    }
});

test('Dependabot checks both Dockerfiles and the Redis image in Compose for version updates', () => {
    assert.deepEqual(updater('docker')?.directories, ['/', '/docker/postgres']);
    assert.equal(updater('docker-compose')?.directory, '/');
    for (const ecosystem of ['docker', 'docker-compose']) {
        for (const group of Object.values(updater(ecosystem).groups ?? {})) {
            assert.notEqual(group['applies-to'], 'security-updates');
        }
    }
});

test('the repository can require a full commit for every GitHub Action', () => {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    for (const job of Object.values(workflow.jobs)) {
        assert.equal(job.permissions, undefined);
        for (const { uses } of job.steps) {
            if (uses) assert.match(uses, /@[a-f0-9]{40}$/, uses);
        }
        for (const step of job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'))) {
            assert.equal(step.with['persist-credentials'], false);
        }
    }
});

test('the Rust and browser jobs use the same pinned database image', () => {
    const image = workflow.jobs.rust.services.postgres.image;
    assert.match(image, /^postgis\/postgis:[\d.-]+@sha256:[0-9a-f]{64}$/);
    assert.equal(workflow.jobs.browser.services.postgres.image, image);
});

test('the weather client points at the exact Git revision that Cargo locks', () => {
    const manifest = readFileSync(new URL('../Cargo.toml', import.meta.url), 'utf8');
    const lock = readFileSync(new URL('../Cargo.lock', import.meta.url), 'utf8');
    const pin = /^laravel-yr = \{ git = "([^"]+)", rev = "([a-f0-9]{40})" \}$/m.exec(manifest);
    assert.ok(pin, 'pin the provider by revision so a tag update cannot downgrade it');
    assert.ok(lock.includes(`source = "git+${pin[1]}?rev=${pin[2]}#${pin[2]}"`));
});

test('only PR label changes and PR updates can trigger CI', () => {
    assert.deepEqual(workflow.on, {
        pull_request: { types: ['labeled', 'synchronize'] },
    });
});

// Read the actual expressions so a change to either job or the cancellation rule is visible.
function evaluate(source, github) {
    const context = JSON.parse(JSON.stringify({ github }), data.reviver);
    const expression = new Parser(new Lexer(source).lex().tokens, ['github'], []).parse();
    return new Evaluator(expression, context).evaluate().coerceString();
}

function group(github) {
    return workflow.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, source) => evaluate(source, github));
}

function pullRequest(action, labels, added) {
    return {
        workflow: 'CI',
        event_name: 'pull_request',
        run_id: 123,
        event: {
            action,
            label: added && { name: added },
            pull_request: { number: 42, labels: labels.map((name) => ({ name })) },
        },
    };
}

const requested = pullRequest('labeled', ['ci'], 'ci');
const updated = pullRequest('synchronize', ['bug', 'ci']);
const unrelated = pullRequest('labeled', ['ci', 'bug'], 'bug');
const manual = { event_name: 'workflow_dispatch', event: {} };

function expectJobs(scenario, github, run) {
    test(`${scenario} should ${run ? 'run' : 'skip'} every job`, () => {
        for (const [name, job] of Object.entries(workflow.jobs)) {
            assert.ok(job.if, `${name} must have an opt-in condition`);
            assert.equal(evaluate(job.if, github), String(run), name);
        }
    });
}

expectJobs('adding ci', requested, true);
expectJobs('adding a different label', pullRequest('labeled', ['bug'], 'bug'), false);
expectJobs('adding another label while ci is present', unrelated, false);
expectJobs('pushing with ci', updated, true);
expectJobs('pushing after removing ci', pullRequest('synchronize', []), false);
expectJobs('pushing with a different label', pullRequest('synchronize', ['bug']), false);
expectJobs('requesting a manual run without a labelled PR', manual, false);

test('a new test run supersedes a prior one, but a skipped event cannot cancel it', () => {
    assert.equal(workflow.concurrency['cancel-in-progress'], true);
    assert.equal(group(requested), group(updated));
    assert.notEqual(group(requested), group(unrelated));
    assert.notEqual(group(requested), group(pullRequest('synchronize', [])));
});

// Every test suite runs in `make verify` and in the opt-in workflow. A suite is a
// `test` or `test:*` script in package.json; adding one without wiring it into both fails here.
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const makefile = readFileSync(new URL('../Makefile', import.meta.url), 'utf8');
// The recipe's commands, without make's `@` (quiet) and `-` (ignore failure) prefixes. The rule
// may carry prerequisites after `verify:`.
const verifyCommands = (makefile.match(/^verify:[^\n]*\n((?:\t.*\n)+)/m)?.[1] ?? '')
    .split('\n')
    .map((line) => line.trim().replace(/^[@-]+/, ''))
    .filter(Boolean);
const workflowCommands = (job) => job.steps.map((step) => step.run).filter(Boolean);

for (const script of Object.keys(packageJson.scripts).filter((name) => name === 'test' || name.startsWith('test:'))) {
    const command = script === 'test' ? 'npm test' : `npm run ${script}`;

    test(`${command} runs in make verify and in the workflow`, () => {
        assert.ok(verifyCommands.includes(command), 'missing from `make verify`');
        const inWorkflow = Object.values(workflow.jobs).some((job) =>
            workflowCommands(job).some((run) =>
                run.split('\n').some((line) => line.trim() === command || line.trim().startsWith(command + ' -- ')),
            ),
        );
        assert.ok(inWorkflow, 'missing from .github/workflows/ci.yml');
    });
}

test('GitHub runs two Node test files at a time and selects the same files as a local run', () => {
    // Have npm's shell expand the options and glob without starting another test runner.
    const args = (github) =>
        execFileSync('sh', ['-c', `printf '%s\\n' ${packageJson.scripts.test}`], {
            encoding: 'utf8',
            env: { GITHUB_ACTIONS: github },
        })
            .trim()
            .split('\n');
    const local = args('');
    assert.deepEqual(local.slice(0, 2), ['node', '--test']);
    assert.ok(local.includes('tests/ci.test.mjs'));
    assert.deepEqual(args('true'), ['node', '--test', '--test-concurrency=2', ...local.slice(2)]);
});

test('the component suite starts in CI and prepares its ignored GPX fixture', () => {
    const step = workflow.jobs.frontend.steps.find(({ run }) => run === 'npm run test:components');
    assert.equal(String(step?.env?.LARAVEL_BYPASS_ENV_CHECK), '1');
    assert.equal(packageJson.scripts['pretest:components'], 'node tests/fixtures/generate.mjs --only big-spiked');
});

test('make verify builds the app before running the full browser suite', () => {
    const browser = verifyCommands.indexOf('npm run test:browser');
    assert.ok(browser > 0);
    for (const build of ['npm run build', 'cargo build --release --locked']) {
        const index = verifyCommands.indexOf(build);
        assert.ok(index >= 0 && index < browser, `${build} must come before the browser tests`);
    }
});

test('browser runners use one build and run each shard and timing project independently', () => {
    const build = workflow.jobs['browser-build'];
    const browser = workflow.jobs.browser;
    assert.equal(browser.needs, 'browser-build');
    const packageIndex = build.steps.findIndex(({ name }) => name === 'Package the browser build');
    for (const run of ['npm run build', 'cargo build --release --locked']) {
        const index = build.steps.findIndex((step) => step.run === run);
        assert.ok(index >= 0 && index < packageIndex, `${run} must finish before packaging`);
    }
    const packaged = build.steps[packageIndex].run.split(' ').slice(2);
    assert.deepEqual(packaged, [
        'browser-build.tar.gz',
        'public/build',
        'resources/wasm/turlink_core.wasm',
        'target/release/turlink-web',
    ]);
    const upload = build.steps.find(({ uses }) => uses?.startsWith('actions/upload-artifact@'));
    const downloadIndex = browser.steps.findIndex(({ uses }) => uses?.startsWith('actions/download-artifact@'));
    const restoreIndex = browser.steps.findIndex(({ run }) => run === 'tar -xzf browser-build.tar.gz');
    const testIndex = browser.steps.findIndex(({ name }) => name === 'Browser tests');
    assert.ok(downloadIndex >= 0 && downloadIndex < restoreIndex && restoreIndex < testIndex);
    assert.equal(browser.steps[downloadIndex].with.name, upload.with.name);
    assert.equal(browser.strategy['fail-fast'], false);
    assert.deepEqual(
        browser.strategy.matrix.include.map(({ project, shard, filter }) => [project, shard, filter]),
        [
            ...Array.from({ length: 6 }, (_, i) => ['app', `${i + 1}/6`, '--grep-invert']),
            ...Array.from({ length: 2 }, (_, i) => ['app', `${i + 1}/2`, '--grep']),
            ['big', undefined, undefined],
            ['speed', undefined, undefined],
        ],
    );
    const step = browser.steps[testIndex];
    assert.equal(step.env.BROWSER_FILTER, '${{ matrix.filter }}');
    assert.match(step.run, /"\$BROWSER_FILTER" "\$LIVE_SPECS"/);
    const live = new RegExp(step.env.LIVE_SPECS);
    for (const name of ['admin-mark', 'agent-mcp', 'updates']) assert.ok(live.test(`${name}.spec.ts`));
    assert.ok(!live.test('weather.spec.ts'));
    assert.match(browser.steps[testIndex].run, /--project "\$BROWSER_PROJECT" --no-deps/);
    assert.match(browser.steps[testIndex].run, /--shard "\$BROWSER_SHARD"/);
});

// `crates/turlink-core` is a workspace member the web application does not depend on, so a bare
// `cargo test` would skip it. Every Rust check must say `--workspace` (or `--all`), here and in CI,
// or the core's tests and lints silently stop running.
test('make verify and the Rust job check every workspace member', () => {
    const rustJob = workflowCommands(workflow.jobs.rust);
    for (const [where, commands] of [
        ['make verify', verifyCommands],
        ['the Rust job', rustJob],
    ]) {
        for (const command of [
            'cargo fmt --all --check',
            'cargo clippy --workspace --all-targets -- -D warnings',
            'bin/rust-tests.sh',
        ]) {
            assert.ok(commands.includes(command), `${where} must run \`${command}\``);
        }
    }
    // What the script runs, with nextest and without it, is tried in tests/deploy_scripts.rs.
});

test('CI keeps the integration test binaries small without disabling debug assertions', () => {
    const { env } = workflow.jobs.rust;
    assert.equal(String(env.CARGO_PROFILE_TEST_DEBUG), '0');
    assert.equal(env.CARGO_PROFILE_TEST_STRIP, 'symbols');
    assert.equal(env.CARGO_PROFILE_TEST_DEBUG_ASSERTIONS, undefined);
});

test('CI and the Docker image run the Rust tests with the same nextest', () => {
    const installed = workflow.jobs.rust.steps.find((step) => step.uses?.startsWith('taiki-e/install-action'));
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const [, version] = /^ARG NEXTEST=(\S+)$/m.exec(dockerfile);
    assert.equal(installed.with.tool, `nextest@${version}`);
});

test('the Docker build checks the nextest download for each architecture before unpacking it', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const install = dockerfile.split('ARG NEXTEST=')[1].split('\n\n')[0];
    assert.match(install, /arm64\) build=linux-arm; sha256=[a-f0-9]{64} ;;/);
    assert.match(install, /amd64\) build=linux; sha256=[a-f0-9]{64} ;;/);
    assert.match(install, /\*\) exit 1 ;;/);
    assert.match(install, /curl .* -o (\S+) [^&]+&& .*"\$sha256" \1 \| sha256sum --check - [^&]+&& tar -xzf \1 /);
});

test('the sync tests use pg_dump from the PostgreSQL service before running Rust tests', () => {
    const { rust } = workflow.jobs;
    const [, major] = /:(\d+)-/.exec(rust.services.postgres.image);
    const commands = workflowCommands(rust);
    const setup = commands.findIndex((run) => run.includes('/bin/pg_dump'));
    assert.ok(setup >= 0 && setup < commands.indexOf('bin/rust-tests.sh'));
    assert.ok(commands[setup].includes('${{ job.services.postgres.id }}'));
    assert.ok(commands[setup].includes(`/usr/lib/postgresql/${major}/bin/pg_dump`));
    assert.match(commands[setup], /GITHUB_PATH/);
});

// `npm test` runs the Rust core against kart3d through `cargo run`, and those tests skip (and so
// pass for nothing) where cargo is missing. So the job that runs `npm test` installs the toolchain
// and the cache before it, with the build directory setting the other Rust jobs use, so that rust-cache finds
// what was built.
test('the job that runs npm test has a Rust toolchain and cache before it', () => {
    const jobs = Object.values(workflow.jobs).filter((job) => workflowCommands(job).includes('npm test'));
    assert.ok(jobs.length > 0, 'no job runs npm test');
    for (const job of jobs) {
        const uses = job.steps.map((step) => step.uses ?? '');
        const toolchain = uses.findIndex((name) => name.startsWith('dtolnay/rust-toolchain'));
        const cache = uses.findIndex((name) => name.startsWith('Swatinem/rust-cache'));
        const test = job.steps.findIndex((step) => step.run === 'npm test');
        assert.ok(toolchain >= 0 && toolchain < test, 'the Rust toolchain must be installed before npm test');
        assert.ok(cache >= 0 && cache < test, 'rust-cache must come before npm test');
        assert.equal(job.env?.CARGO_BUILD_BUILD_DIR, workflow.jobs.rust.env.CARGO_BUILD_BUILD_DIR);
    }
});

// The WebAssembly core is built on each machine and never committed: it is a build product, like
// target/. Everything that reads it needs it built first and the Rust target to build it with:
// the component tests (they open fixtures through the real core), the production build and the
// browser tests. Each of those places must say so, or CI and the Docker image go red on a missing
// file or target and not on a missing line here.
test('the core is built before everything that reads it, in make verify and in the workflow', () => {
    const wasm = 'npm run build:wasm';
    assert.ok(verifyCommands.includes(wasm), 'make verify must build the core');
    for (const later of ['npm run test:components', 'npm run build', 'npm run test:browser']) {
        assert.ok(verifyCommands.indexOf(wasm) < verifyCommands.indexOf(later), `build it before ${later}`);
    }

    const frontend = workflowCommands(workflow.jobs.frontend);
    assert.ok(frontend.includes(wasm), 'the frontend job must build the core');
    for (const later of ['npm run test:components', 'npm run build']) {
        assert.ok(frontend.indexOf(wasm) < frontend.indexOf(later), `build it before ${later}`);
    }
    // `npm run build` builds it itself (package.json), so the browser job needs only the target.
    assert.match(packageJson.scripts.build, /^npm run build:wasm && /);
});

test('the jobs that build the core install the Rust target for it', () => {
    for (const name of ['frontend', 'browser-build']) {
        const toolchain = workflow.jobs[name].steps.find((step) => step.uses?.startsWith('dtolnay/rust-toolchain'));
        assert.ok(toolchain, `${name} has no Rust toolchain step`);
        assert.equal(toolchain.with?.targets, 'wasm32-unknown-unknown', `${name} must install the wasm32 target`);
    }
});

test('the Docker image has the Rust target, and the deploy checks for it before it builds anything', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    assert.match(dockerfile, /rustup target add wasm32-unknown-unknown/);

    const deploy = readFileSync(new URL('../bin/deploy.sh', import.meta.url), 'utf8');
    const check = deploy.indexOf('bash bin/build-wasm.sh --check');
    assert.ok(check > 0, 'deploy.sh must run the toolchain check');
    for (const build of ['npm ci', 'cargo build --release', 'npm run build']) {
        assert.ok(check < deploy.indexOf(`run X ${build}`), `the check must come before ${build}`);
    }
});

test('independent Compose projects keep their own containers and locally built images', () => {
    const { services } = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
    for (const [name, service] of Object.entries(services)) {
        assert.equal(service.container_name, undefined, name);
        if (service.build) assert.equal(service.image, undefined, name);
    }
});

test('Docker waits for the app inside the container, even with a different host port', () => {
    const { services } = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
    const { healthcheck } = services.turlink;
    assert.deepEqual(healthcheck.test, ['CMD', 'curl', '-fsS', 'http://127.0.0.1:8140/up']);
    assert.ok(healthcheck.start_period, 'leave time for the first build');
});

test('the Docker login uses only the sync account and publishes the app on loopback', () => {
    const { services } = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
    const { environment, ports } = services.turlink;
    assert.deepEqual(ports, ['127.0.0.1:${APP_PORT:-8140}:8140']);
    assert.equal(environment.APP_URL, 'http://localhost:${APP_PORT:-8140}');
    assert.equal(environment.DEV_LOGIN_DOCKER, 'true');
    assert.equal(environment.DEV_LOGIN_USER, '${PROD_SYNC_USER:-}');
});

test('the Docker stack sends its mail to a catcher on the host, and has none of its own', () => {
    const compose = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
    const turlink = compose.services.turlink;

    // One Mailpit on the host can serve every project: plain SMTP, any login, and the username becomes the tag the
    // message is filed under.
    assert.equal(turlink.environment.MAIL_MAILER, 'smtp');
    assert.equal(turlink.environment.MAIL_HOST, '${DOCKER_MAIL_HOST:-host.docker.internal}');
    assert.equal(turlink.environment.MAIL_PORT, '${DOCKER_MAIL_PORT:-1025}');
    assert.equal(turlink.environment.MAIL_USERNAME, 'turlink');
    // Plain on purpose: an unset value would insist on STARTTLS before sending the login (src/config/mail.rs).
    assert.equal(turlink.environment.MAIL_ENCRYPTION, 'none');
    assert.ok(
        turlink.extra_hosts.includes('host.docker.internal:host-gateway'),
        'host.docker.internal on Linux Docker',
    );

    assert.ok(
        !Object.keys(compose.services).some((name) => /mail/i.test(name)),
        'mail goes to the catcher on the host, so the stack has none',
    );
});

test('the module is never committed', () => {
    const ignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8').split('\n');
    assert.ok(ignore.includes('/resources/wasm/'), 'resources/wasm/ must be ignored');
});
