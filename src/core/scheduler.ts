import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { getAccount, loadConfig, type AppConfig } from './config.js';
import { writeFileAtomic } from './fsx.js';
import { scheduledDir, scheduledJobPath } from './paths.js';
import { readSealed, writeSealed } from './secrets.js';
import { ensureSecureDir } from './secureDir.js';
import { getGmail, type GmailApi } from '../gmail/client.js';
import { buildMime, buildRaw, type RawOptions } from '../gmail/compose.js';
import { friendly } from '../gmail/errors.js';
import { viewUrl } from '../gmail/shape.js';
import { stdioLaunchSpec } from '../integrations/launch.js';
import { httpStatus, safeMessage, withAccount } from '../mcp/tools/util.js';

export const MAX_PENDING_JOBS = 200;
export const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
export const STALE_LOCK_MS = 120_000;
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_RETRY_ATTEMPTS = 10;
export const DEFAULT_POLL_MS = 15_000;
const RUNNER_STALE_MS = 60_000;

export type ScheduledStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';

export type ScheduledAttachment = {
  filename: string;
  contentBase64: string;
};

export type ScheduledPayload =
  | {
      kind: 'draft';
      draftId: string;
    }
  | {
      kind: 'compose';
      from: string;
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject?: string;
      body?: string;
      htmlBody?: string;
      inReplyTo?: string;
      references?: string;
      threadId?: string;
      attachments?: ScheduledAttachment[];
    };

export type ScheduledJob = {
  id: string;
  accountId: string;
  accountName: string;
  sendAt: string;
  sendAtMs: number;
  createdAt: string;
  status: ScheduledStatus;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  draftId?: string;
  threadId?: string;
  attachmentNames?: string[];
  payload?: ScheduledPayload;
  attempts: number;
  nextAttemptAtMs?: number;
  sendingAtMs?: number;
  sentAt?: string;
  sentMessageId?: string;
  sentThreadId?: string;
  viewUrl?: string;
  lastError?: string;
  cancelledAt?: string;
};

export type ScheduledJobSummary = {
  id: string;
  accountId: string;
  account: string;
  sendAt: string;
  createdAt: string;
  status: ScheduledStatus;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  draftId?: string;
  threadId?: string;
  attachments?: string[];
  attempts: number;
  sentAt?: string;
  messageId?: string;
  viewUrl?: string;
  lastError?: string;
  cancelledAt?: string;
  // "gmail": the message waits as a marked Gmail draft (id is the draft id). Absent for local jobs.
  mode?: 'local' | 'gmail';
};

export type SchedulerDeps = {
  getGmail?: typeof getGmail;
  loadConfig?: typeof loadConfig;
  now?: () => number;
  logError?: (s: string) => void;
  spawnWorker?: () => void;
};

export type ScheduleJobInput = {
  accountId: string;
  accountName: string;
  sendAt: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  draftId?: string;
  threadId?: string;
  attachmentNames?: string[];
  payload: ScheduledPayload;
};

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const JOB_ID_RE = /^sched_[a-z2-7]{12}$/;
const ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;
const ISO_NO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

export function newJobId(): string {
  const bytes = randomBytes(12);
  let out = 'sched_';
  for (const b of bytes) out += BASE32[b & 31];
  return out;
}

export function validateJobId(id: string): string {
  if (!JOB_ID_RE.test(id)) throw friendly(`Invalid scheduled message id "${id}".`);
  return id;
}

// Strict ISO 8601 with explicit timezone (Z or ±HH:MM), verifying calendar validity and future window.
export function parseSendAt(raw: string, nowMs: number = Date.now()): { sendAt: string; sendAtMs: number } {
  const s = raw.trim();
  if (ISO_NO_TZ_RE.test(s)) {
    throw friendly(
      'sendAt must include a timezone offset or Z (for example "2026-12-12T09:00:00+03:00" or "2026-12-12T06:00:00Z").',
    );
  }
  const m = ISO_TZ_RE.exec(s);
  if (!m) {
    throw friendly(
      'sendAt must be an ISO 8601 date-time with a timezone (for example "2026-12-12T09:00:00+03:00" or "2026-12-12T06:00:00Z").',
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  const tz = m[8];
  if (tz !== 'Z') {
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) throw friendly(`sendAt is not a valid date-time: "${raw}".`);
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw friendly(`sendAt is not a valid date-time: "${raw}".`);
  }
  // Catch calendar rollovers like Feb 31 -> Mar 3.
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw friendly(`sendAt is not a valid calendar date: "${raw}".`);
  }
  const sendAtMs = Date.parse(s);
  if (!Number.isFinite(sendAtMs)) throw friendly(`sendAt is not a valid date-time: "${raw}".`);
  if (sendAtMs <= nowMs) throw friendly('sendAt must be in the future.');
  if (sendAtMs > nowMs + MAX_SCHEDULE_AHEAD_MS) {
    throw friendly('sendAt cannot be more than 1 year in the future.');
  }
  return { sendAt: s, sendAtMs };
}

export function toJobSummary(job: ScheduledJob, cfg?: AppConfig): ScheduledJobSummary {
  const liveName = cfg ? getAccount(cfg, job.accountId)?.name : undefined;
  return {
    id: job.id,
    accountId: job.accountId,
    account: liveName ?? job.accountName,
    sendAt: job.sendAt,
    createdAt: job.createdAt,
    status: job.status,
    to: job.to,
    ...(job.cc?.length ? { cc: job.cc } : {}),
    ...(job.bcc?.length ? { bcc: job.bcc } : {}),
    subject: job.subject,
    ...(job.draftId ? { draftId: job.draftId } : {}),
    ...(job.sentThreadId ?? job.threadId ? { threadId: job.sentThreadId ?? job.threadId } : {}),
    ...(job.attachmentNames?.length ? { attachments: job.attachmentNames } : {}),
    attempts: job.attempts,
    ...(job.sentAt ? { sentAt: job.sentAt } : {}),
    ...(job.sentMessageId ? { messageId: job.sentMessageId } : {}),
    ...(job.viewUrl ? { viewUrl: job.viewUrl } : {}),
    ...(job.lastError ? { lastError: job.lastError } : {}),
    ...(job.cancelledAt ? { cancelledAt: job.cancelledAt } : {}),
  };
}

async function saveJob(job: ScheduledJob): Promise<void> {
  await writeSealed(scheduledJobPath(job.id), Buffer.from(JSON.stringify(job), 'utf8'));
}

export async function getScheduledJob(id: string): Promise<ScheduledJob | null> {
  const validId = validateJobId(id);
  const buf = await readSealed(scheduledJobPath(validId));
  return buf ? (JSON.parse(buf.toString('utf8')) as ScheduledJob) : null;
}

async function listJobIds(): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(scheduledDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const ids: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('.enc')) continue;
    const id = name.slice(0, -4);
    if (JOB_ID_RE.test(id)) ids.push(id);
  }
  return ids;
}

function lockPath(id: string): string {
  return join(scheduledDir(), `${id}.lock`);
}

// Acquires a per-job exclusive lock file. If wait is false, returns null immediately when locked.
async function tryWithJobLock<T>(
  id: string,
  now: () => number,
  wait: boolean,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  await ensureSecureDir(scheduledDir());
  const file = lockPath(id);
  const deadline = now() + 10_000;
  for (;;) {
    try {
      const fh = await open(file, 'wx', 0o600);
      await fh.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const age = await stat(file).then(
        (s) => Math.max(0, Date.now() - s.mtimeMs),
        () => 0,
      );
      if (age > STALE_LOCK_MS) {
        await rm(file, { force: true });
        continue;
      }
      if (!wait || now() > deadline) return { acquired: false };
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  try {
    return { acquired: true, value: await fn() };
  } finally {
    await rm(file, { force: true });
  }
}

// ---------- runner heartbeat & background worker ----------

const runnerFile = () => join(scheduledDir(), '.runner.json');

type RunnerInfo = { pid: number; mode: string; updatedAt: number };

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readRunnerInfo(): Promise<RunnerInfo | null> {
  try {
    const raw = await readFile(runnerFile(), 'utf8');
    const v = JSON.parse(raw) as Partial<RunnerInfo>;
    if (typeof v.pid === 'number' && typeof v.mode === 'string' && typeof v.updatedAt === 'number') {
      return { pid: v.pid, mode: v.mode, updatedAt: v.updatedAt };
    }
    return null;
  } catch {
    return null;
  }
}

async function writeRunnerHeartbeat(mode: string, nowMs: number): Promise<void> {
  try {
    await ensureSecureDir(scheduledDir());
    await writeFileAtomic(
      runnerFile(),
      JSON.stringify({ pid: process.pid, mode, updatedAt: nowMs }) + '\n',
    );
  } catch {
    // Best effort: heartbeat failure must not break sending.
  }
}

async function clearRunnerHeartbeat(): Promise<void> {
  const info = await readRunnerInfo();
  if (info?.pid === process.pid) {
    await rm(runnerFile(), { force: true }).catch(() => {});
  }
}

export async function isActiveRunnerAlive(nowMs: number = Date.now()): Promise<boolean> {
  const info = await readRunnerInfo();
  if (!info) return false;
  if (nowMs - info.updatedAt > RUNNER_STALE_MS) return false;
  return isPidAlive(info.pid);
}

// Spawns a detached, windowless background worker when no persistent runner is alive (e.g. stdio-only desktop usage).
export function ensureBackgroundWorker(nowMs: number = Date.now()): void {
  if (process.env.VITEST) return;
  void isActiveRunnerAlive(nowMs).then((alive) => {
    if (alive) return;
    try {
      const launch = stdioLaunchSpec();
      const baseArgs = launch.args.filter((a) => a !== '--stdio');
      const child = spawn(launch.command, [...baseArgs, 'scheduled', 'worker'], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();
    } catch {
      // Best effort: the in-process scheduler still handles due messages while this process runs.
    }
  });
}

// ---------- CRUD ----------

export async function scheduleJob(input: ScheduleJobInput, deps: SchedulerDeps = {}): Promise<ScheduledJobSummary> {
  const now = deps.now ?? Date.now;
  const nowMs = now();
  const { sendAt, sendAtMs } = parseSendAt(input.sendAt, nowMs);

  const existing = await listScheduledJobs({ status: 'pending' }, deps);
  if (existing.length >= MAX_PENDING_JOBS) {
    throw friendly(`Too many pending scheduled messages (limit is ${MAX_PENDING_JOBS}). Cancel some first.`);
  }

  const job: ScheduledJob = {
    id: newJobId(),
    accountId: input.accountId,
    accountName: input.accountName,
    sendAt,
    sendAtMs,
    createdAt: new Date(nowMs).toISOString(),
    status: 'pending',
    to: input.to,
    ...(input.cc?.length ? { cc: input.cc } : {}),
    ...(input.bcc?.length ? { bcc: input.bcc } : {}),
    subject: input.subject,
    ...(input.draftId ? { draftId: input.draftId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.attachmentNames?.length ? { attachmentNames: input.attachmentNames } : {}),
    payload: input.payload,
    attempts: 0,
  };
  await saveJob(job);
  if (deps.spawnWorker) deps.spawnWorker();
  else ensureBackgroundWorker(nowMs);
  return toJobSummary(job);
}

export async function listScheduledJobs(
  filter: { accountId?: string; status?: ScheduledStatus | 'all' } = {},
  deps: SchedulerDeps = {},
): Promise<ScheduledJobSummary[]> {
  const ids = await listJobIds();
  if (!ids.length) return [];
  const logError = deps.logError ?? ((s: string) => console.error(s));
  const cfg = await (deps.loadConfig ?? loadConfig)().catch(() => undefined);
  const jobs: ScheduledJob[] = [];
  for (const id of ids) {
    try {
      const job = await getScheduledJob(id);
      if (!job) continue;
      if (filter.accountId && job.accountId !== filter.accountId) continue;
      if (filter.status && filter.status !== 'all' && job.status !== filter.status) continue;
      jobs.push(job);
    } catch (err) {
      logError(`multiple-gmail scheduler: could not read ${id}: ${(err as Error).message}`);
    }
  }
  jobs.sort((a, b) => a.sendAtMs - b.sendAtMs || a.createdAt.localeCompare(b.createdAt));
  return jobs.map((j) => toJobSummary(j, cfg));
}

export async function cancelScheduledJob(
  id: string,
  opts: { accountId?: string } = {},
  deps: SchedulerDeps = {},
): Promise<ScheduledJobSummary> {
  const validId = validateJobId(id);
  const now = deps.now ?? Date.now;
  const cfg = await (deps.loadConfig ?? loadConfig)().catch(() => undefined);
  const locked = await tryWithJobLock(validId, now, true, async () => {
    const job = await getScheduledJob(validId);
    if (!job || (opts.accountId && job.accountId !== opts.accountId)) {
      throw friendly(`Scheduled message "${validId}" not found.`);
    }
    if (job.status === 'sent') {
      throw friendly('This scheduled message has already been sent and cannot be cancelled.');
    }
    if (job.status === 'sending') {
      throw friendly('This scheduled message is currently being sent and cannot be cancelled.');
    }
    if (job.status === 'cancelled') return toJobSummary(job, cfg);
    job.status = 'cancelled';
    job.cancelledAt = new Date(now()).toISOString();
    delete job.payload;
    delete job.nextAttemptAtMs;
    await saveJob(job);
    return toJobSummary(job, cfg);
  });
  if (!locked.acquired) {
    throw friendly('This scheduled message is currently being processed; try again in a moment.');
  }
  return locked.value;
}

export async function rescheduleJob(
  id: string,
  newSendAt: string,
  opts: { accountId?: string } = {},
  deps: SchedulerDeps = {},
): Promise<ScheduledJobSummary> {
  const validId = validateJobId(id);
  const now = deps.now ?? Date.now;
  const nowMs = now();
  const { sendAt, sendAtMs } = parseSendAt(newSendAt, nowMs);
  const cfg = await (deps.loadConfig ?? loadConfig)().catch(() => undefined);
  const locked = await tryWithJobLock(validId, now, true, async () => {
    const job = await getScheduledJob(validId);
    if (!job || (opts.accountId && job.accountId !== opts.accountId)) {
      throw friendly(`Scheduled message "${validId}" not found.`);
    }
    if (job.status === 'sent') {
      throw friendly('This scheduled message has already been sent and cannot be rescheduled.');
    }
    if (job.status === 'sending') {
      throw friendly('This scheduled message is currently being sent and cannot be rescheduled.');
    }
    if (job.status === 'cancelled' || !job.payload) {
      throw friendly('This scheduled message was cancelled and cannot be rescheduled; schedule a new message instead.');
    }
    job.sendAt = sendAt;
    job.sendAtMs = sendAtMs;
    job.status = 'pending';
    job.attempts = 0;
    delete job.nextAttemptAtMs;
    delete job.lastError;
    await saveJob(job);
    return toJobSummary(job, cfg);
  });
  if (!locked.acquired) {
    throw friendly('This scheduled message is currently being processed; try again in a moment.');
  }
  if (deps.spawnWorker) deps.spawnWorker();
  else ensureBackgroundWorker(nowMs);
  return locked.value;
}

export async function cancelAccountScheduledJobs(accountId: string, deps: SchedulerDeps = {}): Promise<number> {
  const ids = await listJobIds();
  if (!ids.length) return 0;
  const now = deps.now ?? Date.now;
  let cancelled = 0;
  for (const id of ids) {
    let job: ScheduledJob | null;
    try {
      job = await getScheduledJob(id);
    } catch {
      continue;
    }
    if (!job || job.accountId !== accountId || (job.status !== 'pending' && job.status !== 'failed')) continue;
    const res = await tryWithJobLock(id, now, true, async () => {
      const fresh = await getScheduledJob(id);
      if (!fresh || fresh.accountId !== accountId) return false;
      if (fresh.status !== 'pending' && fresh.status !== 'failed') return false;
      fresh.status = 'cancelled';
      fresh.cancelledAt = new Date(now()).toISOString();
      fresh.lastError = 'Account was removed.';
      delete fresh.payload;
      delete fresh.nextAttemptAtMs;
      await saveJob(fresh);
      return true;
    });
    if (res.acquired && res.value) cancelled++;
  }
  return cancelled;
}

// ---------- execution ----------

const TRANSIENT_CODES = new Set(['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED']);

function isRetryableError(err: unknown): boolean {
  for (let cur = err, i = 0; cur && typeof cur === 'object' && i < 4; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  const status = httpStatus(err);
  if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) return true;
  if (err instanceof Error && /Could not reach Gmail|rate limit/i.test(err.message)) return true;
  return false;
}

async function sendPayload(
  api: GmailApi,
  email: string,
  payload: ScheduledPayload,
): Promise<{ id: string; threadId: string; viewUrl: string }> {
  if (payload.kind === 'draft') {
    const data = (await api.users.drafts.send({ userId: 'me', requestBody: { id: payload.draftId } })).data;
    const tid = data.threadId ?? '';
    return { id: data.id ?? '', threadId: tid, viewUrl: viewUrl(email, tid) };
  }
  const rawOpts: RawOptions = {
    from: payload.from || email,
    to: payload.to,
    cc: payload.cc,
    bcc: payload.bcc,
    subject: payload.subject,
    body: payload.body,
    htmlBody: payload.htmlBody,
    inReplyTo: payload.inReplyTo,
    references: payload.references,
    attachments: payload.attachments?.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.contentBase64, 'base64'),
    })),
  };
  const t = payload.threadId ? { threadId: payload.threadId } : {};
  const data = rawOpts.attachments?.length
    ? (
        await api.users.messages.send({
          userId: 'me',
          requestBody: t,
          media: { mimeType: 'message/rfc822', body: Readable.from([await buildMime(rawOpts)]) },
        })
      ).data
    : (
        await api.users.messages.send({
          userId: 'me',
          requestBody: { raw: await buildRaw(rawOpts), ...t },
        })
      ).data;
  const tid = data.threadId ?? payload.threadId ?? '';
  return { id: data.id ?? '', threadId: tid, viewUrl: viewUrl(email, tid) };
}

export type ProcessResult = { processed: number; sent: number; failed: number; pending: number };

export async function processDueJobs(deps: SchedulerDeps = {}): Promise<ProcessResult> {
  const ids = await listJobIds();
  if (!ids.length) return { processed: 0, sent: 0, failed: 0, pending: 0 };

  const now = deps.now ?? Date.now;
  const load = deps.loadConfig ?? loadConfig;
  const gmail = deps.getGmail ?? getGmail;
  const logError = deps.logError ?? ((s: string) => console.error(s));

  let processed = 0;
  let sent = 0;
  let failed = 0;
  let pending = 0;

  for (const id of ids) {
    let job: ScheduledJob | null;
    try {
      job = await getScheduledJob(id);
    } catch (err) {
      logError(`multiple-gmail scheduler: could not read ${id}: ${(err as Error).message}`);
      continue;
    }
    if (!job) continue;

    const nowMs = now();

    // Prune old completed/cancelled entries.
    if (job.status === 'sent' || job.status === 'cancelled') {
      const doneAt = Date.parse(job.sentAt ?? job.cancelledAt ?? job.createdAt);
      if (Number.isFinite(doneAt) && nowMs - doneAt > RETENTION_MS) {
        await rm(scheduledJobPath(id), { force: true }).catch(() => {});
      }
      continue;
    }

    // Recover interrupted sending state without double-sending.
    if (job.status === 'sending') {
      if (nowMs - (job.sendingAtMs ?? 0) > STALE_LOCK_MS) {
        await tryWithJobLock(id, now, false, async () => {
          const fresh = await getScheduledJob(id);
          if (!fresh || fresh.status !== 'sending') return;
          if (now() - (fresh.sendingAtMs ?? 0) <= STALE_LOCK_MS) return;
          fresh.status = 'failed';
          fresh.lastError = 'Sending was interrupted; check your Gmail Sent folder before rescheduling.';
          await saveJob(fresh);
          failed++;
        });
      }
      continue;
    }

    if (job.status !== 'pending') continue;

    const dueAt = job.nextAttemptAtMs ?? job.sendAtMs;
    if (dueAt > nowMs) {
      pending++;
      continue;
    }

    const locked = await tryWithJobLock(id, now, false, async () => {
      const fresh = await getScheduledJob(id);
      if (!fresh || fresh.status !== 'pending') return;
      const freshDue = fresh.nextAttemptAtMs ?? fresh.sendAtMs;
      if (freshDue > now()) {
        pending++;
        return;
      }
      if (!fresh.payload) {
        fresh.status = 'failed';
        fresh.lastError = 'Scheduled message payload is missing.';
        await saveJob(fresh);
        failed++;
        return;
      }

      const cfg = await load();
      const acct = getAccount(cfg, fresh.accountId);
      if (!acct) {
        fresh.status = 'failed';
        fresh.lastError = 'Account is no longer connected.';
        delete fresh.payload;
        await saveJob(fresh);
        failed++;
        return;
      }

      fresh.status = 'sending';
      fresh.sendingAtMs = now();
      fresh.attempts += 1;
      await saveJob(fresh);
      processed++;

      try {
        const result = await withAccount(
          { getGmail: gmail, loadConfig: load },
          { id: fresh.accountId, name: acct.name },
          ({ api, email }) => sendPayload(api, email, fresh.payload!),
        );
        fresh.status = 'sent';
        fresh.sentAt = new Date(now()).toISOString();
        fresh.sentMessageId = result.id;
        fresh.sentThreadId = result.threadId;
        fresh.viewUrl = result.viewUrl;
        delete fresh.payload;
        delete fresh.nextAttemptAtMs;
        delete fresh.sendingAtMs;
        delete fresh.lastError;
        await saveJob(fresh);
        sent++;
      } catch (err) {
        const msg = safeMessage(err);
        const retryable = isRetryableError(err) && fresh.attempts < MAX_RETRY_ATTEMPTS;
        delete fresh.sendingAtMs;
        fresh.lastError = msg;
        if (retryable) {
          const backoffMs = Math.min(60_000 * 2 ** (fresh.attempts - 1), 15 * 60_000);
          fresh.status = 'pending';
          fresh.nextAttemptAtMs = now() + backoffMs;
          pending++;
        } else {
          fresh.status = 'failed';
          delete fresh.nextAttemptAtMs;
          failed++;
        }
        await saveJob(fresh);
      }
    });

    if (!locked.acquired) {
      // Another process is handling this job right now.
      pending++;
    }
  }

  return { processed, sent, failed, pending };
}

// ---------- periodic runner ----------

export type SchedulerRunner = {
  done: Promise<void>;
  stop(): Promise<void>;
};

export type SchedulerRunnerOptions = {
  mode: 'local' | 'remote' | 'stdio' | 'worker';
  intervalMs?: number;
  exitWhenEmpty?: boolean;
  deps?: SchedulerDeps;
};

export function createSchedulerRunner(opts: SchedulerRunnerOptions): SchedulerRunner {
  const intervalMs = opts.intervalMs ?? DEFAULT_POLL_MS;
  const deps = opts.deps ?? {};
  const now = deps.now ?? Date.now;
  const logError = deps.logError ?? ((s: string) => console.error(s));
  const persistent = opts.mode === 'local' || opts.mode === 'remote' || opts.mode === 'worker';

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      const res = await processDueJobs(deps);
      if (persistent && (res.pending > 0 || opts.mode === 'local' || opts.mode === 'remote')) {
        // Only write heartbeat file if scheduled dir exists (or worker mode) so clean installs stay untouched.
        const hasDir = await stat(scheduledDir()).then(
          (s) => s.isDirectory(),
          () => false,
        );
        if (hasDir || opts.mode === 'worker') {
          await writeRunnerHeartbeat(opts.mode, now());
        }
      }
      if (opts.exitWhenEmpty && res.pending === 0) {
        stopped = true;
        await clearRunnerHeartbeat();
        resolveDone();
        return;
      }
    } catch (err) {
      logError(`multiple-gmail scheduler tick error: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!stopped) {
      timer = setTimeout(() => {
        inFlight = tick();
      }, intervalMs);
      if (opts.mode !== 'worker') timer.unref();
    }
  }

  inFlight = tick();

  return {
    done,
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (inFlight) await inFlight.catch(() => {});
      if (persistent) await clearRunnerHeartbeat();
      resolveDone();
    },
  };
}
