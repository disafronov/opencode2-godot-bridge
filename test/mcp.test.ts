/**
 * Unit tests for the Godot MCP server registration of the godot-editor plugin.
 *
 * Run with the built-in Node test runner (Node 22.18+ strips the types):
 *
 *   node --test test/mcp.test.ts
 *
 * No Godot editor is involved: the registration is a pure value.
 */

import assert from "node:assert/strict"
import { test } from "node:test"

import { editorPort, godotMcpServer } from "../src/mcp.ts"

test("editorPort accepts only a usable command port", () => {
  assert.equal(editorPort(undefined), undefined)
  assert.equal(editorPort({}), undefined)
  assert.equal(editorPort({ port: -1 }), undefined, "a runtime-only entry has no command port")
  assert.equal(editorPort({ port: 0 }), undefined)
  assert.equal(editorPort({ port: 65_536 }), undefined)
  assert.equal(editorPort({ port: 1.5 }), undefined)
  assert.equal(editorPort({ port: "6550" }), undefined)
  assert.equal(editorPort({ port: 6550 }), 6550)
})

test("the MCP registration pins the live editor port", () => {
  const server = godotMcpServer(6550)
  assert.equal(server.environment.GODOT_MCP_EDITOR_PORT, "6550")
  assert.equal(server.environment.GODOT_MCP_CONFIG_VERSION, "1")
  assert.equal(server.environment.npm_config_prefer_offline, "true")
  assert.deepEqual(server.command, ["npx", "-y", "@npgamedev/godot-mcp-server@1.1.2"])
  assert.equal(server.type, "local")
})

test("without a port the bridge keeps its own registry discovery", () => {
  const server = godotMcpServer(undefined)
  assert.equal("GODOT_MCP_EDITOR_PORT" in server.environment, false)
  assert.equal(server.environment.GODOT_MCP_CONFIG_VERSION, "1")
})
