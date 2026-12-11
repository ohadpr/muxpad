import type Database from 'better-sqlite3';
import { isBackendId } from '../agent-runner/protocol.js';
import { LOCAL_NODE_ID } from '../store/NodeStore.js';

/**
 * WHAT A HOST MAY ASK THIS SERVER TO DO.
 *
 * An agent in a remote pane runs the same in-pane CLI as a local one —
 * `muxpad card`, `muxpad say`, `muxpad agent send` — and every one of those is
 * an HTTP call to the server. The host cannot dial this machine, so the call
 * rides up the link and is answered here.
 *
 * ── THIS IS NOT "THE SERVER'S API", AND THAT IS THE WHOLE POINT ───────────
 *
 * The first design said the host would open a stream carrying "one HTTP
 * request/response" against the server's own app. A trust review priced that
 * at code execution on this machine in a single request, and it was right:
 * `POST /api/tabs/:id/panes` takes a `startup_cmd` from the body, `/api/apps`
 * autostarts a command every boot, `/api/crons` survives reboots,
 * `POST /api/publish {path}` would put `~/.ssh` and `~/.muxpad/api-secret` on
 * the public internet, and `/api/panes/:id/input` types into live terminals on
 * the user's desk. A host that is a shared VM administered by other people
 * must not be one request away from any of that.
 *
 * So the surface is an ALLOWLIST OF SHAPES, not a path filter:
 *
 *  1. The method and path must match one of the patterns below, exactly.
 *  2. Every id in the path is validated against its own charset and then the
 *     path is REBUILT from the captures. The host's string never reaches the
 *     router, so traversal (`../`), query strings and encoded separators
 *     cannot survive the trip.
 *  3. Every id must belong to THIS host. The principal is the link object —
 *     `nodeId` is what this server dialled, not something the host said. The
 *     earlier version of this check read `x-muxpad-node-id`, a header nothing
 *     wrote and a host could have shaped.
 *  4. Only then is the reconstructed request dispatched, with headers we
 *     build ourselves.
 *
 * Anything else is 404 with no detail — a host learns nothing about what
 * exists here from being refused.
 */

/** One allowed shape: a method, a path pattern, and what each capture is. */
interface Allowed {
  // PATCH joined the set for `muxpad cron pause|resume`, which is the only
  // PATCH a host may make and is narrowed to `{enabled}` by its own rebuild.
  // `dispatch` passes the method through verbatim, so nothing else changed.
  method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  /** Captures are named by what they must be, which is what gets checked. */
  pattern: RegExp;
  /** `tab` / `pane` must be owned by the calling host; `name` is just a label. */
  parts: Array<'tab' | 'pane' | 'name' | 'cron'>;
  /** Rebuild the path from validated captures. */
  rebuild: (c: string[]) => string;
  /**
   * The ONE query string this shape may carry, rebuilt verbatim.
   *
   * A query is normally a refusal (see `handle`), because it is free text that
   * survives the path rebuild. Naming the exact permitted value keeps that
   * property: the host's string is compared and then thrown away, never
   * parsed and never passed on.
   */
  query?: string;
  /**
   * Rebuild a VARIABLE query from validated parts — same discipline as
   * `rebuildBody`, for the shapes whose caller identity travels in the query
   * rather than the path.
   *
   * `query` above names ONE literal and is right for a constant. The Slack
   * routes take `?pane=…&key=…`, which is neither constant nor skippable:
   * without it the route answers "requires a caller pane". So the host's
   * query is PARSED, the pane is checked to be one of this host's, the key is
   * charset-checked, and a NEW string is built from those two values. The
   * host's own string is discarded exactly as its path and body are.
   *
   * `null` is a refusal.
   */
  rebuildQuery?: (query: string | null, ctx: BodyContext) => string | null;
  /**
   * Trim the ANSWER before it goes back, for a shape whose route knows more
   * than the caller should.
   *
   * Absent means the body rides back as the route wrote it, which is right
   * for every shape whose answer is already scoped to the thing asked for.
   */
  filterResponse?: (body: string, ctx: BodyContext) => string;
  /**
   * Rebuild the BODY, for a shape where the body is not free text.
   *
   * Absent means the body rides through as sent, which is right for the two
   * places where arbitrary content IS the feature — a card's markup and a
   * message's text. Present means the host's JSON never reaches the router:
   * named fields are validated and a new object is built from them, same
   * discipline as the path. `null` is a refusal.
   */
  rebuildBody?: (raw: string | undefined, ctx: BodyContext) => string | null;
}

/** What a body rebuilder may consult. The principal is not negotiable. */
interface BodyContext {
  nodeId: string;
  /** Does this pane live on the calling host? */
  paneIsOurs: (paneId: string) => boolean;
  /** Does this workspace hold any pane of the calling host's? */
  workspaceIsOurs: (workspaceId: string) => boolean;
}

/** Ids are ULIDs/ULID-ish; a card name is the CLI's own charset. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CARD_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * `?pane=…&key=…`, rebuilt.
 *
 * The pane must be ONE OF THIS HOST'S — the same rule every id in a path
 * obeys, and the reason a VM cannot act as a chat on the mini. The key is a
 * server-minted proof for that pane; it is charset-checked and copied, never
 * interpreted here, and the server verifies it properly.
 */
const callerQuery = (query: string | null, ctx: BodyContext): string | null => {
  if (!query) return null;
  const p = new URLSearchParams(query);
  const pane = p.get('pane');
  const key = p.get('key');
  if (!pane || !key) return null;
  if (!ID.test(pane) || !/^[A-Za-z0-9_.:-]{1,256}$/.test(key)) return null;
  if (!ctx.paneIsOurs(pane)) return null;
  // Built fresh, in a fixed order, from two checked values.
  return `pane=${encodeURIComponent(pane)}&key=${encodeURIComponent(key)}`;
};

/**
 * `?pane=…&key=…` PLUS the named parameters a particular read needs.
 *
 * The caller rebuild above carries two values and drops everything else,
 * which is right for `channels` (it takes nothing) and wrong for every other
 * read: `slack read` needs its channel, `users` a name, `thread` a ts. With
 * their parameters dropped they could not have worked even if they had been
 * listed — and they were not listed, so a chat on the VM got a flat 404 from
 * the relay: "muxpad's Slack connection can only list channels and post. It
 * can't look up people or read messages."
 *
 * Each name is still declared here, checked, and rebuilt in a fixed order.
 * Nothing travels that this list does not name.
 */
const callerQueryWith =
  (names: readonly string[]) =>
  (query: string | null, ctx: BodyContext): string | null => {
    const caller = callerQuery(query, ctx);
    if (!caller) return null;
    const p = new URLSearchParams(query ?? '');
    const extra: string[] = [];
    for (const n of names) {
      const v = p.get(n);
      if (v === null) continue;
      // One line of printable text. A Slack ref, a ts, a limit or a search
      // phrase all fit; a newline or a 10KB blob is not one of those.
      // A code-point test, not a regex: biome refuses control characters in
      // a character class, and the question here is exactly about them.
      if (v.length > 300 || [...v].some((c) => c.charCodeAt(0) < 0x20)) return null;
      extra.push(`${n}=${encodeURIComponent(v)}`);
    }
    return extra.length ? `${caller}&${extra.join('&')}` : caller;
  };

/**
 * A Slack WRITE body, rebuilt field by field.
 *
 * These carry the caller in the BODY rather than the query (routes/slack.ts
 * parses `pane`/`key` from the JSON), so the caller check that `callerQuery`
 * does for the reads has to happen here — same rule, same reason: the pane
 * must be one of THIS host's, or a VM could act as a chat on the mac.
 *
 * Everything else is named explicitly. `text` is the message a person will
 * read, so it is length-capped and otherwise untouched; the rest are Slack
 * refs and timestamps.
 */
const slackWriteBody =
  (names: readonly string[]) =>
  (raw: string | undefined, ctx: BodyContext): string | null => {
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(raw ?? '{}') as Record<string, unknown>;
    } catch {
      return null;
    }
    const pane = v.pane;
    const key = v.key;
    if (typeof pane !== 'string' || !ID.test(pane) || !ctx.paneIsOurs(pane)) return null;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(key)) return null;
    const out: Record<string, unknown> = { pane, key };
    for (const n of names) {
      const value = v[n];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value) return null;
      // A Slack message can be long; anything beyond this is not a message.
      if (value.length > (n === 'text' ? 12_000 : 300)) return null;
      out[n] = value;
    }
    return JSON.stringify(out);
  };

/**
 * `slack.upload` carries FILE BYTES, so it cannot use {@link slackWriteBody}:
 * that caps every field but `text` at 300 characters, and base64 of even a
 * small screenshot is hundreds of kilobytes. A separate rule rather than a
 * looser shared one — the cap is what stops this shape being a way to push an
 * arbitrary megabyte payload at the Mac, and widening it for everything to
 * admit one field would have given that up for `ref` and `filename` too.
 *
 * The ceiling is the ROUTE'S OWN (`content: z.string().max(13981016)`), so the
 * relay refuses what the route would refuse rather than forwarding a body that
 * is going to 400 at the far end.
 */
const slackUploadBody = (raw: string | undefined, ctx: BodyContext): string | null => {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw ?? '{}') as Record<string, unknown>;
  } catch {
    return null;
  }
  const pane = v.pane;
  const key = v.key;
  if (typeof pane !== 'string' || !ID.test(pane) || !ctx.paneIsOurs(pane)) return null;
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(key)) return null;
  const str = (x: unknown, max: number): string | null =>
    typeof x === 'string' && x.length > 0 && x.length <= max ? x : null;
  const ref = str(v.ref, 300);
  const filename = str(v.filename, 200);
  // Base64 and nothing else. The route hands this straight to the broker,
  // which decodes it: a charset test here means a body that is not base64
  // never travels at all.
  const content =
    typeof v.content === 'string' &&
    v.content.length > 0 &&
    v.content.length <= 13_981_016 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(v.content)
      ? v.content
      : null;
  if (!ref || !filename || !content) return null;
  const out: Record<string, unknown> = { pane, key, ref, filename, content };
  // AN EMPTY CAPTION IS A CAPTION. The CLI sends `text: ""` whenever `--text`
  // is omitted, and both the route and the broker accept it — but `str()`
  // requires a non-empty string, so every captionless upload from a host was
  // refused here and answered 404. That is the common case: `muxpad slack
  // upload #room shot.png`.
  if (typeof v.text === 'string') {
    if (v.text.length > 35_000) return null;
    out.text = v.text;
  } else if (v.text !== undefined) return null;
  if (v.thread_ts !== undefined) {
    const ts = str(v.thread_ts, 300);
    if (!ts) return null;
    out.thread_ts = ts;
  }
  return JSON.stringify(out);
};

const ALLOWED: Allowed[] = [
  // ── which install am I talking to ───────────────────────────────────────
  //
  // `muxpad slack post` picks the personal broker or the team bot by asking
  // `/api/health` for `mode` (scripts/muxpad, muxpad_server_mode). A relay
  // that 404s that probe makes every remote chat fall back to PERSONAL — on a
  // team server, the arm with no broker behind it. It needs no caller: the
  // route is auth-exempt on the server too, for the same reason.
  {
    method: 'GET',
    pattern: /^\/api\/health$/,
    parts: [],
    rebuild: () => '/api/health',
  },
  // ── muxpad slack ────────────────────────────────────────────────────────
  //
  // WITHOUT THESE, "Slack only from the Trayo VM" IS UNREACHABLE. The policy
  // scopes Slack to the VM and this allowlist had no `/api/slack` shape at
  // all, so the one machine allowed to use Slack was the one machine that
  // could not reach it: `muxpad slack channels` on the VM died with an empty
  // error, twice, which is how it was found.
  //
  // AND THEN THE MERGE DELETED ALL THREE — the fork had no personal Slack, so
  // its side of this file simply did not have them, and nothing conflicted.
  // Restored, with the story, because deleting them is the kind of change
  // that looks like tidying.
  //
  // READS AND THE APPROVAL POLL ONLY, deliberately. A write (`post`, `dm`,
  // `upload`, `edit`, `unpost`, `react`) is a separate decision with a
  // separate body to rebuild, and adding six of them untested in one go is
  // how an allowlist stops being one. They are listed in the runbook.
  //
  // What a VM gains from these: it can list channels and read the status of
  // an approval it asked for. Every one of them still goes through the
  // broker and the host policy, and the pane in the query must be its own.
  // On a TEAM host they simply 404 — the personal routes are not mounted.
  // ── THE TWO WRITES THAT MAKE SLACK USABLE AT ALL ────────────────────
  //
  // "READS AND THE APPROVAL POLL ONLY" was the right rule when the relay had
  // no body rebuild to hand and six verbs would have been added untested in
  // one go. It is the wrong rule as a permanent state: the policy puts Slack
  // ON the VM, so a machine that can read every channel and send nothing is
  // a machine that cannot use Slack. Reported from exactly there, after
  // `muxpad slack post @dana` resolved the user and then died:
  // `/api/slack/dm (HTTP 404)`.
  //
  // Only `post` and `dm` — the two the owner actually hit. `unpost`, `edit`,
  // `react` and `upload` stay out until something needs them, for the reason
  // the original comment gives.
  //
  // THE AUTHORISATION IS UNCHANGED AND IS NOT HERE. Every one of these still
  // reaches the broker, still meets the connector policy, and still needs a
  // passkey approval or a live grant. This gate only decides what may be
  // CARRIED, and it carries a rebuilt body naming one field at a time.
  {
    method: 'POST',
    pattern: /^\/api\/slack\/post$/,
    parts: [],
    rebuild: () => '/api/slack/post',
    rebuildBody: slackWriteBody(['ref', 'text', 'thread_ts']),
  },
  {
    method: 'POST',
    pattern: /^\/api\/slack\/dm$/,
    parts: [],
    rebuild: () => '/api/slack/dm',
    rebuildBody: slackWriteBody(['user']),
  },
  // ── AND THE FOUR THAT WERE STILL OUT ────────────────────────────────
  //
  // "`unpost`, `edit`, `react` and `upload` stay out until something needs
  // them" — something did. Asked to send an image to a test channel, a VM
  // chat ran `muxpad slack upload` twice and got
  // `curl: (56) Recv failure: Connection reset by peer`, read the channel
  // after each attempt to check, and concluded the upload route was broken.
  // It was not: the route was simply not carried, and a shape this gate does
  // not name never reaches the Mac at all.
  //
  // All four now, rather than one more at a time. The original caution was
  // about adding six untested bodies in one go; each of these has a body rule
  // naming one field at a time and a test for what it refuses.
  {
    method: 'POST',
    pattern: /^\/api\/slack\/upload$/,
    parts: [],
    rebuild: () => '/api/slack/upload',
    // Its own rule: see slackUploadBody. The shared one caps at 300 bytes.
    rebuildBody: slackUploadBody,
  },
  {
    method: 'POST',
    pattern: /^\/api\/slack\/react$/,
    parts: [],
    rebuild: () => '/api/slack/react',
    rebuildBody: slackWriteBody(['ref', 'ts', 'name', 'operation']),
  },
  {
    method: 'POST',
    pattern: /^\/api\/slack\/edit$/,
    parts: [],
    rebuild: () => '/api/slack/edit',
    rebuildBody: slackWriteBody(['ref', 'ts', 'text']),
  },
  {
    // `channel`, not `ref` — this one route names it that way, and a rebuild
    // that guessed `ref` would forward a body with the field missing.
    method: 'POST',
    pattern: /^\/api\/slack\/unpost$/,
    parts: [],
    rebuild: () => '/api/slack/unpost',
    rebuildBody: slackWriteBody(['channel', 'ts']),
  },
  // ── THE REST OF THE READS ───────────────────────────────────────────
  //
  // `channels` alone was never enough to use Slack from the machine Slack is
  // scoped to: finding a person needs `users`, and reading a channel needs
  // `read`. Without them a VM chat could list rooms and post into them, and
  // nothing else — which is how an agent ended up asking its owner to paste
  // a colleague's member ID by hand.
  //
  // Still READS ONLY. A write has a body to rebuild and is a separate
  // decision; that rule is unchanged.
  {
    method: 'GET',
    pattern: /^\/api\/slack\/read$/,
    parts: [],
    rebuild: () => '/api/slack/read',
    rebuildQuery: callerQueryWith(['ref', 'limit', 'oldest']),
  },
  {
    method: 'GET',
    pattern: /^\/api\/slack\/users$/,
    parts: [],
    rebuild: () => '/api/slack/users',
    rebuildQuery: callerQueryWith(['name']),
  },
  {
    method: 'GET',
    pattern: /^\/api\/slack\/search$/,
    parts: [],
    rebuild: () => '/api/slack/search',
    rebuildQuery: callerQueryWith(['q', 'limit']),
  },
  {
    method: 'GET',
    pattern: /^\/api\/slack\/thread$/,
    parts: [],
    rebuild: () => '/api/slack/thread',
    rebuildQuery: callerQueryWith(['ref', 'ts', 'limit', 'cursor']),
  },
  {
    method: 'GET',
    pattern: /^\/api\/slack\/channels$/,
    parts: [],
    rebuild: () => '/api/slack/channels',
    rebuildQuery: callerQuery,
  },
  {
    method: 'GET',
    pattern: /^\/api\/slack\/requests\/([^/]+)$/,
    parts: ['name'],
    rebuild: ([id]) => `/api/slack/requests/${id}`,
    rebuildQuery: callerQuery,
  },
  {
    method: 'GET',
    pattern: /^\/api\/slack\/approvals$/,
    parts: [],
    rebuild: () => '/api/slack/approvals',
    rebuildQuery: callerQuery,
  },
  // ── muxpad card ─────────────────────────────────────────────────────────
  {
    method: 'GET',
    pattern: /^\/api\/tabs\/([^/]+)\/cards$/,
    parts: ['tab'],
    rebuild: ([t]) => `/api/tabs/${t}/cards`,
  },
  {
    method: 'GET',
    pattern: /^\/api\/tabs\/([^/]+)\/cards\/([^/]+)$/,
    parts: ['tab', 'name'],
    rebuild: ([t, n]) => `/api/tabs/${t}/cards/${n}`,
  },
  {
    method: 'PUT',
    pattern: /^\/api\/tabs\/([^/]+)\/cards\/([^/]+)$/,
    parts: ['tab', 'name'],
    rebuild: ([t, n]) => `/api/tabs/${t}/cards/${n}`,
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/tabs\/([^/]+)\/cards\/([^/]+)$/,
    parts: ['tab', 'name'],
    rebuild: ([t, n]) => `/api/tabs/${t}/cards/${n}`,
  },
  // ── muxpad say ──────────────────────────────────────────────────────────
  //
  // The key is not a secret (anything running as this user can read the file);
  // it is what makes text that MENTIONS the marker distinguishable from an
  // invocation of it. No id, so nothing to scope.
  {
    method: 'GET',
    pattern: /^\/api\/say\/key$/,
    parts: [],
    rebuild: () => '/api/say/key',
  },
  // ── muxpad agent send ───────────────────────────────────────────────────
  //
  // Host-scoped by rule, not by accident: a VM chat may message VM panes and
  // no others. See the host-scoping principle — a compromised host cannot
  // reach another machine's chats by design rather than by a check.
  {
    method: 'POST',
    pattern: /^\/api\/agent-sessions\/([^/]+)\/send$/,
    parts: ['pane'],
    rebuild: ([p]) => `/api/agent-sessions/${p}/send`,
    /**
     * ── `from_pane` IS PROVENANCE, SO IT IS CHECKED LIKE ONE ──────────────
     *
     * This shape had no rebuild at all: the target pane was checked by
     * `parts`, and the BODY travelled whole. `from_pane` says who is sending,
     * the route records it in `inbound_messages`, and `directingOrigin` reads
     * that to decide whose privilege a chat is acting under — so a host could
     * name a LOCAL pane and launder itself into local privilege. Reported by
     * an adversarial review with a reproduction: one forged send flipped
     * `mayPaneUse('slack', vmPane)` from refused to allowed.
     *
     * A host may say a message came from one of ITS OWN panes, which is the
     * true case (one VM chat messaging another). It may not say it came from
     * this machine's.
     */
    rebuildBody: (raw, ctx) => {
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(raw ?? '{}') as Record<string, unknown>;
      } catch {
        return null;
      }
      const text = v.text;
      if (typeof text !== 'string' || !text || text.length > 100_000) return null;
      const out: Record<string, unknown> = { text };
      if (v.from_pane !== undefined) {
        const from = v.from_pane;
        if (typeof from !== 'string' || !ID.test(from) || !ctx.paneIsOurs(from)) return null;
        out.from_pane = from;
      }
      return JSON.stringify(out);
    },
  },
  // ── muxpad agent new ────────────────────────────────────────────────────
  //
  // A chat that cannot delegate is half a chat, and a sub-chat of a VM chat
  // belongs on the VM — which is now what happens without being asked, because
  // `nodeForBootstrap` inherits the parent's machine.
  //
  // THE BODY IS REBUILT, and this is the shape that most needs it. The route
  // itself is already the careful one — it takes no `startup_cmd` and no
  // command of any kind, and gates `model` against a charset precisely because
  // it is baked into a shell string. What a rebuild adds is that a field
  // nobody audited cannot arrive at all, today or after someone extends the
  // route: only the six below survive.
  {
    method: 'POST',
    pattern: /^\/api\/tabs$/,
    parts: [],
    rebuild: () => '/api/tabs',
    rebuildBody: (raw, ctx) => {
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(raw ?? '{}') as Record<string, unknown>;
      } catch {
        return null;
      }
      // THE PARENT IS THE AUTHORISATION. A host may spawn a worker FROM one of
      // its own chats, which is also what pins the new pane to that machine —
      // without it the workspace default decides, and a host could get a pane
      // on the mac by naming a workspace.
      const parent = v.spawned_by_pane;
      if (typeof parent !== 'string' || !ID.test(parent) || !ctx.paneIsOurs(parent)) return null;
      const str = (x: unknown, re: RegExp): string | undefined =>
        typeof x === 'string' && re.test(x) ? x : undefined;
      const out: Record<string, unknown> = {
        bootstrap: 'agent',
        spawned_by_pane: parent,
        // Belt and braces with nodeForBootstrap's inheritance: say it outright,
        // so this cannot start landing elsewhere if that rule is ever relaxed.
        node_id: ctx.nodeId,
      };
      // Enum-valued, so an exact membership test rather than a charset —
      // and ONE list, shared with the runner's own allowlist, because a value
      // this gate forgets is a backend a remote host silently cannot launch.
      if (isBackendId(v.backend)) out.backend = v.backend;
      if (v.mode === 'chat' || v.mode === 'agent') out.mode = v.mode;
      const model = str(v.model, /^[A-Za-z0-9._[\]-]{1,64}$/);
      if (model) out.model = model;
      // A tab label. Length-capped and stripped of control characters — it is
      // rendered in the rail and nothing else.
      if (typeof v.name === 'string' && v.name.trim())
        // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
        out.name = v.name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
      // The worker's directory ON ITS OWN MACHINE. Absolute only; it is the
      // host choosing a path on its own disk, which is not an escalation, and
      // a relative one would be resolved against whatever cwd ptyd has.
      // Absolute, printable, bounded. The NUL and the control range are
      // excluded by the positive class rather than by a negated one, so the
      // rule reads as "what a path may contain".
      const cwd = str(v.cwd, /^\/[\x20-\x7e\u00a0-\uffff]{0,512}$/);
      if (cwd) out.cwd = cwd;
      // Plain booleans scoped to the verified parent on this host: lets
      // `muxpad agent new --name=…` reuse and `--force` work from remote hosts.
      if (v.reuse_named === true) out.reuse_named = true;
      if (v.force === true) out.force = true;
      return JSON.stringify(out);
    },
  },
  // ── muxpad cron ─────────────────────────────────────────────────────────
  //
  // "Make sure that chats on the VM can use cron, because that is very
  // limiting right now." They could not: `/api/crons` had no shape here, so
  // every `muxpad cron` from a VM chat died the same way Slack did — a flat
  // 404 from a route that exists and was simply not carried.
  //
  // ── WHAT A HOST MAY SCHEDULE, AND WHAT IT MAY NOT ───────────────────────
  //
  // A cron is a PROMPT THAT RUNS LATER, unattended, on a machine. So the gate
  // is ownership of the thing it fires into:
  //
  //  · `target_kind: 'pane'` ONLY, with `target_pane` a pane of this host's.
  //    A chat scheduling itself is the case asked for and the one that can be
  //    checked exactly.
  //  · `new-tab` is REFUSED. The fired tab's machine is decided by the
  //    workspace, not by the asker, so a VM cron would quietly spawn a pane on
  //    the Mac at 7am with a prompt nobody re-read. That is a different
  //    decision with a different gate, and it is not this one.
  //  · `result_tab` is dropped rather than forwarded: it names where the
  //    ANSWER goes, and a host naming a chat it does not own would post into
  //    it. A host's cron reports into the pane it ran in.
  //
  // The LIST is filtered to this host's own crons on the way back. Without
  // that, `muxpad cron list` on the VM would read every prompt the owner has
  // scheduled on the Mac — the prompts are the content, and that is a leak in
  // the direction that matters.
  {
    method: 'POST',
    pattern: /^\/api\/crons$/,
    parts: [],
    rebuild: () => '/api/crons',
    rebuildBody: (raw, ctx) => {
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(raw ?? '{}') as Record<string, unknown>;
      } catch {
        return null;
      }
      const pane = v.target_pane;
      if (v.target_kind !== 'pane') return null;
      if (typeof pane !== 'string' || !ID.test(pane) || !ctx.paneIsOurs(pane)) return null;
      const str = (x: unknown, re: RegExp): string | undefined =>
        typeof x === 'string' && re.test(x) ? x : undefined;
      const out: Record<string, unknown> = { target_kind: 'pane', target_pane: pane };
      const name = str(v.name, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
      const schedule =
        typeof v.schedule === 'string' && v.schedule.length <= 200 ? v.schedule : undefined;
      const prompt =
        typeof v.prompt === 'string' && v.prompt.length > 0 && v.prompt.length <= 8000
          ? v.prompt
          : undefined;
      if (!name || !schedule || !prompt) return null;
      out.name = name;
      out.schedule = schedule;
      out.prompt = prompt;
      // IANA zone names only — it is handed to a date library, not a shell.
      const tz = str(v.tz, /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/);
      if (tz) out.tz = tz;
      for (const [key, allowed] of [
        ['catchup', ['once', 'skip', 'all']],
        ['overlap', ['skip', 'queue']],
        ['on_context', ['fire', 'compact-first', 'rotate', 'skip']],
      ] as const)
        if (typeof v[key] === 'string' && (allowed as readonly string[]).includes(v[key] as string))
          out[key] = v[key];
      if (
        typeof v.quiet_mins === 'number' &&
        Number.isInteger(v.quiet_mins) &&
        v.quiet_mins >= 0 &&
        v.quiet_mins <= 1440
      )
        out.quiet_mins = v.quiet_mins;
      if (typeof v.once === 'boolean') out.once = v.once;
      return JSON.stringify(out);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/crons$/,
    parts: [],
    rebuild: () => '/api/crons',
    /**
     * FAILS CLOSED, and that is the whole point of writing it this way.
     *
     * The first version looked for `{crons: [...]}` and returned the body
     * UNCHANGED when it did not find it. The route answers with a bare array
     * (`c.json(s.list())`), so the filter matched nothing and forwarded every
     * cron the owner has — caught by running `muxpad cron list` on the VM and
     * reading the Mac's own jobs back.
     *
     * A filter that does not understand a body must not hand that body on. An
     * unexpected shape now yields an empty list: the cost of being wrong is a
     * host that sees nothing, instead of a host that sees everything.
     */
    filterResponse: (body, ctx) => {
      const mine = (rows: unknown): unknown[] =>
        Array.isArray(rows)
          ? rows.filter(
              (c) =>
                !!c &&
                typeof (c as { target_pane?: unknown }).target_pane === 'string' &&
                ctx.paneIsOurs((c as { target_pane: string }).target_pane),
            )
          : [];
      try {
        const v = JSON.parse(body) as unknown;
        if (Array.isArray(v)) return JSON.stringify(mine(v));
        const wrapped = (v as { crons?: unknown })?.crons;
        if (Array.isArray(wrapped))
          return JSON.stringify({ ...(v as object), crons: mine(wrapped) });
        return '[]';
      } catch {
        return '[]';
      }
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/crons\/([^/]+)$/,
    parts: ['cron'],
    rebuild: ([id]) => `/api/crons/${id}`,
  },
  {
    method: 'POST',
    pattern: /^\/api\/crons\/([^/]+)\/run$/,
    parts: ['cron'],
    rebuild: ([id]) => `/api/crons/${id}/run`,
    rebuildBody: () => '{}',
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/crons\/([^/]+)$/,
    parts: ['cron'],
    rebuild: ([id]) => `/api/crons/${id}`,
  },
  {
    // Pause and resume, and nothing else: a PATCH that could rewrite the
    // prompt or the target is a different decision from toggling a job you
    // already own.
    method: 'PATCH',
    pattern: /^\/api\/crons\/([^/]+)$/,
    parts: ['cron'],
    rebuild: ([id]) => `/api/crons/${id}`,
    rebuildBody: (raw) => {
      try {
        const v = JSON.parse(raw ?? '{}') as Record<string, unknown>;
        return typeof v.enabled === 'boolean' ? JSON.stringify({ enabled: v.enabled }) : null;
      } catch {
        return null;
      }
    },
  },
  // ── muxpad publish: the CLI's pre-flight ────────────────────────────────
  //
  // AND IT IS NOT OPTIONAL, which is why it is here. Asked before every
  // publish to learn whether the server already knows its public base. A 404
  // reads as "unanswered", and the CLI's fallback ladder for that is to derive
  // the tailnet name and then EXEC TAILSCALE to create a funnel mapping — on
  // a machine that has no business doing either, and on a mac that is a TCC
  // prompt on somebody's physical screen. Observed: a publish from the VM hung
  // past two minutes in exactly that ladder while the artifact itself had
  // already transferred fine.
  //
  // The answer is a public base URL and a cache flag — the url is on the
  // printed link of every artifact, so there is nothing here a publisher does
  // not already have.
  {
    method: 'GET',
    pattern: /^\/api\/publish\/base$/,
    parts: [],
    rebuild: () => '/api/publish/base',
    query: 'probe=0',
  },
  // ── muxpad publish ──────────────────────────────────────────────────────
  //
  // The one in-pane verb whose payload is BYTES. Published artifacts are
  // served from this machine's disk behind the single public tunnel, and the
  // file is on the host — so the body's `path` is not dispatched at all: it
  // names what the SERVER then asks that host to send, and publish is handed
  // the staged copy. See `handlePublish`.
  //
  // Publishing is already public by definition, so there is no secret
  // boundary being crossed here — which is also why artifacts were always
  // going to live on the server rather than be proxied per request.
  {
    method: 'POST',
    pattern: /^\/api\/publish$/,
    parts: [],
    rebuild: () => '/api/publish',
  },
  /**
   * ── THE LIST A SPAWN READS BEFORE IT SPAWNS ──────────────────────────
   *
   * `muxpad agent new` asks for `/api/workspaces?all=1` FIRST, to find out
   * whether the workspace it is about to spawn into is the hidden system one.
   * The relay did not carry it, so the whole verb died at step zero with
   * `HTTP 404 {"error":"not found"}` — before any `/api/tabs` call — and a
   * chat on the VM simply could not start a sub-agent. Reported from there,
   * verbatim, after I had checked the three routes the spawn uses LATER and
   * concluded the path was covered.
   *
   * Filtered to the workspaces this host actually has a pane in, and
   * FAIL-CLOSED on a shape it does not recognise, for the reason the cron
   * filter above spells out: a filter that does not understand a body must
   * not hand that body on.
   */
  {
    method: 'GET',
    pattern: /^\/api\/workspaces$/,
    parts: [],
    rebuild: () => '/api/workspaces',
    // `?all=1` is the only parameter it may carry, and it only ever widens
    // the answer to include hidden system workspaces — which the filter
    // below then removes again unless the host lives in one.
    rebuildQuery: (query) => (new URLSearchParams(query ?? '').get('all') === '1' ? 'all=1' : ''),
    filterResponse: (body, ctx) => {
      try {
        const v = JSON.parse(body) as unknown;
        if (!Array.isArray(v)) return '[]';
        return JSON.stringify(
          v.filter(
            (w) =>
              !!w &&
              typeof (w as { id?: unknown }).id === 'string' &&
              ctx.workspaceIsOurs((w as { id: string }).id),
          ),
        );
      } catch {
        return '[]';
      }
    },
  },
  // The CLI reads `panes[0].id` back off the new tab, to address the worker it
  // just made. Scoped like everything else: a tab with a pane on this host.
  {
    method: 'GET',
    pattern: /^\/api\/tabs\/([^/]+)$/,
    parts: ['tab'],
    rebuild: ([t]) => `/api/tabs/${t}`,
    /**
     * ── ONE PANE OF ITS OWN DOES NOT BUY THE WHOLE TAB ──────────────────
     *
     * `tabIsOn` accepts a tab containing ANY pane on the calling host, which
     * is the right rule for a CARD — a card belongs to the conversation, and
     * a mixed tab is a conversation both machines are in. It is the wrong
     * rule for this, because the answer carries every pane's `env`,
     * `startup_cmd` and `cwd`.
     *
     * Tabs can be mixed: `POST /api/tabs/:id/merge` preserves each pane's
     * node. So a host with one pane in a merged tab could read a LOCAL pane's
     * environment — `API_TOKEN` and friends — by asking about the tab it
     * shares. Found in review.
     *
     * The route stays as it is (the web app needs the whole tab); the HOST's
     * copy is trimmed to the panes it owns. It asks this to learn the pane id
     * of the worker it just spawned, and that pane is always its own.
     */
    filterResponse: (body, ctx) => {
      try {
        const v = JSON.parse(body) as { panes?: unknown };
        // FAILS CLOSED. This returned the body UNCHANGED for a shape it did
        // not recognise — the same default that, in the cron filter next
        // door, handed a host every job on this machine. A filter that cannot
        // read a response must not pass that response on, and "I did not
        // expect this shape" is the moment to be most careful, not least.
        // FAILS CLOSED, and carries NOTHING from the answer it could not
        // read. The first attempt at this spread the unknown object and set
        // `panes: []` on top — which keeps every other field, including the
        // ones that made it worth failing closed about. Same body as the
        // parse failure below: this function did not understand the answer,
        // so it hands none of it on.
        if (!Array.isArray(v.panes))
          return JSON.stringify({ error: { code: 'not_found', message: 'not found' } });
        const mine = (v.panes as Array<{ id?: unknown }>).filter(
          (p) => typeof p.id === 'string' && ctx.paneIsOurs(p.id),
        );
        return JSON.stringify({ ...v, panes: mine });
      } catch {
        // Not the shape we expected — hand back nothing rather than a body
        // this function did not understand.
        return JSON.stringify({ error: { code: 'not_found', message: 'not found' } });
      }
    },
  },
];

export interface HostApiDeps {
  db: Database.Database;
  /**
   * May this host publish under this `name`? See `hostMayPublishAs`.
   *
   * Absent means no host may name an artifact at all — the safe default for a
   * server wired without the check, rather than the permissive one.
   */
  mayPublishAs?: (nodeId: string, name: string) => boolean;
  /**
   * Pull a path off a host into a staging dir here, for `muxpad publish`.
   *
   * Optional: absent means publishing from a host is refused like anything
   * else not on the list, which is the right default for a link that has no
   * file channel.
   */
  fetchFromHost?: (
    nodeId: string,
    path: string,
  ) => Promise<{ path: string; dispose: () => void } | { error: string }>;
  /** Dispatch a request this module built. Never the host's own. */
  fetch: (req: Request) => Response | Promise<Response>;
  /** This server's own base, for an absolute URL and a same-origin Origin. */
  selfUrl: string;
  /** The install credential, so the dispatched request satisfies api-auth. */
  apiKey: () => string | null;
}

export interface HostApiResult {
  status: number;
  body: string;
  contentType?: string;
}

/** The refusal every rejected shape gets, so none of them is distinguishable. */
const NOT_FOUND: HostApiResult = {
  status: 404,
  body: JSON.stringify({ error: 'not found' }),
  contentType: 'application/json',
};

export class HostApi {
  constructor(private readonly deps: HostApiDeps) {}

  /**
   * Answer one request from `nodeId`.
   *
   * `nodeId` comes from the link object in this process. It is the only thing
   * here that establishes who is asking, and nothing on the wire can change it.
   */
  async handle(
    nodeId: string,
    method: string,
    rawPath: string,
    body?: string,
    /** The host's own correlation id for this call, so a route can ask that
     *  host to sign the action it is about to take. Never from the wire as
     *  authority — it names a call, and the host decides whether it is real. */
    callId?: string,
  ): Promise<HostApiResult> {
    // A host is never `local`: that id means "this machine", and honouring it
    // would hand a host the whole local pane set.
    if (!nodeId || nodeId === LOCAL_NODE_ID) return NOT_FOUND;
    // A QUERY STRING IS A REFUSAL, not something to strip. No allowed shape
    // takes one, so stripping would silently change the meaning of a call —
    // and the day a route here grows a parameter, the stripped version is a
    // request that did something subtly different from what was asked. The
    // rebuild step exists to remove free text from the path; a query is free
    // text that survives it.
    if (rawPath.includes('#')) return NOT_FOUND;
    const qAt = rawPath.indexOf('?');
    const path = qAt === -1 ? rawPath : rawPath.slice(0, qAt);
    const query = qAt === -1 ? null : rawPath.slice(qAt + 1);
    // Publishing is the one shape that is not "validate, then dispatch": the
    // bytes have to be fetched off the host first, and the path that reaches
    // publish is OURS, never the host's.
    if (method.toUpperCase() === 'POST' && path === '/api/publish')
      return this.handlePublish(nodeId, body);
    for (const a of ALLOWED) {
      if (a.method !== method.toUpperCase()) continue;
      const m = a.pattern.exec(path);
      if (!m) continue;
      // A query the shape does not name is a refusal, not something to strip:
      // stripping would silently change the meaning of the call.
      if (!a.rebuildQuery && query !== null && query !== a.query) return NOT_FOUND;
      // A MALFORMED ESCAPE IS A REFUSAL, NOT A CRASH. `decodeURIComponent`
      // throws on `%E0%A4%A`, and the throw became a 500 — which is a
      // distinguishable answer, and this gate's whole discipline is that
      // every rejected shape gets the SAME 404 so a host learns nothing from
      // being refused.
      let captures: string[];
      try {
        captures = m.slice(1).map((s) => decodeURIComponent(s));
      } catch {
        return NOT_FOUND;
      }
      if (!this.capturesOk(nodeId, a.parts, captures)) return NOT_FOUND;
      let out = body;
      if (a.rebuildBody) {
        const rebuilt = a.rebuildBody(body, {
          nodeId,
          paneIsOurs: (paneId) => this.paneIsOn(nodeId, paneId),
          workspaceIsOurs: (id) => this.workspaceIsOn(nodeId, id),
        });
        if (rebuilt === null) return NOT_FOUND;
        out = rebuilt;
      }
      // Rebuilt from the SHAPE, not from the request — the host's own string
      // has been compared and discarded.
      let suffix = a.query && query !== null ? `?${a.query}` : '';
      if (a.rebuildQuery) {
        const q = a.rebuildQuery(query, {
          nodeId,
          paneIsOurs: (paneId) => this.paneIsOn(nodeId, paneId),
          workspaceIsOurs: (id) => this.workspaceIsOn(nodeId, id),
        });
        if (q === null) return NOT_FOUND;
        suffix = `?${q}`;
      }
      const dest = a.rebuild(captures) + suffix;
      const res = await this.dispatch(a.method, dest, out, callId ? { nodeId, callId } : undefined);
      if (!a.filterResponse || res.status >= 400) return res;
      return {
        ...res,
        body: a.filterResponse(res.body, {
          nodeId,
          paneIsOurs: (paneId) => this.paneIsOn(nodeId, paneId),
          workspaceIsOurs: (id) => this.workspaceIsOn(nodeId, id),
        }),
      };
    }
    return NOT_FOUND;
  }

  /**
   * `muxpad publish` from a chat on another machine.
   *
   * Three steps, in this order, because each one guards the next:
   *
   *  1. REBUILD the body. `name`, `update`, `days` and `audience` are the only
   *     fields that survive; `public_base_url` is dropped so the server's own
   *     default decides the link, which is the durable one.
   *  2. FETCH the host's path into a staging dir under the data dir. The
   *     host's `path` string is used for nothing else — it never reaches the
   *     publish route, so none of that route's filesystem reasoning (is this
   *     the public dir, is it an ancestor of it) is being asked to defend
   *     against a remote path it cannot stat.
   *  3. DISPATCH with the staged path, then delete the staging tree whatever
   *     happened.
   */
  private async handlePublish(nodeId: string, body?: string): Promise<HostApiResult> {
    const fetchFromHost = this.deps.fetchFromHost;
    if (!fetchFromHost) return NOT_FOUND;
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(body ?? '{}') as Record<string, unknown>;
    } catch {
      return NOT_FOUND;
    }
    const src = v.path;
    // Absolute only, like the route itself requires — and this one is a path
    // on ANOTHER machine, so there is nothing here that could usefully check
    // more than its shape.
    if (typeof src !== 'string' || !src.startsWith('/') || src.includes('\0')) return NOT_FOUND;
    const out: Record<string, unknown> = {};
    // WHICH CHAT PUBLISHED IT, and it must be one of this host's own — the
    // artifact list of a chat on the mac is not somewhere a VM may write.
    if (typeof v.pane === 'string' && ID.test(v.pane) && this.paneIsOn(nodeId, v.pane))
      out.pane = v.pane;
    // ── A NAME IS A CLAIM ON AN EXISTING PUBLIC URL ──────────────────────
    //
    // `--name` is republish-in-place: the slug resolves against the install's
    // whole public directory and the existing tree rotates to `@2`. So a host
    // naming an artifact it does not own REPLACES that artifact at the link
    // somebody has already shared — no `update: true` required. Found in
    // review, and the one finding in this file that was a real hole rather
    // than a shape.
    //
    // Refused rather than silently dropped: a publish that quietly landed on a
    // random slug would hand back a url the caller did not ask for and leave
    // `--update` looking like it worked.
    if (typeof v.name === 'string' && /^[a-z0-9-]{1,64}$/.test(v.name)) {
      if (!this.deps.mayPublishAs?.(nodeId, v.name))
        return {
          status: 403,
          body: JSON.stringify({
            error: {
              code: 'not_yours',
              message: `another machine published "${v.name}" — publish under a different name`,
            },
          }),
          contentType: 'application/json',
        };
      out.name = v.name;
      if (v.update === true) out.update = true;
    }
    if (typeof v.days === 'number' && Number.isFinite(v.days) && v.days > 0 && v.days <= 3650)
      out.days = Math.floor(v.days);
    if (v.audience === 'public' || v.audience === 'private') out.audience = v.audience;
    // `update` without a name is the route's own 400; let it say so rather
    // than refusing with a 404 that reads as "no such thing".
    const staged = await fetchFromHost(nodeId, src);
    if ('error' in staged)
      return {
        status: 502,
        body: JSON.stringify({ error: { code: 'host_unreachable', message: staged.error } }),
        contentType: 'application/json',
      };
    try {
      // ── AND AGAIN, AFTER THE WAIT ────────────────────────────────────────
      //
      // The check above happens BEFORE `fetchFromHost`, and the host controls
      // how long that takes — up to the two-minute transfer timeout. A review
      // found the window: ask for a name that is unused (so the check
      // passes), stall the transfer, let the mac publish that name in the
      // meantime, then finish sending. The publish route resolves the name
      // again, now finds the mac's fresh slug, and replaces its contents at
      // the url that has just been handed out.
      //
      // Time-of-check to time-of-use, with the attacker holding the clock. So
      // the claim is re-made at the moment it is used, which is the only
      // moment that can be authoritative.
      if (typeof out.name === 'string' && !this.deps.mayPublishAs?.(nodeId, out.name))
        return {
          status: 403,
          body: JSON.stringify({
            error: {
              code: 'not_yours',
              message: `"${out.name}" was published by another machine while this transfer ran`,
            },
          }),
          contentType: 'application/json',
        };
      return await this.dispatch(
        'POST',
        '/api/publish',
        JSON.stringify({ ...out, path: staged.path }),
      );
    } finally {
      // Publish COPIES into the public dir, so the staged tree is dead the
      // moment the route returns — and a staging dir left behind in the data
      // dir is invisible debris that nothing else sweeps.
      staged.dispose();
    }
  }

  /** Charset, then ownership, for each capture. Either failure is a 404. */
  private capturesOk(nodeId: string, parts: Allowed['parts'], captures: string[]): boolean {
    for (let i = 0; i < parts.length; i++) {
      const value = captures[i];
      if (!value) return false;
      const part = parts[i];
      if (part === 'name') {
        if (!CARD_NAME.test(value)) return false;
        continue;
      }
      if (!ID.test(value)) return false;
      if (part === 'pane' && !this.paneIsOn(nodeId, value)) return false;
      if (part === 'tab' && !this.tabIsOn(nodeId, value)) return false;
      if (part === 'cron' && !this.cronIsOn(nodeId, value)) return false;
    }
    return true;
  }

  /**
   * A cron belongs to a host when the pane it FIRES INTO does.
   *
   * Addressed by id only, never by name: `muxpad cron pause pr-sweep` takes a
   * name, and a name is a handle the owner chose — two machines can hold the
   * same one, and a host that could name its way to a cron could name its way
   * to somebody else's. The CLI resolves a name against the list it is allowed
   * to see, which is already filtered to this host.
   */
  private cronIsOn(nodeId: string, cronId: string): boolean {
    try {
      const row = this.deps.db
        .prepare('SELECT target_pane AS p FROM crons WHERE id = ?')
        .get(cronId) as { p: string | null } | undefined;
      // No row, or a cron that fires into a NEW TAB rather than a pane: not
      // this host's. A new-tab cron has no pane to be owned by, and deciding
      // which machine such a fire lands on is a separate question from this
      // one — see the note on the create route below.
      return !!row?.p && this.paneIsOn(nodeId, row.p);
    } catch {
      return false;
    }
  }

  private paneIsOn(nodeId: string, paneId: string): boolean {
    const row = this.deps.db.prepare('SELECT node_id FROM panes WHERE id = ?').get(paneId) as
      | { node_id: string | null }
      | undefined;
    // A pane with no row is NOT this host's. Treating "never heard of it" as
    // ownership is the same mistake the transcript chokepoint exists to stop.
    return !!row && (row.node_id ?? LOCAL_NODE_ID) === nodeId;
  }

  /**
   * A tab belongs to a host when a pane of its lives there.
   *
   * A chat is one pane in one tab, so this is exact for the case that matters.
   * A mixed tab — panes on two machines — counts for both, which is correct:
   * the card belongs to the conversation, and both hosts are in it.
   */
  private tabIsOn(nodeId: string, tabId: string): boolean {
    const row = this.deps.db
      .prepare('SELECT 1 AS ok FROM panes WHERE tab_id = ? AND COALESCE(node_id, ?) = ? LIMIT 1')
      .get(tabId, LOCAL_NODE_ID, nodeId) as { ok?: number } | undefined;
    return !!row?.ok;
  }

  /** A workspace belongs to a host when one of its panes lives there — the
   *  same rule as a tab, one level up. */
  private workspaceIsOn(nodeId: string, workspaceId: string): boolean {
    const row = this.deps.db
      .prepare(
        `SELECT 1 AS ok FROM panes p JOIN tabs t ON t.id = p.tab_id
          WHERE t.workspace_id = ? AND COALESCE(p.node_id, ?) = ? LIMIT 1`,
      )
      .get(workspaceId, LOCAL_NODE_ID, nodeId) as { ok?: number } | undefined;
    return !!row?.ok;
  }

  /**
   * Dispatch the request WE built.
   *
   * Headers are ours: the install credential so api-auth is satisfied, a
   * same-origin `Origin` so the CSRF guard sees what it expects, and nothing
   * the host sent. `Upgrade` cannot appear because we never copy a header.
   */
  private async dispatch(
    method: string,
    path: string,
    body?: string,
    /**
     * Which host, and which of its in-flight calls, this is.
     *
     * Passed on as a header WE build — the rule that none of the host's
     * headers survive is untouched. A route that is about to ask the broker
     * to do something uses it to have the host sign that action; the header
     * names a call, and the host is the side that decides whether the call is
     * real and whether the action matches what its own caller asked for.
     */
    caller?: { nodeId: string; callId: string },
  ): Promise<HostApiResult> {
    const key = this.deps.apiKey();
    const headers: Record<string, string> = {
      origin: this.deps.selfUrl,
      ...(caller ? { 'x-muxpad-host-call': `${caller.nodeId} ${caller.callId}` } : {}),
      ...(key ? { 'x-muxpad-key': key } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    };
    const req = new Request(`${this.deps.selfUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    const res = await this.deps.fetch(req);
    const text = await res.text();
    const ct = res.headers.get('content-type');
    return { status: res.status, body: text, ...(ct ? { contentType: ct } : {}) };
  }
}
