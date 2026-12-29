/** Who holds Mark's two lock files, and whether a holder is proven to be gone. */
import { readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';

/** The lock of one command over Mark's private state, and of the one driver that moves him. */
export const stateLockFile = '.env.mark-state.lock';
export const walkLockFile = '.env.mark-state.walk.lock';

/**
 * When the process `pid` started, in the kernel's ticks since boot, where `/proc` says. A restarted container
 * keeps its host name and hands out the same low process ids again, so the id alone does not name a process.
 */
function startedAt(pid) {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        // The name, in parentheses, may hold anything; the start time is the 20th field after it.
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    } catch {
        return undefined;
    }
}

/**
 * A process id, then the host it is an id on (a container and its Mac number their processes apart), then when
 * the process started, where that is known.
 */
export const lockContents = () => [process.pid, hostname(), startedAt(process.pid)].filter(Boolean).join('\n') + '\n';

/**
 * `free`, `running` (its process is alive here), `stale` (proven gone) or `unproven`: written on another host,
 * or not fully written, so nothing here can tell.
 */
export function lockState(file) {
    let contents;
    try {
        contents = readFileSync(file, 'utf8');
    } catch (error) {
        return error.code === 'ENOENT' ? 'free' : 'unproven';
    }
    const [pid, host, started] = contents.split('\n');
    if (!/^[1-9]\d{0,9}$/.test(pid) || host !== hostname()) return 'unproven';
    try {
        process.kill(Number(pid), 0);
    } catch (error) {
        if (error.code === 'ESRCH') return 'stale';
    }
    // Another process has the number now.
    const now = started && startedAt(pid);
    return now && now !== started ? 'stale' : 'running';
}

/** Remove a lock only when its process is proven gone. */
export function clearStaleLock(file) {
    if (lockState(file) !== 'stale') return false;
    rmSync(file, { force: true });
    return true;
}
