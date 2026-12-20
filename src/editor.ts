/**
 * Editor lifecycle for the godot-editor OpenCode plugin.
 *
 * The Godot MCP toolkit addon publishes a machine-wide registry from inside
 * every running Godot editor:
 *
 *   $XDG_DATA_HOME/godot-mcp-toolkit/projects.json
 *   { "by_path": { "<absolute project path>": { pid, port, token_path, ... } } }
 *
 * The MCP bridge and the LSP bridge discover the editor through that file, so
 * "the editor is available" means: the project has a registry entry whose pid
 * is alive AND whose command port accepts a TCP connection. A pid alone is not
 * enough - pids are recycled - and a port alone is not enough either: it can be
 * held by an unrelated process.
 *
 * When no such entry exists, one headless editor is started:
 *
 *   godot --headless --editor --path <project directory>
 *
 * Starts are coordinated by a per-project lock directory - shared by every
 * OpenCode session and worktree that targets the same project directory - so
 * concurrent sessions normally share one editor instead of racing into two
 * for one project, while different worktrees (different project paths) start
 * in parallel. The coordination is best effort: the lock's limits are
 * documented in the README. The editor is spawned detached so it survives a
 * plugin reload, but its lifecycle is bound to the plugin: {@link stopEditor}
 * stops the project's editor when the plugin unloads (see index.ts).
 *
 * This module imports only node builtins, so it can also run outside the
 * plugin runtime (see the README).
 */

import { spawn, type ChildProcess } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import * as os from "node:os"
import { dirname, join } from "node:path"

/** Default Godot executable: resolved through PATH. */
const DEFAULT_GODOT_PATH = "godot"
/** Default wait for a starting editor to publish a reachable entry. */
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000
/** Default poll step while waiting. */
const DEFAULT_POLL_INTERVAL_MS = 100
/** Default grace period between SIGTERM and SIGKILL when stopping an editor. */
const DEFAULT_STOP_GRACE_MS = 10_000
/** Default poll step while waiting for a stopped editor to exit. */
const DEFAULT_STOP_POLL_INTERVAL_MS = 100
/** TCP probe budget; a refused loopback connect settles in milliseconds. */
const PROBE_TIMEOUT_MS = 300
/** Extra budget on top of the startup timeout while waiting for the lock. */
const LOCK_WAIT_MARGIN_MS = 5_000
/** An ownerless lock older than this is stale (holder died before writing). */
const LOCK_STALE_AGE_MS = 60_000
/** Retry step while the lock is held by someone else. */
const LOCK_RETRY_MS = 50
/** Lock root next to projects.json; one lock directory per project key. */
const LOCK_ROOT_NAME = "editor-start"
/** File inside the lock directory that names the holder. */
const LOCK_OWNER_FILE = "owner"
/**
 * Suffix of the file next to the lock directory that claims the right to break
 * it. It is deliberately outside the lock: creating it inside would refresh
 * the directory mtime and make an ownerless lock look young forever.
 */
const LOCK_BREAKER_SUFFIX = ".breaker"

/** One editor record of the toolkit registry; only the fields used here. */
export interface RegistryEntry {
  pid?: number
  port?: number
  token_path?: string
  started_at?: number
  [field: string]: unknown
}

/** The projects.json read model written by the Godot MCP toolkit addon. */
interface RegistryFile {
  by_path?: Record<string, RegistryEntry>
}

/** Options accepted by {@link ensureEditor} (mirrors the plugin options). */
export interface EnsureEditorOptions {
  /** Godot executable; a bare name is resolved through PATH. */
  godotPath?: string
  /** How long to wait for the editor to publish a reachable entry. */
  startupTimeoutMs?: number
  /** Poll step while waiting. */
  pollIntervalMs?: number
}

/** A held start lock; call release() exactly once when done. */
export interface LockHandle {
  /** Remove the lock, but only if it still belongs to this process. */
  release(): void
  /**
   * Record the detached editor this start spawned, best effort. Once written,
   * the lock stays valid while that editor runs, even after this process
   * exits, so a later session waits for it instead of starting a second
   * editor. A failed write leaves the lock without an editor pid.
   */
  recordEditor(pid: number): void
}

/**
 * Promise-based pause. An unref'd timer does not keep the process alive: a
 * background watcher must never delay the normal shutdown of the runtime.
 */
function delay(ms: number, unref = false): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (unref) {
      timer.unref()
    }
  })
}

/**
 * Canonical project path: the registry key recipe, identical to the toolkit's
 * ProjectKey.canonical(): forward slashes, no trailing slash, lowercase where
 * the default filesystem is case-insensitive (Windows, macOS).
 */
export function canonicalProjectPath(path: string): string {
  let result = path.replace(/\\/g, "/").replace(/\/+$/, "")
  if (os.platform() === "win32" || os.platform() === "darwin") {
    result = result.toLowerCase()
  }
  return result
}

/**
 * Registry key of a project directory: the canonical path of the real
 * directory. The toolkit keys its registry with
 * `ProjectKey.current()` = canonical(globalize_path("res://")), and Godot
 * resolves symlinks when it globalizes the project path. Resolving here first
 * keeps the plugin's key identical to the toolkit's; a raw symlinked path
 * would never match the entry and would start a second editor for the project.
 */
export function projectKey(directory: string): string {
  try {
    return canonicalProjectPath(realpathSync(directory))
  } catch {
    // The directory does not exist (yet): fall back to the given path.
    return canonicalProjectPath(directory)
  }
}

/** Absolute path of projects.json; must match the toolkit's RegistryPaths. */
export function registryPath(): string {
  switch (os.platform()) {
    case "win32": {
      const appData = process.env.APPDATA || join(os.homedir(), "AppData", "Roaming")
      return join(appData, "godot-mcp-toolkit", "projects.json")
    }
    case "darwin":
      return join(os.homedir(), "Library", "Application Support", "godot-mcp-toolkit", "projects.json")
    default: {
      const dataHome = process.env.XDG_DATA_HOME || join(os.homedir(), ".local", "share")
      return join(dataHome, "godot-mcp-toolkit", "projects.json")
    }
  }
}

/**
 * Read projects.json. A missing file (no editor has written the registry yet,
 * or the moment between the toolkit's two renames) and a corrupt file both read
 * as an empty registry: callers only ever ask "is there a live entry?", and a
 * single parse failure cannot be fixed by re-reading the same bytes.
 */
export function readRegistry(): RegistryFile {
  try {
    const parsed = JSON.parse(readFileSync(registryPath(), "utf8"))
    if (parsed && typeof parsed === "object" && parsed.by_path && typeof parsed.by_path === "object") {
      return parsed as RegistryFile
    }
  } catch {
    // Missing or transiently absent file - fall through to an empty registry.
  }
  return { by_path: {} }
}

/** The registry entry of one canonical project key, when present. */
export function lookupEntry(key: string): RegistryEntry | undefined {
  const entry = readRegistry().by_path?.[key]
  return entry && typeof entry === "object" ? entry : undefined
}

/**
 * Whether a process exists. Signal 0 is an existence probe: success means the
 * process exists, ESRCH means it does not, and EPERM/EACCES mean it exists but
 * cannot be signalled (another user, elevated) - which is still alive.
 */
export function isPidAlive(pid: unknown): pid is number {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: string }).code
    return code === "EPERM" || code === "EACCES"
  }
}

/**
 * Whether something accepts TCP connections on the toolkit's loopback port.
 * true only on a completed connect; a refusal, a timeout or any error is false.
 */
export function portAccepts(port: unknown, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let settled = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (accepted: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (accepted) {
        // Graceful FIN: the toolkit logs a failed stream wrap as noise.
        socket.end()
      } else {
        socket.destroy()
      }
      resolve(accepted)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

/** Whether an entry is a live bridge: its pid exists and its port accepts. */
export async function isBridgeAlive(entry: RegistryEntry | undefined): Promise<boolean> {
  if (!entry || !isPidAlive(entry.pid)) {
    return false
  }
  return portAccepts(entry.port)
}

/**
 * Path of one project's start lock. The key is hashed with the toolkit's own
 * recipe (sha256, first 12 hex chars) so every session and worktree targeting
 * the same project directory agrees on one lock, while different worktrees use
 * different locks and start in parallel.
 */
export function lockPath(key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 12)
  return join(dirname(registryPath()), LOCK_ROOT_NAME, `${hash}.lock`)
}

interface LockOwner {
  pid: number
  createdAt: number
  /** Detached editor spawned by the holder, once it has been started. */
  editorPid?: number
}

/** Read the lock owner; undefined while the holder has not written it yet. */
function readLockOwner(path: string): LockOwner | undefined {
  try {
    const lines = readFileSync(join(path, LOCK_OWNER_FILE), "utf8").split("\n")
    const pid = Number.parseInt(lines[0] ?? "", 10)
    const createdAt = Number.parseInt(lines[1] ?? "", 10)
    const editorPid = Number.parseInt(lines[2] ?? "", 10)
    if (Number.isInteger(pid) && Number.isInteger(createdAt)) {
      return { pid, createdAt, editorPid: Number.isInteger(editorPid) ? editorPid : undefined }
    }
  } catch {
    // The owner file lands right after the directory; a reader can win that race.
  }
  return undefined
}

/** Age of the lock: from its owner record, else from the directory mtime. */
function lockAgeMs(path: string, owner: LockOwner | undefined): number {
  if (owner) {
    return Date.now() - owner.createdAt
  }
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Whether a lock may be broken. No owner: stale by age (the holder died before
 * writing it). Live owner: never stale, however old - it is legitimately held
 * for a whole editor startup. Dead owner: still protected while the detached
 * editor it spawned runs, because that editor is what the lock guards; the
 * lock only becomes stale once the editor exits too.
 */
function isLockStale(path: string, owner: LockOwner | undefined): boolean {
  if (!owner) {
    return lockAgeMs(path, owner) > LOCK_STALE_AGE_MS
  }
  if (isPidAlive(owner.pid)) {
    return false
  }
  return !isPidAlive(owner.editorPid)
}

/** Path of the claim file guarding one lock's takeover. */
function breakerPath(path: string): string {
  return `${path}${LOCK_BREAKER_SUFFIX}`
}

/** Pid of the contender that claimed the right to break this lock, if any. */
function readLockBreaker(path: string): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(breakerPath(path), "utf8").split("\n")[0] ?? "", 10)
    return Number.isInteger(pid) ? pid : undefined
  } catch {
    return undefined
  }
}

/**
 * Claim the right to break this lock. The claim is published by hard-linking
 * an already written owner file into place: link is atomic and fails when the
 * claim exists, so a competing reader cannot observe a half-written claim
 * (unlike a claim created first and written afterwards, which could be read
 * empty and taken over while its owner was alive). Exactly one contender holds
 * the claim; one left by a dead contender is taken over. Returns false when
 * another live contender holds it.
 */
function claimLockBreaker(path: string): boolean {
  const breaker = breakerPath(path)
  const claim = `${breaker}.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(claim, `${process.pid}\n`)
  } catch {
    // An unwritable lock root: the caller's mkdir would have failed as well.
    return false
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(claim, breaker)
        return true
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") {
          return false
        }
        if (isPidAlive(readLockBreaker(path))) {
          return false
        }
        // The contender died between its claim and its rename: take the claim.
        try {
          rmSync(breaker, { force: true })
        } catch {
          return false
        }
      }
    }
    return false
  } finally {
    // The claim file is fully written and linked (or not); the unique source
    // name is never needed again.
    rmSync(claim, { force: true })
  }
}

/** Drop this process's break claim; another contender's claim is left alone. */
function releaseLockBreaker(path: string): void {
  if (readLockBreaker(path) !== process.pid) {
    return
  }
  rmSync(breakerPath(path), { force: true })
}

/**
 * Move a stale lock out of the way.
 *
 * Deciding a lock is stale and renaming it are two steps: in between, another
 * contender may already have broken it and created a fresh one. The rename
 * therefore happens only while holding an exclusive break claim beside the
 * lock, and the staleness decision is re-applied under that claim. A lock that
 * is no longer stale is left untouched - it is never renamed into a tombstone
 * and restored, because a third contender could take the canonical path while
 * the fresh lock sits in the tombstone.
 *
 * Returns whether a stale lock was removed. Exported for the unit tests.
 */
export function breakStaleLock(path: string): boolean {
  if (!claimLockBreaker(path)) {
    return false
  }
  const owner = readLockOwner(path)
  if (!isLockStale(path, owner)) {
    releaseLockBreaker(path)
    return false
  }
  const tombstone = `${path}.stale.${process.pid}.${Date.now()}`
  try {
    renameSync(path, tombstone)
  } catch {
    // The lock disappeared under the claim: nothing to break.
    releaseLockBreaker(path)
    return false
  }
  rmSync(tombstone, { recursive: true, force: true })
  releaseLockBreaker(path)
  return true
}

/**
 * Take one project's start lock. mkdir is the atomic primitive: exactly one
 * process creates the directory. A stale lock (see isLockStale) is broken and
 * retried: its owner and editor are dead, or it is ownerless past the stale
 * age. A lock with a live owner or a live editor is never broken by age - it is
 * legitimately held for a whole editor startup.
 *
 * Throws after timeoutMs instead of starting an uncoordinated second editor.
 */
export async function acquireLock(key: string, timeoutMs: number): Promise<LockHandle> {
  const path = lockPath(key)
  const deadline = Date.now() + timeoutMs
  // Parent first, then a plain mkdir: unlike a recursive mkdir it throws
  // EEXIST when the lock exists, which is the whole mutex.
  mkdirSync(dirname(path), { recursive: true })
  for (;;) {
    let created = false
    try {
      mkdirSync(path)
      created = true
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== "EEXIST") {
        throw error
      }
    }
    if (created) {
      try {
        writeFileSync(join(path, LOCK_OWNER_FILE), `${process.pid}\n${Date.now()}\n`)
      } catch (error) {
        // Do not remove the directory: a breaker only touches ownerless locks
        // older than LOCK_STALE_AGE_MS, so it may already have been replaced
        // while this write ran, and removing it would delete a foreign lock.
        // An ownerless lock blocks at most LOCK_STALE_AGE_MS, then ages out.
        throw error
      }
      return {
        release: (): void => {
          const owner = readLockOwner(path)
          if (!owner || owner.pid !== process.pid) {
            // Our lock was declared stale and taken over (or is already gone):
            // never remove a lock this handle cannot prove it owns.
            return
          }
          rmSync(path, { recursive: true, force: true })
        },
        recordEditor: (editorPid: number): void => {
          const owner = readLockOwner(path)
          if (!owner || owner.pid !== process.pid) {
            // A takeover replaced the lock: never annotate a lock we lost.
            return
          }
          try {
            writeFileSync(join(path, LOCK_OWNER_FILE), `${owner.pid}\n${owner.createdAt}\n${editorPid}\n`)
          } catch {
            // Best effort: the lock still names this process, but it no longer
            // protects the editor after this process exits. A later session
            // may then treat the lock as stale and start a second editor.
          }
        },
      }
    }
    const owner = readLockOwner(path)
    if (isLockStale(path, owner) && breakStaleLock(path)) {
      // The stale lock is gone: retry mkdir immediately.
      continue
    }
    // A lock that is not stale, or a takeover that lost to another contender,
    // follows the same bounded path: never skip the deadline.
    if (Date.now() >= deadline) {
      const holder = owner
        ? ` held by pid ${owner.pid}` +
          (owner.editorPid !== undefined ? ` (editor pid ${owner.editorPid})` : "")
        : ""
      throw new Error(
        `[godot-editor] timed out after ${timeoutMs} ms waiting for the editor-start lock ${path}${holder}`,
      )
    }
    await delay(LOCK_RETRY_MS)
  }
}

/**
 * Spawn the headless editor, detached from this process.
 *
 * stdio is ignored and the environment is inherited. The returned child is
 * unref'd, so it survives this process, and its priority is lowered on a best
 * effort basis: a full editor import must not starve the session that started
 * it.
 */
async function startEditor(godotPath: string, directory: string): Promise<ChildProcess> {
  const child = spawn(godotPath, ["--headless", "--editor", "--path", directory], {
    detached: true,
    stdio: "ignore",
  })
  await new Promise<void>((resolve, reject) => {
    child.once("error", (error: Error) => {
      reject(
        new Error(
          `[godot-editor] cannot start "${godotPath}": ${error.message}. ` +
            "Set the godotPath plugin option to the Godot executable.",
        ),
      )
    })
    child.once("spawn", () => resolve())
  })
  child.unref()
  try {
    // The priority API is POSIX-only and optional in the runtime: best effort.
    os.setPriority?.(child.pid as number, 10)
  } catch {
    // Priority is an optimization, never a requirement.
  }
  return child
}

/** Registry lookup that tolerates the toolkit's two-phase projects.json rename. */
async function lookupEntrySettled(key: string): Promise<RegistryEntry | undefined> {
  const first = lookupEntry(key)
  if (first) {
    return first
  }
  // projects.json is replaced by rename; a read can land between the old
  // file's removal and the new file's rename. One short re-read closes it.
  await delay(50)
  return lookupEntry(key)
}

/** Human-readable state of the last seen entry, for error diagnostics. */
function describeEntry(entry: RegistryEntry | undefined): string {
  if (!entry) {
    return "no registry entry"
  }
  const pidState = isPidAlive(entry.pid) ? "alive" : "dead"
  return `pid=${String(entry.pid)} (${pidState}) port=${String(entry.port)} started_at=${String(entry.started_at)}`
}

interface WaitOptions {
  timeoutMs: number
  pollIntervalMs: number
  /** Editor spawned by this call, when any; a fast exit fails the wait early. */
  child?: ChildProcess
}

/**
 * Poll the registry until the project has a live bridge entry.
 *
 * Throws with diagnostics on timeout, or earlier when the editor spawned by
 * this call exited without registering.
 */
async function waitForBridge(key: string, options: WaitOptions): Promise<RegistryEntry> {
  const deadline = Date.now() + options.timeoutMs
  let lastEntry: RegistryEntry | undefined
  let lastPortAccepted = false
  let childExit: string | undefined
  options.child?.once("exit", (code, signal) => {
    childExit = signal ? `signal ${signal}` : `code ${code}`
  })
  for (;;) {
    const entry = lookupEntry(key)
    if (entry) {
      lastEntry = entry
      lastPortAccepted = isPidAlive(entry.pid) && (await portAccepts(entry.port))
      if (lastPortAccepted) {
        return entry
      }
    }
    const child = options.child
    if (child && childExit === undefined && (child.exitCode !== null || child.signalCode !== null)) {
      childExit = child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`
    }
    if (childExit !== undefined) {
      throw new Error(buildWaitError(key, options.timeoutMs, lastEntry, `the spawned Godot exited early (${childExit})`))
    }
    if (Date.now() >= deadline) {
      throw new Error(buildWaitError(key, options.timeoutMs, lastEntry))
    }
    await delay(options.pollIntervalMs)
  }
}

/** Whether a spawned child process is still running. */
function isChildRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

/**
 * Keep the start lock after a startup timeout while the spawned editor still
 * imports. Releasing the lock there would let the next ensureEditor spawn a
 * second editor for the same project - a configuration the toolkit does not
 * support - so the lock stays held until the editor registers or exits.
 */
function holdLockUntilSettled(key: string, child: ChildProcess, lock: LockHandle, pollIntervalMs: number): void {
  void (async () => {
    try {
      while (!(await isBridgeAlive(lookupEntry(key))) && isChildRunning(child)) {
        // Unref'd: a permanently importing editor must not keep the runtime
        // alive. If this process exits, the lock's editor pid keeps the start
        // protected for the next session.
        await delay(pollIntervalMs, true)
      }
    } finally {
      lock.release()
    }
  })().catch(() => {
    // A background release must never reject into the plugin runtime.
  })
}

/**
 * Lock left by a holder that exited while the detached editor it spawned still
 * runs. Such a lock is not stale (see isLockStale); callers wait for that
 * editor instead of starting a second one.
 */
function readPendingStart(key: string): LockOwner | undefined {
  const owner = readLockOwner(lockPath(key))
  if (owner && !isPidAlive(owner.pid) && isPidAlive(owner.editorPid)) {
    return owner
  }
  return undefined
}

/** One timeout message that tells the operator what was and was not observed. */
function buildWaitError(
  key: string,
  timeoutMs: number,
  lastEntry: RegistryEntry | undefined,
  extra?: string,
): string {
  const lines = [
    `[godot-editor] the Godot editor for ${key} did not become reachable within ${timeoutMs} ms.`,
    `  registry: ${registryPath()}`,
    `  last entry: ${describeEntry(lastEntry)}`,
  ]
  if (extra) {
    lines.push(`  cause: ${extra}`)
  }
  lines.push(
    "  The editor may still be importing the project: retry, or raise startupTimeoutMs.",
    "  If the entry is stale, stop the recorded process or delete its entry file.",
  )
  return lines.join("\n")
}

/**
 * Ensure the project directory has a running, reachable Godot editor.
 *
 * Fast path: a registry entry whose pid is alive and whose port accepts.
 * Otherwise one editor is started under the machine-wide lock - after a
 * re-check, so a concurrent session's start is reused instead of duplicated -
 * and the registry is polled until the entry is live. A poll that times out
 * while the spawned editor still runs keeps the lock under a watcher until the
 * editor registers or exits, so a retry normally waits for that editor instead
 * of starting a second one. This is best effort; the README lists the residual
 * failure modes.
 *
 * Returns the live registry entry. Throws when the editor cannot be started or
 * does not become reachable within startupTimeoutMs.
 */
export async function ensureEditor(directory: string, options: EnsureEditorOptions = {}): Promise<RegistryEntry> {
  const key = projectKey(directory)
  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const godotPath = options.godotPath ?? DEFAULT_GODOT_PATH

  const current = lookupEntry(key)
  if (await isBridgeAlive(current)) {
    return current as RegistryEntry
  }

  // A live pid with a closed port means the editor is still starting (or a
  // stale entry whose pid was recycled). Avoid starting a second editor for
  // the same project: the registry is last-writer-wins and the addon does not
  // support two editors on one project directory.
  if (current && isPidAlive(current.pid)) {
    return waitForBridge(key, { timeoutMs, pollIntervalMs })
  }

  // A previous session may have exited while its detached editor still
  // imports. Its lock names that editor and is therefore not stale: wait for
  // the editor instead of starting a second one. Once the editor exits, the
  // lock ages out and the next call starts a fresh one.
  const pending = readPendingStart(key)
  if (pending) {
    return waitForBridge(key, { timeoutMs, pollIntervalMs })
  }

  // The lock is held until the bridge is live (or the wait fails), so a
  // concurrent session in the same worktree normally waits instead of starting
  // a second editor while this one imports. Different worktrees lock different
  // keys and stay parallel.
  const lock = await acquireLock(key, timeoutMs + LOCK_WAIT_MARGIN_MS)
  let handedOff = false
  try {
    // Re-check under the lock: another session may have started it meanwhile.
    const underLock = await lookupEntrySettled(key)
    if (await isBridgeAlive(underLock)) {
      return underLock as RegistryEntry
    }
    if (underLock && isPidAlive(underLock.pid)) {
      // A live pid is already starting the editor; just wait.
      return await waitForBridge(key, { timeoutMs, pollIntervalMs })
    }
    const child = await startEditor(godotPath, directory)
    if (typeof child.pid === "number") {
      // The lock now outlives this process: while the editor runs, a later
      // session sees the start as pending instead of treating the dead holder
      // as stale and spawning a duplicate. Best effort: a crash between the
      // spawn above and this record (or a failed write) leaves no editor pid,
      // so a later session may still start a duplicate.
      lock.recordEditor(child.pid)
    }
    try {
      return await waitForBridge(key, { timeoutMs, pollIntervalMs, child })
    } catch (error) {
      if (isChildRunning(child)) {
        // The import outlived the startup timeout: keep the lock with a
        // watcher so the next call normally reuses it instead of starting a
        // duplicate editor.
        handedOff = true
        holdLockUntilSettled(key, child, lock, pollIntervalMs)
      }
      throw error
    }
  } finally {
    if (!handedOff) {
      lock.release()
    }
  }
}

/** Options accepted by {@link stopEditor}. */
export interface StopEditorOptions {
  /** How long the editor gets to exit after SIGTERM before SIGKILL (default 10000). */
  graceMs?: number
  /** Poll step while waiting for the editor to exit (default 100). */
  pollIntervalMs?: number
}

/** Send one signal to a pid, best effort; returns whether it was delivered. */
function signalPid(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean {
  try {
    process.kill(pid, signal)
    return true
  } catch {
    // Already gone (ESRCH) or not ours to signal (EPERM): nothing to do.
    return false
  }
}

/** Poll until the pid is gone; returns whether it is, honoring the deadline. */
async function waitForPidExit(pid: number, timeoutMs: number, pollIntervalMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isPidAlive(pid)) {
      return true
    }
    if (Date.now() >= deadline) {
      return false
    }
    await delay(pollIntervalMs)
  }
}

/**
 * Remove one project's registry entry, but only while it still names `pid`.
 *
 * The toolkit deregisters a cleanly exiting editor itself; this covers an
 * editor that was killed or crashed. The write is a read-modify-write with an
 * atomic rename, like the toolkit's own update, so the file is never left
 * half written; concurrent registrations stay last-writer-wins. Best effort by
 * design: a failed removal must not fail the plugin cleanup.
 */
function removeRegistryEntry(key: string, pid: number): void {
  const path = registryPath()
  let temp: string | undefined
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as RegistryFile
    const entry = parsed?.by_path?.[key]
    if (!entry || entry.pid !== pid || !parsed.by_path) {
      // Already deregistered by the toolkit, or the entry now belongs to a
      // newer editor: never remove someone else's record.
      return
    }
    delete parsed.by_path[key]
    temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(parsed, null, "\t"))
    renameSync(temp, path)
    temp = undefined
  } catch {
    // Missing, unreadable or unwritable registry: keep the entry.
  } finally {
    if (temp !== undefined) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // Nothing left to clean up.
      }
    }
  }
}

/**
 * Stop the Godot editor managed for one project directory.
 *
 * Only this project's registry entry is acted on: when it is live (pid alive
 * and port accepting), the editor gets SIGTERM and, after the grace period,
 * SIGKILL; its registry entry is removed when the toolkit did not deregister
 * it. A missing or dead entry is left alone - another project's editor is
 * never touched, even by pid. Idempotent and never throws: it runs from the
 * plugin cleanup, where a failure must not break the unload.
 */
export async function stopEditor(directory: string, options: StopEditorOptions = {}): Promise<void> {
  const graceMs = options.graceMs ?? DEFAULT_STOP_GRACE_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_STOP_POLL_INTERVAL_MS
  try {
    const key = projectKey(directory)
    const entry = lookupEntry(key)
    if (!entry || !isPidAlive(entry.pid) || !(await portAccepts(entry.port))) {
      return
    }
    const pid = entry.pid
    // The entry names this project and both liveness checks passed: this is
    // the editor to stop.
    signalPid(pid, "SIGTERM")
    if (!(await waitForPidExit(pid, graceMs, pollIntervalMs))) {
      signalPid(pid, "SIGKILL")
      await waitForPidExit(pid, graceMs, pollIntervalMs)
    }
    if (!isPidAlive(pid)) {
      // Only a stopped editor may lose its record: an unkillable process
      // (uninterruptible sleep, no permission) keeps its entry, so the next
      // start waits for it instead of running a duplicate.
      removeRegistryEntry(key, pid)
    }
  } catch {
    // Cleanup must never throw into the plugin runtime.
  }
}
