/**
 * Unit tests for the godot-editor plugin logic.
 *
 * Run with the built-in Node test runner (Node 22.18+ strips the types):
 *
 *   node --test test/editor.test.ts
 *
 * These tests touch no Godot editor: the start paths use stand-in executables
 * and the liveness checks use a throwaway TCP server of this process.
 */

import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"

import {
  acquireEditorLease,
  acquireLock,
  breakStaleLock,
  canonicalProjectPath,
  ensureEditor,
  entryFilePath,
  isPidAlive,
  leaseDir,
  lockPath,
  lookupEntry,
  portAccepts,
  projectKey,
  readRegistry,
  registryPath,
  signalPid,
  stopEditor,
  waitForPidExit,
} from "../src/editor.ts"

/** Run a test body against a private registry root. */
async function withTempRegistry(body: (registryRoot: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "godot-editor-test-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = root
  try {
    await body(root)
  } finally {
    if (previous === undefined) {
      delete process.env.XDG_DATA_HOME
    } else {
      process.env.XDG_DATA_HOME = previous
    }
    rmSync(root, { recursive: true, force: true })
  }
}

/** Write a projects.json with the given entries. */
function writeRegistry(root: string, entries: Record<string, Record<string, unknown>>): void {
  const directory = join(root, "godot-mcp-toolkit")
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "projects.json"), JSON.stringify({ by_path: entries }, null, "\t"))
}

/** Write a projects.json with one entry for the given key. */
function writeRegistryEntry(root: string, key: string, entry: Record<string, unknown>): void {
  writeRegistry(root, { [key]: entry })
}

/** A pid that certainly belonged to a process that already exited. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "0"])
  return result.pid ?? 999_999
}

/** Listen on a random loopback port; resolves with the port. */
function listen(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resolve({
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

/** A loopback port that nothing listens on (bound once, then closed). */
async function closedPort(): Promise<number> {
  const server = await listen()
  const port = server.port
  await server.close()
  return port
}

test("canonicalProjectPath strips trailing slashes and normalizes separators", () => {
  assert.equal(canonicalProjectPath("/srv/project/"), "/srv/project")
  assert.equal(canonicalProjectPath("/srv/project///"), "/srv/project")
  assert.equal(canonicalProjectPath("/srv/project"), "/srv/project")
  // Backslashes are always converted; casing is only folded on win32/darwin.
  assert.equal(canonicalProjectPath("C:\\Work\\Game\\"), process.platform === "win32" ? "c:/work/game" : "C:/Work/Game")
})

test("registryPath honors XDG_DATA_HOME", async () => {
  await withTempRegistry(async (root) => {
    assert.equal(registryPath(), join(root, "godot-mcp-toolkit", "projects.json"))
  })
})

test("readRegistry reads entries and tolerates a missing or corrupt file", async () => {
  await withTempRegistry(async (root) => {
    assert.deepEqual(readRegistry(), { by_path: {} })
    writeRegistryEntry(root, "/p", { pid: 1, port: 2 })
    assert.deepEqual(lookupEntry("/p"), { pid: 1, port: 2 })
    assert.equal(lookupEntry("/other"), undefined)
    writeFileSync(registryPath(), "{not json")
    assert.deepEqual(readRegistry(), { by_path: {} })
  })
})

test("isPidAlive accepts this process and rejects a dead pid", () => {
  assert.equal(isPidAlive(process.pid), true)
  assert.equal(isPidAlive(deadPid()), false)
  assert.equal(isPidAlive(undefined), false)
  assert.equal(isPidAlive(0), false)
  assert.equal(isPidAlive("123"), false)
})

test("portAccepts is true only for a listening port", async () => {
  const server = await listen()
  try {
    assert.equal(await portAccepts(server.port), true)
  } finally {
    await server.close()
  }
  assert.equal(await portAccepts(server.port, 200), false)
  assert.equal(await portAccepts(0), false)
  assert.equal(await portAccepts(undefined), false)
})

test("acquireLock is exclusive and released locks can be retaken", async () => {
  await withTempRegistry(async () => {
    const key = "/srv/locked-project"
    const first = await acquireLock(key, 1000)
    await assert.rejects(acquireLock(key, 200), /timed out .* editor-start lock/)
    first.release()
    const second = await acquireLock(key, 1000)
    second.release()
  })
})

test("acquireLock breaks a lock whose owner is dead", async () => {
  await withTempRegistry(async () => {
    const key = "/srv/stale-project"
    const path = lockPath(key)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now()}\n`)
    const lock = await acquireLock(key, 1000)
    lock.release()
  })
})

test("acquireLock still honors its deadline when a live breaker blocks the takeover", async () => {
  await withTempRegistry(async () => {
    const key = "/srv/blocked-takeover"
    const path = lockPath(key)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    // A live contender holds the break claim: the stale lock cannot be taken
    // over, and acquireLock must still time out instead of spinning.
    writeFileSync(`${path}.breaker`, `${process.pid}\n`)
    await assert.rejects(acquireLock(key, 150), /timed out .* editor-start lock/)
  })
})

test("locks of different projects are independent", async () => {
  await withTempRegistry(async () => {
    // Per-worktree parallelism: different project keys never share a lock.
    const first = await acquireLock("/srv/worktree-one", 1000)
    const second = await acquireLock("/srv/worktree-two", 1000)
    first.release()
    second.release()
  })
})

test("ensureEditor reuses a live registry entry without starting anything", async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    try {
      const key = canonicalProjectPath("/srv/live-project")
      const entry = { pid: process.pid, port: server.port, started_at: 1 }
      writeRegistryEntry(root, key, entry)
      const result = await ensureEditor("/srv/live-project", { startupTimeoutMs: 500 })
      assert.deepEqual(result, entry)
    } finally {
      await server.close()
    }
  })
})

test("ensureEditor fails explicitly when the Godot executable cannot start", async () => {
  await withTempRegistry(async () => {
    await assert.rejects(
      ensureEditor("/srv/no-godot-project", { godotPath: "/nonexistent/godot", startupTimeoutMs: 1000 }),
      /cannot start "\/nonexistent\/godot"/,
    )
    // The failed start must not leave the start lock behind.
    const lock = await acquireLock("/srv/no-godot-project", 1000)
    lock.release()
  })
})

test("ensureEditor reports an editor that exits before registering", async () => {
  await withTempRegistry(async () => {
    // /bin/true stands in for a Godot that starts and exits immediately.
    await assert.rejects(ensureEditor("/srv/exiting-project", { godotPath: "/bin/true", startupTimeoutMs: 5000 }), /exited early/)
  })
})

/** Poll a condition until it holds; fails the test after a generous budget. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A stand-in Godot executable that logs every run and acts on a schedule. */
interface FakeGodot {
  command: string
  /** Pids of the processes started so far. */
  pids: () => number[]
  /** Number of processes started so far. */
  runs: () => number
  /** Kill everything this stand-in started. */
  stop: () => void
}

/**
 * Build a stand-in `godot` that records each invocation. With registerAfterMs
 * it publishes a registry entry (its own pid plus a listening port) after that
 * delay; with exitAfterMs it exits after that delay; with holdMs it stays alive
 * without ever registering (a permanently importing editor).
 */
function makeFakeGodot(options: { registerAfterMs?: number; exitAfterMs?: number; holdMs?: number } = {}): FakeGodot {
  const root = mkdtempSync(join(tmpdir(), "godot-editor-fake-"))
  const log = join(root, "runs.log")
  writeFileSync(log, "")
  const script = join(root, "fake-godot.mjs")
  // Plain concatenation inside the generated script: no template literals, so
  // this outer template stays readable.
  writeFileSync(
    script,
    `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"

appendFileSync(${JSON.stringify(log)}, process.pid + "\\n")
const args = process.argv.slice(2)
const pathIndex = args.indexOf("--path")
const directory = pathIndex >= 0 ? args[pathIndex + 1] : ""
const key = directory.replace(/\\\\/g, "/").replace(/\\/+$/, "")
const registerAfter = ${options.registerAfterMs ?? -1}
const exitAfter = ${options.exitAfterMs ?? -1}
const holdFor = ${options.holdMs ?? -1}
if (registerAfter >= 0) {
  setTimeout(() => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const registryDir = join(process.env.XDG_DATA_HOME || "", "godot-mcp-toolkit")
      mkdirSync(registryDir, { recursive: true })
      writeFileSync(
        join(registryDir, "projects.json"),
        JSON.stringify({ by_path: { [key]: { pid: process.pid, port: address.port, started_at: Date.now() } } }),
      )
    })
  }, registerAfter)
}
if (exitAfter >= 0) {
  setTimeout(() => process.exit(0), exitAfter)
}
if (holdFor >= 0) {
  // A pending timer keeps this stand-in alive without registering anything.
  setTimeout(() => {}, holdFor)
}
`,
  )
  const command = join(root, "fake-godot")
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, {
    mode: 0o755,
  })
  const pids = (): number[] => {
    const text = readFileSync(log, "utf8").trim()
    return text === "" ? [] : text.split("\n").map(Number)
  }
  return {
    command,
    pids,
    runs: () => pids().length,
    stop: () => {
      for (const pid of pids()) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // Already gone.
        }
      }
    },
  }
}

test("a startup timeout keeps the start lock while the spawned editor still runs", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async () => {
    // Registers late: the first call times out long before the entry lands.
    const fake = makeFakeGodot({ registerAfterMs: 800 })
    try {
      await assert.rejects(
        ensureEditor("/srv/slow-import", { godotPath: fake.command, startupTimeoutMs: 150, pollIntervalMs: 20 }),
        /did not become reachable/,
      )
      await waitFor(() => fake.runs() === 1, "the first editor start")
      // The lock is still held by the timed-out start, so this call waits for
      // the same editor instead of spawning a second one for the project.
      const entry = await ensureEditor("/srv/slow-import", {
        godotPath: fake.command,
        startupTimeoutMs: 5000,
        pollIntervalMs: 20,
      })
      assert.equal(typeof entry.pid, "number")
      assert.equal(fake.runs(), 1, "one project must never run two editors")
    } finally {
      fake.stop()
    }
  })
})

test("the start lock is released when a timed-out editor exits without registering", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async () => {
    const fake = makeFakeGodot({ exitAfterMs: 400 })
    try {
      await assert.rejects(
        ensureEditor("/srv/abandoned-import", { godotPath: fake.command, startupTimeoutMs: 100, pollIntervalMs: 20 }),
        /did not become reachable/,
      )
      // The pending editor exits, its watcher releases the lock, and a retry is
      // allowed to start a new editor instead of timing out on a dead lock.
      await assert.rejects(
        ensureEditor("/srv/abandoned-import", { godotPath: fake.command, startupTimeoutMs: 150, pollIntervalMs: 20 }),
        /did not become reachable/,
      )
      // The stand-in logs its pid asynchronously right after exec.
      await waitFor(() => fake.runs() === 2, "the second editor start")
    } finally {
      fake.stop()
    }
  })
})

test("breakStaleLock removes a lock whose owner is dead", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/genuinely-stale")
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    assert.equal(breakStaleLock(path), true)
    assert.equal(existsSync(path), false)
  })
})

test("breakStaleLock keeps a fresh lock another contender just acquired", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/taken-over")
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    // The interleaving under test: before this contender's rename runs, another
    // contender breaks the stale lock and creates its own.
    rmSync(path, { recursive: true, force: true })
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${process.pid}\n${Date.now()}\n`)

    assert.equal(breakStaleLock(path), false)
    assert.equal(existsSync(path), true, "a lock that is not stale must never be removed")
    assert.equal(readFileSync(join(path, "owner"), "utf8").split("\n")[0], String(process.pid))
  })
})

test("breakStaleLock keeps a lock created but not yet owned", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/mid-acquisition")
    // Another contender is between mkdir and its owner write.
    mkdirSync(path, { recursive: true })
    assert.equal(breakStaleLock(path), false)
    assert.equal(existsSync(path), true)
    // The abandoned break claim must not block the real owner.
    assert.equal(existsSync(`${path}.breaker`), false)
  })
})

test("breakStaleLock breaks an ownerless lock once it exceeds the stale age", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/paused-acquisition")
    mkdirSync(path, { recursive: true })
    // A holder paused between mkdir and its owner write: only age can tell it
    // from a crashed one.
    const old = new Date(Date.now() - 120_000)
    utimesSync(path, old, old)
    assert.equal(breakStaleLock(path), true)
    assert.equal(existsSync(path), false)
  })
})

test("breakStaleLock never moves a lock acquired by another contender", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/three-contenders")
    // A and C have both read this stale lock before either acts on it.
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    // B wins the race: it breaks the stale lock and creates its own.
    assert.equal(breakStaleLock(path), true)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${process.pid}\n${Date.now()}\n`)
    // A and C now act on their stale read: neither may move B's fresh lock,
    // and no tombstone may strand it.
    assert.equal(breakStaleLock(path), false)
    assert.equal(breakStaleLock(path), false)
    assert.equal(existsSync(path), true)
    assert.equal(readFileSync(join(path, "owner"), "utf8").split("\n")[0], String(process.pid))
    assert.deepEqual(
      readdirSync(dirname(path)).filter((name) => name.includes(".stale.")),
      [],
      "a fresh lock is never renamed into a tombstone",
    )
  })
})

test("breakStaleLock waits for a live contender that claimed the break", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/breaker-held")
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    // Another contender is already deciding: its claim is live.
    writeFileSync(`${path}.breaker`, `${process.pid}\n`)
    assert.equal(breakStaleLock(path), false)
    assert.equal(existsSync(path), true)
    // The contender's unique claim source is cleaned up on every path.
    assert.deepEqual(readdirSync(dirname(path)).filter((name) => name.includes(".breaker.")), [])
  })
})

test("an empty break claim is abandoned, never a live claim", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/empty-claim")
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    // A live claim is published atomically with its content, so an empty file
    // can only be a leftover and is taken over.
    writeFileSync(`${path}.breaker`, "")
    assert.equal(breakStaleLock(path), true)
    assert.equal(existsSync(path), false)
    assert.equal(existsSync(`${path}.breaker`), false)
  })
})

test("breakStaleLock takes over a break claim whose contender died", async () => {
  await withTempRegistry(async () => {
    const path = lockPath("/srv/breaker-dead")
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now() - 120_000}\n`)
    writeFileSync(`${path}.breaker`, `${deadPid()}\n`)
    assert.equal(breakStaleLock(path), true)
    assert.equal(existsSync(path), false)
  })
})

test("a lock whose starter died but whose editor still runs is not stale", async () => {
  await withTempRegistry(async () => {
    const key = "/srv/orphaned-start"
    const path = lockPath(key)
    mkdirSync(path, { recursive: true })
    // The plugin process is gone; the detached editor it spawned is not.
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now()}\n${process.pid}\n`)
    assert.equal(breakStaleLock(path), false)
    await assert.rejects(acquireLock(key, 150), /timed out .* editor-start lock/)
    assert.equal(existsSync(path), true)
  })
})

test("ensureEditor waits for the editor of an orphaned start instead of spawning a second", async () => {
  await withTempRegistry(async () => {
    const project = "/srv/orphaned-project"
    const path = lockPath(projectKey(project))
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now()}\n${process.pid}\n`)
    const fake = makeFakeGodot({ holdMs: 5000 })
    try {
      await assert.rejects(
        ensureEditor(project, { godotPath: fake.command, startupTimeoutMs: 150, pollIntervalMs: 20 }),
        /did not become reachable/,
      )
      assert.equal(fake.runs(), 0, "the still-importing editor must be reused, not duplicated")
    } finally {
      fake.stop()
    }
  })
})

test("a lock records the editor it spawned and never annotates a replaced lock", async () => {
  await withTempRegistry(async () => {
    const key = "/srv/recorded-editor"
    const handle = await acquireLock(key, 1000)
    const path = lockPath(key)
    handle.recordEditor(12345)
    assert.deepEqual(readFileSync(join(path, "owner"), "utf8").trim().split("\n").slice(2), ["12345"])
    // A takeover replaced the lock: the old handle must not write into it.
    rmSync(path, { recursive: true, force: true })
    mkdirSync(path)
    writeFileSync(join(path, "owner"), `${deadPid()}\n${Date.now()}\n`)
    handle.recordEditor(54321)
    assert.equal(readFileSync(join(path, "owner"), "utf8").trim().split("\n").length, 2)
    handle.release()
    rmSync(path, { recursive: true, force: true })
  })
})

/** Wait for a child process to exit; kill it and fail after timeoutMs. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error("the child process did not exit"))
    }, timeoutMs)
    child.once("exit", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

test(
  "the start watcher does not keep its process alive and the lock outlives it",
  { skip: process.platform === "win32" },
  async () => {
    await withTempRegistry(async (root) => {
      const project = mkdtempSync(join(tmpdir(), "godot-editor-project-"))
      // Never registers and keeps running: only an unref'd watcher timer lets
      // the plugin process exit while this stand-in still imports.
      const fake = makeFakeGodot({ holdMs: 30_000 })
      const script = join(root, "watcher-exit.mjs")
      writeFileSync(
        script,
        `import { ensureEditor } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "editor.ts"))}
try {
  await ensureEditor(${JSON.stringify(project)}, { godotPath: ${JSON.stringify(fake.command)}, startupTimeoutMs: 120, pollIntervalMs: 10 })
} catch {
  // Expected: the stand-in editor never registers.
}
`,
      )
      try {
        const child = spawn(process.execPath, [script], {
          env: { ...process.env, XDG_DATA_HOME: root },
          stdio: "ignore",
        })
        assert.equal(await waitForExit(child, 5000), 0, "the watcher must not hold the process open")
        await waitFor(() => fake.runs() === 1, "the stand-in editor start")

        // The lock survives the process that took it: its owner record names
        // the still-running editor, so the next session waits instead of
        // starting a second one.
        const path = lockPath(projectKey(project))
        const owner = readFileSync(join(path, "owner"), "utf8").trim().split("\n")
        assert.equal(Number(owner[0]), child.pid)
        assert.equal(owner[2], String(fake.pids()[0]))
        await assert.rejects(
          ensureEditor(project, { godotPath: fake.command, startupTimeoutMs: 150, pollIntervalMs: 20 }),
          /did not become reachable/,
        )
        assert.equal(fake.runs(), 1, "an editor that outlived its starter is never duplicated")
      } finally {
        fake.stop()
        rmSync(project, { recursive: true, force: true })
      }
    })
  },
)

test("release never removes a lock it cannot prove is its own", async () => {
  await withTempRegistry(async () => {
    const key = "/srv/released-twice"
    const handle = await acquireLock(key, 1000)
    const path = lockPath(key)
    // A takeover replaced the lock directory; the owner file is not written yet.
    rmSync(path, { recursive: true, force: true })
    mkdirSync(path)
    handle.release()
    assert.equal(existsSync(path), true, "an unowned fresh lock belongs to someone else")
    rmSync(path, { recursive: true, force: true })
  })
})

test("projectKey resolves symlinks like the toolkit's globalize_path", { skip: process.platform === "win32" }, () => {
  const real = mkdtempSync(join(tmpdir(), "godot-editor-real-"))
  const link = `${real}-link`
  symlinkSync(real, link)
  try {
    assert.equal(projectKey(link), canonicalProjectPath(real))
    assert.equal(projectKey(`${link}/`), canonicalProjectPath(real))
  } finally {
    rmSync(link, { force: true })
    rmSync(real, { recursive: true, force: true })
  }
})

test("ensureEditor finds the registry entry of a symlinked project directory", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const real = mkdtempSync(join(tmpdir(), "godot-editor-real-"))
    const link = `${real}-link`
    symlinkSync(real, link)
    const server = await listen()
    try {
      const entry = { pid: process.pid, port: server.port, started_at: 1 }
      writeRegistryEntry(root, canonicalProjectPath(real), entry)
      const result = await ensureEditor(link, { godotPath: "/nonexistent/godot", startupTimeoutMs: 500 })
      assert.deepEqual(result, entry)
    } finally {
      await server.close()
      rmSync(link, { force: true })
      rmSync(real, { recursive: true, force: true })
    }
  })
})

/** Spawn a stand-in editor process that stays alive until signalled. */
function spawnStandIn(script = "setInterval(() => {}, 1000)"): ChildProcess {
  return spawn(process.execPath, ["-e", script], { stdio: "ignore" })
}

/** Kill a stand-in, tolerating one that already exited. */
function killStandIn(child: ChildProcess): void {
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
}

test("stopEditor stops a live entry and drops its registry record", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    // The port is what makes the entry live; the stand-in only supplies the
    // pid that must be signalled.
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const key = canonicalProjectPath("/srv/stop-live")
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      await stopEditor("/srv/stop-live", { graceMs: 5000, pollIntervalMs: 10 })
      await waitFor(() => editor.signalCode !== null, "the stand-in editor to exit")
      assert.equal(editor.signalCode, "SIGTERM")
      assert.equal(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("stopEditor leaves a dead entry alone and shrugs off a missing one", async () => {
  await withTempRegistry(async (root) => {
    const key = canonicalProjectPath("/srv/stop-dead")
    const entry = { pid: deadPid(), port: 65000, started_at: 1 }
    writeRegistryEntry(root, key, entry)
    await stopEditor("/srv/stop-dead", { graceMs: 100, pollIntervalMs: 10 })
    assert.deepEqual(lookupEntry(key), entry, "a dead entry is not this call's business")
    // No registry file at all: also a no-op, not a throw.
    await stopEditor("/srv/never-started")
  })
})

test("stopEditor never touches another project's entry", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const target = spawnStandIn()
    const other = spawnStandIn()
    try {
      const targetKey = canonicalProjectPath("/srv/stop-target")
      const otherKey = canonicalProjectPath("/srv/stop-other")
      // Both entries are live on the same port: only the project key may
      // decide which pid is stopped.
      writeRegistry(root, {
        [targetKey]: { pid: target.pid, port: server.port, started_at: 1 },
        [otherKey]: { pid: other.pid, port: server.port, started_at: 2 },
      })
      await stopEditor("/srv/stop-target", { graceMs: 5000, pollIntervalMs: 10 })
      await waitFor(() => target.signalCode !== null, "the target editor to exit")
      assert.equal(isPidAlive(other.pid), true, "another project's editor must keep running")
      assert.deepEqual(lookupEntry(otherKey), { pid: other.pid, port: server.port, started_at: 2 })
      assert.equal(lookupEntry(targetKey), undefined)
    } finally {
      await server.close()
      killStandIn(target)
      killStandIn(other)
    }
  })
})

test("stopEditor kills an editor that ignores SIGTERM", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const marker = join(root, "stubborn-ready")
    // The marker proves the handler is installed before the signal arrives.
    const editor = spawnStandIn(
      `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""); setInterval(() => {}, 1000)`,
    )
    try {
      const key = canonicalProjectPath("/srv/stop-stubborn")
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      await waitFor(() => existsSync(marker), "the stubborn stand-in to install its handler")
      await stopEditor("/srv/stop-stubborn", { graceMs: 200, pollIntervalMs: 10 })
      await waitFor(() => editor.signalCode !== null, "the stubborn editor to be killed")
      assert.equal(editor.signalCode, "SIGKILL")
      assert.equal(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("signalPid reports whether the signal was delivered", { skip: process.platform === "win32" }, async () => {
  const standIn = spawnStandIn()
  try {
    assert.equal(signalPid(standIn.pid as number, "SIGTERM"), true)
    await waitFor(() => standIn.signalCode !== null, "the stand-in to exit")
  } finally {
    killStandIn(standIn)
  }
  assert.equal(signalPid(deadPid(), "SIGTERM"), false)
})

test("waitForPidExit honors its deadline for a process that stays alive", async () => {
  const started = Date.now()
  assert.equal(await waitForPidExit(process.pid, 100, 10), false)
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 100, `returned after ${elapsed} ms`)
  assert.ok(elapsed < 2000, `returned after ${elapsed} ms`)
})

test("stopEditor stops a verified editor that has not opened its port yet", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const editor = spawnStandIn()
    try {
      const key = canonicalProjectPath("/srv/stop-importing")
      // A live pid with a closed port: the process started for this project, so
      // the entry is not a recycled pid and the editor is still importing.
      writeRegistryEntry(root, key, { pid: editor.pid, port: await closedPort(), started_at: Math.floor(Date.now() / 1000) })
      // The write-side entry file is the toolkit's source of truth for the row.
      const entryFile = entryFilePath(key)
      mkdirSync(dirname(entryFile), { recursive: true })
      writeFileSync(entryFile, JSON.stringify({ pid: editor.pid, port: 65000 }))
      await stopEditor("/srv/stop-importing", { graceMs: 5000, pollIntervalMs: 10 })
      await waitFor(() => editor.signalCode !== null, "the importing editor to exit")
      assert.equal(editor.signalCode, "SIGTERM")
      assert.equal(lookupEntry(key), undefined)
      assert.equal(existsSync(entryFile), false, "the dead editor's entry file is removed")
    } finally {
      killStandIn(editor)
    }
  })
})

test("stopEditor leaves a recycled pid alone and drops its stale record", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const unrelated = spawnStandIn()
    try {
      const key = canonicalProjectPath("/srv/stop-recycled")
      // The entry predates the process that now owns the pid.
      writeRegistryEntry(root, key, {
        pid: unrelated.pid,
        port: await closedPort(),
        started_at: Math.floor(Date.now() / 1000) - 3600,
      })
      await stopEditor("/srv/stop-recycled", { graceMs: 100, pollIntervalMs: 10 })
      assert.equal(isPidAlive(unrelated.pid), true, "a recycled pid is never signalled")
      assert.equal(lookupEntry(key), undefined, "the stale record is dropped")
    } finally {
      killStandIn(unrelated)
    }
  })
})

/** Whether /proc reports the process as an unreaped zombie. */
function isZombie(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z") ?? false
  } catch {
    return false
  }
}

/**
 * Spawn an unreaped zombie: a parent process blocks its event loop after
 * spawning a child, so the exited child is never reaped for the test duration.
 * Linux only - the check reads /proc.
 */
async function spawnZombie(): Promise<{ pid: number; stop: () => void }> {
  const root = mkdtempSync(join(tmpdir(), "godot-editor-zombie-"))
  const script = join(root, "zombie-parent.mjs")
  writeFileSync(
    script,
    `import { spawn } from "node:child_process"
const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" })
console.log(child.pid)
const end = Date.now() + 60000
while (Date.now() < end) {}
`,
  )
  const parent = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] })
  const pid = await new Promise<number>((resolve, reject) => {
    let text = ""
    parent.stdout?.on("data", (chunk) => {
      text += String(chunk)
      const line = text.split("\n")[0]
      if (line) {
        resolve(Number(line))
      }
    })
    parent.once("error", reject)
  })
  await waitFor(() => isZombie(pid), "the unreaped child")
  return {
    pid,
    stop: () => {
      parent.kill("SIGKILL")
    },
  }
}

test("stopEditor bounds the wait after SIGKILL and keeps a live entry", { skip: process.platform !== "linux" }, async () => {
  await withTempRegistry(async (root) => {
    const zombie = await spawnZombie()
    try {
      const key = canonicalProjectPath("/srv/stop-zombie")
      const entry = { pid: zombie.pid, port: await closedPort(), started_at: Math.floor(Date.now() / 1000) }
      writeRegistryEntry(root, key, entry)
      const started = Date.now()
      await stopEditor("/srv/stop-zombie", { graceMs: 500, killWaitMs: 50, pollIntervalMs: 10 })
      const elapsed = Date.now() - started
      // SIGKILL cannot reap an unreaped zombie: the entry of a still-live pid
      // must stay, and the wait after SIGKILL is bounded, not another grace.
      assert.equal(isPidAlive(zombie.pid), true)
      assert.deepEqual(lookupEntry(key), entry)
      assert.ok(elapsed < 900, `cleanup waited ${elapsed} ms`)
    } finally {
      zombie.stop()
    }
  })
})

test("cleanup waits for the toolkit registry lock and keeps concurrent updates", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const key = canonicalProjectPath("/srv/stop-concurrent")
      const otherKey = canonicalProjectPath("/srv/stop-other")
      const entry = { pid: editor.pid, port: server.port, started_at: 1 }
      writeRegistryEntry(root, key, entry)
      // A toolkit writer is mid-rebuild: it holds the shared registry lock.
      const lock = registryPath() + ".lock"
      writeFileSync(lock, `${process.pid}:${Math.floor(Date.now() / 1000)}`)
      const stopping = stopEditor("/srv/stop-concurrent", { graceMs: 5000, pollIntervalMs: 10 })
      await waitFor(() => editor.signalCode !== null, "the stand-in editor to exit")
      // The plugin must not edit projects.json while the toolkit holds the lock.
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.deepEqual(lookupEntry(key), entry)
      // The concurrent writer publishes a registry that also has another project.
      writeRegistry(root, { [key]: entry, [otherKey]: { pid: 123, port: 456 } })
      rmSync(lock, { force: true })
      await stopping
      assert.equal(lookupEntry(key), undefined)
      assert.deepEqual(lookupEntry(otherKey), { pid: 123, port: 456 }, "the concurrent update is not lost")
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("cleanup takes over a stale toolkit registry lock", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const key = canonicalProjectPath("/srv/stop-stale-lock")
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const lock = registryPath() + ".lock"
      writeFileSync(lock, `${deadPid()}:${Math.floor(Date.now() / 1000) - 60}`)
      const started = Date.now()
      await stopEditor("/srv/stop-stale-lock", { graceMs: 5000, pollIntervalMs: 10 })
      await waitFor(() => editor.signalCode !== null, "the stand-in editor to exit")
      assert.equal(lookupEntry(key), undefined)
      assert.ok(Date.now() - started < 5000, "a stale lock is not waited out")
      assert.equal(existsSync(lock), false, "the lock this call took is released")
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("cleanup keeps a newer editor's entry file", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const unrelated = spawnStandIn()
    const pid = unrelated.pid as number
    try {
      const key = canonicalProjectPath("/srv/stop-entry-file")
      // A stale projection row whose pid was recycled; the write-side entry
      // file already names a newer editor.
      writeRegistryEntry(root, key, {
        pid,
        port: await closedPort(),
        started_at: Math.floor(Date.now() / 1000) - 3600,
      })
      const path = entryFilePath(key)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify({ pid: pid + 1, port: 1234 }))
      await stopEditor("/srv/stop-entry-file", { graceMs: 100, pollIntervalMs: 10 })
      assert.equal(isPidAlive(pid), true, "a recycled pid is never signalled")
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { pid: pid + 1, port: 1234 })
      assert.equal(lookupEntry(key), undefined, "the stale projection row is dropped")
    } finally {
      killStandIn(unrelated)
    }
  })
})

test("a shared editor is stopped only by its last live lease", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/shared-editor"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const first = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      const second = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      assert.ok(first && second)
      await first.release()
      assert.equal(isPidAlive(editor.pid), true, "another instance still uses the editor")
      assert.notEqual(lookupEntry(key), undefined)
      await second.release()
      await waitFor(() => editor.signalCode !== null, "the editor to be stopped")
      assert.equal(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("a stale lease does not keep the editor alive", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/stale-lease"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      // A crashed plugin instance left its claim behind.
      const dir = leaseDir(key)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${deadPid()}-gone.lease`), `${deadPid()}\n`)
      const lease = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      assert.ok(lease)
      await lease.release()
      await waitFor(() => editor.signalCode !== null, "the editor to be stopped")
      assert.equal(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("releasing a lease twice is a no-op", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/double-release"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const lease = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      assert.ok(lease)
      await lease.release()
      await waitFor(() => editor.signalCode !== null, "the editor to be stopped")
      // A second release must not throw or act again.
      await lease.release()
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("a lease claim never writes behind a start lock holder", async () => {
  await withTempRegistry(async () => {
    const project = "/srv/claim-race"
    const key = canonicalProjectPath(project)
    const held = await acquireLock(key, 1000)
    try {
      // The holder may be a release that already counted zero claims and is
      // stopping the editor: a claim written behind its back would let the
      // editor be killed under this instance. The claim must wait and fail
      // closed instead of proceeding unprotected.
      await assert.rejects(acquireEditorLease(project, 100), /editor-start lock/)
      assert.equal(existsSync(leaseDir(key)), false, "no claim was written without the lock")
    } finally {
      held.release()
    }
    // Once the lock is free the claim succeeds.
    const lease = await acquireEditorLease(project, 1000, { stopDelayMs: 0 })
    await lease.release()
  })
})

test("an unreadable lease entry keeps the editor alive", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/unreadable-lease"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const lease = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      // A foreign claim that cannot be read (a directory: EISDIR on every
      // platform). It may belong to a live instance.
      mkdirSync(join(leaseDir(key), "foreign.lease"), { recursive: true })
      await lease.release()
      assert.equal(isPidAlive(editor.pid), true, "unknown lease state never stops the editor")
      assert.notEqual(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("an unreadable lease directory keeps the editor alive", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/unreadable-lease-dir"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const lease = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      // Enumerating the claims now fails with ENOTDIR, which is not proof that
      // nobody uses the editor.
      const dir = leaseDir(key)
      renameSync(dir, `${dir}.moved`)
      writeFileSync(dir, "not a directory")
      await lease.release()
      assert.equal(isPidAlive(editor.pid), true, "unknown lease state never stops the editor")
      assert.notEqual(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("the editor stops after the stop delay when nobody reuses it", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/grace-stop"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const lease = await acquireEditorLease(project, undefined, { stopDelayMs: 120 })
      await lease.release()
      assert.equal(isPidAlive(editor.pid), true, "the editor outlives the last release for the stop delay")
      await waitFor(() => editor.signalCode !== null, "the editor to be stopped after the delay")
      await waitFor(() => lookupEntry(key) === undefined, "the editor's registry record to be removed")
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("a new lease cancels a pending delayed stop", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/grace-reuse"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const first = await acquireEditorLease(project, undefined, { stopDelayMs: 120 })
      await first.release()
      const second = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      await new Promise((resolve) => setTimeout(resolve, 250))
      assert.equal(isPidAlive(editor.pid), true, "the new claim cancelled the pending stop")
      assert.notEqual(lookupEntry(key), undefined)
      await second.release()
      await waitFor(() => editor.signalCode !== null, "the editor to be stopped after the last release")
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

test("a lease left by another dead instance of this process does not keep the editor alive", { skip: process.platform === "win32" }, async () => {
  await withTempRegistry(async (root) => {
    const server = await listen()
    const editor = spawnStandIn()
    try {
      const project = "/srv/leftover-lease"
      const key = canonicalProjectPath(project)
      writeRegistryEntry(root, key, { pid: editor.pid, port: server.port, started_at: 1 })
      const lease = await acquireEditorLease(project, undefined, { stopDelayMs: 0 })
      // Every plugin instance shares this pid: a lease file of a dead instance
      // carries the same pid but is not a live claim of this process.
      const leftover = join(leaseDir(key), `${process.pid}-leftover.lease`)
      writeFileSync(leftover, `${process.pid}\n`)
      await lease.release()
      await waitFor(() => editor.signalCode !== null, "the editor to be stopped")
      assert.equal(existsSync(leftover), false, "the leftover claim is removed")
      assert.equal(lookupEntry(key), undefined)
    } finally {
      await server.close()
      killStandIn(editor)
    }
  })
})

/** A stand-in headless editor process whose command line matches the scan. */
function spawnProjectEditor(project: string): ChildProcess {
  const root = mkdtempSync(join(tmpdir(), "godot-editor-stray-"))
  const script = join(root, "stray-editor.mjs")
  writeFileSync(script, "setInterval(() => {}, 1000)\n")
  return spawn(process.execPath, [script, "--headless", "--editor", "--path", project], { stdio: "ignore" })
}

/** Wait until a process command line is visible in /proc. */
async function waitForCommandLine(pid: number | undefined, marker: string): Promise<void> {
  assert.equal(typeof pid, "number")
  await waitFor(() => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(marker)
    } catch {
      return false
    }
  }, `process ${pid} to start with ${marker}`)
}

test("stopEditor stops a stray headless editor the registry does not know", { skip: process.platform !== "linux" }, async () => {
  await withTempRegistry(async () => {
    const project = "/srv/stray-editor"
    const otherProject = "/srv/stray-other"
    const stray = spawnProjectEditor(project)
    const other = spawnProjectEditor(otherProject)
    try {
      await waitForCommandLine(stray.pid, "--headless")
      await waitForCommandLine(other.pid, "--headless")
      await stopEditor(project, { graceMs: 5000, pollIntervalMs: 10 })
      await waitFor(() => stray.signalCode !== null, "the stray editor to be stopped")
      assert.equal(stray.signalCode, "SIGTERM")
      assert.equal(isPidAlive(other.pid), true, "another project's headless editor is untouched")
    } finally {
      killStandIn(stray)
      killStandIn(other)
    }
  })
})

test("ensureEditor stops a stray editor of the project before starting a new one", { skip: process.platform !== "linux" }, async () => {
  await withTempRegistry(async () => {
    const fake = makeFakeGodot({ registerAfterMs: 20 })
    const project = "/srv/ensure-stray"
    const stray = spawnProjectEditor(project)
    try {
      await waitForCommandLine(stray.pid, "--headless")
      const entry = await ensureEditor(project, { godotPath: fake.command, startupTimeoutMs: 3000, pollIntervalMs: 20 })
      assert.equal(typeof entry.pid, "number")
      await waitFor(() => stray.signalCode !== null, "the stray editor to be stopped")
      assert.equal(fake.runs(), 1, "exactly one fresh editor is started")
    } finally {
      killStandIn(stray)
      fake.stop()
    }
  })
})
