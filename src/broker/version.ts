/**
 * Which code this broker runs, for its startup log line and /health. A server
 * that finds the broker gone starts a new one from whatever is on disk, so
 * "which broker is live" has to be answerable after the fact.
 */

/** The checkout holding broker.ts. */
const ROOT = new URL("../..", import.meta.url).pathname;

/** The short commit, with "+dirty" if tracked files differ from it; null outside a git checkout. */
function codeVersion(dir: string): string | null {
  try {
    const head = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--short", "HEAD"], { stderr: "ignore" });
    if (!head.success) return null;
    // GIT_OPTIONAL_LOCKS=0: plain `git status` refreshes the index under
    // index.lock, so a broker starting (as the tests do, dozens of times)
    // could make a concurrent commit or add in the checkout fail.
    const status = Bun.spawnSync(["git", "-C", dir, "status", "--porcelain", "--untracked-files=no"], {
      stderr: "ignore",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    const dirty = status.success && status.stdout.toString().trim() !== "";
    return `${head.stdout.toString().trim()}${dirty ? "+dirty" : ""}`;
  } catch {
    return null;
  }
}

export const CODE_VERSION = codeVersion(ROOT);
