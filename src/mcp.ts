/**
 * Godot MCP server registration for the godot-editor plugin.
 *
 * The editor picks its command port at runtime (it scans a small range, or is
 * pinned by the environment), so the bridge must dial the port the editor is
 * listening on right now, not a remembered one. The plugin reads the live
 * entry from the toolkit registry and pins the port in the server environment;
 * the bridge discovers the rest (project path, auth token) from the registry
 * as before.
 *
 * This module imports nothing, so it can be unit-tested outside the plugin
 * runtime.
 */

/** Bridge package and version the editor toolkit is tested with. */
export const GODOT_MCP_COMMAND = ["npx", "-y", "@npgamedev/godot-mcp-server@1.1.2"]

/** The editor's command port from a registry entry, when it is a usable one. */
export function editorPort(entry: { port?: unknown } | undefined): number | undefined {
  const port = entry?.port
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined
}

/**
 * The MCP server registration: the static bridge configuration plus the live
 * editor port when there is one. Without a port the bridge keeps its own
 * registry discovery, so a registration made before the editor is reachable
 * still works once it is.
 */
export function godotMcpServer(port: number | undefined) {
  return {
    type: "local" as const,
    command: [...GODOT_MCP_COMMAND],
    environment: {
      GODOT_MCP_CONFIG_VERSION: "1",
      npm_config_prefer_offline: "true",
      ...(port === undefined ? {} : { GODOT_MCP_EDITOR_PORT: String(port) }),
    },
  }
}

/**
 * Tracks the editor port the MCP registration must dial.
 *
 * `current()` is what the registration transform reads when it is replayed;
 * `applied` is the port the last successful apply committed. A failed apply
 * leaves `applied` behind, so the next sync retries even when the observed port
 * did not change - the registration still holds the old port. Applies are
 * serialised, and a sync queued behind another one reads the latest observed
 * port, so concurrent hooks coalesce into one reload instead of racing.
 */
export interface PortSync {
  /** Record an observed port without applying it (used for the initial registration). */
  observe(port: number | undefined): void
  /** Mark the observed port as applied (the registration was just created with it). */
  markApplied(): void
  /** The port the registration transform reads right now. */
  current(): number | undefined
  /**
   * Apply the observed port. Resolves true when an apply ran and succeeded,
   * false when the port was already applied. Rejects when the apply fails.
   */
  sync(port: number | undefined): Promise<boolean>
}

export function createPortSync(apply: () => Promise<void>): PortSync {
  /** What the transform reads: the latest observed (possibly unapplied) port. */
  let port: number | undefined
  /** The port the last successful apply committed. */
  let applied: number | undefined
  /** The latest observation; a queued apply reads it instead of its own argument. */
  let desired: number | undefined
  /** Tail of the apply chain: one reload at a time, failures do not break it. */
  let queue: Promise<unknown> = Promise.resolve()

  const run = async (): Promise<boolean> => {
    port = desired
    if (port === applied) {
      return false
    }
    await apply()
    applied = port
    return true
  }

  return {
    observe(next) {
      port = next
      desired = next
    },
    markApplied() {
      applied = port
    },
    current() {
      return port
    },
    sync(next) {
      desired = next
      const result = queue.then(run, run)
      queue = result.catch(() => undefined)
      return result
    },
  }
}
