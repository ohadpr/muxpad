# team-muxpad — progress log

One entry per milestone from `DECISIONS.md`. Each says what changed, how it was
verified, what is left, and the assumptions made without asking.

Verification vocabulary: **verified** = a test or a run on this Mac exercised it;
**untested** = written but never executed (usually Linux-only).

---

## M1 — Fork + strip personal features

**What changed**

- Deleted the credential broker (`broker/`, its macOS LaunchDaemon installers,
  passkey/WebAuthn approvals, timed grants, msgvault runner) — ~100 files.
- Deleted the server connector layer: `server/src/connectors/` (host-scoped
  policy, registry, preflight), `routes/slack*.ts` (`/api/slack`,
  `/api/msgvault`, passkey + setup + notice-diagnostic routes),
  `slack-actions.ts`, `slack-broker.ts`, `slack-setup.ts`, and the per-pane
  `MUXPAD_CAPS` computation that came from the broker policy (the generic
  `<!--cap:x-->` fence mechanism in the instructions is kept for M5).
- Removed the `/api/slack/*` shapes from the remote-host allowlist
  (`node-link/host-api.ts`) and the `signOrigin` wiring in `server.ts`/`index.ts`.
- Deleted the CLI verbs `muxpad slack …` and `muxpad msgvault …` (~1,000 lines
  of `scripts/muxpad`) and `scripts/msgvault-*.sh`.
- Web: removed the Slack passkey approval dialog/alert/settings, setup guide,
  notice diagnostic, source marks, approval-request lib, and Settings →
  Integrations. Action cards keep the Slack glyph (the M5 bot posts reuse it);
  msgvault glyph and read-kinds removed from `shared/src/chat-actions.ts`.
- Agent instructions: dropped the "Slack goes out AS THE USER, with passkey
  approval" standing rule and the `msgvault`/`slack` help topics; kept a
  generic "never read credentials off disk" rule.
- Owner references: repo links now point at `trayoai/muxpad-team`; a personal
  example in `.design/` replaced; README gains a "Team fork" section and loses
  the connectors section; connector/broker/msgvault design reviews in
  `docs/plans/` deleted (they quoted the owner's VM account and machines).
- Personal agent notes / territory, personal crons and apps live only in the
  owner's `~/.muxpad` data dir, never in the repo — nothing to strip there.
  The `agent-notes.md` *mechanism* is kept (it becomes team notes in M8).

**Verified**: `pnpm typecheck` clean; server unit project 243 files / 4,115
tests green; shared 332 green; web suite (see commit). Leftover grep:
`git grep -i -e msgvault -e passkey -e ohadpr -e "slack-broker"` outside
`docs/team` only hits inert CSS / historical comments listed below.

**Left / known**

- `node-link` still has the host "origin proof" signing plumbing
  (`HostLink#signOrigin`, `node-agent/origin-proof.ts`). Nothing calls it now;
  its broker conformance test was removed. Safe to delete later.
- Dead `.settings-passkey` CSS in `SettingsMenu.css`; the `workspaces.slack`
  column stays in migrations (DB history; unused).
- `docs/plans/` still holds upstream design history that mentions the old
  broker in passing (`2026-11-06-implicit-state-machines.md`).

**Assumptions**: upstream history is kept (no history rewrite) — the earlier
anonymisation commits already removed owner identifiers from it.
