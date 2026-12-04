import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ChatActionStore } from '../../store/ChatActionStore.js';
import { PaneStore } from '../../store/PaneStore.js';
import { recordAudit } from '../audit.js';
import { serviceSecret } from '../service-secrets.js';
import { attributionFor, attributionLine } from './attribution.js';

/**
 * THE TRAYO SLACK BOT (milestone 5).
 *
 * One bot token for the whole team (`MUXPAD_SLACK_BOT_TOKEN`, an `xoxb-`
 * token from the Slack app in docs/team/SETUP.md). Agents call it through
 * `muxpad slack …`; the server holds the token, adds who-sent-it, records a
 * card in the chat and a line in the audit log. NO APPROVAL — posting to
 * Slack is a safe action by decision.
 *
 * The bot can only read and post in channels it has been invited to; that
 * invitation list is the access control, set by humans in Slack.
 */

type Fetch = typeof fetch;

export interface SlackDeps {
  db: Database.Database;
  token?: () => string | null;
  fetch?: Fetch;
}

export function slackToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const t = serviceSecret('MUXPAD_SLACK_BOT_TOKEN', env)?.trim();
  return t ? t : null;
}

export class SlackError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export class SlackBot {
  private readonly f: Fetch;
  constructor(
    private readonly token: string,
    f?: Fetch,
  ) {
    this.f = f ?? fetch;
  }

  async call<T = Record<string, unknown>>(
    method: string,
    body: Record<string, unknown>,
    http: 'POST' | 'GET' = 'POST',
  ): Promise<T> {
    const url = new URL(`https://slack.com/api/${method}`);
    const init: RequestInit = {
      method: http,
      headers: { authorization: `Bearer ${this.token}` },
    };
    if (http === 'GET') {
      for (const [k, v] of Object.entries(body))
        if (v !== undefined) url.searchParams.set(k, String(v));
    } else {
      init.headers = { ...init.headers, 'content-type': 'application/json; charset=utf-8' };
      init.body = JSON.stringify(body);
    }
    const res = await this.f(url, init);
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
    if (!json.ok) throw new SlackError(json.error ?? `http_${res.status}`);
    return json;
  }

  /** `#name` or a bare name → the channel id; ids (C…/G…/D…) pass through. */
  async resolveChannel(ref: string): Promise<string> {
    const r = ref.trim();
    if (/^[CGD][A-Z0-9]{6,}$/.test(r)) return r;
    const name = r.replace(/^#/, '').toLowerCase();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const out = await this.call<{
        channels: { id: string; name: string }[];
        response_metadata?: { next_cursor?: string };
      }>(
        'conversations.list',
        { types: 'public_channel,private_channel', limit: 1000, exclude_archived: true, cursor },
        'GET',
      );
      const hit = out.channels.find((c) => c.name.toLowerCase() === name);
      if (hit) return hit.id;
      cursor = out.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    throw new SlackError('channel_not_found', `no channel named #${name} visible to the bot`);
  }
}

const err = (code: string, message: string, status: 400 | 503 = 400) =>
  ({ body: { error: { code, message } }, status }) as const;

/** Mounted at `/api/slack`. */
export function slackBotRoutes(deps: SlackDeps): Hono {
  const app = new Hono();
  const tokenOf = deps.token ?? (() => slackToken());

  const bot = () => {
    const t = tokenOf();
    return t ? new SlackBot(t, deps.fetch) : null;
  };

  const card = (input: {
    kind: string;
    title: string;
    body?: string | null;
    url?: string | null;
    state: 'sent' | 'failed';
    detail?: string | null;
    ref?: string | null;
  }) => {
    const a = attributionFor(deps.db);
    if (!a.paneId || !new PaneStore(deps.db).getById(a.paneId)) return;
    try {
      new ChatActionStore(deps.db).record({ pane_id: a.paneId, ...input });
    } catch {
      /* a card records an act; it never blocks one */
    }
  };

  app.get('/status', (c) => c.json({ configured: !!tokenOf() }));

  app.use('*', async (c, next) => {
    if (new URL(c.req.url).pathname.endsWith('/status')) return next();
    if (!tokenOf()) {
      const e = err(
        'slack_not_configured',
        'the team Slack bot is not set up on this server (MUXPAD_SLACK_BOT_TOKEN; docs/team/SETUP.md)',
        503,
      );
      return c.json(e.body, e.status);
    }
    return next();
  });

  app.post('/post', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      channel?: string;
      text?: string;
      thread_ts?: string;
    } | null;
    if (!body?.channel || !body.text?.trim()) {
      const e = err('invalid_request', 'channel and text are required');
      return c.json(e.body, e.status);
    }
    const s = bot() as SlackBot;
    const a = attributionFor(deps.db);
    try {
      const channel = await s.resolveChannel(body.channel);
      const out = await s.call<{ channel: string; ts: string }>('chat.postMessage', {
        channel,
        text: body.text,
        ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}),
        // Rendered under the message: who asked for it. `text` stays the
        // plain message so notifications read naturally.
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: body.text } },
          { type: 'context', elements: [{ type: 'mrkdwn', text: `_${attributionLine(a)}_` }] },
        ],
        ...(process.env.MUXPAD_SLACK_CUSTOMIZE === '1' && a.person
          ? { username: a.byPerson ? a.person : `${a.person}'s agent` }
          : {}),
        unfurl_links: false,
      });
      let permalink: string | null = null;
      try {
        permalink = (
          await s.call<{ permalink: string }>(
            'chat.getPermalink',
            { channel: out.channel, message_ts: out.ts },
            'GET',
          )
        ).permalink;
      } catch {
        /* a missing link is not a failed post */
      }
      card({
        kind: 'slack.post',
        title: `Posted to ${body.channel.startsWith('#') ? body.channel : `#${body.channel}`}`,
        body: body.text,
        url: permalink,
        state: 'sent',
        ref: `slack:${out.channel}:${out.ts}`,
      });
      recordAudit(deps.db, {
        verb: 'slack.post',
        target: out.channel,
        detail: { ts: out.ts, thread_ts: body.thread_ts ?? null, chars: body.text.length },
      });
      return c.json({ ok: true, channel: out.channel, ts: out.ts, permalink });
    } catch (e) {
      const code = e instanceof SlackError ? e.code : 'slack_error';
      card({
        kind: 'slack.post',
        title: `Posted to ${body.channel}`,
        body: body.text,
        state: 'failed',
        detail: code,
      });
      recordAudit(deps.db, {
        verb: 'slack.post',
        target: body.channel,
        outcome: 'failed',
        detail: { error: code },
      });
      return c.json({ error: { code, message: slackHint(code) } }, 502);
    }
  });

  app.post('/react', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      channel?: string;
      ts?: string;
      emoji?: string;
    } | null;
    if (!body?.channel || !body.ts || !body.emoji) {
      const e = err('invalid_request', 'channel, ts and emoji are required');
      return c.json(e.body, e.status);
    }
    const s = bot() as SlackBot;
    try {
      const channel = await s.resolveChannel(body.channel);
      await s.call('reactions.add', {
        channel,
        timestamp: body.ts,
        name: body.emoji.replace(/:/g, ''),
      });
      recordAudit(deps.db, {
        verb: 'slack.react',
        target: channel,
        detail: { ts: body.ts, emoji: body.emoji },
      });
      return c.json({ ok: true });
    } catch (e) {
      const code = e instanceof SlackError ? e.code : 'slack_error';
      // Review R1 (C9): a failed reaction is on record too.
      recordAudit(deps.db, {
        verb: 'slack.react',
        target: body.channel,
        outcome: 'failed',
        detail: { error: code },
      });
      return c.json({ error: { code, message: slackHint(code) } }, 502);
    }
  });

  app.get('/read', async (c) => {
    const ref = c.req.query('channel');
    if (!ref) {
      const e = err('invalid_request', 'channel is required');
      return c.json(e.body, e.status);
    }
    const s = bot() as SlackBot;
    try {
      const channel = await s.resolveChannel(ref);
      const thread = c.req.query('thread_ts');
      const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 200);
      const since = c.req.query('oldest');
      const out = await s.call<{ messages: unknown[] }>(
        thread ? 'conversations.replies' : 'conversations.history',
        { channel, limit, ...(thread ? { ts: thread } : {}), ...(since ? { oldest: since } : {}) },
        'GET',
      );
      return c.json({ channel, messages: out.messages });
    } catch (e) {
      const code = e instanceof SlackError ? e.code : 'slack_error';
      return c.json({ error: { code, message: slackHint(code) } }, 502);
    }
  });

  app.get('/channels', async (c) => {
    const s = bot() as SlackBot;
    try {
      // Review R1 (C10): every page, the same way resolveChannel walks them.
      const all: { id: string; name: string; is_member: boolean }[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const out = await s.call<{
          channels: { id: string; name: string; is_member: boolean }[];
          response_metadata?: { next_cursor?: string };
        }>(
          'conversations.list',
          { types: 'public_channel,private_channel', limit: 1000, exclude_archived: true, cursor },
          'GET',
        );
        all.push(...out.channels);
        cursor = out.response_metadata?.next_cursor || undefined;
        if (!cursor) break;
      }
      return c.json({
        channels: all.map((ch) => ({ id: ch.id, name: ch.name, member: ch.is_member })),
      });
    } catch (e) {
      const code = e instanceof SlackError ? e.code : 'slack_error';
      return c.json({ error: { code, message: slackHint(code) } }, 502);
    }
  });

  return app;
}

/** What to tell an agent about the common Slack refusals. */
export function slackHint(code: string): string {
  switch (code) {
    case 'not_in_channel':
      return 'the bot is not in that channel — a human must /invite the bot there';
    case 'channel_not_found':
      return 'no such channel visible to the bot (private channels need an /invite)';
    case 'missing_scope':
      return 'the Slack app lacks a scope for this — see docs/team/SETUP.md (Slack bot scopes)';
    case 'invalid_auth':
    case 'not_authed':
    case 'token_revoked':
      return 'the bot token is invalid or revoked — an admin must update MUXPAD_SLACK_BOT_TOKEN';
    case 'ratelimited':
      return 'Slack rate-limited the bot; wait a minute and retry once';
    default:
      return `Slack refused: ${code}`;
  }
}
