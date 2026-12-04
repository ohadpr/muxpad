// Where the isolated instance lives (set by env.sh; see README.md).
import { realpathSync } from 'node:fs';
export const INST = process.env.LIVE_INST ?? '/tmp/muxpad-live-team/inst';
export const INST_REAL = (() => {
  try {
    return realpathSync(INST);
  } catch {
    return INST;
  }
})();

/** The instance's $MUXPAD_ARTIFACTS_DIR for a person (its TMPDIR is /tmp). */
export const artifactsDir = (userId) => `/tmp/muxpad-artifacts/${userId}`;
