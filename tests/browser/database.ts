// Where the server under test is and whether it has a database to keep accounts in. `start-app.sh` writes a
// marker file when `database.sh` made a throwaway database for it (it needs `psql` and a database server to make
// it on); the account tests skip without it, and say why, instead of failing on a server that cannot register anyone.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The address of the server the suite tests: `TURLINK_URL`, or the suite's own on its own port. The host is
 * `localhost` and not `127.0.0.1` because a passkey belongs to a domain: WebAuthn refuses an IP address as the
 * relying party, and `localhost` is the one name a browser treats as secure over plain HTTP. The server still
 * listens on 127.0.0.1 (`playwright.config.ts`), and `APP_URL` makes `localhost` the relying party.
 */
export const BASE_URL = process.env.TURLINK_URL ?? `http://localhost:${process.env.TURLINK_TEST_PORT ?? 8149}`;

/** One marker per port, so that suites on different ports never read each other's. */
const port = new URL(BASE_URL).port || '80';
const DATABASE_MARKER = `target/browser-database-${port}`;

/** What the marker says: the throwaway database's URL, and the process that was started to use it. */
export function readMarker(): { url: string; pid: number } | null {
    if (!existsSync(DATABASE_MARKER)) return null;
    const [url, pid] = readFileSync(DATABASE_MARKER, 'utf8').trim().split(' ');
    return url && pid ? { url, pid: Number(pid) } : null;
}

/** The name of the database in a URL, which is what `database.sh drop` is given. */
export const databaseName = (url: string) => new URL(url).pathname.slice(1);

/**
 * How to run `psql` on a database without its password in the arguments, which every process on the machine can read:
 * the URL without it, and an environment that names a private password file, in a directory of its own under `under`.
 * `remove` when `psql` is done.
 */
export function psqlConnection(databaseUrl: string, under = tmpdir()) {
    const url = new URL(databaseUrl);
    const env = { ...process.env };
    if (!url.password) return { url: url.href, env, remove: () => {} };
    const directory = mkdtempSync(join(under, 'pgpass-'));
    delete env.PGPASSWORD;
    env.PGPASSFILE = join(directory, 'pgpass');
    const password = decodeURIComponent(url.password).replace(/[\\:]/g, '\\$&');
    writeFileSync(env.PGPASSFILE, `*:*:${databaseName(databaseUrl)}:*:${password}\n`, { mode: 0o600, flag: 'wx' });
    url.password = '';
    return { url: url.href, env, remove: () => rmSync(directory, { recursive: true, force: true }) };
}

/** Drops the temporary database and the synthetic photos written by this server. */
export function dropDatabase() {
    const marker = readMarker();
    rmSync(DATABASE_MARKER, { force: true });
    if (!marker) return;
    execFileSync('tests/browser/database.sh', ['drop', databaseName(marker.url)], { stdio: 'inherit' });
    rmSync(`target/browser-photos-${port}`, { recursive: true, force: true });
}

/** Whether a process is running (signal 0 only asks). */
function alive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * A marker whose server is not running was left by a run that died before its teardown: its database is
 * garbage, and the marker must not stand for this run. Drops it; leaves a live run's alone.
 */
export function clearStaleMarker() {
    const marker = readMarker();
    if (existsSync(DATABASE_MARKER) && (!marker || !alive(marker.pid))) dropDatabase();
}

/**
 * True when accounts can be made: the suite's own server has a database, or the server was named by
 * `TURLINK_URL`, which is the caller's to have set up (see `database.sh`: the specs write to ITS database).
 */
const hasDatabase = () => Boolean(process.env.TURLINK_URL) || readMarker() !== null;

/** What the account specs say when there is no database to register anyone in. */
export const NO_DATABASE = 'the server has no database: start-app.sh found no psql or database server to make one on';

/**
 * Why the account specs cannot run, or `null` when they can: the spec skips with the message. On CI (`CI` is
 * set) it throws instead, so that the journeys of register, login and passkeys cannot go missing from a green
 * run because the runner has no `psql`: a skip there would hide it.
 */
export function databaseMissing(): string | null {
    if (hasDatabase()) return null;
    if (process.env.CI) throw new Error(`${NO_DATABASE}. On CI the account specs must run, not skip.`);
    return NO_DATABASE;
}
