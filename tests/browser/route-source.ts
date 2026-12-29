// A made-up publication of the route catalogue, and a server of its own that has published it, for the specs that need
// the real search and the real tiles (`route-names.spec.ts`). The file is as Kartverket's: GML in a ZIP, in UTM 33, read
// by `routes:sync --file`. It is its own server and database because a published catalogue would answer every other
// spec's searches. The Rust suites make the same file in `tests/support/trails.rs`.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { databaseName } from './database';

export interface MadeRoute {
    /** Without one the route has no name. */
    name?: string;
    /** As published: its place in the file unless it says otherwise. `F_` and digits is one the source made up. */
    number?: string;
    /** On foot unless it is a ski trail. */
    ski?: boolean;
    /** The middle of it: longitude and latitude. */
    at: readonly [number, number];
    /** How long it is, roughly. */
    km: number;
}

const BINARY = 'target/release/turlink-web';
const MEMBER = 'Friluftsliv_0000_Norge_25833_TurOgFriluftsruter_GML.gml';
const CRS = 'urn:ogc:def:crs:EPSG::25833';

/** UTM zone 33 (GRS 80), by Krüger's series: what the source's positions are in. */
function utm33([longitude, latitude]: readonly [number, number]): [number, number] {
    const [a, f, k0] = [6_378_137, 1 / 298.257222101, 0.9996];
    const n = f / (2 - f);
    const radius = (a / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64);
    const alphas = [n / 2 - (2 * n ** 2) / 3 + (5 * n ** 3) / 16, (13 * n ** 2) / 48 - (3 * n ** 3) / 5];
    const phi = (latitude * Math.PI) / 180;
    const lambda = ((longitude - 15) * Math.PI) / 180;
    const c = (2 * Math.sqrt(n)) / (1 + n);
    const t = Math.sinh(Math.atanh(Math.sin(phi)) - c * Math.atanh(c * Math.sin(phi)));
    const xi = Math.atan(t / Math.cos(lambda));
    const eta = Math.atanh(Math.sin(lambda) / Math.sqrt(1 + t * t));
    let [east, north] = [eta, xi];
    for (const [index, alpha] of alphas.entries()) {
        const j = 2 * (index + 1);
        east += alpha * Math.cos(j * xi) * Math.sinh(j * eta);
        north += alpha * Math.sin(j * xi) * Math.cosh(j * eta);
    }
    return [Math.round(500_000 + k0 * radius * east), Math.round(k0 * radius * north)];
}

/** A winding line about its middle, a place every hundred metres. */
function course({ at, km }: MadeRoute, turn: number): [number, number][] {
    const [east, north] = utm33(at);
    const steps = Math.max(2, Math.round(km * 10));
    const angle = 0.4 + turn * 0.9;
    return Array.from({ length: steps + 1 }, (_, step) => {
        const along = (step / steps - 0.5) * km * 1000;
        const aside = Math.sin((step / steps) * Math.PI * 3) * km * 90;
        return [
            Math.round(east + along * Math.cos(angle) - aside * Math.sin(angle)),
            Math.round(north + along * Math.sin(angle) + aside * Math.cos(angle)),
        ];
    });
}

function member(route: MadeRoute, index: number, element: string = route.ski ? 'Skiløype' : 'Fotrute'): string {
    const info = `${element[0]!.toLowerCase()}${element.slice(1)}Info`;
    const object = `${element}Info`;
    const places = course(route, index % 7)
        .map((place) => place.join(' '))
        .join(' ');
    return (
        `<gml:featureMember><app:${element} gml:id="f">` +
        `<app:identifikasjon><app:Identifikasjon><app:lokalId>s${index}</app:lokalId>` +
        `<app:navnerom>urn:test:trails</app:navnerom><app:versjonId>v1</app:versjonId>` +
        `</app:Identifikasjon></app:identifikasjon>` +
        `<app:senterlinje><gml:LineString gml:id="l" srsName="${CRS}" srsDimension="2">` +
        `<gml:posList>${places}</gml:posList></gml:LineString></app:senterlinje>` +
        `<app:${info}><app:${object}>` +
        (route.name ? `<app:rutenavn>${route.name}</app:rutenavn>` : '') +
        `<app:rutenummer>${route.number ?? index}</app:rutenummer>` +
        `<app:vedlikeholdsansvarlig>Testlaget</app:vedlikeholdsansvarlig></app:${object}></app:${info}>` +
        `</app:${element}></gml:featureMember>\n`
    );
}

/** A ZIP of one deflated member, which is all the source's is. */
function zipped(name: string, content: Buffer): Buffer {
    const file = Buffer.from(name);
    const packed = deflateRawSync(content);
    /** The fields that a member's own header and the directory's entry share. */
    const shared = () => {
        const fields = Buffer.alloc(26);
        fields.writeUInt16LE(20, 0);
        fields.writeUInt16LE(8, 4);
        fields.writeUInt32LE(0x0021_0000, 6);
        fields.writeUInt32LE(crc32(content), 10);
        fields.writeUInt32LE(packed.length, 14);
        fields.writeUInt32LE(content.length, 18);
        fields.writeUInt16LE(file.length, 22);
        return fields;
    };
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), shared(), file, packed]);
    const entry = Buffer.alloc(46);
    entry.write('PK\x01\x02', 'latin1');
    entry.writeUInt16LE(20, 4);
    shared().copy(entry, 6);
    const end = Buffer.alloc(22);
    end.write('PK\x05\x06', 'latin1');
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(entry.length + file.length, 12);
    end.writeUInt32LE(local.length, 16);
    return Buffer.concat([local, entry, file, end]);
}

/** The publication of these routes, and one of each other family the source must have, on their own ground. */
function publication(routes: readonly MadeRoute[]): Buffer {
    const others = ['Sykkelrute', 'AnnenRute', 'Skiløype'].map((element, at) =>
        member({ name: `Prøvespor ${at}`, at: [11 + at / 10, 64.5], km: 1 }, 900 + at, element),
    );
    const members = [...routes.map((route, at) => member(route, at + 1)), ...others].join('');
    const gml =
        `<?xml version="1.0" encoding="UTF-8"?>\n<gml:FeatureCollection ` +
        `xmlns:app="http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210" ` +
        `xmlns:gml="http://www.opengis.net/gml/3.2" gml:id="c">\n` +
        `<gml:boundedBy><gml:Envelope srsName="${CRS}" srsDimension="2">` +
        `<gml:lowerCorner>-80000 6440000</gml:lowerCorner><gml:upperCorner>1100000 7900000</gml:upperCorner>` +
        `</gml:Envelope></gml:boundedBy>\n${members}</gml:FeatureCollection>\n`;
    return zipped(MEMBER, Buffer.from(gml));
}

export interface Catalogue {
    url: string;
    /** Its database, for a row the app itself has no way to make (a favourite of a route that is gone). */
    database: string;
    /** A new process over the same database: its memory, the rate limits' counts too, starts empty. */
    restart(): Promise<void>;
    stop(): Promise<void>;
}

/**
 * Makes a database beside `beside`, publishes `routes` in it and serves it on `port`. The files and the tiles are the
 * app's own work, as in production.
 */
export async function servedCatalogue(port: number, beside: string, routes: readonly MadeRoute[]): Promise<Catalogue> {
    const url = `http://localhost:${port}`;
    const database = execFileSync('tests/browser/database.sh', ['create'], {
        env: { ...process.env, DATABASE_URL: beside, SERVER_PORT: String(port) },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const environment = {
        ...process.env,
        DATABASE_URL: database,
        APP_NAME: 'TurLink',
        APP_ENV: 'local',
        APP_URL: url,
        SATELLITE_ENABLED: 'true',
        APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
        SESSION_DRIVER: 'memory',
        CACHE_STORE: 'memory',
        SERVER_HOST: '127.0.0.1',
        SERVER_PORT: String(port),
        TILES_PATH: 'tests/fixtures/tiles',
    };
    const drop = () =>
        execFileSync('tests/browser/database.sh', ['drop', databaseName(database)], {
            env: { ...process.env, DATABASE_URL: beside },
            stdio: 'ignore',
        });
    /** A command of the app's; `routes:sync` ends with a status of its own where it holds a candidate. */
    const command = (...args: string[]) => {
        try {
            return execFileSync(BINARY, args, { env: environment, encoding: 'utf8', stdio: 'pipe' });
        } catch (error) {
            const { stdout, stderr } = error as { stdout: string; stderr: string };
            return `${stdout}\n${stderr}`;
        }
    };

    let server: ChildProcess | undefined;
    const halt = async () => {
        const running = server;
        server = undefined;
        if (!running || running.exitCode !== null) return;
        const gone = new Promise((resolve) => running.once('exit', resolve));
        running.kill('SIGTERM');
        await gone;
    };
    const start = async () => {
        server = spawn(BINARY, { env: environment, stdio: 'ignore' });
        for (let attempt = 0; attempt < 300; attempt++) {
            if (server.exitCode !== null) break;
            const answered = await fetch(`${url}/up`).then(
                (response) => response.ok,
                () => false,
            );
            if (answered) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`the catalogue's server did not answer on ${url}`);
    };

    const scratch = mkdtempSync(join(tmpdir(), 'route-source-'));
    try {
        const file = join(scratch, 'made-up.zip');
        writeFileSync(file, publication(routes));
        const synced = command('routes:sync', '--file', file);
        const held = /generation\s+(\d+)/.exec(synced);
        if (!held) throw new Error(`routes:sync staged nothing:\n${synced}`);
        const published = command('routes:publish', held[1]!, '--reference', 'test', '--override', 'first_publication');
        const answered = await start().then(() => fetch(`${url}/api/routes/map`));
        const { tiles } = (await answered.json()) as { tiles?: string };
        if (!tiles) throw new Error(`nothing is published:\n${synced}\n${published}`);
    } catch (error) {
        await halt();
        drop();
        throw error;
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }

    return {
        url,
        database,
        async restart() {
            await halt();
            await start();
        },
        async stop() {
            await halt();
            drop();
        },
    };
}
