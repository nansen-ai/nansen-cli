import { spawn } from 'child_process';
import path from 'path';
import { describe, expect, it } from 'vitest';

const CLI_PATH = path.resolve('src/index.js');
const FIXTURE = path.resolve('src/__tests__/fixtures/bridge-status-success.cjs');

function runWithClosedStderr(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${FIXTURE}`,
        NANSEN_API_KEY: 'test-key',
        NANSEN_NO_TELEMETRY: '1',
        NO_UPDATE_NOTIFIER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Close our end of stderr before the CLI writes its retirement notice.
    child.stderr.destroy();
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

describe('trading retirement notice (API-1609)', () => {
  it('does not fail a successful command when stderr is closed', async () => {
    const { code, stdout } = await runWithClosedStderr(['bridge', 'status', '--request-id', 'req-1']);
    expect(stdout).toContain('Bridge Status: success');
    expect(code).toBe(0);
  });
});
