import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(join(__dirname, '../../scripts/apps-script/scheduled-send.gs'), 'utf8');

type Draft = { msgId: string; threadId: string; mime: string; labelIds: string[] };
type Opts = { now?: number; rawAsString?: boolean; failSend?: boolean; lock?: boolean };

const toSigned = (s: string) => [...Buffer.from(s, 'latin1')].map((b) => (b > 127 ? b - 256 : b));
const fromBytes = (a: number[]) => Buffer.from(a.map((b) => b & 255)).toString('latin1');

function env(drafts: Record<string, Draft>, o: Opts = {}) {
  const calls = { gets: [] as string[], sent: [] as { id: string; mime: string }[], modify: [] as unknown[], any: 0 };
  let n = 100;
  const labels: { id: string; name: string }[] = [];
  const store = new Map<string, string>();
  const props = new Map<string, string>();
  const headers = (mime: string) =>
    mime
      .slice(0, mime.indexOf('\r\n\r\n'))
      .split('\r\n')
      .map((l) => ({ name: l.slice(0, l.indexOf(':')), value: l.slice(l.indexOf(':') + 1).trim() }));
  const Gmail = {
    Users: {
      Drafts: {
        list: (_u: string, p: { pageToken?: string }) => {
          calls.any++;
          const ids = Object.keys(drafts);
          const page = p?.pageToken ? ids.slice(2) : ids.slice(0, 2);
          return {
            drafts: page.map((id) => ({ id, message: { id: drafts[id].msgId } })),
            ...(!p?.pageToken && ids.length > 2 ? { nextPageToken: 'p2' } : {}),
          };
        },
        get: (_u: string, id: string, p: { format: string }) => {
          calls.any++;
          calls.gets.push(`${id}:${p.format}`);
          const d = drafts[id];
          const base = { id: d.msgId, threadId: d.threadId, labelIds: d.labelIds };
          if (p.format === 'raw') {
            return {
              id,
              message: { ...base, raw: o.rawAsString ? Buffer.from(d.mime, 'latin1').toString('base64url') : toSigned(d.mime) },
            };
          }
          return { id, message: { ...base, payload: { headers: headers(d.mime) } } };
        },
        update: (res: { message: { raw: string; threadId?: string } }, _u: string, id: string) => {
          calls.any++;
          const d = drafts[id];
          d.mime = Buffer.from(res.message.raw, 'base64url').toString('latin1');
          d.msgId = `m${++n}`;
          d.labelIds = ['DRAFT'];
          return { id, message: { id: d.msgId, threadId: d.threadId } };
        },
        send: (res: { id: string }) => {
          calls.any++;
          if (o.failSend) throw new Error('Quota exceeded');
          const d = drafts[res.id];
          calls.sent.push({ id: res.id, mime: d.mime });
          delete drafts[res.id];
          return { id: `sent${++n}`, threadId: d.threadId };
        },
      },
      Labels: {
        list: () => {
          calls.any++;
          return { labels: [...labels] };
        },
        create: (res: { name: string }) => {
          calls.any++;
          const l = { id: `Label_${labels.length + 1}`, name: res.name };
          labels.push(l);
          return l;
        },
      },
      Messages: {
        modify: (res: { addLabelIds: string[] }, _u: string, id: string) => {
          calls.any++;
          calls.modify.push({ id, add: res.addLabelIds });
          for (const d of Object.values(drafts)) if (d.msgId === id) d.labelIds.push(...res.addLabelIds);
          return {};
        },
      },
    },
  };
  const now = o.now ?? Date.parse('2027-01-05T06:00:30.000Z');
  class FakeDate extends Date {
    static now() {
      return now;
    }
  }
  const ctx = {
    Gmail,
    LockService: { getScriptLock: () => ({ tryLock: () => o.lock !== false, releaseLock: () => {} }) },
    CacheService: {
      getScriptCache: () => ({
        get: (k: string) => store.get(k) ?? null,
        put: (k: string, v: string) => void store.set(k, v),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) => props.get(k) ?? null,
        setProperty: (k: string, v: string) => void props.set(k, v),
      }),
    },
    Utilities: {
      newBlob: (bytes: number[]) => ({ getDataAsString: () => fromBytes(bytes) }),
      base64DecodeWebSafe: (s: string) => toSigned(Buffer.from(s, 'base64url').toString('latin1')),
      base64EncodeWebSafe: (bytes: number[]) => Buffer.from(bytes.map((b) => b & 255)).toString('base64url'),
    },
    Date: FakeDate,
    console: { log: () => {}, error: () => {} },
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx);
  return { ctx: ctx as unknown as Record<string, (...a: unknown[]) => unknown>, calls, labels, drafts };
}

const mime = (sendAt?: string, subject = 'Merhaba') =>
  `${sendAt ? `X-MG-Send-At: ${sendAt}\r\n` : ''}From: me@example.com\r\nTo: a@example.org\r\nSubject: ${subject}\r\n\r\nbody =C3=A7\r\n`;
const DUE = '2027-01-05T06:00:00.000Z';
const LATER = '2027-01-05T07:00:00.000Z';

describe('apps script helpers', () => {
  it('reads, strips and checks due times', () => {
    const { ctx } = env({});
    expect(ctx.mgReadSendAt(mime(DUE))).toBe(DUE);
    expect(ctx.mgReadSendAt(mime())).toBeNull();
    expect(ctx.mgReadSendAt('Subject: x\r\n\r\nX-MG-Send-At: ' + DUE)).toBeNull();
    expect(ctx.mgStripSendAt(mime(DUE))).toBe(mime());
    expect(ctx.mgIsDue(DUE, Date.parse(DUE))).toBe(true);
    expect(ctx.mgIsDue(LATER, Date.parse(DUE))).toBe(false);
    expect(ctx.mgIsDue('garbage', Date.parse(DUE))).toBe(false);
  });
});

describe('tick', () => {
  it('sends only due marked drafts, without the header, and labels them', () => {
    const { ctx, calls, labels, drafts } = env({
      plain: { msgId: 'm1', threadId: 'T1', mime: mime(), labelIds: ['DRAFT'] },
      due: { msgId: 'm2', threadId: 'T2', mime: mime(DUE, 'Due'), labelIds: ['DRAFT'] },
      later: { msgId: 'm3', threadId: 'T3', mime: mime(LATER), labelIds: ['DRAFT'] },
    });
    ctx.tick();
    expect(calls.sent.map((s) => s.id)).toEqual(['due']);
    expect(calls.sent[0].mime).toBe(mime(undefined, 'Due'));
    const sentLabel = labels.find((l) => l.name === 'Planlı/Gönderildi')!;
    expect(calls.modify).toContainEqual({ id: expect.stringMatching(/^sent/), add: [sentLabel.id] });
    expect(Object.keys(drafts).sort()).toEqual(['later', 'plain']);
    expect(drafts.plain.mime).toBe(mime());
  });

  it('works when raw arrives as a base64url string', () => {
    const { ctx, calls } = env({ due: { msgId: 'm2', threadId: 'T2', mime: mime(DUE), labelIds: ['DRAFT'] } }, { rawAsString: true });
    ctx.tick();
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0].mime).toBe(mime());
  });

  it('on send failure restores the header, marks it failed and does not retry until changed', () => {
    const e = env({ due: { msgId: 'm2', threadId: 'T2', mime: mime(DUE), labelIds: ['DRAFT'] } }, { failSend: true });
    e.ctx.tick();
    expect(e.calls.sent).toEqual([]);
    expect(e.drafts.due.mime).toBe(mime(DUE));
    const failed = e.labels.find((l) => l.name === 'Planlı/Hata')!;
    expect(e.drafts.due.labelIds).toContain(failed.id);
    const raws = () => e.calls.gets.filter((g) => g === 'due:raw').length;
    const r0 = raws();
    e.ctx.tick();
    expect(raws()).toBe(r0);
  });

  it('a failed draft is retried after it changes (rescheduled)', () => {
    const e = env({ due: { msgId: 'm2', threadId: 'T2', mime: mime(DUE), labelIds: ['DRAFT'] } }, { failSend: true });
    e.ctx.tick();
    // The MCP rewrites the draft: new message id, no failed label.
    e.drafts.due.msgId = 'm999';
    e.drafts.due.labelIds = ['DRAFT'];
    const raws = () => e.calls.gets.filter((g) => g === 'due:raw').length;
    const r0 = raws();
    e.ctx.tick();
    expect(raws()).toBe(r0 + 1);
  });

  it('does not re-read unchanged drafts on the next tick', () => {
    const { ctx, calls } = env({
      plain: { msgId: 'm1', threadId: 'T1', mime: mime(), labelIds: ['DRAFT'] },
      later: { msgId: 'm3', threadId: 'T3', mime: mime(LATER), labelIds: ['DRAFT'] },
    });
    ctx.tick();
    const n = calls.gets.length;
    ctx.tick();
    expect(calls.gets.length).toBe(n);
  });

  it('a later tick sends a draft once its time comes', () => {
    const e = env({ later: { msgId: 'm3', threadId: 'T3', mime: mime(LATER), labelIds: ['DRAFT'] } });
    e.ctx.tick();
    expect(e.calls.sent).toEqual([]);
    const e2 = env(e.drafts, { now: Date.parse(LATER) + 1000 });
    e2.ctx.tick();
    expect(e2.calls.sent.map((s) => s.id)).toEqual(['later']);
  });

  it('does nothing when another run holds the lock', () => {
    const { ctx, calls } = env({ due: { msgId: 'm2', threadId: 'T2', mime: mime(DUE), labelIds: ['DRAFT'] } }, { lock: false });
    ctx.tick();
    expect(calls.any).toBe(0);
  });
});
