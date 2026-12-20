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
 * bridge. Both the editor and the MCP registration are bound to the plugin
 * instance, which belongs to one OpenCode Location: the cleanup returned by
 * setup() stops the editor and disposes the registration when the Location is
 * evicted or reloaded.
 *
 * Plugin options (opencode.json):
 *   godotPath        Godot executable (default "godot", resolved via PATH)
 *   startupTimeoutMs how long to wait for a starting editor (default 60000)
 */
import { Plugin } from "@opencode/plugin"
import { ensureEditor, stopEditor, type EnsureEditorOptions } from "./editor.ts"
import { editorPort, godotMcpServer } from "./mcp.ts"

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

    // The port the bridge must dial, kept in sync with the live editor. Every
    // ensure refreshes it and reports a change so the registration is
    // re-applied (the transform below reads the current value on replay).
    let port: number | undefined
    const refreshPort = async (): Promise<boolean> => {
      const next = editorPort(await ensureEditor(directory, options))
      const changed = next !== port
      port = next
      return changed
    }

    // Start deterministically before the Godot LSP bridge comes up. A failure
    // here is reported, not hidden: the tool hook below retries the start, so
    // a transient failure can still recover within the session.
    try {
      await refreshPort()
    } catch (error) {
      console.error(`[godot-editor] ${error instanceof Error ? error.message : String(error)}`)
    }

    // The MCP server lives exactly as long as this plugin instance: the
    // registration is disposed by the cleanup below.
    const mcpRegistration = await ctx.mcp.transform((editor) => {
      editor.set("godot", godotMcpServer(port))
    })

    await ctx.tool.hook("execute.before", async (event) => {
      if (!event.tool.startsWith(GODOT_TOOL_PREFIX)) {
        return
      }
      // An explicit diagnostic is better than letting the bridge fail later:
      // a Godot tool without a reachable editor cannot work.
      if (await refreshPort()) {
        await ctx.mcp.reload()
      }
    })

    // Runs when the plugin unloads, which happens on Location eviction or
    // reload: neither the editor nor the MCP registration may outlive it.
    return async () => {
      await stopEditor(directory)
      await mcpRegistration.dispose()
    }
  },
})
