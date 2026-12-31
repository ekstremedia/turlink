/** Check the pipeline and its settings locally, before a push starts them on GitHub. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Evaluator, Lexer, Parser, data } from '@actions/expressions';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const { updates } = parse(readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8'));
const updater = (ecosystem) => updates.find((entry) => entry['package-ecosystem'] === ecosystem);

test('Dependabot bundles routine updates and security fixes separately', () => {
    for (const update of updates) {
        assert.equal(update.schedule.interval, 'monthly');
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
    for (const job of Object.values(workflow.jobs)) {
        for (const { uses } of job.steps) {
            if (uses) assert.match(uses, /@[a-f0-9]{40}$/, uses);
        }
        for (const step of job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'))) {
            assert.equal(step.with['persist-credentials'], false);
        }
    }
});

test('the Rust and browser jobs use the same pinned database image', () => {
    const image = workflow.jobs['rust-tests'].services.postgres.image;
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

// What a short run leaves out: docs/testing.md names the same suites.
const fullOnly = "needs.plan.outputs.full == 'true'";
const suites = ['rust-tests', 'browser-build', 'browser'];

test('every pull request, also from a fork, and every push to main starts the jobs, and only the plan leaves suites out', () => {
    // `pull_request_target` would give a fork's code the rights of this repository.
    assert.deepEqual(workflow.on, { pull_request: null, push: { branches: ['main'] }, workflow_dispatch: null });
    for (const [name, job] of Object.entries(workflow.jobs)) {
        // The browser jobs and the coverage are skipped with the job they need.
        const condition = { 'all-checks': 'always()', 'rust-tests': fullOnly, 'browser-build': fullOnly }[name];
        assert.equal(job.if, condition, name);
        assert.ok(job['timeout-minutes'] <= 60, `${name} needs a time limit`);
        // A failure must fail the job, or “All checks” is green on a broken change.
        for (const part of [job, ...job.steps]) assert.equal(part['continue-on-error'], undefined, name);
        for (const run of workflowCommands(job)) assert.doesNotMatch(run, /\|\| *(true|:)|set \+/, name);
    }
});

test('the short run keeps the static checks and leaves out only the test suites and the build', () => {
    const { plan, frontend } = workflow.jobs;
    assert.deepEqual(plan.outputs, { full: '${{ steps.plan.outputs.full }}' });
    assert.equal(plan.steps.find(({ id }) => id === 'plan').run, 'node bin/ci-plan.mjs');
    assert.equal(plan.steps.find(({ uses }) => uses?.startsWith('actions/checkout@')).with['fetch-depth'], 0);
    for (const name of ['rust-tests', 'frontend', 'browser-build']) assert.equal(workflow.jobs[name].needs, 'plan');
    for (const name of ['rust', 'dependencies']) assert.equal(workflow.jobs[name].needs, undefined, name);

    const commands = (condition) => workflowCommands({ steps: frontend.steps.filter((step) => step.if === condition) });
    assert.deepEqual(commands(fullOnly), ['npm test', componentTests, 'npm run build', 'npm run test:bundle']);
    assert.deepEqual(commands("needs.plan.outputs.full != 'true'"), [
        'node --test tests/i18n_keys.test.mjs tests/changelog.test.mjs',
    ]);
    assert.deepEqual(commands(undefined), [
        'npm ci',
        'npm run test:guide',
        'npm run build:wasm',
        'npm run types:check',
        'npm run check',
    ]);
});

// Read the actual expressions, so that a change to the cancellation rule or the run's name is visible.
function evaluate(text, github) {
    const context = JSON.parse(JSON.stringify({ github: { workflow: 'CI', ...github } }), data.reviver);
    return text.replace(/\$\{\{(.*?)\}\}/g, (_, source) => {
        const expression = new Parser(new Lexer(source).lex().tokens, ['github'], []).parse();
        return new Evaluator(expression, context).evaluate().coerceString();
    });
}
const group = (github) => evaluate(workflow.concurrency.group, github);

test('the name of a run says which pull request it was for, and stays GitHub’s own on main', () => {
    const event = { number: 42, pull_request: { title: 'Change' } };
    // bin/ci-plan.mjs looks for this start.
    assert.equal(evaluate(workflow['run-name'], { event_name: 'pull_request', event }), '#42 Change');
    assert.equal(evaluate(workflow['run-name'], { event_name: 'push', event: {} }), '');
});

test('a new push stops the tests of the one before it, and nobody else’s', () => {
    const stops = (event_name) => evaluate(workflow.concurrency['cancel-in-progress'], { event_name });
    assert.equal(stops('pull_request'), 'true');
    // On main a run may be the first to test two pull requests together.
    assert.equal(stops('push'), 'false');
    // Two forks can give their branches the same name.
    const first = { ref: 'refs/pull/42/merge', head_ref: 'fix', run_id: 1, sha: 'a' };
    assert.equal(group(first), group({ ...first, run_id: 2, sha: 'b' }));
    assert.notEqual(group(first), group({ ...first, ref: 'refs/pull/43/merge' }));
    assert.notEqual(group(first), group({ ...first, ref: 'refs/heads/main' }));
});

test('only the job that sends the coverage gets an identity token, and it runs no code from the branch', () => {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    for (const [name, { permissions, steps }] of Object.entries(workflow.jobs)) {
        if (name === 'coverage') {
            assert.deepEqual(permissions, { contents: 'read', 'id-token': 'write' });
            for (const { uses, run } of steps) {
                assert.equal(run, undefined);
                assert.match(uses, /^(actions\/(checkout|download-artifact)|codecov\/codecov-action)@/);
            }
        } else if (name === 'plan') {
            assert.deepEqual(permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });
        } else {
            assert.equal(permissions, undefined, name);
        }
    }
});

test('“All checks” waits for every job that can fail a change, and passes only when all the planned ones did', () => {
    const { 'all-checks': all, coverage, ...jobs } = workflow.jobs;
    assert.deepEqual(all.needs.toSorted(), Object.keys(jobs).toSorted());
    assert.deepEqual(coverage.needs.toSorted(), ['frontend', 'rust-tests']);
    const [{ run, env }] = all.steps;
    assert.equal(env.NEEDS, '${{ toJSON(needs) }}');

    // GitHub counts a skipped job as passed, and a cancelled one says nothing about the change. Try the command itself.
    const passes = (full, results = {}) => {
        const needs = Object.fromEntries(all.needs.map((name) => [name, { result: 'success', outputs: {} }]));
        needs.plan.outputs = full === undefined ? {} : { full };
        for (const [name, result] of Object.entries(results)) needs[name].result = result;
        const { status, stderr } = spawnSync('bash', ['-e', '-c', run], {
            encoding: 'utf8',
            env: { ...process.env, NEEDS: JSON.stringify(needs) },
        });
        assert.equal(stderr, '');
        return status === 0;
    };
    const left = Object.fromEntries(suites.map((name) => [name, 'skipped']));
    assert.ok(passes('true'));
    assert.ok(passes('false', left));
    assert.ok(!passes('true', left));
    assert.ok(!passes(undefined, left));
    assert.ok(!passes(undefined, { ...left, plan: 'failure', frontend: 'skipped' }));
    for (const name of all.needs) {
        for (const result of ['failure', 'cancelled', 'skipped']) {
            assert.ok(!passes('true', { [name]: result }), `${name} ${result} in a full run`);
            const expected = suites.includes(name) && result === 'skipped';
            assert.equal(passes('false', { ...left, [name]: result }), expected, `${name} ${result} in a short run`);
        }
    }
});

test('Codecov waits for both reports and targets 90 per cent overall and 80 per cent on changed lines', () => {
    const codecov = parse(readFileSync(new URL('../codecov.yml', import.meta.url), 'utf8'));
    const { project, patch } = codecov.coverage.status;
    assert.equal(project.default.target, '90%');
    assert.equal(patch.default.target, '80%');
    assert.match(workflowCommands(workflow.jobs['rust-tests']).join('\n'), /llvm-cov report .*--fail-under-lines 90$/m);
    assert.match(readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8'), /thresholds: \{ lines: 90 \}/);

    const uploads = workflow.jobs.coverage.steps.filter(({ uses }) => uses.startsWith('codecov/'));
    assert.equal(codecov.codecov.notify.after_n_builds, uploads.length);
    assert.equal(codecov.comment.after_n_builds, uploads.length);
    const saved = Object.values(workflow.jobs)
        .flatMap(({ steps }) => steps)
        .filter(
            ({ uses, with: input }) =>
                uses?.startsWith('actions/upload-artifact@') && input.name.startsWith('coverage-'),
        )
        .map(({ with: { name, path } }) => `reports/${name}/${path.split('/').at(-1)}`);
    assert.deepEqual(uploads.map(({ with: { files } }) => files).toSorted(), saved.toSorted());
});

// Every test suite runs in `make verify` and in the workflow. A suite is a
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
const workflowLines = (job) => workflowCommands(job).flatMap((run) => run.split('\n').map((line) => line.trim()));

for (const script of Object.keys(packageJson.scripts).filter((name) => name === 'test' || name.startsWith('test:'))) {
    const command = script === 'test' ? 'npm test' : `npm run ${script}`;

    test(`${command} runs in make verify and in the workflow`, () => {
        assert.ok(verifyCommands.includes(command), 'missing from `make verify`');
        const inWorkflow = Object.values(workflow.jobs).some((job) =>
            workflowLines(job).some((line) => line === command || line.startsWith(command + ' -- ')),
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

const componentTests = 'npm run test:components -- --coverage';

test('the component suite starts in CI and prepares its ignored GPX fixture', () => {
    const step = workflow.jobs.frontend.steps.find(({ run }) => run === componentTests);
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

// Cargo checks only the root package by default. Include the core and its WebAssembly bridge in every check.
test('make verify and the Rust jobs check every workspace member', () => {
    const rustJobs = [...workflowLines(workflow.jobs.rust), ...workflowLines(workflow.jobs['rust-tests'])];
    for (const [where, commands] of Object.entries({ 'make verify': verifyCommands, 'the Rust jobs': rustJobs })) {
        for (const command of [
            'cargo fmt --all --check',
            'cargo clippy --workspace --all-targets -- -D warnings',
            'RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked',
            'bin/rust-tests.sh',
        ]) {
            assert.ok(commands.includes(command), `${where} must run \`${command}\``);
        }
    }
    // What the script runs, with nextest and without it, is tried in tests/deploy_scripts.rs.
});

test('CI keeps the integration test binaries small without disabling debug assertions', () => {
    const { env } = workflow.jobs['rust-tests'];
    assert.equal(String(env.CARGO_PROFILE_TEST_DEBUG), '0');
    assert.equal(env.CARGO_PROFILE_TEST_STRIP, 'symbols');
    assert.equal(env.CARGO_PROFILE_TEST_DEBUG_ASSERTIONS, undefined);
});

test('CI and the Docker image run the Rust tests with the same nextest', () => {
    const installed = workflow.jobs['rust-tests'].steps.find((step) => step.uses?.startsWith('taiki-e/install-action'));
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const [, version] = /^ARG NEXTEST=(\S+)$/m.exec(dockerfile);
    assert.ok(installed.with.tool.split(',').includes(`nextest@${version}`));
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
    const rust = workflow.jobs['rust-tests'];
    const [, major] = /:(\d+)-/.exec(rust.services.postgres.image);
    const commands = workflowCommands(rust);
    const setup = commands.findIndex((run) => run.includes('/bin/pg_dump'));
    assert.ok(setup >= 0 && setup < commands.findIndex((run) => run.includes('bin/rust-tests.sh')));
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
    for (const later of [componentTests, 'npm run build']) {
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

test('the Docker login uses only the administrator or the sync account and publishes the app on loopback', () => {
    const { services } = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
    const { environment, ports } = services.turlink;
    assert.deepEqual(ports, ['127.0.0.1:${APP_PORT:-8140}:8140']);
    assert.equal(environment.APP_URL, 'http://localhost:${APP_PORT:-8140}');
    assert.equal(environment.DEV_LOGIN_DOCKER, 'true');
    assert.equal(environment.DEV_LOGIN_USER, '${TEST_ADMIN_USERNAME:-${PROD_SYNC_USER:-}}');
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
