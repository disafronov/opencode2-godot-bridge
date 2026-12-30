/**
 * Integration tests for the plugin wiring in src/index.ts.
 *
 * The OpenCode runtime is replaced by a minimal stand-in context: the real
 * setup() runs against a fake MCP domain and tool hook, with a stand-in editor
 * process and a throwaway TCP server instead of Godot.
 */

import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { acquireLock, leaseDir, projectKey } from "../src/editor.ts"
import plugin from "../src/index.ts"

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

/** Publish one live editor entry for the project. */
function writeRegistry(directory: string, pid: number, port: number): void {
  const registry = join(process.env.XDG_DATA_HOME as string, "godot-mcp-toolkit")
  mkdirSync(registry, { recursive: true })
  writeFileSync(
    join(registry, "projects.json"),
    JSON.stringify({ by_path: { [projectKey(directory)]: { pid, port, started_at: 1 } } }, null, "\t"),
  )
}

/** Kill a stand-in, tolerating one that already exited. */
function killStandIn(child: ChildProcess): void {
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
}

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

/** The registration fields the plugin sets through the MCP transform. */
interface RegisteredServer {
  environment: Record<string, string>
}

test("a failed MCP reload is retried on the next godot tool call", async () => {
  const dataHome = mkdtempSync(join(tmpdir(), "godot-editor-index-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = dataHome
  const project = mkdtempSync(join(tmpdir(), "godot-editor-project-"))
  const editorProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  const first = await listen()
  const second = await listen()
  try {
    const editorPid = editorProcess.pid as number
    writeRegistry(project, editorPid, first.port)

    type Hook = (event: { tool: string }) => Promise<void>
    let hook: Hook | undefined
    const transforms: Array<(editor: { set(name: string, server: RegisteredServer): void }) => void> = []
    const applied = new Map<string, RegisteredServer>()
    const editor = {
      set(name: string, server: RegisteredServer): void {
        applied.set(name, server)
      },
    }
    let reloads = 0
    const ctx = {
      location: { directory: project },
      options: { stopDelayMs: 0 },
      mcp: {
        transform: async (callback: (target: typeof editor) => void) => {
          transforms.push(callback)
          callback(editor)
          return {
            dispose: async () => {
              applied.clear()
            },
          }
        },
        reload: async () => {
          reloads += 1
          if (reloads === 1) {
            throw new Error("reload failed")
          }
          for (const callback of transforms) {
            callback(editor)
          }
        },
      },
      tool: {
        hook: async (_name: string, callback: Hook) => {
          hook = callback
        },
      },
    }

    const cleanup = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0])
    assert.equal(typeof cleanup, "function")
    assert.equal(applied.get("godot")?.environment.GODOT_MCP_EDITOR_PORT, String(first.port))

    // The editor restarted on another port.
    await first.close()
    writeRegistry(project, editorPid, second.port)

    await assert.rejects(hook!({ tool: "godot_editor_screenshot" }), /reload failed/)
    assert.equal(
      applied.get("godot")?.environment.GODOT_MCP_EDITOR_PORT,
      String(first.port),
      "a failed reload keeps the old registration",
    )
    // The unchanged port must be retried, not skipped as already applied.
    await hook!({ tool: "godot_editor_screenshot" })
    assert.equal(reloads, 2)
    assert.equal(applied.get("godot")?.environment.GODOT_MCP_EDITOR_PORT, String(second.port))

    // Other tools never touch the registration.
    await hook!({ tool: "bash" })
    assert.equal(reloads, 2)

    // The cleanup releases the only lease: the shared editor is stopped.
    await cleanup!()
    await waitFor(() => editorProcess.signalCode !== null, "the stand-in editor to exit")
    assert.equal(editorProcess.signalCode, "SIGTERM")
  } finally {
    await first.close()
    await second.close()
    killStandIn(editorProcess)
    if (previous === undefined) {
      delete process.env.XDG_DATA_HOME
    } else {
      process.env.XDG_DATA_HOME = previous
    }
    rmSync(dataHome, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})

test("the godot tool hook fails closed while the editor start lock is held", async () => {
  const dataHome = mkdtempSync(join(tmpdir(), "godot-editor-index-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = dataHome
  const project = mkdtempSync(join(tmpdir(), "godot-editor-project-"))
  const editorProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  const server = await listen()
  try {
    writeRegistry(project, editorProcess.pid as number, server.port)
    const held = await acquireLock(projectKey(project), 1000)
    try {
      type Hook = (event: { tool: string }) => Promise<void>
      let hook: Hook | undefined
      const applied = new Map<string, RegisteredServer>()
      const editor = {
        set(name: string, server: RegisteredServer): void {
          applied.set(name, server)
        },
      }
      let transformed = false
      const ctx = {
        location: { directory: project },
        // A short startup budget bounds the lease's wait for the start lock.
        options: { startupTimeoutMs: 50, stopDelayMs: 0 },
        mcp: {
          transform: async (callback: (target: typeof editor) => void) => {
            transformed = true
            callback(editor)
            return { dispose: async () => applied.clear() }
          },
          reload: async () => {},
        },
        tool: {
          hook: async (_name: string, callback: Hook) => {
            hook = callback
          },
        },
      }
      const cleanup = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0])
      assert.equal(typeof cleanup, "function")
      assert.equal(transformed, true, "the MCP registration is made without claiming the editor")
      assert.equal(existsSync(leaseDir(projectKey(project))), false, "setup does not claim the editor")
      // Another instance may be stopping the editor: without a claim this one
      // could lose the editor mid-use, so the tool call fails closed instead
      // of using it unprotected.
      await assert.rejects(hook!({ tool: "godot_editor_screenshot" }), /editor-start lock/)
      assert.equal(editorProcess.signalCode, null, "the editor is never touched")
      held.release()
      await hook!({ tool: "godot_editor_screenshot" })
      assert.equal(applied.get("godot")?.environment.GODOT_MCP_EDITOR_PORT, String(server.port))
      await cleanup!()
      await waitFor(() => editorProcess.signalCode !== null, "the stand-in editor to exit")
    } finally {
      held.release()
    }
  } finally {
    await server.close()
    killStandIn(editorProcess)
    if (previous === undefined) {
      delete process.env.XDG_DATA_HOME
    } else {
      process.env.XDG_DATA_HOME = previous
    }
    rmSync(dataHome, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})

test("setup neither claims nor starts the editor until a godot tool is called", async () => {
  const dataHome = mkdtempSync(join(tmpdir(), "godot-editor-index-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = dataHome
  const project = mkdtempSync(join(tmpdir(), "godot-editor-project-"))
  try {
    type Hook = (event: { tool: string }) => Promise<void>
    let hook: Hook | undefined
    const applied = new Map<string, RegisteredServer>()
    const editor = {
      set(name: string, server: RegisteredServer): void {
        applied.set(name, server)
      },
    }
    let reloads = 0
    const ctx = {
      location: { directory: project },
      options: { godotPath: "/nonexistent/godot", startupTimeoutMs: 100, stopDelayMs: 0 },
      mcp: {
        transform: async (callback: (target: typeof editor) => void) => {
          callback(editor)
          return { dispose: async () => applied.clear() }
        },
        reload: async () => {
          reloads += 1
        },
      },
      tool: {
        hook: async (_name: string, callback: Hook) => {
          hook = callback
        },
      },
    }
    const cleanup = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0])
    assert.equal(typeof cleanup, "function")
    assert.equal(existsSync(leaseDir(projectKey(project))), false, "setup does not claim the editor")
    assert.equal(applied.get("godot")?.environment.GODOT_MCP_EDITOR_PORT, undefined)
    // A non-godot tool never claims or starts anything.
    await hook!({ tool: "bash" })
    assert.equal(existsSync(leaseDir(projectKey(project))), false)
    // The first godot tool call claims the editor and fails explicitly.
    await assert.rejects(hook!({ tool: "godot_editor_screenshot" }), /cannot start/)
    assert.equal(reloads, 0)
    await cleanup!()
  } finally {
    if (previous === undefined) {
      delete process.env.XDG_DATA_HOME
    } else {
      process.env.XDG_DATA_HOME = previous
    }
    rmSync(dataHome, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})
