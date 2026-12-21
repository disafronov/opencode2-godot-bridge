/**
 * godot-editor - keeps this project's headless Godot editor running and owns
 * the Godot MCP server registration.
 *
 * The Godot MCP bridge and the Godot LSP bridge can only talk to a live editor
 * instance. This plugin makes sure one exists for the project directory:
 *
 *   - in setup(), deterministically before the Godot LSP starts;
 *   - before every godot_* tool call, so a session that outlives the editor
 *     (or started before it) recovers instead of failing with a bridge error.
 *
 * The MCP server itself is registered here, through the plugin MCP transform,
 * instead of a static mcp.godot entry in opencode.json. Its port is always the
 * one the editor listens on right now: the editor picks a port at runtime, so
 * a restart can change it, and a stale port would silently disconnect the
 * bridge. The MCP registration is bound to this plugin instance, which belongs
 * to one OpenCode Location, and is disposed when the Location is evicted or
 * reloaded. The editor is a machine-wide shared resource: this instance claims
 * it with a lease and the cleanup stops it only when the last live claim is
 * released (see editor.ts).
 *
 * Plugin options (opencode.json):
 *   godotPath        Godot executable (default "godot", resolved via PATH)
 *   startupTimeoutMs how long to wait for a starting editor (default 60000)
 */
import { Plugin } from "@opencode/plugin"
import { acquireEditorLease, ensureEditor, type EnsureEditorOptions } from "./editor.ts"
import { createPortSync, editorPort, godotMcpServer } from "./mcp.ts"

/** MCP tool names of the project's Godot server are namespaced "godot_*". */
const GODOT_TOOL_PREFIX = "godot_"

/** Fallback startup budget when the option is absent or invalid. */
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000

/** Read and validate the plugin options; unknown values fall back to defaults. */
function readOptions(options: Record<string, unknown>): EnsureEditorOptions {
  const godotPath =
    typeof options.godotPath === "string" && options.godotPath.length > 0 ? options.godotPath : undefined
  const rawTimeout = options.startupTimeoutMs
  const startupTimeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_STARTUP_TIMEOUT_MS
  return { ...(godotPath === undefined ? {} : { godotPath }), startupTimeoutMs }
}

export default Plugin.define({
  id: "godot-editor",
  async setup(ctx) {
    const options = readOptions((ctx.options ?? {}) as Record<string, unknown>)
    const directory = ctx.location.directory

    // Claim the project's shared editor before ensuring it: the editor is
    // machine-wide, so another Location may be using the same one, and the
    // cleanup below may only stop it when this was the last live claim. The
    // claim waits for the start lock up to the startup budget; if it cannot be
    // made, setup fails instead of using the editor unprotected.
    const lease = await acquireEditorLease(directory, options.startupTimeoutMs)
    try {
      // The port the bridge must dial, kept in sync with the live editor. Every
      // ensure refreshes it and re-applies the registration when it changed (the
      // transform below reads the current value on replay). The applied port is
      // committed only after a successful reload: a failed reload is retried by
      // the next hook instead of being skipped as "unchanged".
      const portSync = createPortSync(() => ctx.mcp.reload())

      // Start deterministically before the Godot LSP bridge comes up. A failure
      // here is reported, not hidden: the tool hook below retries the start, so
      // a transient failure can still recover within the session.
      try {
        portSync.observe(editorPort(await ensureEditor(directory, options)))
      } catch (error) {
        console.error(`[godot-editor] ${error instanceof Error ? error.message : String(error)}`)
      }

      // The MCP server lives exactly as long as this plugin instance: the
      // registration is disposed by the cleanup below.
      const mcpRegistration = await ctx.mcp.transform((editor) => {
        editor.set("godot", godotMcpServer(portSync.current()))
      })
      // The registration above already carries the observed port.
      portSync.markApplied()

      await ctx.tool.hook("execute.before", async (event) => {
        if (!event.tool.startsWith(GODOT_TOOL_PREFIX)) {
          return
        }
        // An explicit diagnostic is better than letting the bridge fail later:
        // a Godot tool without a reachable editor cannot work.
        await portSync.sync(editorPort(await ensureEditor(directory, options)))
      })

      // Runs when the plugin unloads, which happens on Location eviction or
      // reload: the MCP registration must not outlive it, and the shared editor
      // is stopped only when no other live instance still claims it.
      return async () => {
        await lease.release()
        await mcpRegistration.dispose()
      }
    } catch (error) {
      // A setup that fails leaves no cleanup behind: drop the claim now so an
      // editor shared with another instance is not kept alive by an instance
      // that never started.
      await lease.release()
      throw error
    }
  },
})
