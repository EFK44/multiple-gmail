import { parseSendAt, type ScheduledJobSummary, type ScheduledStatus } from '../core/scheduler.js';
import { httpStatus } from '../mcp/tools/util.js';
import type { GmailApi } from './client.js';
import { buildMime, outgoingFromMime, type RawOptions } from './compose.js';
import { friendly } from './errors.js';
import { parseAddressList } from './shape.js';

// Gmail-side scheduling: the message waits as a Gmail draft whose MIME carries this header. An Apps Script running in
// the mailbox (scripts/apps-script/scheduled-send.gs) strips it and sends the draft when the time comes, so nothing
// depends on this computer being on. The script never touches drafts without the header.
export const SEND_AT_HEADER = 'X-MG-Send-At';
export const FAILED_LABEL = 'Planlı/Hata';
export const SENT_LABEL = 'Planlı/Gönderildi';

const MAX_LISTED_DRAFTS = 500;
// The script runs every minute; a draft still waiting this long after its time was not sent.
const OVERDUE_MS = 5 * 60 * 1000;
const OVERDUE_ERROR =
  'Not sent at the scheduled time. Check the Apps Script in this Gmail account (label Planlı/Hata, Executions log), ' +
  'then reschedule or cancel this message.';
const HEADER_RE = /^x-mg-send-at:[ \t]*(.*)$/i;

export type RemoteCtx = { accountId: string; account: string };

// The header block ends at the first empty line. MIME built by nodemailer (and returned by Gmail) is 7-bit, so
// working on latin1 strings keeps every byte as is.
function split(mime: Buffer): { head: string; rest: string; eol: string } {
  const s = mime.toString('latin1');
  const crlf = s.indexOf('\r\n\r\n');
  const lf = s.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { head: s.slice(0, crlf + 2), rest: s.slice(crlf + 2), eol: '\r\n' };
  if (lf >= 0) return { head: s.slice(0, lf + 1), rest: s.slice(lf + 1), eol: '\n' };
  return { head: s, rest: '', eol: '\r\n' };
}

// Header lines (with their line ends), continuation lines folded into the line they continue.
function headerLines(head: string): string[] {
  const lines = head.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: string[] = [];
  for (const l of lines) {
    if (/^[ \t]/.test(l) && out.length) out[out.length - 1] += l;
    else out.push(l);
  }
  return out;
}

const isSendAt = (line: string) => HEADER_RE.test(line.split(/\r?\n/)[0]);

export function readSendAtHeader(mime: Buffer): string | null {
  for (const line of headerLines(split(mime).head)) {
    const m = HEADER_RE.exec(line.replace(/\r?\n[ \t]*/g, ' ').trimEnd());
    if (m) return m[1].trim();
  }
  return null;
}

export function stripSendAtHeader(mime: Buffer): Buffer {
  const { head, rest } = split(mime);
  const kept = headerLines(head).filter((l) => !isSendAt(l));
  return Buffer.from(kept.join('') + rest, 'latin1');
}

export function withSendAtHeader(mime: Buffer, sendAtIso: string): Buffer {
  const base = stripSendAtHeader(mime);
  const { eol } = split(base);
  return Buffer.concat([Buffer.from(`${SEND_AT_HEADER}: ${sendAtIso}${eol}`, 'latin1'), base]);
}

const notFound = (id: string) => friendly(`Scheduled message "${id}" not found.`);

async function getRaw(api: GmailApi, draftId: string): Promise<{ mime: Buffer; threadId?: string }> {
  let d;
  try {
    d = (await api.users.drafts.get({ userId: 'me', id: draftId, format: 'raw' })).data;
  } catch (e) {
    if (httpStatus(e) === 404) throw notFound(draftId);
    throw e;
  }
  const raw = d.message?.raw;
  if (!raw) throw notFound(draftId);
  return { mime: Buffer.from(raw, 'base64url'), threadId: d.message?.threadId ?? undefined };
}

async function putRaw(api: GmailApi, draftId: string, mime: Buffer, threadId?: string): Promise<void> {
  const out = outgoingFromMime(mime, threadId);
  await api.users.drafts.update({
    userId: 'me',
    id: draftId,
    requestBody: { id: draftId, message: out.message },
    ...(out.media ? { media: out.media } : {}),
  });
}

type Header = { name?: string | null; value?: string | null };
const headerValue = (hs: Header[] | undefined, name: string) =>
  hs?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';

async function failedLabelId(api: GmailApi): Promise<string | undefined> {
  const labels = (await api.users.labels.list({ userId: 'me' })).data.labels ?? [];
  return labels.find((l) => l.name === FAILED_LABEL)?.id ?? undefined;
}

// Reads a draft's metadata into a summary; null when the draft carries no send-at header.
async function summarize(
  api: GmailApi,
  ctx: RemoteCtx,
  draftId: string,
  failedId: string | undefined,
  sendAt?: string,
): Promise<ScheduledJobSummary | null> {
  // drafts.get has no metadataHeaders filter: metadata format returns every header, decoded.
  const d = (await api.users.drafts.get({ userId: 'me', id: draftId, format: 'metadata' })).data;
  const hs = d.message?.payload?.headers ?? undefined;
  const header = headerValue(hs, SEND_AT_HEADER).trim();
  if (!header) return null;
  const cc = parseAddressList(headerValue(hs, 'Cc'));
  const bcc = parseAddressList(headerValue(hs, 'Bcc'));
  const threadId = d.message?.threadId ?? undefined;
  const labelled = !!failedId && (d.message?.labelIds ?? []).includes(failedId);
  const overdue = Date.parse(header) < Date.now() - OVERDUE_MS;
  const failed = labelled || overdue;
  return {
    id: draftId,
    accountId: ctx.accountId,
    account: ctx.account,
    sendAt: sendAt ?? header,
    createdAt: new Date().toISOString(),
    status: failed ? 'failed' : 'pending',
    to: parseAddressList(headerValue(hs, 'To')),
    ...(cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    subject: headerValue(hs, 'Subject'),
    draftId,
    ...(threadId ? { threadId } : {}),
    attempts: 0,
    ...(failed ? { lastError: OVERDUE_ERROR } : {}),
    mode: 'gmail',
  };
}

export async function scheduleNewInGmail(
  api: GmailApi,
  ctx: RemoteCtx,
  o: RawOptions,
  threadId: string | undefined,
  sendAt: string,
): Promise<ScheduledJobSummary> {
  const { sendAtMs } = parseSendAt(sendAt);
  const mime = withSendAtHeader(await buildMime(o), new Date(sendAtMs).toISOString());
  const out = outgoingFromMime(mime, threadId);
  const d = (
    await api.users.drafts.create({
      userId: 'me',
      requestBody: { message: out.message },
      ...(out.media ? { media: out.media } : {}),
    })
  ).data;
  const id = d.id ?? '';
  const tid = d.message?.threadId ?? threadId;
  return {
    id,
    accountId: ctx.accountId,
    account: ctx.account,
    sendAt,
    createdAt: new Date().toISOString(),
    status: 'pending',
    to: o.to ?? [],
    ...(o.cc?.length ? { cc: o.cc } : {}),
    ...(o.bcc?.length ? { bcc: o.bcc } : {}),
    subject: o.subject ?? '',
    draftId: id,
    ...(tid ? { threadId: tid } : {}),
    ...(o.attachments?.length ? { attachments: o.attachments.map((a) => a.filename) } : {}),
    attempts: 0,
    mode: 'gmail',
  };
}

async function mark(api: GmailApi, ctx: RemoteCtx, draftId: string, sendAt: string, mustBeScheduled: boolean) {
  const { sendAtMs } = parseSendAt(sendAt);
  const { mime, threadId } = await getRaw(api, draftId);
  if (mustBeScheduled && readSendAtHeader(mime) === null) throw notFound(draftId);
  await putRaw(api, draftId, withSendAtHeader(mime, new Date(sendAtMs).toISOString()), threadId);
  const s = await summarize(api, ctx, draftId, undefined, sendAt);
  if (!s) throw notFound(draftId);
  return s;
}

export function scheduleDraftInGmail(api: GmailApi, ctx: RemoteCtx, draftId: string, sendAt: string) {
  return mark(api, ctx, draftId, sendAt, false);
}

// A new time also clears a failure: the update makes a new draft message without the failed label.
export function rescheduleGmailDraft(api: GmailApi, ctx: RemoteCtx, draftId: string, sendAt: string) {
  return mark(api, ctx, draftId, sendAt, true);
}

// Removes the header; the draft stays in Drafts as an ordinary draft.
export async function cancelGmailDraft(api: GmailApi, ctx: RemoteCtx, draftId: string): Promise<ScheduledJobSummary> {
  const { mime, threadId } = await getRaw(api, draftId);
  if (readSendAtHeader(mime) === null) throw notFound(draftId);
  const before = await summarize(api, ctx, draftId, await failedLabelId(api));
  if (!before) throw notFound(draftId);
  await putRaw(api, draftId, stripSendAtHeader(mime), threadId);
  return { ...before, status: 'cancelled', cancelledAt: new Date().toISOString() };
}

export async function listGmailScheduled(
  api: GmailApi,
  ctx: RemoteCtx,
  status: ScheduledStatus | 'all',
): Promise<ScheduledJobSummary[]> {
  if (status !== 'all' && status !== 'pending' && status !== 'failed') return [];
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = (await api.users.drafts.list({ userId: 'me', maxResults: 100, ...(pageToken ? { pageToken } : {}) }))
      .data;
    for (const d of page.drafts ?? []) if (d.id) ids.push(d.id);
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken && ids.length < MAX_LISTED_DRAFTS);
  const failedId = await failedLabelId(api);
  const out: ScheduledJobSummary[] = [];
  for (const id of ids.slice(0, MAX_LISTED_DRAFTS)) {
    const s = await summarize(api, ctx, id, failedId).catch((e) => {
      if (httpStatus(e) === 404) return null; // sent or deleted meanwhile
      throw e;
    });
    if (s && (status === 'all' || s.status === status)) out.push(s);
  }
  return out.sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt));
}
