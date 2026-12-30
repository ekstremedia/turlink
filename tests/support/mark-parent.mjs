/** Stand in for Mark's server so the test can kill the parent and still read the driver's last update. */
import { spawn } from 'node:child_process';

spawn(
    process.execPath,
    [
        'bin/agent/mark-walk-cli.mjs',
        'run',
        '--route=trollstien',
        `--parent=${process.pid}`,
        `--origin=${process.argv[2]}`,
    ],
    { stdio: 'inherit' },
);
