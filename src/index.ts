/**
 * godot-editor - keeps this project's headless Godot editor running and owns
 * the Godot MCP server registration.
 *
 * The Godot MCP bridge and the Godot LSP bridge can only talk to a live editor
 * instance. The editor is started lazily, before the first godot_* tool call
 * of the session, so merely loading a Location (a session read, an automation,
 * a watcher) never pays for a Godot process. Before every godot_* tool call
 * the editor is ensured again, so a session that outlives the editor (or
 * started before it) recovers instead of failing with a bridge error.
 *
 * The MCP server itself is registered here, through the plugin MCP transform,
 * instead of a static mcp.godot entry in opencode.json. Its port is always the
 * one the editor listens on right now: the editor picks a port at runtime, so
 * a restart can change it, and a stale port would silently disconnect the
 * bridge. The MCP registration is bound to this plugin instance, which belongs
 * to one OpenCode Location, and is disposed when the Location is evicted or
 * reloaded. The editor is a machine-wide shared resource: the first godot_*
 * call claims it with a lease, and the editor is stopped only when the last
 * live claim has been released and the stop delay has elapsed (see editor.ts).
 *
 * Plugin options (opencode.json):
 *   godotPath        Godot executable (default "godot", resolved via PATH)
 *   startupTimeoutMs how long to wait for a starting editor (default 60000)
 *   stopDelayMs      how long the editor outlives the last released lease
 *                    (default 300000; 0 stops it immediately)
 */
import { Plugin } from "@opencode/plugin"
import {
  acquireEditorLease,
  ensureEditor,
  isBridgeAlive,
  lookupEntry,
  projectKey,
  type EditorLease,
  type EnsureEditorOptions,
} from "./editor.ts"
import { createPortSync, editorPort, godotMcpServer } from "./mcp.ts"

/** MCP tool names of the project's Godot server are namespaced "godot_*". */
const GODOT_TOOL_PREFIX = "godot_"

/** Fallback startup budget when the option is absent or invalid. */
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000

interface PluginOptions extends EnsureEditorOptions {
  /** How long the editor outlives the last released lease (0 stops immediately). */
  stopDelayMs?: number
}

/** Read and validate the plugin options; unknown values fall back to defaults. */
function readOptions(options: Record<string, unknown>): PluginOptions {
  const godotPath =
    typeof options.godotPath === "string" && options.godotPath.length > 0 ? options.godotPath : undefined
  const rawTimeout = options.startupTimeoutMs
  const startupTimeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_STARTUP_TIMEOUT_MS
  const rawStopDelay = options.stopDelayMs
  const stopDelayMs =
    typeof rawStopDelay === "number" && Number.isFinite(rawStopDelay) && rawStopDelay >= 0
      ? rawStopDelay
      : undefined
  return {
    ...(godotPath === undefined ? {} : { godotPath }),
    startupTimeoutMs,
    ...(stopDelayMs === undefined ? {} : { stopDelayMs }),
  }
}

export default Plugin.define({
  id: "godot-editor",
  async setup(ctx) {
    const options = readOptions((ctx.options ?? {}) as Record<string, unknown>)
    const directory = ctx.location.directory

    // The port the bridge must dial, kept in sync with the live editor. Every
    // ensure refreshes it and re-applies the registration when it changed (the
    // transform below reads the current value on replay). The applied port is
    // committed only after a successful reload: a failed reload is retried by
    // the next hook instead of being skipped as "unchanged".
    const portSync = createPortSync(() => ctx.mcp.reload())

    // Observe the port of an already running editor, without starting or
    // claiming one: a Location that never calls a Godot tool must not boot an
    // editor, nor hold a lease that keeps one alive for the whole Location.
    const running = lookupEntry(projectKey(directory))
    if (await isBridgeAlive(running)) {
      portSync.observe(editorPort(running))
    }

    // The MCP server lives exactly as long as this plugin instance: the
    // registration is disposed by the cleanup below.
    const mcpRegistration = await ctx.mcp.transform((editor) => {
      editor.set("godot", godotMcpServer(portSync.current()))
    })
    // The registration above already carries the observed port.
    portSync.markApplied()

    let lease: EditorLease | undefined
    // Claim the project's shared editor before the first use: the editor is
    // machine-wide, so another Location may be using the same one, and the
    // cleanup below may only stop it when this was the last live claim. The
    // claim waits for the start lock up to the startup budget; if it cannot be
    // made, the tool call fails instead of using the editor unprotected.
    const claim = async (): Promise<EditorLease> => {
      if (lease === undefined) {
        lease = await acquireEditorLease(
          directory,
          options.startupTimeoutMs,
          options.stopDelayMs === undefined ? {} : { stopDelayMs: options.stopDelayMs },
        )
      }
      return lease
    }

    await ctx.tool.hook("execute.before", async (event) => {
      if (!event.tool.startsWith(GODOT_TOOL_PREFIX)) {
        return
      }
      await claim()
      // An explicit diagnostic is better than letting the bridge fail later:
      // a Godot tool without a reachable editor cannot work.
      await portSync.sync(editorPort(await ensureEditor(directory, options)))
    })

    // Runs when the plugin unloads, which happens on Location eviction or
    // reload: the MCP registration must not outlive it, and the shared editor
    // is stopped only when no other live instance still claims it.
    return async () => {
      if (lease !== undefined) {
        await lease.release()
      }
      await mcpRegistration.dispose()
    }
  },
})
