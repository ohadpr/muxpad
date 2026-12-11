import { statSync } from 'node:fs';
import { INSTALLS_PATH, parseInstalls } from '../connectors/install.js';
import { type PreflightEnv, preflight, realEnv } from '../connectors/preflight.js';
import { type FileIO, loadJsonFile, realIO } from '../connectors/trusted-file.js';
import type { InstallCheck } from './check.js';

/**
 * SETTINGS FOR `/Library/muxpad/integrations.json` — read, checked, and NEVER
 * written by muxpad.
 *
 * ── WHY IT CANNOT BE SAVED FROM HERE ──────────────────────────────────────
 * The file is root-owned on purpose (trusted-file.ts): it decides which binary
 * the broker runs and which mailbox a draft lands in, and the account that
 * would otherwise edit it is the agent it restrains. A muxpad server that
 * could write it would be an agent that could write it — every agent runs as
 * the server's user. So the page does the part that was missing: it reads
 * what is there, checks it, lets the owner edit a COPY with the same checks,
 * and hands back the one root command that installs it. The owner runs that
 * command; muxpad re-reads and re-checks.
 *
 * ── THE DRIFT THIS EXISTS FOR ─────────────────────────────────────────────
 * Drafting a new email is decided in two files in two vocabularies: msgvault's
 * own config grants drafting per source as `[[gmail.drafts]] source_id = N`,
 * and this file names where the broker composes (`draftSourceId`, else
 * `draftAccount`). When they disagree, msgvault answers `draft_disabled`, which
 * reads as "drafting is off" and is indistinguishable from the grant never
 * having been added (broker/msgvault.mjs, "THE SOURCE ID"). muxpad cannot see
 * msgvault's config — the archive is locked to its service account, which is
 * the point of it — so that comparison is reported as UNKNOWN with the exact
 * command that answers it, never as fine.
 *
 * ── THE PICKERS MIRROR THE BROKER'S ───────────────────────────────────────
 * `draftDestination` and `validCalendar` are the broker's `pickDraftSourceId`,
 * `pickDraftAccount` and `configuredCalendar`, rewritten here because the
 * server does not import the broker. integrations.test.ts imports the broker's
 * own pickers and asserts the two agree on every case, so a change to one that
 * is not made to the other fails a test rather than misreporting a mailbox.
 */

/** The broker's placeholder when no account is configured (msgvault.mjs). */
export const DRAFT_ACCOUNT_PLACEHOLDER = 'me@example.com';
const CAL_ACCOUNT = /^[^\s@/]+@[^\s@/]+(\/[^\s]+)?$/;

export interface MsgvaultFields {
  home?: unknown;
  binary?: unknown;
  account?: unknown;
  libraries?: unknown;
  logs?: unknown;
  statusCommand?: unknown;
  agentUrl?: unknown;
  tokenFile?: unknown;
  draftAccount?: unknown;
  draftSourceId?: unknown;
  defaultCalendar?: unknown;
}

/** Where a NEW email is composed into — exactly the broker's choice. */
export function draftDestination(
  cfg: MsgvaultFields | null,
):
  | { kind: 'source'; sourceId: number }
  | { kind: 'account'; account: string; placeholder: boolean } {
  const id = cfg?.draftSourceId;
  if (Number.isInteger(id) && (id as number) > 0 && (id as number) < 1e6)
    return { kind: 'source', sourceId: id as number };
  const a = cfg?.draftAccount;
  if (typeof a === 'string' && CAL_ACCOUNT.test(a))
    return { kind: 'account', account: a, placeholder: false };
  return { kind: 'account', account: DRAFT_ACCOUNT_PLACEHOLDER, placeholder: true };
}

export function validCalendar(cfg: MsgvaultFields | null): string | null {
  const v = cfg?.defaultCalendar;
  return typeof v === 'string' && CAL_ACCOUNT.test(v) ? v : null;
}

export interface IntegrationsView {
  path: string;
  /** absent is a normal state: nothing is installed. */
  file: 'absent' | 'untrusted' | 'ok';
  problem?: string;
  /** The msgvault entry as written, every field a path or a name — no secret
   *  lives in this file (tokenFile is where the grant is, never the grant). */
  msgvault: MsgvaultFields | null;
  /** The whole file as text, for the editor to start from. */
  text: string | null;
  checks: InstallCheck[];
}

/** The draft/calendar half — checks over one entry, pure. */
export function draftChecks(cfg: MsgvaultFields): InstallCheck[] {
  const out: InstallCheck[] = [];
  const dest = draftDestination(cfg);
  const home = typeof cfg.home === 'string' ? cfg.home : '<home>';
  const binary = typeof cfg.binary === 'string' ? cfg.binary : '<binary>';
  const account = typeof cfg.account === 'string' ? cfg.account : '<account>';
  const listCmd = `sudo -u ${account} env MSGVAULT_HOME=${home} ${binary} list-accounts`;
  const grantCmd = `sudo grep -n -A3 'drafts' ${home}/config.toml`;

  if (cfg.draftSourceId !== undefined && dest.kind !== 'source')
    out.push({
      id: 'draft-source-id',
      question: 'Is draftSourceId usable?',
      state: 'blocked',
      found: `draftSourceId is ${JSON.stringify(cfg.draftSourceId)} — the broker only reads a whole number from 1 to 999999, so it is IGNORED`,
      remedy: 'Write it as a bare number, e.g. "draftSourceId": 3 — not "3".',
    });
  if (
    cfg.draftAccount !== undefined &&
    !(typeof cfg.draftAccount === 'string' && CAL_ACCOUNT.test(cfg.draftAccount))
  )
    out.push({
      id: 'draft-account',
      question: 'Is draftAccount usable?',
      state: 'blocked',
      found: `draftAccount is ${JSON.stringify(cfg.draftAccount)} — not an address, so the broker IGNORES it`,
      remedy: 'Give the mailbox address exactly as `list-accounts` prints it.',
    });

  if (dest.kind === 'source') {
    out.push({
      id: 'draft-destination',
      question: 'Where does a new email get drafted?',
      state: 'ok',
      found: `into msgvault source ${dest.sourceId} (--source-id ${dest.sourceId})${
        typeof cfg.draftAccount === 'string' && cfg.draftAccount
          ? `; draftAccount (${cfg.draftAccount}) is ignored while a source id is set`
          : ''
      }`,
    });
    out.push({
      id: 'draft-grant',
      question: `Does msgvault grant drafting on source ${dest.sourceId}?`,
      state: 'unknown',
      found:
        'muxpad cannot read msgvault’s config — it is locked to the service account, which is the point. If the grant is on a different source, every new draft fails with draft_disabled, which looks exactly like drafting being off.',
      remedy: `Run \`${grantCmd}\` and confirm a [[…drafts]] block has source_id = ${dest.sourceId} and enabled = true. \`${listCmd}\` shows which mailbox source ${dest.sourceId} is${
        typeof cfg.draftAccount === 'string' && cfg.draftAccount
          ? ` — it should be ${cfg.draftAccount}`
          : ''
      }. A Gmail source can only draft REPLIES; composing a new email needs an IMAP source with [[imap.drafts]].`,
    });
  } else if (dest.placeholder) {
    out.push({
      id: 'draft-destination',
      question: 'Where does a new email get drafted?',
      state: 'warn',
      found: `nowhere real — neither draftSourceId nor draftAccount is set, so the broker composes into the placeholder ${DRAFT_ACCOUNT_PLACEHOLDER} and msgvault refuses it. Replies are unaffected: they always go to the thread’s own mailbox.`,
      remedy: `Set "draftSourceId" to the source msgvault grants drafting on (\`${grantCmd}\`), or "draftAccount" to its address (\`${listCmd}\`).`,
    });
  } else {
    out.push({
      id: 'draft-destination',
      question: 'Where does a new email get drafted?',
      state: 'ok',
      found: `into ${dest.account} (--account, matched against msgvault’s source names)`,
    });
    out.push({
      id: 'draft-grant',
      question: `Does msgvault grant drafting on ${dest.account}?`,
      state: 'unknown',
      found:
        'muxpad cannot read msgvault’s config. Its drafting grant is keyed by source NUMBER while this names an ADDRESS — the two vocabularies are where draft_disabled came from.',
      remedy: `Find ${dest.account}’s source id with \`${listCmd}\`, check \`${grantCmd}\` grants that id, and prefer setting "draftSourceId" to it — exact, where an address is a match.`,
    });
  }

  const cal = validCalendar(cfg);
  if (cfg.defaultCalendar !== undefined && !cal)
    out.push({
      id: 'calendar',
      question: 'Is the default calendar usable?',
      state: 'blocked',
      found: `defaultCalendar is ${JSON.stringify(cfg.defaultCalendar)} — not account or account/calendar-id, so it is IGNORED`,
      remedy:
        'Write it as `you@example.com` or `you@example.com/<calendar-id>`, the way `list-accounts` prints calendar sources.',
    });
  else
    out.push(
      cal
        ? {
            id: 'calendar',
            question: 'Which calendar do calendar verbs use?',
            state: 'ok',
            found: cal,
          }
        : {
            id: 'calendar',
            question: 'Which calendar do calendar verbs use?',
            state: 'warn',
            found:
              'none is configured, so every calendar request must name its account or it is refused',
            remedy: `Set "defaultCalendar" (\`${listCmd}\` lists calendar sources as account/calendar-id).`,
          },
    );
  return out;
}

export interface IntegrationsDeps {
  path?: string;
  io?: FileIO;
  env?: PreflightEnv;
}

export function readIntegrations(deps: IntegrationsDeps = {}): IntegrationsView {
  const path = deps.path ?? INSTALLS_PATH;
  const file = loadJsonFile(path, deps.io ?? realIO);
  if (file.kind === 'absent')
    return {
      path,
      file: 'absent',
      msgvault: null,
      text: null,
      checks: [
        {
          id: 'declared',
          question: 'Is msgvault installed here?',
          state: 'unknown',
          found: `${path} does not exist — no integration is declared on this machine, which is a normal state`,
          remedy: 'Fill in the form below and run the command it gives you to create the file.',
        },
      ],
    };
  if (file.kind === 'untrusted')
    return {
      path,
      file: 'untrusted',
      problem: file.problem,
      msgvault: null,
      text: null,
      checks: [
        {
          id: 'trusted',
          question: 'Can muxpad trust the file?',
          state: 'blocked',
          found: `${file.problem} — so muxpad and the broker act as if NOTHING is declared`,
          remedy: `sudo chown root:wheel ${path} && sudo chmod 644 ${path} (and fix the JSON if it does not parse)`,
        },
      ],
    };
  const raw = (file.value ?? {}) as Record<string, unknown>;
  const mv = (
    raw.msgvault && typeof raw.msgvault === 'object' ? raw.msgvault : null
  ) as MsgvaultFields | null;
  const checks: InstallCheck[] = [];
  if (!mv) {
    checks.push({
      id: 'declared',
      question: 'Is msgvault declared?',
      state: 'unknown',
      found: `${path} has no "msgvault" entry`,
    });
  } else {
    if (!parseInstalls({ msgvault: mv }).msgvault)
      checks.push({
        id: 'declared',
        question: 'Is the msgvault entry complete?',
        state: 'blocked',
        found:
          'it needs an absolute "home", an absolute "binary" and an "account" — without them muxpad ignores the whole entry',
      });
    else
      for (const r of preflight('msgvault', deps.env ?? realEnv, parseInstalls({ msgvault: mv })))
        checks.push({
          id: r.id,
          question: r.question,
          state: r.state,
          ...(r.found ? { found: r.found } : {}),
          ...(r.remedy ? { remedy: r.remedy } : {}),
        });
    checks.push(...draftChecks(mv));
  }
  return { path, file: 'ok', msgvault: mv, text: `${JSON.stringify(raw, null, 2)}\n`, checks };
}

/**
 * The file the owner asked for, built from the CURRENT file plus their edits,
 * with every other entry and field left exactly as it was. Only the fields the
 * form edits are touched; an empty string removes a field.
 */
export const EDITABLE = ['draftAccount', 'draftSourceId', 'defaultCalendar', 'binary'] as const;
export type EditableField = (typeof EDITABLE)[number];

export function proposeIntegrations(
  currentText: string | null,
  edits: Partial<Record<EditableField, unknown>>,
  path: string = INSTALLS_PATH,
):
  | { ok: true; text: string; command: string; checks: InstallCheck[] }
  | { ok: false; why: string } {
  let root: Record<string, unknown> = {};
  if (currentText) {
    try {
      root = JSON.parse(currentText) as Record<string, unknown>;
    } catch {
      return { ok: false, why: 'the current file does not parse; fix it by hand first' };
    }
  }
  const mv: Record<string, unknown> = { ...((root.msgvault as Record<string, unknown>) ?? {}) };
  for (const k of EDITABLE) {
    if (!(k in edits)) continue;
    const v = edits[k];
    if (v === '' || v === null) {
      delete mv[k];
      continue;
    }
    if (k === 'draftSourceId') {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isInteger(n) || n <= 0 || n >= 1e6)
        return { ok: false, why: 'draftSourceId must be a whole number from 1 to 999999' };
      mv[k] = n;
    } else if (k === 'binary') {
      if (typeof v !== 'string' || !v.startsWith('/'))
        return { ok: false, why: 'binary must be an absolute path' };
      mv[k] = v.trim();
    } else {
      if (typeof v !== 'string' || !CAL_ACCOUNT.test(v.trim()))
        return {
          ok: false,
          why: `${k} must be an address${k === 'defaultCalendar' ? ', optionally followed by /<calendar-id>' : ''}`,
        };
      mv[k] = v.trim();
    }
  }
  const next = { ...root, msgvault: mv };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const checks: InstallCheck[] = [];
  if (!parseInstalls({ msgvault: mv }).msgvault)
    checks.push({
      id: 'declared',
      question: 'Is the msgvault entry complete?',
      state: 'blocked',
      found:
        'it still needs an absolute "home", an absolute "binary" and an "account" before muxpad will use it',
    });
  if (typeof mv.binary === 'string') {
    let exists = false;
    try {
      exists = statSync(mv.binary).isFile();
    } catch {
      /* not there, or not visible to us */
    }
    if (!exists)
      checks.push({
        id: 'binary-exists',
        question: 'Is the binary there?',
        state: 'blocked',
        found: `${mv.binary} is not a file this machine can see`,
      });
  }
  checks.push(...draftChecks(mv as MsgvaultFields));
  // A heredoc with a QUOTED delimiter: nothing in the JSON is expanded by the
  // shell. The backup line keeps the previous file, like the one already there.
  const command = [
    `sudo cp -p ${path} ${path}.bak.$(date +%Y%m%d-%H%M%S) 2>/dev/null`,
    `sudo tee ${path} >/dev/null <<'MUXPAD_JSON'`,
    text.trimEnd(),
    'MUXPAD_JSON',
    `sudo chown root:wheel ${path} && sudo chmod 644 ${path}`,
  ].join('\n');
  return { ok: true, text, command, checks };
}
