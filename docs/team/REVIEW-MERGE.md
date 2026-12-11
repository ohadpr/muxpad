# The merge review — what four adversarial readers found

Four sub-agents (two Codex, two Gemini) read commit `49b36a06` "One codebase
for one person and for a team" with four different briefs: mode leakage,
what the merge lost or orphaned, the team install's security posture, and the
single-user experience. They were read-only and worked from source; some of
what they report was then reproduced on a running instance and some was not.

**Read a line below as a claim, not a fact — INCLUDING THE DISMISSALS.** Some
did not reproduce when driven against a booted server, and the misses went in
both directions: one "finding" was my own test rig, and one dismissal of mine
was wrong because I checked the merged tree with the INSTALLED binary (see the
last section). Every item marked FIXED was reproduced first, with the merged
build.

## Fixed in the follow-up commit

| what | where it bit | how it was confirmed |
|---|---|---|
| `MUXPAD_API_AUTH=enforce` did not cover `/api/users`, `/api/audit`, `/api/team/*` — including an unauthenticated **write** to `PUT /api/tabs/:id/visibility` | personal | booted with enforce on: 401 for `/api/tabs`, **200** for the others and for the write |
| forking a PRIVATE chat produced a `team`-visible copy of the whole transcript | team | two reviewers independently; now pinned by a test |
| the owner's approval poller ran on a team server, every 15 s, per tab | team | browser probe against a real team install |
| `SlackPasskeySettings` had no mount — no passkey enrolment, no **revoke** | personal | `git show 06e42b4d:…` vs now |
| `SlackNoticeDiagnostic` had no mount — an armed capture collected nothing | personal | same |
| the host relay lost `/api/slack/channels`, `/requests/:id`, `/approvals` | personal, remote | the deleted tests restored and run |
| every `msgvault.*` act rendered as "sent", reads stopped folding, the card lost its archive-tray glyph, and the folded row called his mailbox "msgvault" | personal | `finishedWord` / `actionIsRead` / `systemName` / `Glyph`, diffed |
| `index.ts` lost the one line wiring `signOrigin` while keeping both ends of it, so a remote machine could never prove a timed connector approval | personal, remote | diffed against `06e42b4d` |
| per-machine connector scoping: the one call computing `MUXPAD_CAPS` was gone, and ABSENT means "describe everything" | personal | diffed; now pinned |
| the ptyd systemd unit had no `MUXPAD_AUTH_MODE`, so team agents were handed the PERSONAL standing rules | team | the two generated units, diffed |
| `muxpad github setup-git` rewrote a checkout's credential helper on an install with no GitHub App | personal | read |
| "Make private" / "Share with team" on a single-person install | personal | read |
| a team MEMBER was offered a Terminal the server then refused | team | browser probe |
| **`muxpad msgvault` refused outright** — the team guard default-denies any namespace with no API_POLICY entry, and the CLI's pane key makes the caller `kind: 'pane'` in every mode | personal | the MERGED cli from a real pane; see below |

## Open, and why

### Team mode, pre-existing (the fork's, not the merge's)

These were in `team/main` before any of this and they are a body of work, not
a follow-up commit. Ranked as the reviewers ranked them.

1. **One browser cookie jar for the whole install.** `browserJarPath(dataDir)`
   is install-wide, so a member's logged-in sessions seed every other member's
   browser, and `POST /api/browsers/:profile/cookies` lets anyone write into
   it. This is the one to do first.
2. **Remote nodes speak as `system`.** `HostApi` injects the install key with
   no person attached, enforces node ownership but not user ownership or
   visibility, and `muxpad-node` accepts unauthenticated loopback calls — so
   any process on a shared node acts as admin against teammates' panes, and
   the audit line says `system`.
3. **Attachment reads over `/ws/agent-runner/:paneId` are unchecked.**
4. **Private cron enumeration** via card deletion responses.
5. **A member can read admin terminal scrollback** and private browser logs.
6. **Publish slug shadowing** locks out the original publisher.
7. **`POST /api/tabs` guard short-circuit** admits a tab into another member's
   private workspace.
8. **Audit blind spots**: acts with no line, lines with the wrong actor.
9. An already-open event subscription **survives deletion of its pane**.
10. Workspace rollups **leak private activity** through `tab_count` and a
    `working` status that counts children the viewer cannot see.

### The serial suite is not green on Linux, and never was

On the Trayo VM, at THIS commit: gate clean, shared 335, web 5470, server unit
325 (1 skipped). The serial project fails 17 of 459.

**It fails identically at `06e42b4d`** — the pre-merge baseline, same machine,
same command: 9 failed / 10 passed on `integration/task.test.ts` either way.
So this is not the merge. It is muxpad's own integration suite meeting Linux.

What is known:

- the failures are TIMEOUTS, not assertions: `fetch failed` and "test timed
  out in 30000ms" while creating a tab with `bootstrap: 'agent'`;
- the same file takes 399 SECONDS there. Tests that pass take 1.8 s, 4.6 s,
  14 s where macOS takes well under one;
- every test logs `[ptmx] 1 pty descriptor(s) belong to nobody` — a pty is
  created and orphaned, once per test;
- two guesses were tested and are WRONG: `/bin/zsh` is absent on the VM but
  `SHELL=/bin/bash` is set, so the fallback never fires; and putting the
  repo's `scripts/` on PATH (muxpad is not installed there at all) changes
  nothing.

The VM also runs a live `muxpad-node` and its ptyd, so contention is not ruled
out. This wants its own session — but it should get one, because Linux is the
only kind of machine a team server is, and "the suite is green" has to mean
something there.

### Switching an existing data directory into team mode

11. A personal `agent-notes.md` can **survive adoption** when it still carries
    the seed marker, and is then injected into team agents.
12. A personal app with autostart **still materialises** after the switch
    (imported crons are suspended; apps are not).

### Judgement calls, deliberately not changed

- **Team spend caps apply in personal mode.** Reported as a bug; a personal
  user who sets `MUXPAD_COST_CAP_AGENT_USD` has asked for a cap, and that is
  what they get. The env var is opt-in, not retained state.
- **`/api/health` now answers `mode` without a credential.** That is how one
  binary's `muxpad slack post` picks the right Slack, including through a
  relay. What leaks is which product this is, which its sign-in page says.
- **A 403 under `/api/slack` shadows a 404 in team mode**, so "is it mounted"
  is unanswerable inside that namespace. Not worth changing; the mode
  boundary test works by identity instead, and says so.
- **A team member sees a shared workspace with zero visible chats.** Correct,
  if slightly odd to read.

### One I recorded as "did not reproduce", wrongly

"`muxpad msgvault` gets a 403 from the team guard before the personal mount."

I ran it from a real pane with a real key against a booted personal server,
watched it reach the personal route and fail at the broker, and wrote the
finding off. The pane's `muxpad` came from PATH — the INSTALLED build, which
does not send the pane-key header the merged CLI sends. With the merged
binary it fails on the first call, every time:

    muxpad: msgvault: this route has no team policy yet

Two reviewers had it right. It is fixed (`teamGuard` is team scoping and now
returns immediately in single-user mode) and pinned by a test that sends the
header itself rather than trusting whichever binary is on PATH.

**The lesson is the test, not the bug**: when checking a claim about the
merged tree, run the merged tree.
