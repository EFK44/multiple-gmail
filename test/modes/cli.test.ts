import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../../src/modes/cli.js';
import { loadConfig, saveConfig } from '../../src/core/config.js';
import { resetMasterKeyCacheForTests, useMasterKey } from '../../src/core/masterKey.js';
import { scheduleJob } from '../../src/core/scheduler.js';
import { restoreTestHome } from '../setup.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mg-cli-'));
  process.env.MULTIPLE_GMAIL_HOME = dir;
});
afterEach(async () => {
  restoreTestHome();
  await rm(dir, { recursive: true, force: true });
});

function io(over: Partial<CliIo> = {}): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (s) => out.push(s),
    error: (s) => err.push(s),
    isTty: false,
    confirm: async () => '',
    openUrl: async () => {},
    ...over,
  };
}

describe('cli', () => {
  it('lists no accounts', async () => {
    const o = io();
    expect(await runCli(['accounts', 'list'], o)).toBe(0);
    expect(o.out.join('\n')).toContain('No accounts connected');
  });

  it('lists connected accounts', async () => {
    await saveConfig({
      port: 47110,
      language: 'en',
      defaultAccount: 'alpha',
      accounts: { alpha: { email: 'you@example.com', addedAt: '2026-10-01T00:00:00.000Z' } },
    });
    const o = io();
    expect(await runCli(['accounts', 'list'], o)).toBe(0);
    expect(o.out.join('\n')).toContain('alpha');
    expect(o.out.join('\n')).toContain('you@example.com');
  });

  it('remove of an unknown account exits 1', async () => {
    const o = io();
    expect(await runCli(['accounts', 'remove', 'ghost', '--yes'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Unknown account');
  });

  it('remove asks for the alias on a TTY and aborts on mismatch', async () => {
    await saveConfig({
      port: 47110,
      language: 'en',
      defaultAccount: 'alpha',
      accounts: { alpha: { email: 'you@example.com', addedAt: '2026-10-01T00:00:00.000Z' } },
    });
    const o = io({ isTty: true, confirm: async () => 'nope' });
    expect(await runCli(['accounts', 'remove', 'alpha'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Cancelled');
  });

  it('add without an OAuth client says setup must be finished in the app', async () => {
    const o = io();
    expect(await runCli(['accounts', 'add', '--alias', 'alpha'], o)).toBe(1);
    expect(o.err.join('\n')).toMatch(/app/i);
  });

  it('add with an existing alias suggests reconnect', async () => {
    await saveConfig({
      port: 47110,
      language: 'en',
      defaultAccount: 'alpha',
      accounts: { alpha: { email: 'you@example.com', addedAt: '2026-10-01T00:00:00.000Z' } },
    });
    const o = io();
    expect(await runCli(['accounts', 'add', '--alias', 'alpha'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('accounts reconnect "alpha"');
  });

  it('gen-key prints 32 random bytes as base64', async () => {
    const o = io();
    expect(await runCli(['gen-key'], o)).toBe(0);
    expect(Buffer.from(o.out.join('').trim(), 'base64')).toHaveLength(32);
  });

  it('unknown commands exit 1 and show usage', async () => {
    const o = io();
    expect(await runCli(['bogus'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Usage');
  });

  it('--version and --help exit 0', async () => {
    const o = io();
    expect(await runCli(['--version'], o)).toBe(0);
    expect(o.out.join('\n')).toMatch(/\d+\.\d+\.\d+/);
    expect(await runCli(['--help'], o)).toBe(0);
  });

  it('serve without --remote prints the usage', async () => {
    const o = io();
    expect(await runCli(['serve'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('serve --remote');
  });

  it('no args and --minimized start the local server, minimized without a browser', async () => {
    const calls: unknown[] = [];
    const startLocal = async (opts: { openBrowser: boolean; printUrl: boolean }) => {
      calls.push(opts);
      return 0;
    };
    expect(await runCli([], io({ startLocal }))).toBe(0);
    expect(await runCli(['--minimized'], io({ startLocal }))).toBe(0);
    expect(await runCli(['--print-url'], io({ startLocal }))).toBe(0);
    expect(await runCli(['--minimized', '--print-url'], io({ startLocal }))).toBe(0);
    expect(calls).toEqual([
      { openBrowser: true, printUrl: false },
      { openBrowser: false, printUrl: false },
      { openBrowser: false, printUrl: true },
      { openBrowser: false, printUrl: true },
    ]);
  });

  it('remove on a non-TTY without --yes refuses', async () => {
    await saveConfig({
      port: 47110,
      language: 'en',
      defaultAccount: 'alpha',
      accounts: { alpha: { email: 'you@example.com', addedAt: '2026-10-01T00:00:00.000Z' } },
    });
    const o = io({ isTty: false });
    expect(await runCli(['accounts', 'remove', 'alpha'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Use --yes to confirm removal in non-interactive mode');
    const list = io();
    await runCli(['accounts', 'list'], list);
    expect(list.out.join('\n')).toContain('alpha');
  });
});

describe('cli free-form names', () => {
  const seed = () =>
    saveConfig({
      port: 47110,
      language: 'en',
      defaultAccount: 'alpha',
      accounts: {
        alpha: { email: 'you@example.com', addedAt: '2026-10-01T00:00:00.000Z' },
        k2k2k2k2k2k2: { name: 'İş Hesabı', email: 'work@example.com', addedAt: '2026-10-02T00:00:00.000Z' },
      },
    });

  it('list shows display names', async () => {
    await seed();
    const o = io();
    expect(await runCli(['accounts', 'list'], o)).toBe(0);
    const text = o.out.join('\n');
    expect(text).toContain('alpha  you@example.com');
    expect(text).not.toContain('(default)');
    expect(text).toContain('İş Hesabı  work@example.com');
    expect(text).not.toContain('k2k2k2k2k2k2');
  });

  it('rename by name, email or id; rejects duplicates and bad names', async () => {
    await seed();
    let o = io();
    expect(await runCli(['accounts', 'rename', 'iş hesabı', 'Shop'], o)).toBe(0);
    expect(o.out.join('\n')).toContain('Renamed "İş Hesabı" to "Shop".');
    o = io();
    expect(await runCli(['accounts', 'rename', 'you@example.com', 'Kişisel'], o)).toBe(0);
    o = io();
    expect(await runCli(['accounts', 'rename', 'kişisel', 'SHOP'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('already exists');
    o = io();
    expect(await runCli(['accounts', 'rename', 'kişisel', 'all'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('reserved');
    o = io();
    expect(await runCli(['accounts', 'rename', 'ghost', 'x'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Unknown account "ghost". Available accounts: Kişisel, Shop.');
    o = io();
    expect(await runCli(['accounts', 'rename', 'k2k2k2k2k2k2'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Usage: accounts rename');
    const list = io();
    await runCli(['accounts', 'list'], list);
    expect(list.out.join('\n')).toContain('Kişisel  you@example.com');
  });

  it('add with an existing name (any case) suggests reconnect', async () => {
    await seed();
    const o = io();
    expect(await runCli(['accounts', 'add', '--name', 'İŞ HESABI'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('accounts reconnect "İş Hesabı"');
  });

  it('remove resolves names and confirms with the name on a TTY', async () => {
    await seed();
    const o = io({ isTty: true, confirm: async () => 'nope' });
    expect(await runCli(['accounts', 'remove', 'İş Hesabı'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Cancelled');
  });

  it('scheduled list, cancel, and run work from CLI', async () => {
    useMasterKey(randomBytes(32));
    try {
      const empty = io();
      expect(await runCli(['scheduled', 'list'], empty)).toBe(0);
      expect(empty.out.join('\n')).toContain('No scheduled messages');

      const future = new Date(Date.now() + 3600_000).toISOString();
      const job = await scheduleJob(
        {
          accountId: 'alpha',
          accountName: 'Work',
          sendAt: future,
          to: ['alice@example.com'],
          subject: 'CLI Test',
          payload: { kind: 'compose', from: 'w@example.com', to: ['alice@example.com'], subject: 'CLI Test', body: 'hi' },
        },
        { spawnWorker: () => {} },
      );

      const listed = io();
      expect(await runCli(['scheduled', 'list'], listed)).toBe(0);
      expect(listed.out.join('\n')).toContain(job.id);
      expect(listed.out.join('\n')).toContain('CLI Test');

      const cancelled = io();
      expect(await runCli(['scheduled', 'cancel', job.id], cancelled)).toBe(0);
      expect(cancelled.out.join('\n')).toContain(`Cancelled ${job.id}`);

      const ran = io();
      expect(await runCli(['scheduled', 'run'], ran)).toBe(0);
      expect(ran.out.join('\n')).toContain('Processed 0');
    } finally {
      resetMasterKeyCacheForTests();
    }
  });
  it('scheduled mode sets an account to gmail scheduling', async () => {
    await saveConfig({ port: 47110, language: 'en', defaultAccount: null, accounts: { alpha: { name: 'alpha', email: 'a@example.com', addedAt: '2026-01-01T00:00:00.000Z' } } });
    const o = io();
    expect(await runCli(['scheduled', 'mode', 'alpha', 'gmail'], o)).toBe(0);
    expect(o.out.join('\n')).toContain('alpha: scheduling via gmail');
    expect((await loadConfig()).accounts.alpha.scheduleMode).toBe('gmail');
  });

  it('scheduled mode rejects a bad mode', async () => {
    await saveConfig({ port: 47110, language: 'en', defaultAccount: null, accounts: { alpha: { name: 'alpha', email: 'a@example.com', addedAt: '2026-01-01T00:00:00.000Z' } } });
    const o = io();
    expect(await runCli(['scheduled', 'mode', 'alpha', 'cloud'], o)).toBe(1);
    expect(o.err.join('\n')).toContain('Usage: scheduled mode NAME local|gmail');
  });
});
