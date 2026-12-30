# opencode2-godot-bridge

OpenCode server plugin: registers the Godot MCP server and keeps the project's
headless Godot editor running so the Godot MCP bridge and the Godot LSP bridge
have a live instance to talk to. The MCP registration lives exactly as long as
the plugin instance (one OpenCode Location). The editor is a machine-wide
shared resource: every plugin instance using it holds a lease, and it is
stopped when the last live lease is released.

## Prerequisites

The Godot project needs the
[Godot MCP Toolkit](https://github.com/NPGameDev/godot-mcp-toolkit) addon
installed and enabled: the plugin starts and manages the editor, but the MCP
server inside it and the registry the bridge discovers come from that addon.
This plugin does not install the addon - put `addons/godot_mcp_toolkit` into the
project and enable it in **Project Settings → Plugins**.

## Install

```bash
npm install @zimniy/opencode2-godot-bridge
```

Then load it in the project `opencode.json(c)`:

```jsonc
{
  "plugins": ["@zimniy/opencode2-godot-bridge"],
}
```

Options use the object form, see [Options](#options).

## Platform

Linux. The editor lifecycle relies on POSIX process signals and the plugin's
start lock uses Linux abstract-namespace sockets.

## What "editor available" means

The Godot MCP toolkit addon publishes a machine-wide registry from inside every
running editor:

    $XDG_DATA_HOME/godot-mcp-toolkit/projects.json
    { "by_path": { "<absolute project path>": { "pid", "port", "token_path", "lsp_port", ... } } }

The plugin reads that registry for the OpenCode project directory and treats an
entry as a live bridge only when both hold:

- the recorded pid is alive (`process.kill(pid, 0)`; EPERM/EACCES also mean
  alive), and
- the recorded command port accepts a TCP connection on 127.0.0.1.

A pid alone is not enough (pids are recycled) and a port alone is not enough
(an unrelated process can hold it).

The pair is still a heuristic, not proof: after a crashed editor, a recycled
pid plus an unrelated listener on the recorded port would look live. That only
misdiagnoses a crash (the bridge then fails its authenticated handshake), and
there is no cheap way to authenticate the listener without speaking the
toolkit's WebSocket handshake with the session token.

## What the plugin does

- Registers the Godot MCP server (`@npgamedev/godot-mcp-server@1.1.2`, local,
  started through `npx`) with the plugin MCP transform instead of a static
  `mcp.godot` entry in `opencode.json`.
- Pins the bridge to the editor's live command port (`GODOT_MCP_EDITOR_PORT`
  from the registry entry) and re-applies the registration when a restarted
  editor picks a different port; without a live port the bridge keeps its own
  registry discovery. A failed re-application is retried on the next Godot tool
  call instead of being skipped because the port itself did not change.
- Does not start or claim an editor in `setup()`: a Location that merely
  loads (a session read, an automation, a watcher) only observes an already
  running editor to pin its port and registers the MCP server, so it never
  pays for a Godot process it does not use.
- Claims the editor with a lease and ensures it before the first `godot_*`
  tool call, and ensures it again before every later `godot_*` tool call, so
  a session that outlives the editor (or started before it) recovers instead
  of failing with a bridge error.
- If a live bridge exists, it is reused - across sessions too, since the
  registry is shared.
- Otherwise one headless editor is started:

      godot --headless --editor --path <project directory>

  detached, with ignored stdio, the inherited environment, and a lowered
  process priority. A per-project start lock (a lock directory with an owner
  file, next to `projects.json`) coordinates starts on a best-effort basis. The
  owner record names the spawning process and, once started, the detached
  editor; a lock is stale only when both are gone (an ownerless lock ages out
  instead). Breaking a lock is itself serialised: a contender publishes a break
  claim beside the lock by hard-linking an already written owner file (atomic,
  so no reader can see a half-written claim), then re-applies the staleness
  rule under that claim before renaming the lock away. A contender acting on an
  outdated staleness read therefore does not rename the fresh lock it finds.
  The lock is held until the bridge is live, so a concurrent session in the
  same worktree normally waits for the running editor instead of starting a
  second one. If the startup wait times out while the spawned editor is still
  importing, the lock stays held by a watcher until that editor registers or
  exits; the watcher's timer is unref'd, so it does not delay the runtime's
  shutdown, and the editor pid in the owner record keeps protecting the start
  even if the process exits first. Different worktrees use different locks and
  start in parallel.
- It then polls the registry every 100 ms until the entry is live, and throws an
  explicit diagnostic (registry path, last entry, possible causes) on timeout.

On unload - Location eviction after the idle timeout, or a reload - the cleanup
returned by `setup()` releases this instance's lease and disposes the MCP
registration. When the last live lease is released, the editor is kept for the
stop delay (`stopDelayMs`, default 5 minutes) and stopped afterwards unless a
new claim arrives; see [Sharing the editor](#sharing-the-editor) and
[Stopping the editor](#stopping-the-editor).

## Start lock limits

The lock is not strict mutual exclusion; it is a safety-first heuristic: it may
make a session wait, and it aims to keep two editors from importing one project
(unsupported - see the toolkit's `docs/multi-instance.md`), but it cannot prove
that two editors never start. The known residual failure modes are deliberate
tradeoffs:

- PID recycling: an owner or editor pid can be reused by an unrelated process.
  A recycled editor pid makes the lock look pending, so sessions wait until
  their startup timeout instead of starting a duplicate. Recover by stopping
  the recorded editor or deleting the lock directory.
- A process paused for longer than the stale age between creating the lock
  directory and writing its owner record can have its lock broken under it.
  Those are two adjacent calls; a multi-minute pause there is pathological,
  while never breaking ownerless locks would block every session after a
  crash.
- Taking over a break claim left by a dead contender is check-then-remove, not
  atomic: two contenders can briefly both believe they claimed. In the
  narrowest interleaving - only after a breaker died - one of them can still
  rename a fresh lock between its re-check and the rename. The claim plus the
  re-check shrink this from the original common race to a window of two
  adjacent calls; closing it fully needs kernel arbitration (an advisory lock
  or a named kernel mutex), which Node does not expose portably.
- A crash between spawning the editor and recording its pid: the detached
  editor is already running, but the owner record does not name it yet. A later
  session can then treat the lock as stale and start a second editor. The
  window covers two adjacent steps, and persisting the pid is best effort: if
  the owner record write fails (for example the data directory becomes
  unwritable), the lock keeps no editor pid and the same fallback applies. The
  write error is deliberately swallowed so a failed annotation cannot fail the
  start that already happened.
- An editor that neither registers nor exits keeps the lock held (by the
  watcher, or by the recorded editor pid after the process exits). Later
  sessions time out rather than start a duplicate; stop the editor to recover.
- The break claim is published as a hard link; on a filesystem without hard
  links a stale lock cannot be taken over and the start times out with the
  lock diagnostics.
- The lock serialises starts on this machine only; it is not a distributed
  lock.
- A shared-editor claim waits for the lock up to the startup budget. A lock
  held longer (for example by a watcher on a permanently importing editor)
  fails the plugin setup instead of letting it use an editor another instance
  may stop.

## Options

Passed through the `plugins` entry of `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "@zimniy/opencode2-godot-bridge",
      "options": {
        "godotPath": "/home/node/bin/godot",
        "startupTimeoutMs": 120000
      }
    }
  ]
}
```

- `godotPath` - Godot executable; a bare name is resolved through `PATH`
  (default `godot`).
- `startupTimeoutMs` - how long to wait for a starting editor (default
  `60000`). A first import of a large project can exceed the default.
- `stopDelayMs` - how long the editor outlives the last released lease
  (default `300000`; `0` stops it immediately).

## Parallel work in git worktrees

The registry is keyed by the canonical absolute project path, so every worktree
gets its own entry, its own editor instance, its own token and its own port
(the toolkit scans 6550-6560 for the first free one). The plugin resolves the
project directory before canonicalizing it, matching Godot's `globalize_path`
(which resolves symlinks), so a checkout reached through a symlink still maps
to its editor's entry. To keep that working:

- Install the plugin through the project configuration, so every worktree
  checkout loads it.
- Do not set `GODOT_MCP_EDITOR_PORT` yourself: the plugin pins it from the live
  registry entry of its own Location, and a manual pin would override that with
  a port only one worktree's editor can own.
- Leave `GODOT_MCP_TOKEN_PATH` unset: it bypasses registry discovery, and the
  token path is per editor instance.
- Both editors share `user://logs/godot.log` while the project name is the
  same. Give a worktree a distinct `application/config/name` if MCP log tools
  must not interleave output (see the toolkit's `docs/multi-instance.md`).

## Sharing the editor

The registry, the editor and the start lock are machine-wide: every OpenCode
Location that resolves to the same project path - sessions, worktrees reached
through a symlink, several servers, or a reloading instance overlapping its
predecessor - shares one editor. The toolkit supports exactly one editor per
project path (`docs/multi-instance.md`, Pattern C).

Ownership therefore belongs to the set of live users, not to one plugin
instance. The first `godot_*` call writes a lease file under
`<registry>/editor-uses/<hash>/`, and unload releases it. Leases are written
and released under the start lock, so a new claim is either seen by the last
release or made after the editor was stopped (the next `ensureEditor` then
starts a fresh one). Every plugin instance lives in the same OpenCode server
process, so the pid in the lease file cannot distinguish a live claim from a
leftover one: own claims count as live only while this process still holds
them (`LIVE_LEASES`), and a leftover file of a dead instance is collected on
the next scan. A foreign pid that no longer exists is collected too; a
recycled foreign pid can keep an editor alive, but can never get one killed.

The editor is stopped after the stop delay once the last live lease is
released, unless a new claim arrives first: a Location evicted and re-entered
soon after reuses the running editor instead of paying a new import. A claim
waits for the start lock up to the startup budget (a start or a stop
legitimately holds it that long); if it still cannot be written, the tool call
fails instead of using the editor unprotected. A stop that cannot take the
lock within its wait is retried in the background a bounded number of times.
An unreadable lease directory or lease file is treated as "possibly in use":
the editor is never stopped on unknown state, because leaking one editor is
the safe direction for a resource another Location may be using. The MCP
registration is not shared - it belongs to the instance and is always disposed
on unload.

## Stopping the editor

Only the project's own registry entry is acted on; another project's editor is
never touched, even by pid. A missing entry, or one whose pid is already dead,
is left alone.

- A live entry (pid alive and port accepting) is the project's editor.
- A live pid with a closed port is ambiguous: still importing, wedged, or a
  recycled pid. It is signalled only when its process start time proves it is
  the process the entry describes (`started_at` is compared with `/proc` on
  Linux, with a whole-second tolerance). A recycled pid is left running and its
  stale record is dropped instead; when identity cannot be established, both
  are left alone.
- The editor gets `SIGTERM`, then `SIGKILL` after the grace period (10 s), then
  a short bounded wait (1 s) - `SIGKILL` is immediate except for uninterruptible
  sleep, so it does not get a second full grace period. A process that survives
  keeps its entry, so the next start waits instead of running a duplicate.
- A failed `SIGTERM` delivery is not retried: a process that is already gone
  loses its record, one that is alive but not ours to signal keeps it.
- On Linux the plugin also scans `/proc` for running headless editors of the
  same project by their command line (`--headless`, `--editor`,
  `--path <project>`). Such an editor whose registry record was overwritten or
  lost - an orphan - is stopped too, and `ensureEditor` stops strays before
  starting a fresh editor so a project never keeps two. A process whose
  command line does not match this project is never touched.

Removing a dead editor's record follows the toolkit's own writer protocol.
`projects.json` is a derived read model rebuilt from `entries/*.json` under
`projects.json.lock` (the toolkit's `FileLock`), so the plugin takes the same
lock, deletes the write-side entry file only while it still names the dead pid,
and removes the projection row only while it still names it. If the lock stays
held, the record is left in place: a stale entry is recoverable, a lost
concurrent update is not.

To stop it by hand (for example after a plugin crash):

```bash
# Linux: kill the editor recorded for this project
pid=$(jq -r '.by_path["/abs/project/path"].pid' "${XDG_DATA_HOME:-$HOME/.local/share}/godot-mcp-toolkit/projects.json")
kill "$pid"
```

In a graphical session you can also just close the editor window (the toolkit
deregisters on normal exit).

## Runtime requirement

The plugin needs `node:child_process`, `node:fs`, `node:net`, `node:os`,
`node:path` and `node:crypto` in the server plugin runtime. This was verified on
OpenCode 2.5.1: the plugin loads and starts the editor from inside the server.
If a future runtime removes node builtins, the plugin cannot manage the editor
anymore: the fallback is a shell wrapper around the LSP command in
`opencode.json` (plus a static `mcp.godot` entry) that starts the editor before
`exec`-ing the bridge.

## Tests

```bash
node --test test/editor.test.ts test/mcp.test.ts
```

The tests need no Godot editor: liveness checks use a throwaway TCP server and
the start paths use stand-in executables.
