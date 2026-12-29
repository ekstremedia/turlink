/** A throwaway MCP working directory for the stdio and browser suites, independent of the host's .env and Supervisor. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Let test fixtures select their own Docker stub and app regardless of the caller’s Docker environment: inside the
 * stack's container the tools would follow its `APP_URL` and `SERVER_PORT` instead of the fixture's `.env`.
 */
export function agentDockerEnvironment(cwd: string) {
    return {
        PATH: `${resolve(cwd, 'bin')}:${process.env.PATH}`,
        DOCKER_HOST: '',
        DOCKER_CONTEXT: '',
        APP_URL: '',
        SERVER_PORT: '',
    };
}

/** Use the real project entry point, with the Supervisor fixture path used in tests/deploy_scripts.rs. */
export function agentWorkspace() {
    mkdirSync('target', { recursive: true });
    const cwd = mkdtempSync(resolve('target/mcp-test-'));
    mkdirSync(resolve(cwd, 'bin/lib'), { recursive: true });
    // Review tests change the server and its recorded inputs while a client is connected.
    cpSync('bin/agent', resolve(cwd, 'bin/agent'), { recursive: true });
    for (const dir of ['lang', 'tests']) symlinkSync(resolve(dir), resolve(cwd, dir));
    const guard = 'bin/lib/workspace.sh';
    writeFileSync(
        resolve(cwd, guard),
        readFileSync(guard, 'utf8').replace('/etc/supervisor/conf.d/turlink-web.conf', 'supervisor.conf'),
    );
    return cwd;
}
