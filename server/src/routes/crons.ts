import { AgentModeInputSchema, DEFAULT_AGENT_MODE } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { z } from 'zod';
import type { CronScheduler } from '../cron/CronScheduler.js';
import { MAX_ENABLED_CRONS, emitCronTabUpdate } from '../cron/CronScheduler.js';
import {
  ScheduleError,
  compileSchedule,
  isValidTimezone,
  nextAfter,
  systemTimezone,
} from '../cron/schedule.js';
import type { EventBus } from '../events.js';
import type { PtydCache } from '../ptyd-cache.js';
import { safeCwd } from '../safe-cwd.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { cronVisibleTo } from '../team/access.js';
import { cronLimitRefusal, cronTargetRefusal, cronTouchesPrivate } from '../team/cron-access.js';
import { isSignedInAdmin, principalOf, teamAuthConfig } from '../team/identity.js';

const teamMode = () => teamAuthConfig().mode !== 'off';

/**
 * REST for `muxpad cron`. Thin: every scheduling decision lives in
 * CronScheduler, every schedule interpretation in cron/schedule.ts. What DOES
 * live here is validation, because two of these fields end up in a shell
 * command (`model`) or a spawned pane (`cwd`) and one is a user-authored
 * schedule that must fail loudly at creation rather than silently at 3am.
 */
export function cronsRoutes(deps: {
  db: Database.Database;
  cache: PtydCache;
  events: EventBus;
  scheduler?: CronScheduler | undefined;
}): Hono {
  const app = new Hono();
  const panes = new PaneStore(deps.db);
  const workspaces = new WorkspaceStore(deps.db);
  const tabs = new TabStore(deps.db);
  // The scheduler owns the store; without one (HTTP-only tests) the routes
  // still work — they just can't fire.
  const store = () => deps.scheduler?.store ?? null;

  const bad = (message: string) => ({ error: { code: 'bad_request' as const, message } });

  app.get('/', (c) => {
    const s = store();
    if (!s) return c.json([]);
    // team-muxpad (review R1, V10): a private schedule — its prompt and watch
    // command — is in its owner's list only.
    const p = principalOf(c);
    return c.json(teamAuthConfig().mode === 'off' ? s.list() : s.list().filter(cronVisibleTo(p)));
  });

  app.post('/', async (c) => {
    const s = store();
    if (!s) return c.json(bad('scheduler unavailable'), 503);
    const parsed = z
      .object({
        // Names are a CLI handle (`muxpad cron pause pr-sweep`) and land in the
        // fire marker, so keep them plain.
        name: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'name must be 1-64 chars of [A-Za-z0-9._-]'),
        // A cron expression OR a friendly phrase; compiled below.
        schedule: z.string().min(1),
        tz: z.string().optional(),
        prompt: z.string().min(1).max(8000),
        target_kind: z.enum(['pane', 'new-tab']),
        target_pane: z.string().optional(),
        workspace_id: z.string().optional(),
        /**
         * WHERE THIS JOB'S RESULT GOES — a chat id, independent of where it
         * RUNS. See `Cron.result_tab`: nine mornings of `opening-review`
         * logged `sent` at nobody, because a fresh worker's prose dies with
         * the worker.
         */
        result_tab: z.string().optional(),
        cwd: z.string().optional(),
        // Baked into the pane's startup command (a shell string) — same gate
        // as POST /api/tabs.
        model: z
          .string()
          .regex(/^[A-Za-z0-9._[\]-]{1,64}$/)
          .optional(),
        backend: z.enum(['claude', 'codex', 'cursor', 'antigravity']).optional(),
        // Agent mode for a new-tab fire. Accepts the pre-rename 'do'/'deep'
        // (a stored cron written by an older build re-PUTs its own value
        // back, and a version-skewed `muxpad cron new --mode=do` must still
        // work) and normalizes to the current spelling.
        mode: AgentModeInputSchema.optional(),
        catchup: z.enum(['once', 'skip', 'all']).optional(),
        overlap: z.enum(['skip', 'queue']).optional(),
        on_context: z.enum(['fire', 'compact-first', 'rotate', 'skip']).optional(),
        quiet_mins: z
          .number()
          .int()
          .min(0)
          .max(24 * 60)
          .optional(),
        max_open: z.number().int().min(1).max(20).optional(),
        close_when_done: z.boolean().optional(),
        /** Omitted = infer from the schedule (see isDatedSchedule). */
        once: z.boolean().optional(),
        /** DEAD, both of them. Accepted so an older caller does not 400; see
         *  `muxpad say` for what replaced the idea. */
        fold: z.boolean().optional(),
        /** The card this job writes — see CronMarker.card. Bounded to the same
         *  shape a card name takes; the store does not validate it against an
         *  existing card because a cron may legitimately create one. */
        card: z.string().min(1).max(40).optional(),
        /**
         * A shell command the SERVER runs at each due slot; the agent is woken
         * only when its output changed. Bounded because it is stored and
         * re-run forever, and a megabyte of shell in a cron row is a mistake
         * somebody will have to find later.
         *
         * It runs AS THE USER, with the cron's cwd — the same authority every
         * agent on this machine already has, which is why this is a
         * convenience rather than a new power.
         */
        watch_cmd: z.string().min(1).max(2_000).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad(parsed.error.issues[0]?.message ?? 'invalid body'), 400);
    const body = parsed.data;

    let schedule: string;
    try {
      schedule = compileSchedule(body.schedule);
    } catch (e) {
      if (e instanceof ScheduleError) return c.json(bad(e.message), 400);
      throw e;
    }
    const tz = body.tz ?? systemTimezone();
    if (!isValidTimezone(tz))
      return c.json(
        bad(`unknown timezone "${tz}" — use an IANA name like America/Los_Angeles`),
        400,
      );

    if (body.target_kind === 'pane') {
      if (!body.target_pane)
        return c.json(
          bad('target_pane (the pane id of the chat to run in) is required for a --pane cron'),
          400,
        );
      const pane = panes.getById(body.target_pane);
      if (!pane) return c.json(bad(`no chat with pane id ${body.target_pane}`), 400);
      // `pane_id` is the durable handle (the sid rotates on /clear and on
      // resume-drift), but only a RUNNER-OWNED pane has a drainer at all — a
      // read-only TUI pane would reject every fire forever. Refuse at creation.
      if (!pane.startup_cmd?.startsWith('muxpad agent'))
        return c.json(
          bad('that is not a chat — a cron can only drive a chat or agent, not a terminal'),
          400,
        );
    } else {
      if (!body.workspace_id) return c.json(bad('workspace_id required for a new-tab cron'), 400);
      if (!workspaces.getById(body.workspace_id))
        return c.json(bad(`workspace ${body.workspace_id} not found`), 400);
    }

    // Runaway guard. We deliberately do NOT copy the harnesses' 7-day
    // auto-expiry — silent expiry is one of the failure modes this replaces —
    // so the bound has to come from somewhere that ISN'T time. A ceiling on
    // ENABLED crons is that: it can't lose you a job you're still using, and a
    // hundred live schedules is already far past "someone lost track".
    // team-muxpad (review R1, V9): a schedule may only drive, open into and
    // report to what its creator may.
    const refused = cronTargetRefusal(deps.db, principalOf(c), body);
    if (refused) return c.json({ error: { code: 'forbidden', message: refused } }, 403);
    // Review R3: a watch command runs AS THE SERVER — admins only in team mode.
    if (body.watch_cmd !== undefined && teamMode() && !isSignedInAdmin(principalOf(c)))
      return c.json(
        {
          error: {
            code: 'forbidden',
            message: 'watch commands run as the server; in team mode only an admin may set one',
          },
        },
        403,
      );
    // Review R3 (live #8): per-person count and minimum interval.
    const limited = cronLimitRefusal(deps.db, principalOf(c), { schedule, tz }, true);
    if (limited) return c.json(bad(limited[1]), limited[0]);

    if (s.countEnabled() >= MAX_ENABLED_CRONS)
      return c.json(
        bad(
          `too many enabled crons (max ${MAX_ENABLED_CRONS}) — pause or remove some (\`muxpad cron list\`)`,
        ),
        400,
      );

    const now = Date.now();
    const cron = s.create({
      name: body.name,
      schedule,
      tz,
      prompt: body.prompt,
      target_kind: body.target_kind,
      target_pane: body.target_pane ?? null,
      workspace_id: body.workspace_id ?? null,
      result_tab: body.result_tab ?? null,
      cwd: body.cwd ? safeCwd(body.cwd) : null,
      model: body.model ?? null,
      backend: body.backend ?? null,
      // A scheduled job's report wants terse + result-first, so a NEW-TAB cron
      // defaults to Chat mode (agent-modes.ts) — the same default a new tab
      // gets. Pane mode inherits the pane's own mode and ignores this column
      // entirely.
      mode: body.target_kind === 'new-tab' ? (body.mode ?? DEFAULT_AGENT_MODE) : null,
      ...(body.catchup ? { catchup: body.catchup } : {}),
      ...(body.overlap ? { overlap: body.overlap } : {}),
      ...(body.on_context ? { on_context: body.on_context } : {}),
      ...(body.quiet_mins !== undefined ? { quiet_mins: body.quiet_mins } : {}),
      ...(body.max_open !== undefined ? { max_open: body.max_open } : {}),
      // Tabs pile up otherwise, and closing one loses nothing: every session is
      // archived + FTS-searchable, and the scheduler keeps the tab anyway when
      // the agent left a question or an artifact. So new-tab crons default ON.
      close_when_done: body.close_when_done ?? body.target_kind === 'new-tab',
      // Passed through only when stated. Omitted, the store infers it from the
      // schedule — and `?? undefined` matters: `once: false` is a real answer
      // ("yes I do want this annually") and must not read as "not stated".
      ...(body.once === undefined ? {} : { once: body.once }),
      ...(body.fold === undefined ? {} : { fold: body.fold }),
      ...(body.card === undefined ? {} : { card: body.card }),
      ...(body.watch_cmd === undefined ? {} : { watch_cmd: body.watch_cmd }),
      next_due_at: nextAfter(schedule, tz, now),
    });
    // Review R3 (live #4): a schedule that runs in, reports to or opens into
    // something private is private.
    if (teamMode() && cronTouchesPrivate(deps.db, body)) {
      deps.db.prepare("UPDATE crons SET visibility = 'private' WHERE id = ?").run(cron.id);
      cron.visibility = 'private';
    }
    emitCronTabUpdate(deps, cron.target_pane);
    return c.json(cron, 201);
  });

  app.get('/:ref', (c) => {
    const s = store();
    const cron = s?.resolve(c.req.param('ref'));
    if (!cron) return c.json({ error: { code: 'not_found', message: 'cron not found' } }, 404);
    return c.json({ ...cron, runs: s?.runs(cron.id) ?? [] });
  });

  app.patch('/:ref', async (c) => {
    const s = store();
    const cron = s?.resolve(c.req.param('ref'));
    if (!s || !cron)
      return c.json({ error: { code: 'not_found', message: 'cron not found' } }, 404);
    const parsed = z
      .object({
        enabled: z.boolean().optional(),
        prompt: z.string().min(1).max(8000).optional(),
        schedule: z.string().min(1).optional(),
        tz: z.string().optional(),
        /**
         * Move a new-tab cron to another workspace — which is to say, to
         * another MACHINE, since a workspace carries a default node.
         *
         * There was no way to do this but SQL, and the cost was measured:
         * `trayo-dev-server-daily` spent eight mornings firing into a
         * workspace on the work machine while its script lived on this one.
         * Every worker exited with "this pane belongs to another machine", and
         * the only fix available was an UPDATE by hand.
         */
        workspace_id: z.string().optional(),
        /**
         * Where results go, or null to go back to silence.
         *
         * NULLABLE on the edit path and not on create, which is the
         * difference between "did not ask for one" and "stop sending them".
         * A schedule that has been routing results somewhere needs a way to
         * stop without being recreated.
         */
        result_tab: z.string().nullable().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad(parsed.error.issues[0]?.message ?? 'invalid body'), 400);
    const body = parsed.data;
    let schedule = cron.schedule;
    if (body.schedule !== undefined) {
      try {
        schedule = compileSchedule(body.schedule);
      } catch (e) {
        if (e instanceof ScheduleError) return c.json(bad(e.message), 400);
        throw e;
      }
    }
    const tz = body.tz ?? cron.tz;
    if (!isValidTimezone(tz)) return c.json(bad(`unknown timezone "${tz}"`), 400);
    const refused = cronTargetRefusal(deps.db, principalOf(c), {
      workspace_id: body.workspace_id,
      result_tab: body.result_tab,
    });
    if (refused) return c.json({ error: { code: 'forbidden', message: refused } }, 403);
    if (body.schedule !== undefined || body.tz !== undefined || body.enabled === true) {
      const limited = cronLimitRefusal(
        deps.db,
        principalOf(c),
        { schedule, tz, excludeId: cron.id },
        body.enabled === true && !cron.enabled,
      );
      if (limited) return c.json(bad(limited[1]), limited[0]);
    }
    if (
      teamMode() &&
      cronTouchesPrivate(deps.db, {
        workspace_id: body.workspace_id,
        result_tab: body.result_tab ?? undefined,
      })
    )
      deps.db.prepare("UPDATE crons SET visibility = 'private' WHERE id = ?").run(cron.id);
    if (body.workspace_id !== undefined) {
      if (cron.target_kind !== 'new-tab')
        return c.json(bad('only a --new-tab cron has a workspace to move'), 400);
      if (!workspaces.getById(body.workspace_id))
        return c.json(bad(`workspace ${body.workspace_id} not found`), 400);
      s.setWorkspace(cron.id, body.workspace_id);
    }
    if (body.result_tab !== undefined) {
      // VALIDATED, unlike the app's `origin_tab`: this one is a DESTINATION,
      // and a chat that does not exist is a result that will be retried three
      // times and then marked failed. Refusing here costs one error message;
      // accepting it costs a schedule that looks healthy and delivers nothing,
      // which is the exact failure this feature exists to end.
      if (body.result_tab !== null && !tabs.getById(body.result_tab))
        return c.json(bad(`chat ${body.result_tab} not found`), 400);
      s.setResultTab(cron.id, body.result_tab);
    }
    if (body.prompt !== undefined || body.schedule !== undefined || body.tz !== undefined) {
      // Re-anchors (and recomputes the jitter, whose cap depends on the
      // interval), so an edit takes effect at the next real slot instead of
      // firing immediately off a stale next_due_at.
      s.reschedule(cron.id, {
        schedule,
        tz,
        prompt: body.prompt ?? cron.prompt,
        from: Date.now(),
      });
      // A reschedule MOVES `next_due_at`, which decorateTab folds into the nav
      // row as `next_cron` — the `◷ 07:00` in the meta column. Create, enable/
      // disable and delete all re-emit; this branch, the only one that actually
      // changes the time being rendered, did not, so the clock stayed on the old
      // schedule until the 5s poll (indefinitely for a collapsed workspace).
      emitCronTabUpdate(deps, cron.target_pane);
    }
    if (body.enabled !== undefined) {
      // RESUMING re-anchors: a cron paused for a week must not wake up to a
      // week of catch-up it was deliberately not meant to run.
      if (body.enabled && s.countEnabled() >= MAX_ENABLED_CRONS && !cron.enabled)
        return c.json(bad(`too many enabled crons (max ${MAX_ENABLED_CRONS})`), 400);
      s.setEnabled(cron.id, body.enabled, body.enabled ? Date.now() : undefined);
      emitCronTabUpdate(deps, cron.target_pane);
    }
    return c.json(s.getById(cron.id));
  });

  app.delete('/:ref', (c) => {
    const s = store();
    const cron = s?.resolve(c.req.param('ref'));
    if (!s || !cron)
      return c.json({ error: { code: 'not_found', message: 'cron not found' } }, 404);
    s.delete(cron.id);
    emitCronTabUpdate(deps, cron.target_pane);
    return c.body(null, 204);
  });

  // Fire now, ignoring the schedule. This is the affordance a session-scoped
  // harness cron structurally cannot offer: test it before you trust it.
  app.post('/:ref/run', async (c) => {
    const s = store();
    const cron = s?.resolve(c.req.param('ref'));
    if (!deps.scheduler || !cron)
      return c.json({ error: { code: 'not_found', message: 'cron not found' } }, 404);
    const result = await deps.scheduler.runNow(cron.id);
    return c.json({
      ok: result?.outcome !== 'rejected' && !result?.outcome.startsWith('error'),
      ...result,
    });
  });

  return app;
}
