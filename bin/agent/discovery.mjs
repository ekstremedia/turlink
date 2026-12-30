/** Live lookups in the working tree. Only repository-owned paths and command names are searchable. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

// Restrict grep to tracked text sources. In particular, no environment files, built assets, GPX data or private scratch files.
const sources = [
    'AGENTS.md',
    '*/AGENTS.md',
    'README.md',
    'SECURITY.md',
    'CONTRIBUTING.md',
    'docs/*.md',
    'src/*.rs',
    'database/migrations/*.rs',
    'crates/*.rs',
    'resources/js/*.ts',
    'resources/js/*.vue',
    'resources/css/*.css',
    'resources/map/*.mjs',
    'tests/*.rs',
    'tests/*.ts',
    'tests/*.mjs',
    'bin/*.sh',
    'bin/*.ts',
    'bin/agent/*.mjs',
];

function group(path) {
    if (path.endsWith('.md') || path === 'bin/agent/guide.mjs') return 'docs';
    if (path.startsWith('tests/') || path.includes('/tests/')) return 'tests';
    return 'code';
}

function rank(line, path, query) {
    // Our own documentation and test examples should never crowd out the thing they illustrate.
    if (path === 'bin/agent/guide.mjs' || path === 'tests/agent_mcp.test.mjs' || path === 'README.md') return -1;
    if (line.includes('data-testid="' + query + '"')) return 5;
    if (line.toLowerCase().startsWith('// ' + query.toLowerCase())) return 2;
    const declaration =
        /^(?:export |pub(?:\(crate\))? )?(?:async )?(?:fn|function|struct|class|enum|interface|trait|type|const)\s+(\w+)/.exec(
            line,
        );
    if (declaration && declaration[1].toLowerCase() === query.toLowerCase()) return 5;
    if (/^(#{1,4} |\d+\. \*\*|export const |test\(|it\(|describe\()/.test(line)) return 3;
    if (line.includes(query + '(') && !line.startsWith('//')) return 2;
    if (/^(import |use |\/\/)|^[\w]+,$/.test(line)) return 0;
    return 1;
}

/** Return one hit per file, preferring declarations over calls and imports. The query is a literal, never a Git pathspec. */
export function findExisting(query) {
    // Rust declares Type::method inside an impl, so the qualified name itself finds only callers.
    const method = /^([A-Za-z_]\w*)::([A-Za-z_]\w*)$/.exec(query);
    const also = method ? ['-e', 'impl ', '-e', 'fn ' + method[2] + '('] : [];
    let output;
    try {
        output = execFileSync(
            'git',
            ['grep', '--no-color', '--no-textconv', '-n', '-I', '-F', '-i', '-e', query, ...also, '--', ...sources],
            { encoding: 'utf8', stdio: 'pipe', timeout: 3000, maxBuffer: 8 * 1024 * 1024 },
        );
    } catch (error) {
        if (error.status === 1) return { files: 0 };
        throw new Error('Search needs a Git checkout. If the result was too large, use a more specific name.');
    }
    const hits = new Map();
    let implementation;
    const needle = query.toLowerCase();
    for (const row of output.split('\n')) {
        const match = /^([^:]+):(\d+):(.*)$/.exec(row);
        if (!match) continue;
        const [, path, number, source] = match;
        const line = source.trim();
        const lower = line.toLowerCase();
        let score = rank(line, path, query);
        if (method && path.endsWith('.rs') && lower.startsWith('impl ')) {
            implementation = lower.startsWith('impl ' + method[1].toLowerCase() + ' {') ? path : undefined;
        }
        if (method && !lower.includes(needle)) {
            if (
                implementation !== path ||
                !source.startsWith('    ') ||
                !lower.includes('fn ' + method[2].toLowerCase() + '(')
            )
                continue;
            score = 6;
        }
        if (hits.has(path) && hits.get(path).score >= score) continue;
        const start = Math.max(0, lower.indexOf(needle) - 55);
        hits.set(path, { path, line: Number(number), excerpt: line.slice(start, start + 150), score });
    }
    const results = { files: hits.size };
    for (const { path, line, excerpt } of [...hits.values()].sort((a, b) => b.score - a.score)) {
        const list = (results[group(path)] ??= []);
        if (list.length < 4) list.push({ path, line, excerpt });
    }
    return results;
}

/** Read Make and npm definitions and list the optional Mark MCP operations without executing them. */
export function commands(filter = '', markAvailable = false) {
    const makefile = ['Makefile', process.env.TURLINK_MAINTAINER_MK]
        .filter((path) => path && existsSync(path))
        .flatMap((path) => [...readFileSync(path, 'utf8').split('\n').entries()]);
    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
    const entries = [];
    const descriptions = new Map([['help', 'Show the command reference']]);
    let current;
    for (const [, line] of makefile) {
        const match = /^\s*@echo "  ([\w-]+)\s{2,}(.+)"$/.exec(line);
        const extra = /^\s*@echo " {5,}([^ ].+)"$/.exec(line);
        if (current && extra) {
            descriptions.set(current, descriptions.get(current) + ' ' + extra[1]);
            continue;
        }
        current = match?.[1];
        if (match) descriptions.set(current, match[2]);
    }
    for (const [index, line] of makefile) {
        const match = /^([\w-]+):(?: (docker-only|native-only))?$/.exec(line);
        if (!match || match[1].endsWith('-only')) continue;
        const [, name, guard] = match;
        const scope =
            name === 'verify' || name === 'mark' || name.startsWith('mark-')
                ? 'development'
                : name.startsWith('routes-')
                  ? 'environment-dependent'
                  : guard === 'native-only'
                    ? 'production'
                    : guard === 'docker-only'
                      ? 'docker'
                      : 'checkout';
        const risk = ['clean', 'fresh', 'rebuild'].includes(name)
            ? 'deletes data'
            : name === 'deploy'
              ? 'can deploy to production'
              : name === 'tiles-fixtures'
                ? 'rewrites tracked files'
                : {
                      worktree:
                          'creates a branch, worktree and site. Only with=account copies your local account and trips. Options can add weather settings, Satellite or about 500 MB of local routes and restart that site',
                      site: 'can write .env and migrate. Only with=account copies your local account and trips. Options can add weather settings, Satellite or about 500 MB of local routes and restart that site',
                      'site-routes':
                          'copies the marked routes of the main checkout’s site into one worktree’s database, about 500 MB; only when the work needs them',
                      accounts: 'shows the passwords of the local accounts in .env; for a person, not for an agent',
                      dev: 'can write .env and migrate, then runs Vite in the foreground until it is stopped',
                      'site-reset':
                          'deletes data: empties one worktree’s own database, after asking, and fills it as a new site; only for a site you made or when the maintainer asks',
                      'site-stop': 'stops the processes of one worktree’s site',
                      'update-web':
                          'pulls the current branch unless NO_PULL=1, builds Rust and restarts the Docker web server',
                      'worktree-remove':
                          'deletes data: a worktree’s directory and databases, after asking; only for a worktree you made or when the maintainer asks',
                      mark: 'can create a local synthetic account and trips',
                      'mark-map': 'replaces local frontend assets with the simulated map preview',
                      'mark-walk':
                          'can create or advance a simulated GPS walk, renew an explicitly offered walk, or stop or finish it',
                      'mark-route': 'writes a private local route',
                      'mark-repair': 'can create replacement trips',
                      'mark-reset': 'saves a private reset preview',
                      'mark-reset-apply': 'deletes approved local fixture trips',
                      'mark-request': 'sends a plain request or accepts an explicitly crossed request',
                      'mark-accept': 'accepts the named incoming request',
                      'mark-decline': 'ends the named incoming request',
                      'mark-cancel': 'ends the named outgoing request',
                      'mark-remove': 'ends the named friendship and its direct shares in both directions',
                      'mark-demo': 'may create Mark and his walks, ask or accept, and share two walks',
                      'mark-share': 'grants or changes direct access to one simulated walk',
                      'mark-withdraw': 'revokes a direct share',
                      'mark-seen': 'clears Mark’s account-wide shared trip badge',
                      'mark-block': 'blocks the named peer and ends the friendship and its direct shares',
                      'mark-unblock': 'unblocks the named peer',
                      'mark-invites': 'changes Mark’s incoming request preference',
                      'routes-check': 'fetches the national trail file unless file= is given; writes nothing',
                      'routes-sync':
                          'fetches the national trail file unless file= is given, and can publish it; on the live checkout it changes what the public sees',
                      'routes-practice':
                          'writes seven made-up archives, over files of the same names, into the directory dir= names',
                      'routes-publish': 'changes what is published, on the live checkout for the public',
                      'routes-rollback': 'changes what is published and holds it there',
                      'routes-resume': 'lets syncs publish again',
                      'routes-close': 'hides the trail catalogue from everyone',
                      'routes-reopen': 'shows the trail catalogue again',
                      'routes-suspend': 'stops a reviewed outing or a marked route from being followed',
                      'routes-lift': 'lifts the suspension of a reviewed outing or a marked route',
                      'routes-imports': 'stops or starts fetching the national trail file',
                      'routes-follow': 'stops or starts new starts of Follow',
                      'sync-prod':
                          'reads production over ssh, writes real trips to the local database and removes what is only there; not for agents to run (ARGS=--dry-run is safe)',
                  }[name];
        entries.push({
            command: 'make ' + name,
            scope: name === 'deploy' ? 'environment-dependent' : scope,
            risk,
            description: descriptions.get(name),
            line: index + 1,
        });
    }
    for (const name of Object.keys(scripts)) {
        const risk = ['icons', 'map', 'fixtures', 'fixtures:terrain', 'check:fix', 'mcp:review'].includes(name)
            ? 'rewrites tracked files'
            : undefined;
        entries.push({ command: 'npm run ' + name, scope: 'package.json', risk });
    }
    const mcp = markAvailable
        ? [
              {
                  command: 'browser_login persona=mark',
                  scope: 'development MCP',
                  description: 'Open the existing simulated Mark account in an isolated browser.',
                  risk: 'creates a private single-use session handoff',
              },
              {
                  command: 'dev_friend',
                  scope: 'development MCP',
                  description: 'Check setup or act as Mark for one simulated friendship and its direct shares.',
                  risk: 'Ensure and demo can provision fixtures. Request, accept and demo change friendship state. Use request-live with the exact current liveTripId. A fresh reoffer-live requires after from resolved walk status. The recipient accepts it in TurLink. Share can grant access, reduce hidden ends or enable GPX. Decline, cancel, remove and withdraw end requests, friendships or grants.',
              },
              {
                  command: 'mark_walk',
                  scope: 'development MCP',
                  description:
                      'List routes and place Mark partway along a route. Advance due fixes and renew a confirmed offer. Pause, resume, stop-sharing, finish, or recover a conflicting reservation.',
                  risk: 'Start creates a private simulated trip. Stop-sharing withdraws live access for the exact tripId. Finish withdraws access and ends the trip at the current fix. Abandon requires the exact tripId, withdraws the original walk’s live access and clears the conflicting local reservation.',
              },
          ]
        : [];
    entries.push(...mcp);
    if (!filter)
        return {
            make: entries.filter((item) => item.line).map((item) => item.command.slice(5)),
            npm: Object.keys(scripts),
            ...(mcp.length && { mcp: mcp.map(({ command }) => command) }),
            warnings: entries.filter((item) => item.risk).map(({ command, risk }) => ({ command, risk })),
            hint: 'Pass filter to see matching commands, scope and warnings.',
        };
    const query = filter.toLowerCase();
    return entries.filter(({ command, description, scope }) =>
        [command, description, scope].some((text) => text?.toLowerCase().includes(query)),
    );
}
