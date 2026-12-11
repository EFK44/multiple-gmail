import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/core/config.js';
import { resetMasterKeyCacheForTests, useMasterKey } from '../../src/core/masterKey.js';
import {
  cancelAccountScheduledJobs,
  cancelScheduledJob,
  createSchedulerRunner,
  getScheduledJob,
  listScheduledJobs,
  parseSendAt,
  processDueJobs,
  rescheduleJob,
  scheduleJob,
} from '../../src/core/scheduler.js';
import type { GmailApi } from '../../src/gmail/client.js';
import { restoreTestHome } from '../setup.js';

const cfg: AppConfig = {
  port: 47110,
  language: 'en',
  defaultAccount: null,
  accounts: {
    alpha: { name: 'Work', email: 'work@example.com', addedAt: '2026-10-01T00:00:00.000Z' },
    beta: { name: 'Personal', email: 'me@example.com', addedAt: '2026-10-02T00:00:00.000Z' },
  },
};

function fakeGmail() {
  return {
    users: {
      messages: {
        send: vi.fn(async (_p: unknown) => ({
          data: { id: 'sent-msg-1', threadId: 'sent-t-1', labelIds: ['SENT'] },
        })),
      },
      drafts: {
        send: vi.fn(async (_p: unknown) => ({
          data: { id: 'sent-draft-1', threadId: 'draft-t-1', labelIds: ['SENT'] },
        })),
      },
    },
  };
}

let root: string;
const BASE_NOW = Date.parse('2026-12-11T17:00:00.000Z');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mg-sched-'));
  process.env.MULTIPLE_GMAIL_HOME = join(root, 'home');
  useMasterKey(randomBytes(32));
});

afterEach(async () => {
  resetMasterKeyCacheForTests();
  restoreTestHome();
  await rm(root, { recursive: true, force: true });
});

describe('parseSendAt', () => {
  it('accepts ISO 8601 timestamps with Z or timezone offset in the future', () => {
    const a = parseSendAt('2026-12-12T09:00:00+03:00', BASE_NOW);
    expect(a.sendAt).toBe('2026-12-12T09:00:00+03:00');
    expect(a.sendAtMs).toBe(Date.parse('2026-12-12T06:00:00.000Z'));

    const b = parseSendAt('2026-12-12T06:30Z', BASE_NOW);
    expect(b.sendAtMs).toBe(Date.parse('2026-12-12T06:30:00.000Z'));
  });

  it('rejects missing timezone, invalid calendar dates, past times, and >1 year ahead', () => {
    expect(() => parseSendAt('2026-12-12T09:00:00', BASE_NOW)).toThrow(/timezone/i);
    expect(() => parseSendAt('2026-02-31T09:00:00Z', BASE_NOW)).toThrow(/valid/i);
    expect(() => parseSendAt('2026-12-11T17:00:00Z', BASE_NOW)).toThrow(/future/i);
    expect(() => parseSendAt('2026-12-11T16:59:59Z', BASE_NOW)).toThrow(/future/i);
    expect(() => parseSendAt('2028-12-12T09:00:00Z', BASE_NOW)).toThrow(/1 year|year/i);
    expect(() => parseSendAt('not-a-date', BASE_NOW)).toThrow(/ISO 8601/i);
  });
});

describe('scheduleJob & persistence', () => {
  it('returns empty list when scheduled dir does not exist without touching master key', async () => {
    resetMasterKeyCacheForTests();
    const jobs = await listScheduledJobs({}, { loadConfig: async () => cfg });
    expect(jobs).toEqual([]);
  });

  it('encrypts job payload on disk and returns summary without payload', async () => {
    const spawnWorker = vi.fn();
    const summary = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-12T09:00:00+03:00',
        to: ['alice@example.com'],
        subject: 'Secret subject',
        payload: {
          kind: 'compose',
          from: 'work@example.com',
          to: ['alice@example.com'],
          subject: 'Secret subject',
          body: 'Top secret body content 12345',
        },
      },
      { now: () => BASE_NOW, spawnWorker },
    );

    expect(summary.id).toMatch(/^sched_[a-z2-7]{12}$/);
    expect(summary.status).toBe('pending');
    expect(summary.account).toBe('Work');
    expect(summary.sendAt).toBe('2026-12-12T09:00:00+03:00');
    expect('payload' in summary).toBe(false);
    expect(spawnWorker).toHaveBeenCalledTimes(1);

    const raw = await readFile(join(root, 'home', 'scheduled', `${summary.id}.enc`));
    expect(raw.toString('utf8')).not.toContain('Top secret body content 12345');
    expect(raw.toString('utf8')).not.toContain('Secret subject');

    const listed = await listScheduledJobs({}, { loadConfig: async () => cfg });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(summary.id);
  });
});

describe('processDueJobs', () => {
  it('does not send future jobs, sends due compose job with attachments, and strips payload', async () => {
    const api = fakeGmail();
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker: () => {},
    };

    const job = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['bob@example.com'],
        subject: 'Report',
        attachmentNames: ['report.txt'],
        payload: {
          kind: 'compose',
          from: 'work@example.com',
          to: ['bob@example.com'],
          subject: 'Report',
          body: 'See attached.',
          attachments: [{ filename: 'report.txt', contentBase64: Buffer.from('hello').toString('base64') }],
        },
      },
      deps,
    );

    const early = await processDueJobs(deps);
    expect(early.sent).toBe(0);
    expect(early.pending).toBe(1);
    expect(api.users.messages.send).not.toHaveBeenCalled();

    now = Date.parse('2026-12-11T18:00:01Z');
    const due = await processDueJobs(deps);
    expect(due.sent).toBe(1);
    expect(due.pending).toBe(0);
    expect(api.users.messages.send).toHaveBeenCalledTimes(1);

    const saved = await getScheduledJob(job.id);
    expect(saved?.status).toBe('sent');
    expect(saved?.sentMessageId).toBe('sent-msg-1');
    expect(saved?.sentThreadId).toBe('sent-t-1');
    expect(saved?.viewUrl).toContain('sent-t-1');
    expect(saved?.payload).toBeUndefined();
  });

  it('sends due draft job via drafts.send', async () => {
    const api = fakeGmail();
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker: () => {},
    };

    const job = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['bob@example.com'],
        subject: 'Draft Subj',
        draftId: 'd-99',
        payload: { kind: 'draft', draftId: 'd-99' },
      },
      deps,
    );

    now = Date.parse('2026-12-11T18:00:00Z');
    const res = await processDueJobs(deps);
    expect(res.sent).toBe(1);
    expect(api.users.drafts.send).toHaveBeenCalledWith({ userId: 'me', requestBody: { id: 'd-99' } });
    const saved = await getScheduledJob(job.id);
    expect(saved?.status).toBe('sent');
    expect(saved?.payload).toBeUndefined();
  });

  it('prevents duplicate sends under concurrent processDueJobs calls', async () => {
    const api = fakeGmail();
    api.users.messages.send.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { data: { id: 'once-1', threadId: 't-once', labelIds: ['SENT'] } };
    });
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker: () => {},
    };

    await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['bob@example.com'],
        subject: 'Once',
        payload: { kind: 'compose', from: 'work@example.com', to: ['bob@example.com'], subject: 'Once', body: 'hi' },
      },
      deps,
    );

    now = Date.parse('2026-12-11T18:00:00Z');
    const [r1, r2, r3] = await Promise.all([processDueJobs(deps), processDueJobs(deps), processDueJobs(deps)]);
    expect(r1.sent + r2.sent + r3.sent).toBe(1);
    expect(api.users.messages.send).toHaveBeenCalledTimes(1);
  });

  it('retries transient network errors with backoff and marks permanent errors failed keeping payload', async () => {
    const api = fakeGmail();
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker: () => {},
    };

    const retryJob = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['a@example.com'],
        subject: 'Retry',
        payload: { kind: 'compose', from: 'work@example.com', to: ['a@example.com'], subject: 'Retry', body: 'hi' },
      },
      deps,
    );

    const netErr = Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
    api.users.messages.send.mockRejectedValueOnce(netErr);

    now = Date.parse('2026-12-11T18:00:00Z');
    await processDueJobs(deps);
    let saved = await getScheduledJob(retryJob.id);
    expect(saved?.status).toBe('pending');
    expect(saved?.attempts).toBe(1);
    expect(saved?.nextAttemptAtMs).toBeGreaterThan(now);

    // Before backoff expires, does not retry
    await processDueJobs(deps);
    expect(api.users.messages.send).toHaveBeenCalledTimes(1);

    // After backoff expires, succeeds
    now = (saved?.nextAttemptAtMs ?? now) + 1;
    await processDueJobs(deps);
    saved = await getScheduledJob(retryJob.id);
    expect(saved?.status).toBe('sent');
    expect(api.users.messages.send).toHaveBeenCalledTimes(2);

    // Permanent 404 on draft
    const permJob = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T19:00:00Z',
        to: ['a@example.com'],
        subject: 'Missing Draft',
        draftId: 'gone',
        payload: { kind: 'draft', draftId: 'gone' },
      },
      deps,
    );
    api.users.drafts.send.mockRejectedValueOnce({ status: 404, message: 'Not Found' });
    now = Date.parse('2026-12-11T19:00:00Z');
    const permRes = await processDueJobs(deps);
    expect(permRes.failed).toBe(1);
    const savedPerm = await getScheduledJob(permJob.id);
    expect(savedPerm?.status).toBe('failed');
    expect(savedPerm?.lastError).toMatch(/404|not found/i);
    expect(savedPerm?.payload).toBeDefined();
  });
});

describe('cancelScheduledJob, rescheduleJob, and account removal', () => {
  it('cancels a pending job, strips payload, and refuses to cancel a sent job', async () => {
    const api = fakeGmail();
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker: () => {},
    };

    const job = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['a@example.com'],
        subject: 'Cancel me',
        payload: { kind: 'compose', from: 'work@example.com', to: ['a@example.com'], subject: 'Cancel me', body: 'x' },
      },
      deps,
    );

    const cancelled = await cancelScheduledJob(job.id, { accountId: 'alpha' }, deps);
    expect(cancelled.status).toBe('cancelled');
    expect((await getScheduledJob(job.id))?.payload).toBeUndefined();

    // Idempotent second cancel
    const again = await cancelScheduledJob(job.id, { accountId: 'alpha' }, deps);
    expect(again.status).toBe('cancelled');

    // Sending after cancel does nothing
    now = Date.parse('2026-12-11T18:00:00Z');
    expect((await processDueJobs(deps)).sent).toBe(0);
    expect(api.users.messages.send).not.toHaveBeenCalled();

    // Cannot cancel a sent job
    const job2 = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T19:00:00Z',
        to: ['a@example.com'],
        subject: 'Already sent',
        payload: { kind: 'compose', from: 'work@example.com', to: ['a@example.com'], subject: 'Already sent', body: 'x' },
      },
      deps,
    );
    now = Date.parse('2026-12-11T19:00:00Z');
    await processDueJobs(deps);
    await expect(cancelScheduledJob(job2.id, { accountId: 'alpha' }, deps)).rejects.toThrow(/already been sent/i);
  });

  it('reschedules a pending or failed job and cancels jobs when account is removed', async () => {
    const api = fakeGmail();
    const spawnWorker = vi.fn();
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker,
    };

    const j1 = await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['a@example.com'],
        subject: 'Move me',
        payload: { kind: 'compose', from: 'work@example.com', to: ['a@example.com'], subject: 'Move me', body: 'x' },
      },
      deps,
    );
    const j2 = await scheduleJob(
      {
        accountId: 'beta',
        accountName: 'Personal',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['b@example.com'],
        subject: 'Stay',
        payload: { kind: 'compose', from: 'me@example.com', to: ['b@example.com'], subject: 'Stay', body: 'y' },
      },
      deps,
    );

    const moved = await rescheduleJob(j1.id, '2026-12-12T10:00:00+03:00', { accountId: 'alpha' }, deps);
    expect(moved.sendAt).toBe('2026-12-12T10:00:00+03:00');
    expect(moved.status).toBe('pending');
    expect(spawnWorker).toHaveBeenCalledTimes(3);

    await cancelAccountScheduledJobs('alpha', deps);
    expect((await getScheduledJob(j1.id))?.status).toBe('cancelled');
    expect((await getScheduledJob(j2.id))?.status).toBe('pending');
  });
});

describe('createSchedulerRunner (worker mode)', () => {
  it('sends due jobs and resolves done once no pending jobs remain', async () => {
    const api = fakeGmail();
    let now = BASE_NOW;
    const deps = {
      now: () => now,
      loadConfig: async () => cfg,
      getGmail: (async () => ({ api: api as unknown as GmailApi, email: 'work@example.com' })) as never,
      spawnWorker: () => {},
    };

    await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T17:00:05Z',
        to: ['a@example.com'],
        subject: 'Worker test',
        payload: { kind: 'compose', from: 'work@example.com', to: ['a@example.com'], subject: 'Worker test', body: 'ok' },
      },
      deps,
    );

    now = Date.parse('2026-12-11T17:00:06Z');
    const runner = createSchedulerRunner({ mode: 'worker', intervalMs: 25, exitWhenEmpty: true, deps });
    await runner.done;
    expect(api.users.messages.send).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it('ignores stray non-enc files in scheduled directory', async () => {
    const deps = { now: () => BASE_NOW, loadConfig: async () => cfg, spawnWorker: () => {} };
    await scheduleJob(
      {
        accountId: 'alpha',
        accountName: 'Work',
        sendAt: '2026-12-11T18:00:00Z',
        to: ['a@example.com'],
        subject: 'Real',
        payload: { kind: 'compose', from: 'work@example.com', to: ['a@example.com'], subject: 'Real', body: 'ok' },
      },
      deps,
    );
    await writeFile(join(root, 'home', 'scheduled', 'notes.txt'), 'ignore');
    const list = await listScheduledJobs({}, deps);
    expect(list).toHaveLength(1);
  });
});
