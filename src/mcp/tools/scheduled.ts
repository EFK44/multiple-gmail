import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { scheduleModeOf } from '../../core/config.js';
import { cancelScheduledJob, listScheduledJobs, rescheduleJob, type ScheduledJobSummary } from '../../core/scheduler.js';
import { cancelGmailDraft, listGmailScheduled, rescheduleGmailDraft } from '../../gmail/remoteSchedule.js';
import { accountParam, resolveAccounts } from '../accountArg.js';
import { READ_ONLY, run, safeMessage, withAccount, type Deps } from './util.js';

// Local job ids; anything else on a gmail-mode account is a Gmail draft id.
const isLocalId = (id: string) => id.startsWith('sched_');

export function registerScheduledTools(server: McpServer, deps: Deps): void {
  server.registerTool(
    'list_scheduled_messages',
    {
      title: 'List scheduled messages',
      description:
        'Multi-account Gmail. List scheduled emails (pending, sent, failed or cancelled) for one account or "all".',
      inputSchema: z.object({
        account: accountParam,
        status: z
          .enum(['pending', 'sent', 'failed', 'cancelled', 'all'])
          .default('all')
          .describe('Filter by status (default "all").'),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        const accts = await resolveAccounts(args.account, true, deps.loadConfig);
        const isAll = args.account.trim().toLowerCase() === 'all';
        const local = await listScheduledJobs(
          {
            accountId: isAll ? undefined : accts[0].id,
            status: args.status,
          },
          { loadConfig: deps.loadConfig },
        );
        const cfg = await deps.loadConfig();
        const remote = accts.filter((a) => scheduleModeOf(cfg, a.id) === 'gmail');
        const settled = await Promise.allSettled(
          remote.map((a) =>
            withAccount(deps, a, ({ api }) =>
              listGmailScheduled(api, { accountId: a.id, account: a.name }, args.status),
            ),
          ),
        );
        const messages: ScheduledJobSummary[] = [...local];
        const errors: { account: string; error: string }[] = [];
        settled.forEach((r, i) => {
          if (r.status === 'fulfilled') messages.push(...r.value);
          else errors.push({ account: remote[i].name, error: safeMessage(r.reason) });
        });
        messages.sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt));
        const extra = errors.length ? { errors } : {};
        return isAll ? { messages, ...extra } : { account: accts[0].name, messages, ...extra };
      }),
  );

  server.registerTool(
    'reschedule_message',
    {
      title: 'Reschedule message',
      description:
        'Multi-account Gmail. Change the scheduled send time of a pending or failed scheduled email (account "all" is not allowed).',
      inputSchema: z.object({
        account: accountParam,
        id: z.string().min(1).describe('Scheduled message id from send_message, reply, or list_scheduled_messages.'),
        sendAt: z
          .string()
          .min(1)
          .describe(
            'New ISO 8601 date-time with timezone (for example "2026-12-12T14:00:00+03:00" or "2026-12-12T11:00:00Z").',
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const [acct] = await resolveAccounts(args.account, false, deps.loadConfig);
        if (!isLocalId(args.id) && scheduleModeOf(await deps.loadConfig(), acct.id) === 'gmail') {
          const job = await withAccount(deps, acct, ({ api }) =>
            rescheduleGmailDraft(api, { accountId: acct.id, account: acct.name }, args.id, args.sendAt),
          );
          return { rescheduled: true, ...job };
        }
        const job = await rescheduleJob(
          args.id,
          args.sendAt,
          { accountId: acct.id },
          { loadConfig: deps.loadConfig, spawnWorker: deps.spawnWorker },
        );
        return { rescheduled: true, ...job };
      }),
  );

  server.registerTool(
    'cancel_scheduled_message',
    {
      title: 'Cancel scheduled message',
      description:
        'Multi-account Gmail. Cancel a pending scheduled email so it will not be sent (account "all" is not allowed). Does not delete anything in Gmail.',
      inputSchema: z.object({
        account: accountParam,
        id: z.string().min(1).describe('Scheduled message id from send_message, reply, or list_scheduled_messages.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const [acct] = await resolveAccounts(args.account, false, deps.loadConfig);
        if (!isLocalId(args.id) && scheduleModeOf(await deps.loadConfig(), acct.id) === 'gmail') {
          const job = await withAccount(deps, acct, ({ api }) =>
            cancelGmailDraft(api, { accountId: acct.id, account: acct.name }, args.id),
          );
          return { cancelled: true, ...job };
        }
        const job = await cancelScheduledJob(args.id, { accountId: acct.id }, { loadConfig: deps.loadConfig });
        return { cancelled: true, ...job };
      }),
  );
}
