/** What the read-only database role of the Postgres MCP server may read (`deployment/postgres/mcp-role.sql`). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const script = readFileSync(new URL('../deployment/postgres/mcp-role.sql', import.meta.url), 'utf8');

// Every statement that hands the role something, however it is wrapped over lines. A new grant is a decision about
// personal data, so it has to be written here too.
const grants = script
    .split('\n')
    .map((line) => line.replace(/--.*/, ''))
    .join(' ')
    .split(';')
    .map((statement) => statement.trim().replace(/\s+/g, ' '))
    .filter((statement) => /\bGRANT\b/i.test(statement));

test('the MCP role is granted these and nothing else', () => {
    assert.deepEqual(grants, [
        'GRANT CONNECT ON DATABASE turlink TO turlink_mcp',
        'GRANT USAGE ON SCHEMA public TO turlink_mcp',
        'GRANT SELECT ON migrations TO turlink_mcp',
        // No name, email, password, remember_token or ban_note; admin_actions has no grant at all.
        'GRANT SELECT (id, email_verified_at, created_at, updated_at, is_admin, banned_at) ON users TO turlink_mcp',
    ]);
});
