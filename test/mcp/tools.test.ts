import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/core/config.js';
import { resetMasterKeyCacheForTests, useMasterKey } from '../../src/core/masterKey.js';
import { listScheduledJobs, processDueJobs } from '../../src/core/scheduler.js';
import type { GmailApi } from '../../src/gmail/client.js';
import { buildMcpServer } from '../../src/mcp/buildServer.js';
import { resolveAccounts } from '../../src/mcp/accountArg.js';
import { parseAddressList } from '../../src/gmail/shape.js';
import { restoreTestHome } from '../setup.js';

const TOOL_NAMES = [
  'cancel_scheduled_message',
  'create_draft',
  'get_message',
  'get_thread',
  'label_thread',
  'list_accounts',
  'list_drafts',
  'list_labels',
  'list_scheduled_messages',
  'reply',
  'reschedule_message',
  'search_threads',
  'send_message',
  'unlabel_thread',
];

const APPROVAL =
  'Use ONLY after the user has explicitly approved sending this exact message in the conversation. ' +
  'Prefer create_draft first, then send_message with draftId.';

const cfg: AppConfig = {
  port: 47110,
  language: 'en',
  defaultAccount: 'alpha',
  accounts: {
    alpha: { name: 'alpha', email: 'alpha@example.com', addedAt: '2026-10-01T00:00:00.000Z' },
    beta: { name: 'beta', email: 'beta@example.com', addedAt: '2026-10-02T00:00:00.000Z' },
  },
};

function hdrs(h: Record<string, string>) {
  return Object.entries(h).map(([name, value]) => ({ name, value }));
}

type Fake = ReturnType<typeof fakeApi>;
function fakeApi(alias: string) {
  return {
    users: {
      getProfile: vi.fn(),
      threads: {
        list: vi.fn(async () => ({ data: { threads: [{ id: `${alias}-t1`, snippet: 'hi' }], nextPageToken: 'np' } })),
        get: vi.fn(async (p: { id: string }) => ({
          data: {
            id: p.id,
            messages: [
              { id: `${p.id}-m1`, threadId: p.id, labelIds: ['INBOX'], payload: { headers: hdrs({ Subject: 'S' }) } },
              { id: `${p.id}-d1`, threadId: p.id, labelIds: ['DRAFT'] },
            ],
          },
        })),
        modify: vi.fn(async (p: { id: string }) => ({ data: { id: p.id } })),
      },
      messages: {
        get: vi.fn(async (p: { id: string }) => ({
          data: {
            id: p.id,
            threadId: 'T9',
            labelIds: ['INBOX'],
            payload: {
              mimeType: 'text/plain',
              headers: hdrs({
                'Message-ID': '<orig@example.com>',
                Subject: 'Hello',
                From: 'Sam <sam@example.org>',
                To: `${alias}@example.com, Kim <kim@example.org>`,
                Cc: 'SAM@example.org, lee@example.org',
              }),
              body: { data: Buffer.from('body text').toString('base64url') },
            },
          },
        })),
        send: vi.fn(async (_p: unknown) => ({ data: { id: 'sent1', threadId: 'T9', labelIds: ['SENT'] } })),
      },
      drafts: {
        list: vi.fn(async () => ({ data: { drafts: [{ id: 'd1', message: { id: 'dm1', threadId: 'DT' } }] } })),
        get: vi.fn(async () => ({ data: { id: 'd1', message: { id: 'dm1', threadId: 'DT', labelIds: ['DRAFT'] } } })),
        create: vi.fn(async (_p: unknown) => ({ data: { id: 'd2', message: { id: 'dm2', threadId: 'DT2' } } })),
        update: vi.fn(async (_p: unknown) => ({ data: { id: 'd1', message: { id: 'dm3', threadId: 'DT' } } })),
        send: vi.fn(async () => ({ data: { id: 'sent2', threadId: 'DT', labelIds: ['SENT'] } })),
      },
      labels: {
        list: vi.fn(async () => ({
          data: { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system', messagesTotal: 3 }] },
        })),
      },
    },
  };
}

let root: string;
let apis: Record<string, Fake>;
let client: Client;

async function connect(config: AppConfig = cfg) {
  const server = buildMcpServer({
    loadConfig: async () => config,
    getGmail: (async (alias: string) => {
      const api = apis[alias];
      if (!api) throw new Error('no fake for ' + alias);
      return { api: api as unknown as GmailApi, email: `${alias}@example.com` };
    }) as never,
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(ct);
}

async function call(name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { type: string; text: string }[])[0]?.text ?? '';
  return { r, text, data: r.structuredContent as Record<string, any> | undefined };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mg-mcp-'));
  process.env.MULTIPLE_GMAIL_HOME = join(root, 'home');
  useMasterKey(randomBytes(32));
  apis = { alpha: fakeApi('alpha'), beta: fakeApi('beta') };
  await connect();
});
afterEach(async () => {
  await client.close();
  resetMasterKeyCacheForTests();
  restoreTestHome();
  await rm(root, { recursive: true, force: true });
});

describe('tool list', () => {
  it('exposes exactly the 14 tools, none destructive of mail', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(TOOL_NAMES);
    for (const n of names) expect(n).not.toMatch(/trash|delete|spam/);
    for (const t of tools) {
      expect(t.description?.startsWith('Multi-account Gmail.')).toBe(true);
      if (t.name !== 'list_accounts') {
        expect(JSON.stringify(t.inputSchema)).toContain('Account name or email from list_accounts');
      }
    }
    const send = tools.find((t) => t.name === 'send_message')!;
    expect(send.description).toContain(APPROVAL);
    expect(send.annotations?.destructiveHint).toBe(true);
    expect(send.annotations?.openWorldHint).toBe(true);
    expect(tools.find((t) => t.name === 'reply')!.description).toContain(APPROVAL);
    expect(tools.find((t) => t.name === 'search_threads')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'label_thread')!.annotations?.idempotentHint).toBe(true);
    const draft = tools.find((t) => t.name === 'create_draft')!;
    expect(draft.annotations?.readOnlyHint).toBe(false);
    expect(draft.annotations?.destructiveHint).toBe(false);
  });
});

describe('resolveAccounts', () => {
  const load = async () => cfg;
  it('maps name or email case-insensitively', async () => {
    expect(await resolveAccounts('ALPHA', false, load)).toEqual([{ id: 'alpha', name: 'alpha' }]);
    expect(await resolveAccounts('Beta@Example.com', false, load)).toEqual([{ id: 'beta', name: 'beta' }]);
    expect(await resolveAccounts('all', true, load)).toEqual([
      { id: 'alpha', name: 'alpha' },
      { id: 'beta', name: 'beta' },
    ]);
  });
  it('maps free-form names, emails and ids', async () => {
    const named = async (): Promise<AppConfig> => ({
      ...cfg,
      accounts: { k2k2k2k2k2k2: { name: 'İş Hesabı', email: 'work@example.com', addedAt: 'x' } },
    });
    const hit = [{ id: 'k2k2k2k2k2k2', name: 'İş Hesabı' }];
    expect(await resolveAccounts('iş hesabı', false, named)).toEqual(hit);
    expect(await resolveAccounts('İŞ HESABI', false, named)).toEqual(hit);
    expect(await resolveAccounts('WORK@example.com', false, named)).toEqual(hit);
    expect(await resolveAccounts('k2k2k2k2k2k2', false, named)).toEqual(hit);
    await expect(resolveAccounts('nope', false, named)).rejects.toThrow(/Available accounts: İş Hesabı./);
  });
  it('rejects all where not allowed and unknown accounts', async () => {
    await expect(resolveAccounts('all', false, load)).rejects.toThrow(
      "This tool needs one account; 'all' is only for search_threads, list_labels, list_drafts, list_scheduled_messages.",
    );
    await expect(resolveAccounts('nope', false, load)).rejects.toThrow(/alpha, beta/);
  });
});

describe('internal errors', () => {
  it('config failures do not leak local paths', async () => {
    await client.close();
    const server = buildMcpServer({
      loadConfig: async () => {
        throw new Error('Config file C:\\Users\\someone\\config.json is not valid JSON');
      },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(ct);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [name, args] of [
        ['list_accounts', {}],
        ['get_thread', { account: 'alpha', threadId: 't' }],
      ] as const) {
        const { r, text } = await call(name, args);
        expect(r.isError).toBe(true);
        expect(text).toMatch(/^Internal error in multiple-gmail/);
        expect(text).not.toContain('someone');
      }
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('local failures while opening an account do not leak, in single and all mode', async () => {
    apis.beta.users.labels.list.mockRejectedValue(new Error('EPERM: open C:\\Users\\someone\\token.bin'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const one = await call('list_labels', { account: 'beta' });
      expect(one.r.isError).toBe(true);
      expect(one.text).toMatch(/^Internal error in multiple-gmail/);
      const all = await call('list_labels', { account: 'all' });
      expect(all.data!.results.map((x: { account: string }) => x.account)).toEqual(['alpha']);
      expect(all.data!.errors[0].message).toMatch(/^Internal error in multiple-gmail/);
      expect(all.text).not.toContain('someone');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('list_accounts', () => {
  it('returns name, email, status, addedAt', async () => {
    const { data, r } = await call('list_accounts', {});
    expect(r.isError).toBeFalsy();
    expect(data!.accounts).toEqual([
      { name: 'alpha', email: 'alpha@example.com', status: 'ok', addedAt: '2026-10-01T00:00:00.000Z' },
      { name: 'beta', email: 'beta@example.com', status: 'ok', addedAt: '2026-10-02T00:00:00.000Z' },
    ]);
    // defaultAccount cannot be set anywhere, so it is not reported.
    expect(data).not.toHaveProperty('defaultAccount');
  });
});

describe('display names', () => {
  it('tool output shows the display name, not the internal id', async () => {
    await client.close();
    const named: AppConfig = {
      port: 47110,
      language: 'en',
      defaultAccount: 'k2k2k2k2k2k2',
      accounts: { k2k2k2k2k2k2: { name: 'İş Hesabı', email: 'work@example.com', addedAt: 'x' } },
    };
    const server = buildMcpServer({
      loadConfig: async () => named,
      getGmail: (async (id: string) => {
        if (id !== 'k2k2k2k2k2k2') throw new Error('wrong id ' + id);
        return { api: fakeApi('work') as unknown as GmailApi, email: 'work@example.com' };
      }) as never,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(ct);
    const one = await call('search_threads', { account: 'iş hesabı', query: 'x' });
    expect(one.r.isError).toBeFalsy();
    expect(one.data!.account).toBe('İş Hesabı');
    const all = await call('search_threads', { account: 'all', query: 'x' });
    expect(all.data!.results[0].account).toBe('İş Hesabı');
    const list = await call('list_accounts', {});
    expect(list.data!.accounts[0].name).toBe('İş Hesabı');
    const bad = await call('get_thread', { account: 'gamma', threadId: 't' });
    expect(bad.text).toContain('Available accounts: İş Hesabı.');
  });
});

describe('search_threads', () => {
  it('single account returns threads with MINIMAL messages and viewUrl', async () => {
    const { data, text } = await call('search_threads', { account: 'alpha', query: 'is:unread' });
    expect(JSON.parse(text)).toEqual(data);
    expect(data!.account).toBe('alpha');
    expect(data!.nextPageToken).toBe('np');
    expect(data!.threads[0].id).toBe('alpha-t1');
    expect(data!.threads[0].viewUrl).toBe('https://mail.google.com/mail/?authuser=alpha%40example.com#all/alpha-t1');
    expect(data!.threads[0].messages[0]).toEqual({
      id: 'alpha-t1-m1',
      threadId: 'alpha-t1',
      viewUrl: 'https://mail.google.com/mail/?authuser=alpha%40example.com#all/alpha-t1',
      labelIds: ['INBOX'],
    });
    expect(apis.alpha.users.threads.list).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'me', q: 'is:unread', maxResults: 20, includeSpamTrash: false }),
    );
  });

  it('all: one failing account does not stop the others', async () => {
    apis.beta.users.threads.list.mockRejectedValue(
      Object.assign(new Error('Too many'), { response: { status: 429 }, config: { headers: { Authorization: 'Bearer SECRET' } } }),
    );
    const { data, r, text } = await call('search_threads', { account: 'all' });
    expect(r.isError).toBeFalsy();
    expect(data!.results.map((x: { account: string }) => x.account)).toEqual(['alpha']);
    expect(data!.results[0].threads).toHaveLength(1);
    expect(data!.errors[0].account).toBe('beta');
    expect(data!.errors[0].message).toMatch(/rate limit/);
    expect(text).not.toContain('SECRET');
  });

  it('skips a thread deleted between list and get', async () => {
    apis.alpha.users.threads.list.mockResolvedValue({
      data: { threads: [{ id: 'gone', snippet: '' }, { id: 'alpha-t1', snippet: 'hi' }], nextPageToken: 'np' },
    });
    const get = apis.alpha.users.threads.get.getMockImplementation()!;
    apis.alpha.users.threads.get.mockImplementation(async (p: { id: string }) => {
      if (p.id === 'gone') {
        throw Object.assign(new Error('Requested entity was not found.'), {
          response: { status: 404 },
          config: { headers: { Authorization: 'Bearer SECRET' } },
        });
      }
      return get(p);
    });
    const { r, data, text } = await call('search_threads', { account: 'alpha' });
    expect(r.isError).toBeFalsy();
    expect(data!.threads.map((t: { id: string }) => t.id)).toEqual(['alpha-t1']);
    expect(text).not.toContain('SECRET');
  });

  it('a non-404 thread failure still fails that account with a friendly message', async () => {
    apis.beta.users.threads.get.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 429 } }));
    const { data } = await call('search_threads', { account: 'all' });
    expect(data!.results.map((x: { account: string }) => x.account)).toEqual(['alpha']);
    expect(data!.errors).toEqual([{ account: 'beta', message: 'Gmail rate limit for beta, retry in a minute.' }]);
  });

  it('all rejects a pageToken', async () => {
    const { r, text } = await call('search_threads', { account: 'all', pageToken: 'x' });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/page further with a single account/);
  });

  it('rejects pageSize above 50', async () => {
    const { r } = await call('search_threads', { account: 'alpha', pageSize: 51 });
    expect(r.isError).toBe(true);
  });
});

describe('get_thread / get_message', () => {
  it('get_thread rejects all', async () => {
    const { r, text } = await call('get_thread', { account: 'all', threadId: 't' });
    expect(r.isError).toBe(true);
    expect(text).toContain("'all' is only for");
  });

  it('unknown account error lists aliases', async () => {
    const { r, text } = await call('get_thread', { account: 'gamma', threadId: 't' });
    expect(r.isError).toBe(true);
    expect(text).toContain('alpha, beta');
  });

  it('get_thread defaults to PLAIN_TEXT and drops drafts', async () => {
    const { data } = await call('get_thread', { account: 'beta', threadId: 'T1' });
    expect(apis.beta.users.threads.get).toHaveBeenCalledWith(expect.objectContaining({ id: 'T1', format: 'full' }));
    expect(data!.account).toBe('beta');
    expect(data!.messages.map((m: { id: string }) => m.id)).toEqual(['T1-m1']);
    expect(data!.messages[0].subject).toBe('S');
  });

  it('get_message returns shaped body', async () => {
    const { data } = await call('get_message', { account: 'alpha@example.com', messageId: 'M1' });
    expect(data!.account).toBe('alpha');
    expect(data!.plaintextBody).toBe('body text');
    expect(data!.viewUrl).toContain('#all/T9');
  });

  it('gmail errors become isError with a friendly message', async () => {
    apis.alpha.users.messages.get.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 429 } }));
    const { r, text } = await call('get_message', { account: 'alpha', messageId: 'M1' });
    expect(r.isError).toBe(true);
    expect(text).toBe('Gmail rate limit for alpha, retry in a minute.');
  });
});

describe('list_drafts / list_labels', () => {
  it('list_drafts all returns per account drafts', async () => {
    const { data } = await call('list_drafts', { account: 'all' });
    expect(data!.results).toHaveLength(2);
    expect(data!.results[0].drafts[0].id).toBe('d1');
    expect(data!.results[0].drafts[0].message.id).toBe('dm1');
  });

  it('list_labels returns id, name, type', async () => {
    const { data } = await call('list_labels', { account: 'beta' });
    expect(data!.labels).toEqual([{ id: 'INBOX', name: 'INBOX', type: 'system' }]);
  });
});

// Lowercased addresses of one header in a MIME message (folded continuation lines joined).
function addrs(mime: string, name: string): string[] {
  const head = mime.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  const line = new RegExp('^' + name + ': (.*)$', 'mi').exec(head);
  if (!line) return [];
  return parseAddressList(line[1]).map((x) => (/<([^>]+)>/.exec(x)?.[1] ?? x).trim().toLowerCase());
}

function rawOf(fn: { mock: { calls: unknown[][] } }): string {
  const arg = fn.mock.calls[0][0] as { requestBody: { raw?: string; message?: { raw: string } } };
  const raw = arg.requestBody.raw ?? arg.requestBody.message!.raw;
  return Buffer.from(raw, 'base64url').toString('utf8');
}

describe('compose tools', () => {
  it('create_draft as a reply threads it', async () => {
    const { data } = await call('create_draft', { account: 'alpha', replyToMessageId: 'M1', body: 'thanks' });
    expect(data).toMatchObject({ account: 'alpha', id: 'd2', threadId: 'DT2' });
    const arg = apis.alpha.users.drafts.create.mock.calls[0][0] as { requestBody: { message: { threadId: string } } };
    expect(arg.requestBody.message.threadId).toBe('T9');
    const mime = rawOf(apis.alpha.users.drafts.create);
    expect(mime).toContain('In-Reply-To: <orig@example.com>');
    expect(mime).toContain('Subject: Re: Hello');
  });

  it('send_message needs draftId or to', async () => {
    const { r } = await call('send_message', { account: 'alpha', subject: 'x', body: 'y' });
    expect(r.isError).toBe(true);
    expect(apis.alpha.users.messages.send).not.toHaveBeenCalled();
  });

  it('send_message with draftId sends the draft', async () => {
    const { data } = await call('send_message', { account: 'alpha', draftId: 'd1' });
    expect(apis.alpha.users.drafts.send).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'me', requestBody: { id: 'd1' } }),
    );
    expect(data!.id).toBe('sent2');
  });

  it('send_message new message', async () => {
    const { data } = await call('send_message', { account: 'beta', to: ['x@example.org'], subject: 'Hi', body: 'b' });
    expect(data).toMatchObject({ account: 'beta', id: 'sent1', threadId: 'T9' });
    const mime = rawOf(apis.beta.users.messages.send);
    expect(mime).toContain('To: x@example.org');
    expect(mime).toContain('From: beta@example.com');
  });

  it('reply all collects From, To, Cc minus self, deduplicated', async () => {
    await call('reply', { account: 'alpha', messageId: 'M1', body: 'ok', replyAll: true });
    const mime = rawOf(apis.alpha.users.messages.send);
    expect(addrs(mime, 'To')).toEqual(['sam@example.org']);
    expect(addrs(mime, 'Cc')).toEqual(['kim@example.org', 'lee@example.org']);
    expect(addrs(mime, 'To')).not.toContain('alpha@example.com');
    expect(addrs(mime, 'Cc')).not.toContain('alpha@example.com');
    const arg = apis.alpha.users.messages.send.mock.calls[0][0] as { requestBody: { threadId: string } };
    expect(arg.requestBody.threadId).toBe('T9');
  });

  it('reply with explicit to and cc overrides computed recipients', async () => {
    await call('reply', {
      account: 'alpha',
      messageId: 'M1',
      body: 'ok',
      replyAll: true,
      to: ['x@example.org'],
      cc: ['y@example.org'],
    });
    const mime = rawOf(apis.alpha.users.messages.send);
    expect(addrs(mime, 'To')).toEqual(['x@example.org']);
    expect(addrs(mime, 'Cc')).toEqual(['y@example.org']);
  });

  it('reply without body and htmlBody is an error', async () => {
    const { r, text } = await call('reply', { account: 'alpha', messageId: 'M1' });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/needs body/);
    expect(apis.alpha.users.messages.send).not.toHaveBeenCalled();
  });

  it('send_message with draftId plus other fields is rejected', async () => {
    const { r, text } = await call('send_message', { account: 'alpha', draftId: 'd1', subject: 'x' });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/draftId sends the draft as is/);
    expect(apis.alpha.users.drafts.send).not.toHaveBeenCalled();
  });

  it('plain reply goes only to the sender', async () => {
    await call('reply', { account: 'alpha', messageId: 'M1', body: 'ok' });
    const mime = rawOf(apis.alpha.users.messages.send);
    expect(/^To: .*sam@example.org/m.test(mime)).toBe(true);
    expect(/^Cc:/m.test(mime)).toBe(false);
  });
});

async function mediaOf(fn: { mock: { calls: unknown[][] } }): Promise<{ mime: string; arg: any }> {
  const arg = fn.mock.calls[0][0] as any;
  expect(arg.media.mimeType).toBe('message/rfc822');
  const chunks: Buffer[] = [];
  for await (const c of arg.media.body as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
  return { mime: Buffer.concat(chunks).toString('utf8'), arg };
}

describe('attachments', () => {
  let file: string;
  beforeEach(async () => {
    await mkdir(join(root, 'files'), { recursive: true });
    file = join(root, 'files', 'rapor.xlsx');
    await writeFile(file, 'XLSX-BYTES');
  });

  it('create_draft uploads the message as media and lists attachments', async () => {
    const { data } = await call('create_draft', {
      account: 'alpha',
      replyToMessageId: 'M1',
      body: 'ekte',
      attachments: [{ path: file }],
    });
    expect(data!.attachments).toEqual([{ filename: 'rapor.xlsx', size: 10 }]);
    const { mime, arg } = await mediaOf(apis.alpha.users.drafts.create);
    expect(arg.requestBody.message).toEqual({ threadId: 'T9' });
    expect(mime).toContain('filename=rapor.xlsx');
    expect(mime).toContain(Buffer.from('XLSX-BYTES').toString('base64'));
  });

  it('send_message and reply send with media', async () => {
    await call('send_message', { account: 'beta', to: ['x@example.org'], body: 'b', attachments: [{ path: file }] });
    expect((await mediaOf(apis.beta.users.messages.send)).mime).toContain('rapor.xlsx');
    const { data } = await call('reply', {
      account: 'alpha',
      messageId: 'M1',
      body: 'ok',
      attachments: [{ path: file, filename: 'Şubat.xlsx' }],
    });
    expect(data!.attachments).toEqual([{ filename: 'Şubat.xlsx', size: 10 }]);
    const { arg } = await mediaOf(apis.alpha.users.messages.send);
    expect(arg.requestBody).toEqual({ threadId: 'T9' });
  });

  it('without attachments the raw path is unchanged', async () => {
    const { data } = await call('send_message', { account: 'beta', to: ['x@example.org'], body: 'b' });
    expect(data!.attachments).toBeUndefined();
    const arg = apis.beta.users.messages.send.mock.calls[0][0] as any;
    expect(arg.media).toBeUndefined();
    expect(typeof arg.requestBody.raw).toBe('string');
  });

  it('send_message with draftId and attachments is rejected', async () => {
    const { r, text } = await call('send_message', { account: 'alpha', draftId: 'd1', attachments: [{ path: file }] });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/draftId sends the draft as is/);
  });

  it('a file in the app data folder is refused before calling Gmail', async () => {
    await mkdir(join(root, 'home', 'tokens'), { recursive: true });
    const secret = join(root, 'home', 'tokens', 'alpha.enc');
    await writeFile(secret, 'secret');
    const { r, text } = await call('create_draft', { account: 'alpha', body: 'x', attachments: [{ path: secret }] });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/not allowed/);
    expect(apis.alpha.users.drafts.create).not.toHaveBeenCalled();
  });

  it('server mode has no attachments field', async () => {
    const server = buildMcpServer({ attachments: false, loadConfig: async () => cfg });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'test', version: '1.0.0' });
    await c.connect(ct);
    const { tools } = await c.listTools();
    for (const name of ['create_draft', 'send_message', 'reply']) {
      const t = tools.find((x) => x.name === name)!;
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toContain('attachments');
    }
    const local = (await client.listTools()).tools.find((x) => x.name === 'reply')!;
    expect(Object.keys(local.inputSchema.properties ?? {})).toContain('attachments');
    expect(JSON.stringify(local.inputSchema)).toContain('C:\\\\Users\\\\me\\\\Desktop\\\\report.xlsx');
    await c.close();
  });
});

describe('labels', () => {
  it('label_thread calls threads.modify with addLabelIds', async () => {
    const { r } = await call('label_thread', { account: 'alpha', threadId: 'T1', labelIds: ['STARRED'] });
    expect(r.isError).toBeFalsy();
    expect(apis.alpha.users.threads.modify).toHaveBeenCalledWith({
      userId: 'me',
      id: 'T1',
      requestBody: { addLabelIds: ['STARRED'] },
    });
  });

  it('unlabel_thread uses removeLabelIds and requires at least one id', async () => {
    await call('unlabel_thread', { account: 'alpha', threadId: 'T1', labelIds: ['UNREAD'] });
    expect(apis.alpha.users.threads.modify).toHaveBeenCalledWith({
      userId: 'me',
      id: 'T1',
      requestBody: { removeLabelIds: ['UNREAD'] },
    });
    const { r } = await call('unlabel_thread', { account: 'alpha', threadId: 'T1', labelIds: [] });
    expect(r.isError).toBe(true);
  });
});

describe('scheduled sending', () => {
  const future1 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const future2 = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

  it('send_message with sendAt schedules instead of sending immediately, and lists/reschedules/cancels', async () => {
    const { r, data } = await call('send_message', {
      account: 'alpha',
      to: ['bob@example.org'],
      subject: 'Tomorrow',
      body: 'Hello later',
      sendAt: future1,
    });
    expect(r.isError).toBeFalsy();
    expect(data!.scheduled).toBe(true);
    expect(data!.status).toBe('pending');
    expect(data!.sendAt).toBe(future1);
    expect(apis.alpha.users.messages.send).not.toHaveBeenCalled();

    const listed = await call('list_scheduled_messages', { account: 'all' });
    expect(listed.data!.messages).toHaveLength(1);
    expect(listed.data!.messages[0].id).toBe(data!.id);

    const moved = await call('reschedule_message', { account: 'alpha', id: data!.id, sendAt: future2 });
    expect(moved.r.isError).toBeFalsy();
    expect(moved.data!.rescheduled).toBe(true);
    expect(moved.data!.sendAt).toBe(future2);

    const cancelled = await call('cancel_scheduled_message', { account: 'alpha', id: data!.id });
    expect(cancelled.r.isError).toBeFalsy();
    expect(cancelled.data!.cancelled).toBe(true);
    expect(cancelled.data!.status).toBe('cancelled');

    const pendingOnly = await call('list_scheduled_messages', { account: 'alpha', status: 'pending' });
    expect(pendingOnly.data!.messages).toEqual([]);
  });

  it('send_message schedules an existing draftId with sendAt', async () => {
    const { r, data } = await call('send_message', {
      account: 'alpha',
      draftId: 'd1',
      sendAt: future1,
    });
    expect(r.isError).toBeFalsy();
    expect(data!.scheduled).toBe(true);
    expect(data!.draftId).toBe('d1');
    expect(apis.alpha.users.drafts.get).toHaveBeenCalled();
    expect(apis.alpha.users.drafts.send).not.toHaveBeenCalled();
  });

  it('reply with sendAt schedules a threaded reply with attachments and delivers when due', async () => {
    await mkdir(join(root, 'files'), { recursive: true });
    const file = join(root, 'files', 'note.txt');
    await writeFile(file, 'HELLO');

    const { r, data } = await call('reply', {
      account: 'alpha',
      messageId: 'M1',
      body: 'Scheduled reply',
      attachments: [{ path: file }],
      sendAt: future1,
    });
    expect(r.isError).toBeFalsy();
    expect(data!.scheduled).toBe(true);
    expect(data!.threadId).toBe('T9');
    expect(data!.attachments).toEqual([{ filename: 'note.txt', size: 5 }]);
    expect(apis.alpha.users.messages.send).not.toHaveBeenCalled();

    // Deliver when time arrives
    const due = await processDueJobs({
      now: () => Date.parse(future1) + 1000,
      loadConfig: async () => cfg,
      getGmail: (async (alias: string) => ({ api: apis[alias] as unknown as GmailApi, email: `${alias}@example.com` })) as never,
    });
    expect(due.sent).toBe(1);
    expect(apis.alpha.users.messages.send).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid or past sendAt before calling Gmail', async () => {
    const { r, text } = await call('send_message', {
      account: 'alpha',
      to: ['bob@example.org'],
      body: 'late',
      sendAt: '2020-01-01T10:00:00Z',
    });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/future/i);
    expect(apis.alpha.users.messages.send).not.toHaveBeenCalled();
  });
});

describe('gmail-side scheduled sending', () => {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const gmailCfg: AppConfig = {
    ...cfg,
    accounts: { ...cfg.accounts, alpha: { ...cfg.accounts.alpha, scheduleMode: 'gmail' } },
  };
  const marked = (subject: string) =>
    Buffer.from(`X-MG-Send-At: ${future}\r\nTo: bob@example.org\r\nSubject: ${subject}\r\n\r\nhi\r\n`, 'latin1');

  beforeEach(async () => {
    await client.close();
    await connect(gmailCfg);
  });

  it('send_message with sendAt creates a marked Gmail draft and no local job', async () => {
    const { r, data } = await call('send_message', {
      account: 'alpha',
      to: ['bob@example.org'],
      subject: 'Later',
      body: 'Hello later',
      sendAt: future,
    });
    expect(r.isError).toBeFalsy();
    expect(data).toMatchObject({ scheduled: true, mode: 'gmail', id: 'd2', draftId: 'd2', status: 'pending', sendAt: future });
    expect(rawOf(apis.alpha.users.drafts.create)).toContain(`X-MG-Send-At: ${future}`);
    expect(apis.alpha.users.messages.send).not.toHaveBeenCalled();
    expect(await listScheduledJobs()).toEqual([]);
  });

  it('reply with sendAt creates a marked draft in the thread', async () => {
    const { r, data } = await call('reply', { account: 'alpha', messageId: 'M1', body: 'Later reply', sendAt: future });
    expect(r.isError).toBeFalsy();
    expect(data!.mode).toBe('gmail');
    const arg = apis.alpha.users.drafts.create.mock.calls[0][0] as { requestBody: { message: { threadId: string } } };
    expect(arg.requestBody.message.threadId).toBe('T9');
    expect(rawOf(apis.alpha.users.drafts.create)).toContain('X-MG-Send-At:');
    expect(await listScheduledJobs()).toEqual([]);
  });

  it('send_message draftId with sendAt marks that draft', async () => {
    apis.alpha.users.drafts.get.mockImplementation((async (p: { format?: string }) =>
      p.format === 'raw'
        ? { data: { id: 'd1', message: { id: 'dm1', threadId: 'DT', raw: Buffer.from('Subject: x\r\n\r\nhi').toString('base64url') } } }
        : { data: { id: 'd1', message: { id: 'dm3', threadId: 'DT', payload: { headers: hdrs({ 'X-MG-Send-At': future, Subject: 'x' }) } } } }) as never);
    const { r, data } = await call('send_message', { account: 'alpha', draftId: 'd1', sendAt: future });
    expect(r.isError).toBeFalsy();
    expect(data).toMatchObject({ scheduled: true, mode: 'gmail', id: 'd1' });
    const upd = apis.alpha.users.drafts.update.mock.calls[0][0] as { id: string; requestBody: { message: { raw: string } } };
    expect(upd.id).toBe('d1');
    expect(Buffer.from(upd.requestBody.message.raw, 'base64url').toString()).toContain('X-MG-Send-At:');
    expect(apis.alpha.users.drafts.send).not.toHaveBeenCalled();
  });

  it('list all merges gmail drafts and local jobs', async () => {
    apis.alpha.users.drafts.get.mockImplementation((async () => ({
      data: { id: 'd1', message: { id: 'dm1', threadId: 'DT', labelIds: ['DRAFT'], payload: { headers: hdrs({ 'X-MG-Send-At': future, To: 'bob@example.org', Subject: 'G' }) } } },
    })) as never);
    const local = await call('send_message', { account: 'beta', to: ['x@example.org'], subject: 'L', body: 'b', sendAt: future });
    expect(local.data!.mode).toBeUndefined();
    const { data } = await call('list_scheduled_messages', { account: 'all' });
    const ids = (data!.messages as { id: string }[]).map((m) => m.id).sort();
    expect(ids).toEqual([local.data!.id, 'd1'].sort());
    const one = await call('list_scheduled_messages', { account: 'alpha' });
    expect(one.data!.messages.map((m: { id: string }) => m.id)).toEqual(['d1']);
  });

  it('reschedule and cancel route draft ids to Gmail', async () => {
    apis.alpha.users.drafts.get.mockImplementation((async (p: { format?: string }) =>
      p.format === 'raw'
        ? { data: { id: 'd1', message: { id: 'dm1', threadId: 'DT', raw: marked('G').toString('base64url') } } }
        : { data: { id: 'd1', message: { id: 'dm1', threadId: 'DT', payload: { headers: hdrs({ 'X-MG-Send-At': future, Subject: 'G' }) } } } }) as never);
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const moved = await call('reschedule_message', { account: 'alpha', id: 'd1', sendAt: later });
    expect(moved.r.isError).toBeFalsy();
    expect(moved.data).toMatchObject({ rescheduled: true, id: 'd1', sendAt: later });
    const c = await call('cancel_scheduled_message', { account: 'alpha', id: 'd1' });
    expect(c.r.isError).toBeFalsy();
    expect(c.data).toMatchObject({ cancelled: true, status: 'cancelled' });
    const last = apis.alpha.users.drafts.update.mock.calls.at(-1)![0] as { requestBody: { message: { raw: string } } };
    expect(Buffer.from(last.requestBody.message.raw, 'base64url').toString()).not.toContain('X-MG-Send-At');
  });

  it('a local job id on a gmail account still goes to the local store', async () => {
    const { r, text } = await call('cancel_scheduled_message', { account: 'alpha', id: 'sched_aaaaaaaaaaaa' });
    expect(r.isError).toBe(true);
    expect(text).toContain('Scheduled message "sched_aaaaaaaaaaaa" not found.');
    expect(apis.alpha.users.drafts.get).not.toHaveBeenCalled();
  });
});
