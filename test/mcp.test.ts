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

import { createPortSync, editorPort, godotMcpServer } from "../src/mcp.ts"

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

test("a failed registration apply is retried for the same port", async () => {
  let applies = 0
  const sync = createPortSync(async () => {
    applies += 1
    if (applies === 1) {
      throw new Error("reload failed")
    }
  })
  await assert.rejects(sync.sync(6550), /reload failed/)
  // The transform already reads the new port: it must stay visible even though
  // the apply failed, and the retry must not be skipped as "unchanged".
  assert.equal(sync.current(), 6550)
  assert.equal(await sync.sync(6550), true)
  assert.equal(applies, 2)
  assert.equal(await sync.sync(6550), false, "an applied port is a no-op")
})

test("concurrent syncs apply the registration exactly once", async () => {
  let applies = 0
  const sync = createPortSync(async () => {
    applies += 1
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  const results = await Promise.all([sync.sync(6550), sync.sync(6550)])
  assert.deepEqual(results, [true, false])
  assert.equal(applies, 1)
})

test("markApplied records the port of the initial registration", async () => {
  let applies = 0
  const sync = createPortSync(async () => {
    applies += 1
  })
  sync.observe(6550)
  sync.markApplied()
  assert.equal(await sync.sync(6550), false)
  assert.equal(applies, 0)
  assert.equal(await sync.sync(6551), true)
  assert.equal(applies, 1)
})

test("a port change while an apply is queued is coalesced into one apply", async () => {
  const applied: Array<number | undefined> = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const sync = createPortSync(async () => {
    applied.push(sync.current())
    await gate
  })
  const first = sync.sync(6550)
  const second = sync.sync(6551)
  release()
  // The queued apply runs after the first one and reads the latest port, so the
  // intermediate observation never needs its own reload.
  assert.deepEqual(await Promise.all([first, second]), [true, false])
  assert.deepEqual(applied, [6551])
})
