/** A synthetic 2.4 km rectangle inside the repository's test-map coverage. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const start = { lat: 61.499, lon: 8.783 };
const north = start.lat + 0.005396;
const east = start.lon + 0.011307;

/** Coordinates chosen for test coverage, independently of any recorded route. */
export const markTestWaypoints = [
    start,
    { lat: start.lat, lon: east },
    { lat: north, lon: east },
    { lat: north, lon: start.lon },
];

/** Install test-only waypoints in the throwaway checkout used by a CLI integration test. */
export function installMarkTestRoute(cwd: string) {
    writeFileSync(resolve(cwd, '.env.mark-route'), JSON.stringify(markTestWaypoints), { mode: 0o600 });
}

/** Commit a bounded synthetic example in the disposable workspace to exercise named route lookup. */
export function installNamedMarkTestRoute(cwd: string) {
    const route = 'gpx/Trollstien.gpx';
    mkdirSync(resolve(cwd, 'gpx'), { recursive: true });
    const track = [...markTestWaypoints, markTestWaypoints[0]]
        .map(({ lat, lon }) => `<trkpt lat="${lat}" lon="${lon}"/>`)
        .join('');
    writeFileSync(
        resolve(cwd, route),
        `<?xml version="1.0"?><gpx version="1.1"><trk><trkseg>${track}</trkseg></trk></gpx>`,
    );
    const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
            cwd,
            stdio: 'ignore',
        });
    git('init', '--quiet');
    git('add', '--', route);
    git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '--quiet',
        '-m',
        'Install synthetic route',
    );
}
