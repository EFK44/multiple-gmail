import { Readable } from 'node:stream';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { scheduleModeOf } from '../../core/config.js';
import { parseSendAt, scheduleJob } from '../../core/scheduler.js';
import { scheduleDraftInGmail, scheduleNewInGmail } from '../../gmail/remoteSchedule.js';
import type { GmailApi } from '../../gmail/client.js';
import { loadAttachments, type AttachmentInput, type LoadedAttachment } from '../../gmail/attachments.js';
import { addrOf, buildMime, buildRaw, replyHeaders, type RawOptions, type ReplyHeaders } from '../../gmail/compose.js';
import { friendly } from '../../gmail/errors.js';
import { parseAddressList, viewUrl } from '../../gmail/shape.js';
import { accountParam } from '../accountArg.js';
import { notDraft, oneAccount, run, type Deps } from './util.js';

const APPROVAL =
  'Use ONLY after the user has explicitly approved sending this exact message in the conversation. ' +
  'Prefer create_draft first, then send_message with draftId.';

const addresses = (what: string) =>
  z.array(z.string().min(1)).optional().describe(`${what} email addresses, for example ["Name <a@example.com>"].`);
const subject = z.string().optional().describe('Subject line. For replies it defaults to "Re: <original subject>".');
const body = z.string().optional().describe('Plain text body. Plain text only: no Markdown, it is not rendered.');
const htmlBody = z.string().optional().describe('Optional HTML body for rich formatting, sent alongside body.');
const sendAt = z
  .string()
  .optional()
  .describe(
    'Optional ISO 8601 date-time with timezone (for example "2026-12-12T09:00:00+03:00" or "2026-12-12T06:00:00Z") ' +
      'to schedule sending for later instead of sending immediately.',
  );

const attachmentsField = z
  .array(
    z.object({
      path: z.string().min(1).describe('Absolute path of a file on this computer, for example C:\\Users\\me\\Desktop\\report.xlsx.'),
      filename: z.string().min(1).optional().describe('Name shown to the recipient; defaults to the file name.'),
    }),
  )
  .max(20)
  .optional()
  .describe('Local files to attach (images, Excel, PDF, ...). At most 25 MB in total.');

// Large messages exceed the JSON body limit, so a message with attachments goes up as a media upload.
type Outgoing = { message: { raw?: string; threadId?: string }; media?: { mimeType: string; body: Readable } };
async function outgoing(o: RawOptions, threadId: string | undefined): Promise<Outgoing> {
  const t = threadId ? { threadId } : {};
  if (o.attachments?.length) {
    return { message: t, media: { mimeType: 'message/rfc822', body: Readable.from([await buildMime(o)]) } };
  }
  return { message: { raw: await buildRaw(o), ...t } };
}

type WithFiles = { attachments?: AttachmentInput[] };
const filesOf = (args: object) => loadAttachments((args as WithFiles).attachments);

const listed = (a: LoadedAttachment[]) =>
  a.length ? { attachments: a.map((x) => ({ filename: x.filename, size: x.content.length })) } : {};

const encodeFiles = (a: LoadedAttachment[]) =>
  a.length ? a.map((x) => ({ filename: x.filename, contentBase64: x.content.toString('base64') })) : undefined;

const headerValue = (headers: { name?: string | null; value?: string | null }[] | undefined, name: string): string => {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name?.toLowerCase() === lower)?.value ?? '';
};

const GMAIL_SCHEDULE_DOC =
  'For accounts set to gmail scheduling, the email waits as a Gmail draft and is sent by Google even when this computer is off. ';

// True when this account's scheduled emails wait in Gmail (sent by the mailbox's Apps Script), not on this PC.
async function gmailScheduled(deps: Deps, accountId: string): Promise<boolean> {
  return scheduleModeOf(await deps.loadConfig(), accountId) === 'gmail';
}

const SEND_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const nonEmpty = (a: string[] | undefined): a is string[] => !!a && a.length > 0;

// Threading headers for a reply: from a message id, or from the newest non-draft message of a thread.
async function threading(
  api: GmailApi,
  email: string,
  replyToMessageId: string | undefined,
  replyThreadId: string | undefined,
): Promise<{ rh?: ReplyHeaders; threadId?: string }> {
  if (replyToMessageId) {
    const rh = await replyHeaders(api, replyToMessageId, email);
    return { rh, threadId: rh.threadId || undefined };
  }
  if (replyThreadId) {
    const t = await api.users.threads.get({ userId: 'me', id: replyThreadId, format: 'minimal' });
    const last = (t.data.messages ?? []).filter(notDraft).at(-1);
    if (!last?.id) return { threadId: replyThreadId };
    const rh = await replyHeaders(api, last.id, email);
    return { rh, threadId: rh.threadId || replyThreadId };
  }
  return {};
}

export function registerComposeTools(server: McpServer, deps: Deps, opts: { attachments: boolean }): void {
  const att = opts.attachments ? { attachments: attachmentsField } : {};
  const attDoc = opts.attachments ? ' attachments adds local files by absolute path.' : '';
  server.registerTool(
    'create_draft',
    {
      title: 'Create draft',
      description:
        'Multi-account Gmail. Create a draft in one account (account "all" is not allowed); it is not sent. ' +
        'body is plain text (no Markdown); use htmlBody for rich text. replyToMessageId makes the draft a reply in ' +
        "that message's thread (recipients and subject default from the original). Returns id (the draftId), " +
        'messageId, threadId and viewUrl.' + attDoc,
      inputSchema: z.object({
        account: accountParam,
        to: addresses('Recipient'),
        cc: addresses('Cc'),
        bcc: addresses('Bcc'),
        subject,
        body,
        htmlBody,
        replyToMessageId: z.string().optional().describe('Message id to reply to; threads the draft as a reply.'),
        ...att,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const files = await filesOf(args);
        return oneAccount(deps, args.account, async ({ name, api, email }) => {
          const { rh, threadId } = await threading(api, email, args.replyToMessageId, undefined);
          const out = await outgoing({
            from: email,
            to: args.to ?? rh?.to,
            cc: args.cc,
            bcc: args.bcc,
            subject: args.subject ?? rh?.subject,
            body: args.body,
            htmlBody: args.htmlBody,
            inReplyTo: rh?.inReplyTo || undefined,
            references: rh?.references || undefined,
            attachments: files,
          }, threadId);
          const res = await api.users.drafts.create({
            userId: 'me',
            requestBody: { message: out.message },
            ...(out.media ? { media: out.media } : {}),
          });
          const tid = res.data.message?.threadId ?? threadId ?? '';
          return {
            account: name,
            id: res.data.id ?? '',
            messageId: res.data.message?.id ?? '',
            threadId: tid,
            viewUrl: viewUrl(email, tid),
            ...listed(files),
          };
        });
      }),
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send message',
      description:
        `Multi-account Gmail. Send an email from one account (account "all" is not allowed). ${APPROVAL} ` +
        'With draftId, sends that existing draft as is (give no other fields except optional sendAt). Otherwise sends a new message from ' +
        'to/cc/bcc/subject/body/htmlBody; body is plain text (no Markdown), htmlBody is optional rich text. ' +
        'replyToMessageId or replyThreadId sends it as a reply in that thread (to answer a message, reply is simpler). ' +
        'Pass sendAt (ISO 8601 with timezone) to schedule sending for later. ' +
        GMAIL_SCHEDULE_DOC +
        'Returns id, threadId, labelIds and viewUrl (or scheduled job details when sendAt is set).' + attDoc,
      inputSchema: z.object({
        account: accountParam,
        draftId: z.string().optional().describe('Id of an existing draft (from create_draft or list_drafts) to send as is.'),
        to: addresses('Recipient'),
        cc: addresses('Cc'),
        bcc: addresses('Bcc'),
        subject,
        body,
        htmlBody,
        replyToMessageId: z.string().optional().describe('Message id to reply to; threads the message.'),
        replyThreadId: z.string().optional().describe('Thread id to reply in; threads after its newest message.'),
        sendAt,
        ...att,
      }),
      annotations: SEND_ANNOTATIONS,
    },
    async (args) =>
      run(async () => {
        const { account, draftId, sendAt: when, ...fields } = args;
        if (draftId) {
          if (Object.values(fields).some((v) => v !== undefined)) {
            throw friendly('draftId sends the draft as is; omit the other fields, or edit by creating a new draft.');
          }
        } else if (!nonEmpty(args.to)) {
          throw friendly(
            'send_message needs draftId, or to with at least one recipient. To answer a message use reply.',
          );
        }
        if (when !== undefined) parseSendAt(when);
        const files = await filesOf(args);
        return oneAccount(deps, account, async ({ id, name, api, email }) => {
          if (when !== undefined && (await gmailScheduled(deps, id))) {
            const ctx = { accountId: id, account: name };
            if (draftId) return { scheduled: true, ...(await scheduleDraftInGmail(api, ctx, draftId, when)) };
            const { rh, threadId } = await threading(api, email, args.replyToMessageId, args.replyThreadId);
            const job = await scheduleNewInGmail(
              api,
              ctx,
              {
                from: email,
                to: args.to,
                cc: args.cc,
                bcc: args.bcc,
                subject: args.subject ?? rh?.subject ?? '',
                body: args.body,
                htmlBody: args.htmlBody,
                inReplyTo: rh?.inReplyTo || undefined,
                references: rh?.references || undefined,
                attachments: files,
              },
              threadId,
              when,
            );
            return { scheduled: true, ...job, ...listed(files) };
          }
          if (when !== undefined) {
            if (draftId) {
              const draft = (
                await api.users.drafts.get({ userId: 'me', id: draftId, format: 'metadata' })
              ).data;
              const hdrs = draft.message?.payload?.headers;
              const draftTo = parseAddressList(headerValue(hdrs, 'To'));
              const draftSubject = headerValue(hdrs, 'Subject');
              const tid = draft.message?.threadId ?? undefined;
              const job = await scheduleJob(
                {
                  accountId: id,
                  accountName: name,
                  sendAt: when,
                  to: draftTo,
                  subject: draftSubject,
                  draftId,
                  threadId: tid,
                  payload: { kind: 'draft', draftId },
                },
                { loadConfig: deps.loadConfig, spawnWorker: deps.spawnWorker },
              );
              return { scheduled: true, ...job };
            }
            const { rh, threadId } = await threading(api, email, args.replyToMessageId, args.replyThreadId);
            const subj = args.subject ?? rh?.subject ?? '';
            const job = await scheduleJob(
              {
                accountId: id,
                accountName: name,
                sendAt: when,
                to: args.to!,
                cc: args.cc,
                bcc: args.bcc,
                subject: subj,
                threadId,
                attachmentNames: files.length ? files.map((f) => f.filename) : undefined,
                payload: {
                  kind: 'compose',
                  from: email,
                  to: args.to!,
                  cc: args.cc,
                  bcc: args.bcc,
                  subject: subj,
                  body: args.body,
                  htmlBody: args.htmlBody,
                  inReplyTo: rh?.inReplyTo || undefined,
                  references: rh?.references || undefined,
                  threadId,
                  attachments: encodeFiles(files),
                },
              },
              { loadConfig: deps.loadConfig, spawnWorker: deps.spawnWorker },
            );
            return { scheduled: true, ...job, ...listed(files) };
          }
          let data;
          if (draftId) {
            data = (await api.users.drafts.send({ userId: 'me', requestBody: { id: draftId } })).data;
          } else {
            const { rh, threadId } = await threading(api, email, args.replyToMessageId, args.replyThreadId);
            const out = await outgoing({
              from: email,
              to: args.to,
              cc: args.cc,
              bcc: args.bcc,
              subject: args.subject ?? rh?.subject,
              body: args.body,
              htmlBody: args.htmlBody,
              inReplyTo: rh?.inReplyTo || undefined,
              references: rh?.references || undefined,
              attachments: files,
            }, threadId);
            data = (
              await api.users.messages.send({ userId: 'me', requestBody: out.message, ...(out.media ? { media: out.media } : {}) })
            ).data;
          }
          const tid = data.threadId ?? '';
          return {
            account: name,
            id: data.id ?? '',
            threadId: tid,
            labelIds: data.labelIds ?? [],
            viewUrl: viewUrl(email, tid),
            ...listed(files),
          };
        });
      }),
  );

  server.registerTool(
    'reply',
    {
      title: 'Reply',
      description:
        `Multi-account Gmail. Reply to a message from one account, in its thread (account "all" is not allowed). ${APPROVAL} ` +
        'By default replies to the sender (or Reply-To). replyAll also includes the original From, To and Cc, ' +
        "minus this account's own address. Explicit to or cc replace the computed lists. body is plain text " +
        '(no Markdown); htmlBody is optional rich text. Pass sendAt (ISO 8601 with timezone) to schedule sending for later. ' +
        GMAIL_SCHEDULE_DOC +
        'Returns id, threadId, labelIds and viewUrl (or scheduled job details when sendAt is set).' + attDoc,
      inputSchema: z.object({
        account: accountParam,
        messageId: z.string().min(1).describe('Id of the message to reply to.'),
        body,
        htmlBody,
        replyAll: z.boolean().default(false).describe('Reply to everyone on the original message (default false).'),
        to: addresses('Override recipient'),
        cc: addresses('Override Cc'),
        bcc: addresses('Bcc'),
        sendAt,
        ...att,
      }),
      annotations: SEND_ANNOTATIONS,
    },
    async (args) =>
      run(async () => {
        if (!args.body && !args.htmlBody) throw friendly('reply needs body (or htmlBody).');
        if (args.sendAt !== undefined) parseSendAt(args.sendAt);
        const files = await filesOf(args);
        return oneAccount(deps, args.account, async ({ id, name, api, email }) => {
          const rh = await replyHeaders(api, args.messageId, email);
          const self = email.trim().toLowerCase();
          const computedTo = rh.to.filter((x) => addrOf(x) !== self);
          const to = args.to ?? (computedTo.length ? computedTo : rh.to);
          let cc: string[] = [];
          if (args.cc) cc = args.cc;
          else if (args.replyAll) {
            const seen = new Set([self, ...to.map(addrOf)]);
            for (const x of [...parseAddressList(rh.from), ...rh.originalTo, ...rh.cc]) {
              const a = addrOf(x);
              if (!a || seen.has(a)) continue;
              seen.add(a);
              cc.push(x);
            }
          }
          if (!to.length) throw friendly('No recipient found for this reply; pass to explicitly.');
          if (args.sendAt !== undefined && (await gmailScheduled(deps, id))) {
            const job = await scheduleNewInGmail(
              api,
              { accountId: id, account: name },
              {
                from: email,
                to,
                cc,
                bcc: args.bcc,
                subject: rh.subject,
                body: args.body,
                htmlBody: args.htmlBody,
                inReplyTo: rh.inReplyTo || undefined,
                references: rh.references || undefined,
                attachments: files,
              },
              rh.threadId || undefined,
              args.sendAt,
            );
            return { scheduled: true, ...job, ...listed(files) };
          }
          if (args.sendAt !== undefined) {
            const job = await scheduleJob(
              {
                accountId: id,
                accountName: name,
                sendAt: args.sendAt,
                to,
                cc: cc.length ? cc : undefined,
                bcc: args.bcc,
                subject: rh.subject,
                threadId: rh.threadId || undefined,
                attachmentNames: files.length ? files.map((f) => f.filename) : undefined,
                payload: {
                  kind: 'compose',
                  from: email,
                  to,
                  cc: cc.length ? cc : undefined,
                  bcc: args.bcc,
                  subject: rh.subject,
                  body: args.body,
                  htmlBody: args.htmlBody,
                  inReplyTo: rh.inReplyTo || undefined,
                  references: rh.references || undefined,
                  threadId: rh.threadId || undefined,
                  attachments: encodeFiles(files),
                },
              },
              { loadConfig: deps.loadConfig, spawnWorker: deps.spawnWorker },
            );
            return { scheduled: true, ...job, ...listed(files) };
          }
          const out = await outgoing({
            from: email,
            to,
            cc,
            bcc: args.bcc,
            subject: rh.subject,
            body: args.body,
            htmlBody: args.htmlBody,
            inReplyTo: rh.inReplyTo || undefined,
            references: rh.references || undefined,
            attachments: files,
          }, rh.threadId || undefined);
          const res = await api.users.messages.send({
            userId: 'me',
            requestBody: out.message,
            ...(out.media ? { media: out.media } : {}),
          });
          const tid = res.data.threadId ?? rh.threadId;
          return {
            account: name,
            id: res.data.id ?? '',
            threadId: tid,
            labelIds: res.data.labelIds ?? [],
            viewUrl: viewUrl(email, tid),
            ...listed(files),
          };
        });
      }),
  );
}
