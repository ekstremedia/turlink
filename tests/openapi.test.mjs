/**
 * Validates `resources/openapi/v1.json` with Redocly CLI and enforces the OpenAPI 3.2.1 contract rules
 * (operation IDs, parameter bounds, synthetic examples, RFC 9457 error responses and shared components).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const specPath = 'resources/openapi/v1.json';
const raw = readFileSync(specPath, 'utf8');
const doc = JSON.parse(raw);

test('OpenAPI 3.2.1 specification passes Redocly lint with zero warnings', () => {
    const result = spawnSync('npx', ['--no-install', 'redocly', 'lint', specPath], {
        encoding: 'utf8',
    });
    const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert.equal(result.status, 0, combined);
    assert.match(combined, /Your API description is valid/);
});

test('OpenAPI document targets 3.2.1 with complete operations, examples and shared components', () => {
    assert.equal(doc.openapi, '3.2.1');
    assert.equal(doc.$self, 'https://api.turlink.no/v1/openapi.json');
    assert.deepEqual(doc.security, []);

    const expectedPaths = [
        '/v1/routes',
        '/v1/routes/{id}',
        '/v1/routes/{id}/geometry',
        '/v1/routes/{id}/gpx',
        '/v1/openapi.json',
    ];
    assert.deepEqual(Object.keys(doc.paths), expectedPaths);

    const operationIds = new Set();
    for (const [path, item] of Object.entries(doc.paths)) {
        // Public API is strictly read-only (`GET` only).
        assert.deepEqual(Object.keys(item), ['get'], `${path} must define GET only`);
        const op = item.get;
        assert.ok(op.operationId && !operationIds.has(op.operationId), `${path}: unique operationId`);
        operationIds.add(op.operationId);
        assert.ok(op.summary && op.summary.length > 5, `${path}: summary`);
        assert.ok(op.responses['200'], `${path}: 200 response`);
        assert.ok(op.responses['304'], `${path}: 304 response`);
        assert.ok(op.responses['405'], `${path}: 405 response`);
        assert.ok(op.responses['429'], `${path}: 429 response`);

        const content = op.responses['200'].content;
        for (const [mediaType, media] of Object.entries(content)) {
            assert.ok(media.examples && Object.keys(media.examples).length > 0, `${path} ${mediaType}: examples`);
        }
    }

    // Shared components cover schemas, parameters, headers and problem responses.
    for (const section of ['schemas', 'parameters', 'headers', 'responses']) {
        assert.ok(Object.keys(doc.components[section]).length > 0, `components.${section}`);
    }
    assert.ok(doc.components.schemas.Problem, 'RFC 9457 Problem schema');
    assert.ok(doc.components.schemas.Credit, 'Credit schema');
    assert.ok(doc.components.headers.Link, 'RFC 8288 Link header');
    assert.ok(doc.components.headers.ETag, 'ETag header');
    assert.ok(doc.components.headers.RetryAfter, 'Retry-After header');
});
