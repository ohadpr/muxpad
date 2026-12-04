import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Review R3 (live #10): on a team server the data dir holds every person's
 * chats (db.sqlite, archive.sqlite, agent-logs, attachments, public). Under
 * the default umask 022 they were created 0644/0755 — any other Linux user on
 * the machine could read every private chat. In team mode the server runs
 * under umask 077, the data dir is 0700, and everything already in it loses
 * its group/other bits (once; a marker records it). The systemd units set
 * `UMask=0077` for ptyd too, so what agents write there is 0600 as well.
 *
 * Single-user mode is unchanged.
 */
export const PERMS_MARKER = '.perms-0700';

export function lockDownDataDir(dataDir: string): void {
  process.umask(0o077);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const marker = join(dataDir, PERMS_MARKER);
  const full = !existsSync(marker);
  const tighten = (p: string, depth: number) => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return; // never chmod through a link
    if (st.mode & 0o077) {
      try {
        chmodSync(p, st.mode & 0o7700);
      } catch {
        /* not ours to change; the 0700 data dir still walls it off */
      }
    }
    // Every boot: the top level. First boot after upgrade: everything.
    if (st.isDirectory() && (full || depth === 0))
      for (const e of readdirSync(p)) tighten(join(p, e), depth + 1);
  };
  for (const e of readdirSync(dataDir)) tighten(join(dataDir, e), 0);
  if (full) writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
}
