import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { buildMime } from '../../src/gmail/compose.js';
import type { GmailApi } from '../../src/gmail/client.js';
import {
  cancelGmailDraft,
  listGmailScheduled,
  readSendAtHeader,
  rescheduleGmailDraft,
  scheduleDraftInGmail,
  scheduleNewInGmail,
  stripSendAtHeader,
  withSendAtHeader,
} from '../../src/gmail/remoteSchedule.js';

const ctx = { accountId: 'alpha', account: 'Alpha' };
const FUTURE = '2027-01-05T09:00:00+03:00';
const FUTURE_UTC = '2027-01-05T06:00:00.000Z';

const sample = () =>
  buildMime({
    from: 'me@example.com',
    to: ['Ayşe <ayse@example.org>'],
    subject: 'Toplantı özeti ğüşıöç',
    body: 'Merhaba, ekte rapor var. Çok teşekkürler.',
    attachments: [{ filename: 'rapor.txt', content: Buffer.from('şçğ data') }],
  });

const bodyOf = (mime: Buffer) => {
  const s = mime.toString('latin1');
  return s.slice(s.indexOf('\r\n\r\n'));
};

type Draft = { mime: Buffer; threadId: string; labelIds: string[]; msgId: string };

async function readBody(b: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of b) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

// Gmail returns headers with RFC 2047 encoded words decoded.
const decodeWords = (v: string) =>
  v
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?UTF-8\?([QB])\?([^?]*)\?=/gi, (_m, enc: string, text: string) =>
      enc.toUpperCase() === 'B'
        ? Buffer.from(text, 'base64').toString('utf8')
        : Buffer.from(
            text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_x, h: string) => String.fromCharCode(parseInt(h, 16))),
            'latin1',
          ).toString('utf8'),
    );

function headerList(mime: Buffer) {
  const s = mime.toString('latin1');
  const block = s.slice(0, s.indexOf('\r\n\r\n')).replace(/\r\n[ \t]+/g, ' ');
  const out: { name: string; value: string }[] = [];
  for (const line of block.split('\r\n')) {
    const i = line.indexOf(':');
    const name = line.slice(0, i);
    if (i > 0) out.push({ name, value: decodeWords(line.slice(i + 1).trim()) });
  }
  return out;
}

type Req = { id?: string; requestBody?: { message?: { raw?: string; threadId?: string } }; media?: { body: Readable } };

function fakeApi(initial: Record<string, Draft> = {}) {
  const drafts = new Map(Object.entries(initial));
  let n = 0;
  const calls = { create: 0, update: [] as string[] };
  const take = async (p: Req) =>
    p.media ? readBody(p.media.body) : Buffer.from(p.requestBody?.message?.raw ?? '', 'base64url');
  const notFound = () => Object.assign(new Error('Not Found'), { code: 404 });
  const api = {
    users: {
      drafts: {
        create: async (p: Req) => {
          calls.create++;
          const mime = await take(p);
          const id = `r${++n}`;
          const threadId = p.requestBody?.message?.threadId ?? `T${n}`;
          drafts.set(id, { mime, threadId, labelIds: ['DRAFT'], msgId: `m${n}` });
          return { data: { id, message: { id: `m${n}`, threadId } } };
        },
        update: async (p: Req) => {
          const d = drafts.get(p.id!);
          if (!d) throw notFound();
          calls.update.push(p.id!);
          d.mime = await take(p);
          d.labelIds = ['DRAFT'];
          d.msgId = `m${++n}`;
          return { data: { id: p.id, message: { id: d.msgId, threadId: d.threadId } } };
        },
        get: async (p: { id: string; format: string }) => {
          const d = drafts.get(p.id);
          if (!d) throw notFound();
          const message =
            p.format === 'raw'
              ? { id: d.msgId, threadId: d.threadId, labelIds: d.labelIds, raw: d.mime.toString('base64url') }
              : {
                  id: d.msgId,
                  threadId: d.threadId,
                  labelIds: d.labelIds,
                  payload: { headers: headerList(d.mime) },
                };
          return { data: { id: p.id, message } };
        },
        list: async (p: { pageToken?: string }) => {
          const ids = [...drafts.keys()];
          const page = p.pageToken ? ids.slice(1) : ids.slice(0, 1);
          return {
            data: {
              drafts: page.map((id) => ({ id, message: { id: drafts.get(id)!.msgId } })),
              ...(!p.pageToken && ids.length > 1 ? { nextPageToken: 'p2' } : {}),
            },
          };
        },
      },
      labels: {
        list: async () => ({ data: { labels: [{ id: 'Label_9', name: 'Planlı/Hata' }] } }),
      },
    },
  };
  return { api: api as unknown as GmailApi, drafts, calls };
}

describe('send-at header', () => {
  it('inserts the header without touching the body bytes', async () => {
    const mime = await sample();
    const out = withSendAtHeader(mime, FUTURE_UTC);
    expect(readSendAtHeader(out)).toBe(FUTURE_UTC);
    expect(bodyOf(out)).toBe(bodyOf(mime));
  });
  it('replaces an existing header instead of adding a second', async () => {
    const twice = withSendAtHeader(withSendAtHeader(await sample(), '2027-01-01T00:00:00.000Z'), FUTURE_UTC);
    expect(twice.toString('latin1').match(/X-MG-Send-At:/gi)).toHaveLength(1);
    expect(readSendAtHeader(twice)).toBe(FUTURE_UTC);
  });
  it('strip restores the original bytes exactly', async () => {
    const mime = await sample();
    expect(stripSendAtHeader(withSendAtHeader(mime, FUTURE_UTC)).equals(mime)).toBe(true);
    expect(readSendAtHeader(mime)).toBeNull();
  });
  it('reads the header case-insensitively and ignores it outside the top block', () => {
    const m = Buffer.from('Subject: x\r\nx-mg-send-at: 2027-01-01T00:00:00.000Z\r\n\r\nX-MG-Send-At: nope\r\n', 'latin1');
    expect(readSendAtHeader(m)).toBe('2027-01-01T00:00:00.000Z');
    const body = Buffer.from('Subject: x\r\n\r\nX-MG-Send-At: 2027-01-01T00:00:00.000Z\r\n', 'latin1');
    expect(readSendAtHeader(body)).toBeNull();
  });
});

describe('gmail-side scheduling', () => {
  it('scheduleNewInGmail creates a marked draft in the thread', async () => {
    const { api, drafts } = fakeApi();
    const s = await scheduleNewInGmail(
      api,
      ctx,
      { from: 'me@example.com', to: ['ayse@example.org'], subject: 'Merhaba', body: 'hi' },
      'T77',
      FUTURE,
    );
    const d = drafts.get(s.id)!;
    expect(d.mime.toString('latin1')).toContain(`X-MG-Send-At: ${FUTURE_UTC}`);
    expect(d.threadId).toBe('T77');
    expect(s).toMatchObject({
      draftId: s.id,
      account: 'Alpha',
      accountId: 'alpha',
      sendAt: FUTURE,
      status: 'pending',
      mode: 'gmail',
      to: ['ayse@example.org'],
      subject: 'Merhaba',
      threadId: 'T77',
    });
  });

  it('scheduleNewInGmail validates sendAt before touching Gmail', async () => {
    const { api, calls } = fakeApi();
    await expect(
      scheduleNewInGmail(api, ctx, { from: 'me@example.com', to: ['a@b.c'], body: 'x' }, undefined, '2027-01-05T09:00:00'),
    ).rejects.toThrow(/timezone/);
    expect(calls.create).toBe(0);
  });

  it('scheduleDraftInGmail marks the same draft', async () => {
    const { api, drafts, calls } = fakeApi({ r9: { mime: await sample(), threadId: 'T1', labelIds: ['DRAFT'], msgId: 'm9' } });
    const s = await scheduleDraftInGmail(api, ctx, 'r9', FUTURE);
    expect(calls.update).toEqual(['r9']);
    expect(readSendAtHeader(drafts.get('r9')!.mime)).toBe(FUTURE_UTC);
    expect(s).toMatchObject({ id: 'r9', status: 'pending', subject: 'Toplantı özeti ğüşıöç', threadId: 'T1' });
    expect(s.to).toEqual(['Ayşe <ayse@example.org>']);
  });

  it('lists only marked drafts across pages, failed when labelled', async () => {
    const plain = await sample();
    const { api } = fakeApi({
      a: { mime: plain, threadId: 'T1', labelIds: ['DRAFT'], msgId: 'ma' },
      b: { mime: withSendAtHeader(plain, '2027-02-01T00:00:00.000Z'), threadId: 'T2', labelIds: ['DRAFT'], msgId: 'mb' },
      c: { mime: withSendAtHeader(plain, FUTURE_UTC), threadId: 'T3', labelIds: ['DRAFT', 'Label_9'], msgId: 'mc' },
    });
    const all = await listGmailScheduled(api, ctx, 'all');
    expect(all.map((x) => [x.id, x.status, x.sendAt])).toEqual([
      ['c', 'failed', FUTURE_UTC],
      ['b', 'pending', '2027-02-01T00:00:00.000Z'],
    ]);
    expect((await listGmailScheduled(api, ctx, 'pending')).map((x) => x.id)).toEqual(['b']);
    expect(await listGmailScheduled(api, ctx, 'sent')).toEqual([]);
  });

  it('reports a draft still waiting well past its time as failed', async () => {
    const past = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const recent = new Date(Date.now() - 60 * 1000).toISOString();
    const { api } = fakeApi({
      old: { mime: withSendAtHeader(await sample(), past), threadId: 'T1', labelIds: ['DRAFT'], msgId: 'mo' },
      now: { mime: withSendAtHeader(await sample(), recent), threadId: 'T2', labelIds: ['DRAFT'], msgId: 'mn' },
    });
    const all = await listGmailScheduled(api, ctx, 'all');
    expect(all.find((x) => x.id === 'old')).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/Apps Script/) });
    expect(all.find((x) => x.id === 'now')!.status).toBe('pending');
  });

  it('reschedule rewrites the time; cancel strips the header and keeps the draft', async () => {
    const plain = await sample();
    const { api, drafts } = fakeApi({
      r1: { mime: withSendAtHeader(plain, FUTURE_UTC), threadId: 'T1', labelIds: ['DRAFT', 'Label_9'], msgId: 'm1' },
    });
    const moved = await rescheduleGmailDraft(api, ctx, 'r1', '2027-03-01T10:00:00+03:00');
    expect(moved).toMatchObject({ id: 'r1', status: 'pending', sendAt: '2027-03-01T10:00:00+03:00' });
    expect(readSendAtHeader(drafts.get('r1')!.mime)).toBe('2027-03-01T07:00:00.000Z');
    const c = await cancelGmailDraft(api, ctx, 'r1');
    expect(c).toMatchObject({ id: 'r1', status: 'cancelled' });
    expect(drafts.get('r1')!.mime.equals(plain)).toBe(true);
  });

  it('reschedule and cancel report not found for unknown or unmarked drafts', async () => {
    const { api } = fakeApi({ plain: { mime: await sample(), threadId: 'T', labelIds: ['DRAFT'], msgId: 'mp' } });
    await expect(rescheduleGmailDraft(api, ctx, 'x', FUTURE)).rejects.toThrow('Scheduled message "x" not found.');
    await expect(cancelGmailDraft(api, ctx, 'plain')).rejects.toThrow('Scheduled message "plain" not found.');
  });
});
