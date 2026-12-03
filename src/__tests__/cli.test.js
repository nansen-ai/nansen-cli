/**
 * CLI Smoke Tests
 * 
 * Minimal end-to-end tests that verify the CLI binary works.
 * Detailed logic tests are in cli.internal.test.js (with coverage).
 * 
 * These tests spawn subprocesses so they're slower and don't contribute
 * to coverage metrics, but they verify the real CLI works.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, '..', 'index.js');

// Create a mock walletconnect binary that reports "not connected"
const MOCK_BIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nansen-test-'));
const MOCK_WC_PATH = path.join(MOCK_BIN_DIR, 'walletconnect');
fs.writeFileSync(MOCK_WC_PATH, '#!/bin/sh\necho \'{"connected":false}\'\n');
fs.chmodSync(MOCK_WC_PATH, 0o755);

// Helper to run CLI commands
function runCLI(args, options = {}) {
  const env = {
    ...process.env,
    PATH: `${MOCK_BIN_DIR}:${process.env.PATH}`,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${path.resolve('src/__tests__/fixtures/cli-network.cjs')}`,
    NANSEN_API_KEY: 'test-key',
    ...options.env
  };
  
  try {
    const result = execSync(`node ${CLI_PATH} ${args}`, {
      encoding: 'utf8',
      env,
      timeout: 10000
    });
    return { stdout: result, exitCode: 0 };
  } catch (error) {
    return {
      stdout: error.stdout || '',
      stderr: error.stderr || '',
      exitCode: error.status
    };
  }
}

describe('CLI Smoke Tests', () => {
  afterAll(() => {
    fs.rmSync(MOCK_BIN_DIR, { recursive: true, force: true });
  });

  // =================== Help & Basic Commands ===================

  it('should show help', () => {
    const { stdout, exitCode } = runCLI('help');

    expect(exitCode).toBe(0);
    expect(stdout).toContain('Nansen CLI');
    expect(stdout).toContain('research');
    expect(stdout).toContain('trade');
    expect(stdout).toContain('wallet');
  });

  // Regression for #155: --help on a handler command (quote/execute) used to fall
  // through to command execution, which errored on missing args and exited 1.
  it('quote --help exits 0 and shows trade usage', () => {
    const { stdout, exitCode } = runCLI('quote --help');

    expect(exitCode).toBe(0);
    expect(stdout).toContain('nansen trade');
    expect(stdout).toContain('quote');
  });

  it('trade quote --help exits 0', () => {
    const { exitCode } = runCLI('trade quote --help');
    expect(exitCode).toBe(0);
  });

  it('execute --help exits 0', () => {
    const { exitCode } = runCLI('execute --help');
    expect(exitCode).toBe(0);
  });

  it('should show schema', () => {
    const { stdout, exitCode } = runCLI('schema');

    expect(exitCode).toBe(0);
    const schema = JSON.parse(stdout);
    expect(schema.version).toBeDefined();
    expect(schema.commands).toBeDefined();
  });

  it('warns on stderr when running a deprecated alias (L3)', () => {
    // "quote" is deprecated in favour of "trade quote"; running it (even when it
    // then errors on missing args) should print the notice to stderr.
    const { stdout, stderr } = runCLI('quote', { env: { NANSEN_API_KEY: 'invalid-key' } });
    const combined = (stdout || '') + (stderr || '');
    expect(combined).toContain('"nansen quote" is deprecated');
    expect(combined).toContain('trade quote');
  });

  it.each(['trade quote', 'quote', 'bridge status', 'trade limit-order list', 'trade quote --max-pages 0 --paginate'])(
    'warns on stderr that "%s" retires on January 12, 2027 (API-1609)',
    (command) => {
      const { stderr } = runCLI(command, { env: { NANSEN_API_KEY: 'invalid-key' } });
      expect(stderr).toContain('and "nansen bridge" are deprecated and will be removed on January 12, 2027');
    },
  );

  it.each([
    'trade --help', 'trade quote --help', 'trade limit-order --help', 'trade limit-order cancel --help',
    'bridge --help', 'bridge quote --help', 'help bridge status', 'quote --help', 'execute --help',
    'trade limit-order help', 'bridge help',
  ])('"%s" shows the January 12, 2027 retirement date (API-1609)', (command) => {
    const { stdout, exitCode } = runCLI(command);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('will be removed on January 12, 2027');
  });

  it('does not print the trading retirement notice for other commands (API-1609)', () => {
    // A failing command, so runCLI captures stderr.
    const { stderr, exitCode } = runCLI('wallet show api-1609-missing-wallet', { env: { NANSEN_API_KEY: 'invalid-key' } });
    expect(exitCode).not.toBe(0);
    expect(stderr).not.toContain('will be removed on January 12, 2027');
  });

  it.each([
    'points leaderboard', 'research points leaderboard',
    // --help on a removed command gives the same answer, not a help page for it.
    'points --help', 'research points --help', 'research points leaderboard --help', 'points leaderboard -h',
  ])('%s fails without suggesting another unavailable command', (command) => {
    const { stdout, stderr, exitCode } = runCLI(command, {
      env: { NO_UPDATE_NOTIFIER: '1', NANSEN_NO_TELEMETRY: '1' }
    });

    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      success: false,
      code: 'COMMAND_UNAVAILABLE',
      error: 'The points leaderboard endpoint has been removed. Run "nansen research" to explore other analytics commands.'
    });
    expect(stderr).toBe('');
  });

  it('keeps the removed points leaderboard out of the schema and lists --stream', () => {
    const env = { NO_UPDATE_NOTIFIER: '1', NANSEN_NO_TELEMETRY: '1' };
    const compact = JSON.parse(runCLI('schema', { env }).stdout);
    expect(compact.commands.map(c => c.command).filter(c => c.includes('points'))).toEqual([]);
    expect(compact.globalOptions.split(', ')).toContain('stream');

    const full = JSON.parse(runCLI('schema --full', { env }).stdout);
    expect(full.commands.research.subcommands.points).toBeUndefined();
    expect(full.globalOptions.stream.type).toBe('boolean');

    const research = JSON.parse(runCLI('research', { env }).stdout);
    expect(research.data.categories).not.toContain('points');
    expect(runCLI('research --help', { env }).stdout).not.toMatch(/\bpoints\b/);

    // A typo is not steered towards the removed command.
    const typo = JSON.parse(runCLI('research pointz', { env }).stdout);
    expect(typo.code).toBe('UNKNOWN_COMMAND');
    expect(typo.error).not.toMatch(/\bpoints\b/);
    const topLevelTypo = JSON.parse(runCLI('pointz', { env }).stdout);
    expect(topLevelTypo.details.available).not.toContain('points');
  });

  // =================== JSON Output Format ===================

  it('should output valid JSON on error', () => {
    const { stdout, stderr, exitCode: _exitCode } = runCLI('smart-money netflow', {
      env: { NANSEN_API_KEY: 'invalid-key' }
    });

    // Should fail with network error but still output valid JSON (error goes to stderr)
    // Parse first JSON line only (stderr may contain update notifications)
    const output = stdout || stderr;
    const firstLine = output.split('\n').find(l => l.startsWith('{'));
    const result = JSON.parse(firstLine);
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
    expect(result.code).toBeDefined();
  });

  it('should support --pretty flag', () => {
    const { stdout, exitCode } = runCLI('schema --pretty');
    
    expect(exitCode).toBe(0);
    expect(stdout).toContain('\n'); // Pretty JSON has newlines
    expect(() => JSON.parse(stdout)).not.toThrow();
  });

  // =================== Command Routing ===================

  it('should route research smart-money commands', () => {
    const { stdout } = runCLI('research smart-money help');
    expect(stdout).toContain('netflow');
  });

  it('should route research profiler commands', () => {
    const { stdout } = runCLI('research profiler help');
    expect(stdout).toContain('balance');
  });

  it('should route research token commands', () => {
    const { stdout } = runCLI('research token help');
    expect(stdout).toContain('screener');
    expect(stdout).toContain('ohlcv');
    expect(stdout).toContain('top-tokens');
  });

  it('should route research prediction-market commands', () => {
    const { stdout } = runCLI('research pm help');
    expect(stdout).toContain('ohlcv');
    expect(stdout).toContain('market-screener');
    expect(stdout).toContain('categories');
    expect(stdout).toContain('address-summary');
  });

  it('should route top-level pm alias to prediction-market', () => {
    const { stdout } = runCLI('pm help');
    expect(stdout).toContain('ohlcv');
    expect(stdout).toContain('market-screener');
    expect(stdout).toContain('categories');
    expect(stdout).toContain('address-summary');
  });

  it('should error on pm ohlcv without --market-id', () => {
    const { stdout, stderr, exitCode } = runCLI('research pm ohlcv');
    expect(exitCode).not.toBe(0);
    const output = stdout || stderr;
    const json = JSON.parse(output.split('\n').find(l => l.startsWith('{')));
    expect(json.code).toBe('MISSING_PARAM');
  });

  it('should error on pm trades-by-address without --address', () => {
    const { stdout, stderr, exitCode } = runCLI('research pm trades-by-address');
    expect(exitCode).not.toBe(0);
    const output = stdout || stderr;
    const json = JSON.parse(output.split('\n').find(l => l.startsWith('{')));
    expect(json.code).toBe('MISSING_PARAM');
  });

  it('should error on pm trades-by-address with invalid address', () => {
    const { stdout, stderr, exitCode } = runCLI('research pm trades-by-address --address notanaddress');
    expect(exitCode).not.toBe(0);
    const output = stdout || stderr;
    const json = JSON.parse(output.split('\n').find(l => l.startsWith('{')));
    expect(json.code).toBe('INVALID_ADDRESS');
  });

  it('should error on pm address-summary without --address', () => {
    const { stdout, stderr, exitCode } = runCLI('research pm address-summary');
    expect(exitCode).not.toBe(0);
    const output = stdout || stderr;
    const json = JSON.parse(output.split('\n').find(l => l.startsWith('{')));
    expect(json.code).toBe('MISSING_PARAM');
  });

  it('should error on pm address-summary with invalid address', () => {
    const { stdout, stderr, exitCode } = runCLI('research pm address-summary --address notanaddress');
    expect(exitCode).not.toBe(0);
    const output = stdout || stderr;
    const json = JSON.parse(output.split('\n').find(l => l.startsWith('{')));
    expect(json.code).toBe('INVALID_ADDRESS');
  });

  it('should list available subcommands for unknown pm subcommand', () => {
    const { stdout, stderr, exitCode } = runCLI('research pm nonexistent');
    expect(exitCode).not.toBe(0);
    const output = stdout || stderr;
    const json = JSON.parse(output.split('\n').find(l => l.startsWith('{')));
    expect(json.success).toBe(false);
    expect(json.error).toContain('Unknown prediction-market subcommand');
    expect(json.error).toContain('ohlcv');
    expect(json.code).toBe('UNKNOWN_COMMAND');
  });

  it('should still route deprecated smart-money path', () => {
    const { stdout } = runCLI('smart-money help');
    expect(stdout).toContain('netflow');
  });

  // =================== Environment Variables ===================

  it('should use NANSEN_API_KEY from environment', () => {
    const { stdout, stderr } = runCLI('smart-money netflow', {
      env: { NANSEN_API_KEY: 'test-env-key' }
    });
    
    // Will fail auth but proves env var is being read (error goes to stderr)
    // Parse first JSON line only (stderr may contain update notifications)
    const output = stdout || stderr;
    const firstLine = output.split('\n').find(l => l.startsWith('{'));
    const result = JSON.parse(firstLine);
    expect(result.success).toBe(false);
    expect(['UNAUTHORIZED', 'PAYMENT_REQUIRED', 'UNKNOWN']).toContain(result.code);
  });

  // =================== Error Handling ===================

  it('should handle unknown command gracefully', () => {
    const { stdout, exitCode } = runCLI('unknown-command');
    
    expect(exitCode).toBe(1);
    const result = JSON.parse(stdout);
    expect(result.error).toContain('Unknown command');
  });

  // API-1080: a subcommand typo is a failure (exit 1, success:false), not a
  // success with the error tucked inside `data`, with or without --fields.
  it.each([
    'smart-money unknown-subcommand',
    'smart-money netflw --fields token_symbol',
  ])('fails on an unknown subcommand: %s', (command) => {
    const { stdout, exitCode } = runCLI(command);

    expect(exitCode).toBe(1);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(false);
    expect(result.code).toBe('UNKNOWN_COMMAND');
    expect(result.error).toContain('Unknown smart-money subcommand');
  });

  // Regression: trade-group commands must exit 0 when invoked back-to-back.
  // A prior report saw intermittent exit 1 here; the real cause was shell
  // word-splitting in the repro (zsh does not split an unquoted `$var`, so
  // `node index.js $c` fed "trade --help" as a single unknown-command token).
  // With correct argv, `trade --help` must reliably exit 0, including in rapid
  // succession.
  it('trade --help exits 0 on repeated rapid invocations', () => {
    for (let i = 0; i < 5; i++) {
      const { exitCode } = runCLI('trade --help');
      expect(exitCode).toBe(0);
    }
  });

  // A whole command passed as one argument (e.g. `nansen "trade --help"`) is
  // genuinely unknown and must fail loudly with an actionable shell-quoting
  // hint, not a silent-looking spurious exit.
  it('gives an actionable error when a whole command is one argument', () => {
    const { stdout, exitCode } = runCLI('"trade --help"');

    expect(exitCode).toBe(1);
    const result = JSON.parse(stdout);
    expect(result.error).toContain('Unknown command');
    expect(result.error).toContain('shell quoting');
  });
});
