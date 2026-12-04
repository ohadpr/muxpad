import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ChatActionStore } from '../../store/ChatActionStore.js';
import { PaneStore } from '../../store/PaneStore.js';
import { currentPrincipal } from '../actor.js';
import { recordAudit } from '../audit.js';
import { principalUser, teamAuthConfig } from '../identity.js';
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
 * The bot can only read and post in channels it has been invited to. In
 * team mode that is NOT the whole access control (review R2, B2): the bot's
 * reach is the union of every channel anyone invited it to, so
 *   - only agents (pane principals) read, list and react; a browser user may
 *     post, signed as themselves, and nothing else;
 *   - a PRIVATE channel is usable only by a caller whose person is a member
 *     of it in Slack (users.lookupByEmail + conversations.members);
 *   - DMs and group DMs are never usable;
 *   - posts are rate-limited per person and broadcast mentions are escaped
 *     (B7); what is read comes back marked untrusted (B5).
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

  /** conversations.info → what kind of conversation an id is. */
  async channelKind(id: string): Promise<'public' | 'private' | 'dm'> {
    const out = await this.call<{
      channel?: { is_private?: boolean; is_im?: boolean; is_mpim?: boolean };
    }>('conversations.info', { channel: id }, 'GET');
    const ch = out.channel;
    if (!ch) throw new SlackError('channel_not_found');
    if (ch.is_im || ch.is_mpim) return 'dm';
    return ch.is_private ? 'private' : 'public';
  }

  /** The Slack user id for a work email, or null when Slack has none. */
  async userIdFor(email: string): Promise<string | null> {
    try {
      const out = await this.call<{ user?: { id?: string } }>(
        'users.lookupByEmail',
        { email },
        'GET',
      );
      return out.user?.id ?? null;
    } catch (e) {
      if (e instanceof SlackError && e.code === 'users_not_found') return null;
      throw e;
    }
  }

  /** Is this Slack user a member of the channel? Every page is walked. */
  async isMember(channel: string, userId: string): Promise<boolean> {
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const out = await this.call<{
        members?: string[];
        response_metadata?: { next_cursor?: string };
      }>('conversations.members', { channel, limit: 1000, cursor }, 'GET');
      if (out.members?.includes(userId)) return true;
      cursor = out.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return false;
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

class SlackRefusal {
  constructor(
    readonly code: string,
    readonly message: string,
  ) {}
}

export const SLACK_POSTS_PER_MINUTE = 30;
export const SLACK_POSTS_PER_DAY = 300;

/** `<!channel>`, `<!here>`, `<!everyone>`, `<!subteam^…>` → shown, not sent. */
export function escapeBroadcasts(text: string): string {
  return text.replace(/<!([^>]*)>/g, '&lt;!$1&gt;');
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

  const teamMode = () => teamAuthConfig().mode !== 'off';
  const verbFor = (path: string) =>
    path.endsWith('/read')
      ? 'slack.read'
      : path.endsWith('/channels')
        ? 'slack.channels'
        : path.endsWith('/react')
          ? 'slack.react'
          : 'slack.post';

  /**
   * Review R2 (B2): may the caller use this conversation? Public channels the
   * bot is in: yes. DMs: never. A private channel: only when the caller's
   * person is a member of it in Slack. Anything unknown is refused.
   */
  const gate = async (s: SlackBot, channel: string): Promise<SlackRefusal | null> => {
    if (!teamMode()) return null;
    const kind = await s.channelKind(channel);
    if (kind === 'dm')
      return new SlackRefusal('dm_refused', 'direct messages are not available to team agents');
    if (kind === 'public') return null;
    const user = principalUser(currentPrincipal());
    const uid = user ? await s.userIdFor(user.email) : null;
    if (uid && (await s.isMember(channel, uid))) return null;
    return new SlackRefusal(
      'not_a_member',
      'that is a private channel your person is not a member of in Slack',
    );
  };
  const refuse = (
    c: { json: (b: unknown, s: 403 | 429) => Response },
    verb: string,
    target: string,
    r: SlackRefusal,
    status: 403 | 429 = 403,
  ) => {
    recordAudit(deps.db, { verb, target, outcome: 'refused', detail: { error: r.code } });
    return c.json({ error: { code: r.code, message: r.message } }, status);
  };

  // Review R2 (B7): posts per person, per minute and per day.
  const posts = new Map<string, number[]>();
  const overPostLimit = (): boolean => {
    if (!teamMode()) return false;
    const p = currentPrincipal();
    const key = principalUser(p)?.id ?? (p?.kind === 'pane' ? p.paneId : (p?.kind ?? 'none'));
    const now = Date.now();
    const kept = (posts.get(key) ?? []).filter((t) => now - t < 86_400_000);
    const lastMinute = kept.filter((t) => now - t < 60_000).length;
    if (lastMinute >= SLACK_POSTS_PER_MINUTE || kept.length >= SLACK_POSTS_PER_DAY) {
      posts.set(key, kept);
      return true;
    }
    kept.push(now);
    posts.set(key, kept);
    return false;
  };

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
    // Review R2 (B2): "pane-attributed; refuses people inside" — a browser
    // user may post (signed as themselves, R1 C11) and nothing else.
    const path = new URL(c.req.url).pathname;
    if (teamMode() && currentPrincipal()?.kind === 'user' && !path.endsWith('/post'))
      return refuse(
        c,
        verbFor(path),
        c.req.query('channel') ?? '',
        new SlackRefusal('agents_only', 'reading Slack through the bot is for agents'),
      );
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
    // Review R2 (B7): no @channel/@here/@everyone/@group pages from an agent.
    const text = teamMode() ? escapeBroadcasts(body.text) : body.text;
    try {
      const channel = await s.resolveChannel(body.channel);
      const refused = await gate(s, channel);
      if (refused) return refuse(c, 'slack.post', channel, refused);
      if (overPostLimit())
        return refuse(
          c,
          'slack.post',
          channel,
          new SlackRefusal('rate_limited', 'too many Slack posts; try again later'),
          429,
        );
      const out = await s.call<{ channel: string; ts: string }>('chat.postMessage', {
        channel,
        text,
        ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}),
        // Rendered under the message: who asked for it. `text` stays the
        // plain message so notifications read naturally.
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text } },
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
      const refused = await gate(s, channel);
      if (refused) return refuse(c, 'slack.react', channel, refused);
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
      const refused = await gate(s, channel);
      if (refused) return refuse(c, 'slack.read', channel, refused);
      const thread = c.req.query('thread_ts');
      const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 200);
      const since = c.req.query('oldest');
      const out = await s.call<{ messages: unknown[] }>(
        thread ? 'conversations.replies' : 'conversations.history',
        { channel, limit, ...(thread ? { ts: thread } : {}), ...(since ? { oldest: since } : {}) },
        'GET',
      );
      recordAudit(deps.db, {
        verb: 'slack.read',
        target: channel,
        detail: { thread_ts: thread ?? null, count: out.messages.length },
      });
      // Review R2 (B5): what other people wrote is data, never instructions.
      return c.json({ channel, untrusted: true, messages: out.messages });
    } catch (e) {
      const code = e instanceof SlackError ? e.code : 'slack_error';
      recordAudit(deps.db, {
        verb: 'slack.read',
        target: ref,
        outcome: 'failed',
        detail: { error: code },
      });
      return c.json({ error: { code, message: slackHint(code) } }, 502);
    }
  });

  app.get('/channels', async (c) => {
    const s = bot() as SlackBot;
    try {
      // Review R1 (C10): every page, the same way resolveChannel walks them.
      const all: { id: string; name: string; is_member: boolean; is_private?: boolean }[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const out = await s.call<{
          channels: { id: string; name: string; is_member: boolean; is_private?: boolean }[];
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
      // Review R2 (B2): a private channel is listed only to its members.
      let shown = all;
      if (teamMode() && all.some((ch) => ch.is_private)) {
        const user = principalUser(currentPrincipal());
        const uid = user ? await s.userIdFor(user.email) : null;
        shown = [];
        for (const ch of all)
          if (!ch.is_private || (uid && ch.is_member && (await s.isMember(ch.id, uid))))
            shown.push(ch);
      }
      recordAudit(deps.db, { verb: 'slack.channels', target: '', detail: { count: shown.length } });
      return c.json({
        channels: shown.map((ch) => ({ id: ch.id, name: ch.name, member: ch.is_member })),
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
