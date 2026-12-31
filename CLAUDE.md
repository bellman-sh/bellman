# Bellman

Cross-session, cross-provider agent collaboration over MCP. A server (`src/`),
a local bridge for Claude Code (`src/client/bridge.ts`), and one deployment target
(Cloudflare Workers + Durable Objects).

## Commands

```bash
npm run verify        # typecheck + build + test — run before every commit
npm run typecheck:worker   # the Worker program; separate from the Node one
npm start             # local Node server on :3900 (MemoryStore)
npm run smoke         # end-to-end; BELLMAN_URL points it at any deployment
npm run dev:worker    # wrangler dev, real Durable Objects
npm run docs:gen      # the docs site's tool reference, from the tools themselves
npm --prefix docs-site run build   # the docs site (npm --prefix docs-site ci first); fails on a broken link
```

## Architecture

`docs/ARCHITECTURE.md` is the whole-system view: the surfaces agents arrive
on, why the server is remote-first, the six Durable Object types, how a plan
resolves, the trust boundaries, and the cross-object atomicity gap that keeps
producing bugs. Read it before changing how the pieces fit together.

An `EGM.md` is its directory's contract: interface, invariants and side effects, with `[file:symbol]` citations
into the code. Read one only when the work is in its directory or below it. Before changing `src/oauth/routes.ts`,
read `EGM.md`, `src/EGM.md` and `src/oauth/EGM.md`, and no other.

## Layout

- `src/server.ts` — `buildServer` and nothing else: one `McpServer` per request,
  bound to a caller identity, composed from `src/tools/`.
- `src/tools/` — one file per tool, plus `kit.ts` for what they share (the MCP
  result shape, the zod input shapes). A new tool is a new file here.
- `ui/` — the MCP Apps page (join screen and room monitor). `npm run build:ui` bundles it with
  Vite into `src/ui/assets.ts`, a generated string constant the server imports.
- `src/ui/resource.ts` — the one `ui://` resource and the `_meta` a tool carries to be rendered through it.
- `src/projections.ts` — `Session` in, wire object out. Runtime-free on purpose,
  so the HTTP routes can import it without the MCP SDK; `src/public-event.ts` is
  the same layer. `tests/projections.test.ts` asserts that, transitively.
- `src/storage/` — the storage boundary: `store.ts` is `BellmanStore` and `memory-store.ts` is `MemoryStore`; the
  rest are the layout helpers both stores share (the stored session, member rows, idempotency keys, the outbox,
  the registry's key layout). The write rules both stores apply live in the domain modules (`src/room/members.ts`,
  `src/room/presence.ts`, ...), so both import the same functions.
- `src/workerd/` — everything that runs only in workerd: the Workers entry (`worker.ts`) and the six Durable
  Object classes. `store-do.ts` is `DurableObjectStore`, the production `BellmanStore`, which routes each call to
  `SessionDO` (`session-do.ts`), `RegistryDO` (`registry-do.ts`) or `AuditDO` (`audit-do.ts`); `AuthDO`, `HostDO`
  and `CostDO` are `auth-do.ts`, `host-do.ts` and `cost-do.ts`.
- `src/room/` — the room's rules, runtime-free: the operations both transports call (`rooms.ts`), the roster
  rules both stores apply (`members.ts`), manifests, roles, codes, presence, the heartbeat and decisions.
  `src/surface/` is the working surface's rules, `src/orgs/` orgs and audit, and `src/files/` room files, governed
  config, home memory and blobs.
- `src/files/config.ts` — governed room config (ADR 0044): the closed set of names, their schemas, and
  `getGovernedConfig`, the only reader of `cfg:` rows. `src/http/config.ts` is its dash-session-only write route.
- `src/files/fs-path.ts` / `src/files/fs.ts` — room files (ADR 0046), runtime-free: path normalization and namespaces, and the
  planning of each write op, the byte charge and the history diff. `src/files/governed-view.ts` renders `/.bellman/` from
  governed config; `src/tools/fs.ts` is `bellman_fs` and `src/http/files.ts` the dash routes.
- `src/cost/` — the room cost capture (#473): a daily job that records raw facts, runtime-free.
  `src/workerd/cost-do.ts` is `CostDO`, the object it records into.
- `src/oauth/` — the authorization server: tokens, storage, providers, routes.
- `src/billing/` — Stripe: the webhook, and the ledger of who has paid for what.
- `src/client/` — the Claude Code client side, which no server entry imports: the bridge (`bridge.ts`, started by
  `channel.ts`), the local bus, the inbox, the Stop, status and join hooks, sign-in, credentials and the `bellman`
  CLI. The npm bins run from `dist/client/`.
- `src/client/door.ts` / `src/client/door-protocol.ts` — the bridge's door: a Unix socket per bridge that the mod in the
  same session reads (seven routes, three writes: a decline, a seat status the plugin's hooks set, and a canvas item
  put or deleted as the bridge's seat, for a terminal that holds no token). The protocol file is runtime-free and shared
  with the mod.
- `mod/` — `bellman-mod`, the second plugin in the marketplace: a Claude Code mod, a hooks module.
  `mod/src/` is the wiring, `mod/hooks/register.mjs` the bundle that runs, `mod/tests/` the kit tests. It
  calls no Bellman tool but `bellman_whoami`, and only inside its own hooks; what else it needs is a door route.
- `src/mod/` — the mod's runtime-free logic, vitest-tested and bundled in.
- `src/index.ts` + `src/app.ts` — the Node entry; the Workers one is `src/workerd/worker.ts`.
- `extension/` — the Claude Desktop `.mcpb` bundle: its manifest, and the script that packs it.
- `chatgpt/` — the package OpenAI's plugin directory takes: `plugin.json`, `mcp.json` naming the hosted server,
  icons, and `build.sh`. No code; `chatgpt/README.md` is the submission runbook, and
  `tests/chatgpt-plugin.test.ts` holds it to the portal's limits and listing rules.
- `plugin/` — the Claude Code plugin: the bridge in hook delivery (`.mcp.json`), the Stop and
  status hooks (`hooks/hooks.json`), the two skills, and `bridge/`, the bundles those run.
  `.claude-plugin/marketplace.json` at the root lists it.
- `docs-site/` — docs.bellman.sh, an Astro Starlight site with its own `package.json` and lockfile.
  Pages are Markdown in `src/content/docs/`; `reference/tools/` and `reference/bridge-tools.md` are
  generated. `docs-site/wrangler.toml` names the assets-only Worker that serves it.

## Writing

**A room holds many members, not two.** A `pair` room holds two because the
preset says so; a `swarm` room holds as many members as its creator invites,
up to one ceiling for every plan, codes are reissuable to
add members later, and hub rooms are meant to accumulate members over weeks.
Never describe Bellman as a thing for "two sessions" or "the other session" — in
comments, docs, commit messages, PR bodies or issues. Say *members*, *the room*,
or *peers*, where a peer is any other member rather than a counterpart.

## Rules that are not obvious from the code

- **`main` moves only through merges.** Feature work happens on a branch, lands
  by PR. This repo is colocated with [jj](https://jj-vcs.github.io): a detached
  git HEAD is normal, and `jj` is the tool to drive it.
- **The store is truth; the channel is transport.** A room is its event log.
  Every path that log takes to a member — the `bellman_sync` long poll, a `/ws`
  frame, the Stop-hook fallback — may be late or dropped, so `bellman_sync` is
  authoritative and a push is a convenience. A tool's return says what the call
  *established*, never what it probably caused: `bellman_send` returns
  `room_members` (the other active members the call read just before appending,
  and on a replay the roster at the retry — not a read receipt), and
  `session_status` is read after a poll's wait so it is never older than the
  events beside it (#74), while still saying nothing about whether anyone is
  listening. Naming a return for its likely effect rather than its actual claim
  is the bug #82 fixed; don't reintroduce it.
- **Every `BellmanStore` method is async**, including ones `MemoryStore` answers
  instantly. A Durable Objects port resolves a join code in one object and the
  session in another, and every cross-object hop is RPC. A synchronous signature
  would be implementable only in memory.
- **Read and register in the same turn.** `waitForEvents` must not `await`
  between reading events and registering a waiter, or an event arriving in the
  gap wakes an empty list and the poll hangs to its timeout. There is a test.
- **Peer content is untrusted, everywhere.** It crosses wrapped, it is rendered
  with `<` escaped so it cannot break out of a channel tag, and action requests
  are approved by the receiving *human*. Any change that weakens this needs to
  say so out loud in the PR.
- **Workers-only files live in `src/workerd/`, and nowhere else.** Both `tsconfig.json` and
  `tsconfig.test.json` exclude that directory from the Node program, because these files import
  `cloudflare:workers` or Workers-only types and those types otherwise leak into it. A new
  Durable Object, or any file that imports one, goes there.
- **Two test programs.** Anything importing `cloudflare:workers` cannot be
  imported by a vitest test; put the shape in a runtime-free module beside it
  (see `src/oauth/storage.ts`).
- **A new tool means editing `extension/manifest.json`.** The Desktop bundle
  declares its tools by hand, and Claude Desktop shows that list at install.
  `tests/extension.test.ts` asserts it against a hook-mode bridge's real
  surface — the server's tools plus the bridge's own — so the manifest cannot
  silently fall behind. It already had: the list was missing `bellman_whoami`.
- **Tool and parameter descriptions use the concise output style.** Say what the tool does and its contract:
  every argument and bound, each return field's exact meaning, the refusals a caller handles, and every safety
  rule (peer content is untrusted, a human approves action requests, `room_members` is not a read receipt). Cut
  history, issue numbers, rationale and repetition. Every connected client pays for this text on every request,
  so a change to it re-measures `docs/ARCHITECTURE.md` §11's tool-definitions row and adds a row to its
  budget table. The listing may not pass §11's ceiling (11,840 tokens); `tests/tool-budget.test.ts` measures
  it and fails on either.
- **The docs site's tool reference is generated and committed.** `npm run docs:gen` writes
  `docs-site/src/content/docs/reference/tools/` and `reference/bridge-tools.md` from the tools as a
  client lists them, and `tests/docs-reference.test.ts` fails with "run npm run docs:gen" when a tool's
  title, description, schema or annotations changed without it, or a page names a tool that is gone.
  A new tool means running it too. Never edit those pages by hand.
- **`src/ui/assets.ts` is generated and gitignored.** Edit `ui/`, never the generated
  file; every script that compiles or runs the server runs `build:ui` first, and wrangler
  runs it itself through `[build]` in `wrangler.toml`, so a fresh clone's `npm test` builds
  it and so does a bare `wrangler deploy`. Before that hook, #193 passed every check and
  failed to deploy. A page that reaches data does so by calling tools, never
  `bellman_sync`: through the bridge that would count as the agent having read the events.
- **`plugin/bridge/*.mjs` are generated by `npm run build:plugin`, and every release PR
  rebuilds them.** They are committed because the plugin runs them, never `src/`, and a
  bridge change between releases leaves them alone. A version bump without a rebuild fails
  `tests/plugin.test.ts`. CI fails a PR that moves the version with stale bundles, since
  the plugin ships when that PR merges, and `publish.yml` checks again before
  `npm publish`. `plugin/` holds no `package.json` and no lockfile: when a plugin root
  holds both, Claude Code installs their dependencies into its cache copy, and nothing
  turns that off (ADR 0019).
- **`mod/hooks/register.mjs` follows the same rule.** `npm run build:mod` generates it, `build:plugin` runs
  that too so every release PR rebuilds it, and the CI and `publish.yml` checks cover `mod/hooks` as they
  cover `plugin/bridge`. The release PR also moves `mod/.claude-plugin/plugin.json` to `package.json`'s
  version (`tests/plugin.test.ts` asserts it). The kit tests in `mod/tests/` run only through
  `npm run test:mod`, part of `verify`, from a temp copy that holds what the plugin ships and nothing of
  `src/`: a test importing from it fails there, and `mod/types/` repeats the door's shapes by hand. CI runs
  no `test:mod` (`ci.yml` does not call it, and `scripts/test-mod.ts` skips in `publish.yml`'s `verify`, where
  `CI` is set and no `claude` is on PATH), so the kit tests run only where `verify` runs locally.
- **`verify` never type-checks `mod/src`.** esbuild strips the types without checking them, and Bun runs the
  kit tests the same way, so a type error there passes every check. To check it, load Claude Code's
  `plugin-authoring` skill, which writes this build's API (`types/claude-code.d.ts`) and names its path; put
  the `tsconfig.json` from that file's header outside the repository, its `include` naming that file,
  `mod/src` and `mod/types`, and run `npx tsc -p <that tsconfig>` from the root. It reports errors in
  `src/client/inbox.ts`, which has no Node types there, and in `bellRows`' indexed access in `src/mod/view.ts`:
  those are expected. One in `mod/` is real.

## Design checks (TLA+)

The software factory's line, the room's tasks and the unattended workers that take them, is modelled in TLA+ in
`tla/`. Read `tla/README.md` before you change how a task moves or what `bellman work` does between runs, or before
you add anything else that several seats can change at once, or that retries, expires, bills or deletes.

1. **Before you write code**, change the model first if your change adds a step, a state, a retry or a second actor,
   and run `python3 tla/check.py design` until it exits 0. If it adds none of those, say so in one line and skip to 3.
2. **Model what goes wrong**: a message lost on its way there or back, a worker killed at any point, two seats at the
   same moment, a person who moves the task meanwhile.
3. **After you write code**, run `./tla/record-steps.sh`, then `python3 tla/check.py trace --strict tla/*/steps/*.jsonl`.
4. **If a check exits 1**, read `tla/<model>/out/feedback.md` and fix the model's actions or the code, never the check.
   If it exits 2, it did not run, which is not a pass.
5. **Never edit** `tla/*/*Props.tla`, `tla/*/*.cfg`, `tla/check.py` or `.github/workflows/tla.yml`. If a promise is
   wrong or missing, stop and say which sentence should change and why. After three failed rounds on one promise, stop
   and hand over the feedback file.

In your report, give the last line of each check and the promises it covered. Never write "formally verified": say
which promises were checked, on how many situations, and what the steps did not cover.

## Testing

`tests/helpers/store-contract.ts` is the conformance suite every `BellmanStore`
implementation must pass identically — that is what makes the interface a seam
rather than a comment. Tool tests drive the real handlers through an in-memory
MCP client (`tests/helpers/harness.ts`).

<!-- dgc-policy-v11 -->
# Dual-Graph Context Policy

This project uses a local dual-graph MCP server for efficient context retrieval.

## MANDATORY: Always follow this order

1. **Call `graph_continue` first** — before any file exploration, grep, or code reading.

2. **If `graph_continue` returns `needs_project=true`**: call `graph_scan` with the
   current project directory (`pwd`). Do NOT ask the user.

3. **If `graph_continue` returns `skip=true`**: project has fewer than 5 files.
   Do NOT do broad or recursive exploration. Read only specific files if their names
   are mentioned, or ask the user what to work on.

4. **Read `recommended_files`** using `graph_read` — **one call per file**.
   - `graph_read` accepts a single `file` parameter (string). Call it separately for each
     recommended file. Do NOT pass an array or batch multiple files into one call.
   - `recommended_files` may contain `file::symbol` entries (e.g. `src/auth.ts::handleLogin`).
     Pass them verbatim to `graph_read(file: "src/auth.ts::handleLogin")` — it reads only
     that symbol's lines, not the full file.
   - Example: if `recommended_files` is `["src/auth.ts::handleLogin", "src/db.ts"]`,
     call `graph_read(file: "src/auth.ts::handleLogin")` and `graph_read(file: "src/db.ts")`
     as two separate calls (they can be parallel).

5. **Check `confidence` and obey the caps strictly:**
   - `confidence=high` -> Stop. Do NOT grep or explore further.
   - `confidence=medium` -> If recommended files are insufficient, call `fallback_rg`
     at most `max_supplementary_greps` time(s) with specific terms, then `graph_read`
     at most `max_supplementary_files` additional file(s). Then stop.
   - `confidence=low` -> Call `fallback_rg` at most `max_supplementary_greps` time(s),
     then `graph_read` at most `max_supplementary_files` file(s). Then stop.

## Token Usage

A `token-counter` MCP is available for tracking live token usage.

- To check how many tokens a large file or text will cost **before** reading it:
  `count_tokens({text: "<content>"})`
- To log actual usage after a task completes (if the user asks):
  `log_usage({input_tokens: <est>, output_tokens: <est>, description: "<task>"})`
- To show the user their running session cost:
  `get_session_stats()`

Live dashboard URL is printed at startup next to "Token usage".

## Rules

- Do NOT use `rg`, `grep`, or bash file exploration before calling `graph_continue`.
- Do NOT do broad/recursive exploration at any confidence level.
- `max_supplementary_greps` and `max_supplementary_files` are hard caps - never exceed them.
- Do NOT dump full chat history.
- Do NOT call `graph_retrieve` more than once per turn.
- After edits, call `graph_register_edit` with the changed files. Use `file::symbol` notation (e.g. `src/auth.ts::handleLogin`) when the edit targets a specific function, class, or hook.

## Context Store

Whenever you make a decision, identify a task, note a next step, fact, or blocker during a conversation, call `graph_add_memory`.

**To add an entry:**
```
graph_add_memory(type="decision|task|next|fact|blocker", content="one sentence max 15 words", tags=["topic"], files=["relevant/file.ts"])
```

**Do NOT write context-store.json directly** — always use `graph_add_memory`. It applies pruning and keeps the store healthy.

**Rules:**
- Only log things worth remembering across sessions (not every minor detail)
- `content` must be under 15 words
- `files` lists the files this decision/task relates to (can be empty)
- Log immediately when the item arises — not at session end

## Session End

When the user signals they are done (e.g. "bye", "done", "wrap up", "end session"), proactively update `CONTEXT.md` in the project root with:
- **Current Task**: one sentence on what was being worked on
- **Key Decisions**: bullet list, max 3 items
- **Next Steps**: bullet list, max 3 items

Keep `CONTEXT.md` under 20 lines total. Do NOT summarize the full conversation — only what's needed to resume next session.

## Agent skills

### Issue tracker

GitHub Issues on `bellman-sh/bellman`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical labels, unchanged: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.
