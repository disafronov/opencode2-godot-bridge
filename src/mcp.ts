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
