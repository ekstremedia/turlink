/**
 * `.env.example` is what everybody copies to start their own site, so it holds nobody's own details, turns nothing on
 * that asks another service, and lists the settings the program reads and no others.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const example = read('.env.example');

/** Every setting in the file: its name, its value, and whether the line is only shown as a comment. */
const settings = [...example.matchAll(/^(# )?([A-Z][A-Z0-9_]+)=(.*)$/gm)].map(([, comment, name, value]) => ({
    name,
    value,
    active: !comment,
}));
const names = settings.map(({ name }) => name);
const valueOf = (name) => settings.find((setting) => setting.name === name)?.value;

/** The names in quotes in our own configuration, which is where `src/` reads its settings. */
const ours = new Set(
    readdirSync(new URL('../src/config', import.meta.url))
        .flatMap((file) => [...read(`src/config/${file}`).matchAll(/"([A-Z][A-Z0-9]*_[A-Z0-9_]+)"/g)])
        .map(([, name]) => name),
);

/** What the framework reads that a person starting a site has to see. The rest of its settings keep their defaults. */
const framework = [
    'APP_NAME',
    'APP_ENV',
    'APP_DEBUG',
    'APP_KEY',
    'APP_URL',
    'DATABASE_URL',
    'REDIS_URL',
    'SESSION_DRIVER',
    'CACHE_STORE',
    'MAIL_MAILER',
    'MAIL_FROM_ADDRESS',
    'AWS_SESSION_TOKEN',
];

/** Read by the weather package (`laravel-yr`), not by our own configuration. */
const packages = ['YR_ENABLED', 'YR_USER_AGENT'];

/**
 * Named in our configuration, but not for a person to set: the Docker stack, `make site` and the tests set the first
 * four, and `src/config/app.rs` names the last one to ignore it.
 */
const notForPeople = [
    'DEV_LOGIN_USER',
    'DEV_LOGIN_DOCKER',
    'FRIEND_MAIL_DEMO',
    'FRIEND_MAIL_TEST_CATCHER',
    'ASSET_URL',
];

test('the example settings hold nobody’s own details', () => {
    // The test user of a local site is made up, all but its password.
    const madeUp = { TEST_USER_USERNAME: 'testtestesen', TEST_USER_EMAIL: 'test@test.no' };
    for (const name of names.filter((name) =>
        /^(CONTACT_|LEGAL_|TEST_ADMIN_|.*(PASSWORD|KEY|SECRET|USERNAME|USER_AGENT)$)/.test(name),
    ))
        assert.equal(valueOf(name), madeUp[name] ?? '', `${name} must be empty`);
    for (const [address] of example.matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g))
        if (address !== madeUp.TEST_USER_EMAIL)
            assert.match(address, /@(example\.com|127\.0\.0\.1)$/, 'an address in the example is made up');
    assert.doesNotMatch(example, /\/(home|Users)\//, 'no path on somebody’s machine');
});

test('the example settings turn nothing on that asks another service', () => {
    const switches = settings.filter(({ name }) => /_(ENABLED|LOOKUPS)$/.test(name));
    assert.ok(switches.length >= 5);
    for (const { name, value } of switches) assert.equal(value, 'false', name);
    assert.equal(valueOf('MAIL_MAILER'), 'log');
});

test('the example lists each setting once, and only what something reads', () => {
    assert.deepEqual(
        names.filter((name, index) => names.indexOf(name) !== index),
        [],
    );
    const compose = new Set([...read('docker-compose.yml').matchAll(/\$\{([A-Z_]+)/g)].map(([, name]) => name));
    const known = new Set([...ours, ...compose, ...framework, ...packages]);
    const unread = names.filter((name) => !known.has(name));
    assert.deepEqual(unread, [], 'nothing reads these');
});

test('a setting of our own is in the example, unless no person should set it', () => {
    // `LEGAL_PROCESSING` stands for its four languages, `LEGAL_PROCESSING_NB` and so on.
    const listed = (name) => names.some((other) => other === name || other.startsWith(`${name}_`));
    const missing = [...ours].filter((name) => !listed(name) && !notForPeople.includes(name));
    assert.deepEqual(missing, [], 'add these to .env.example');
});
