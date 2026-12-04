# opencode-config

Config for [opencode](https://opencode.ai). One repository, several variants in branches.

## Branches

| Branch | Purpose |
| --- | --- |
| `main` | Universal minimal skeleton: no stack, no project rules. Extend it for a new stack. |
| `ts-react-modules-slices` | Full config for a TypeScript + React project with module slices (FSD). |

## Stack of `ts-react-modules-slices`

- TypeScript, React, Feature-Sliced Design (layers, slices, public API through `index.ts`).
- RTK Query for server state, `sessionState` / `pageNavigationState` for UI state.
- pnpm, Vitest, happy-dom, Testing Library, MSW.
- Test-first workflow: plan → contract → tests → red/green implementation → review.
- Git policy with task branches, per-task commits after user confirmation, close-out and manual MR.
- Agent worktree workflow: the fixed set — worktrees `agent` and `agent-2` (`../cervart-wt/`) or the main folder; `tdd` asks the place before running a plan; contracts and progress live in `<main>/.tmp/contracts/`; branch from `origin/<base>`, WIP sync patches on the user's command.
- OpenRouter models per agent.
- Figma: remote MCP server and a read-only REST dump via `scripts/figma-dump.js`.

Agents: `plan`, `build`, `tdd`, `coder`, `test-generator`, `git-manager`.
Commands: `/plan`, `/tdd`.
Skills: `architecture`, `build`, `figma`, `git-policy`, `implement`, `merge-conflicts`, `plan`, `tdd`, `test-first`, `testing`.

## OpenCode V2

The config targets `opencode 2.1.4` and the native V2 shapes: `permissions` arrays, `shell`/`subagent` actions, `mcp.servers`, and model variants.

- Plugins are `plugins/subagent-watchdog.ts` (`cervart.subagent-watchdog`), `plugins/agent-config-guard.ts` (`cervart.agent-config-guard`), `plugins/foreground-only.ts` (`cervart.foreground-only`), `plugins/subagent-sync.ts` (`cervart.subagent-sync`), `plugins/delete-tool.ts` (`cervart.delete-tool`), `plugins/browser-guard.ts` (`cervart.browser-guard`), and `plugins/session-move-guard.ts` (`cervart.session-move-guard`). All default-export `Plugin.define({ id, setup })` and need the V2 package:

  ```bash
  cd .opencode && npm i   # @opencode/plugin@2.1.4
  ```

- `agent-config-guard` provides the `agent_config_check` tool. Its snapshot is bound to the running **process**, not to the plugin load, because V2 reloads plugins on every save — so **any edit under `.opencode/` requires `opencode service restart` before the next subagent dispatch**. Hot-reloaded context files — `AGENTS.md` in the repository root and `local.md` — are not watched: editing them needs no restart and never blocks a dispatch.
- Auto-compaction is on: `compaction` (`auto: true`, `keep.tokens: 30000`, `buffer: "20%"`) plus `experimental.background_compaction: true` (compaction runs in the background, without pausing the session) — enabled per the 05–09.11 audit (305M cache-read tokens, 0 compaction events, two 5-hour provider limits on 06.11).
- `subagent-watchdog` aborts child sessions that stay `busy`/`retry` without activity for 10 minutes. `OPENCODE_SUBAGENT_WATCHDOG=off` disables it; `OPENCODE_SUBAGENT_WATCHDOG_TIMEOUT_MS` overrides the timeout.
- `subagent-sync` (`plugins/subagent-sync.ts`, `cervart.subagent-sync`) makes every `subagent`/`task` call synchronous: in V2 subagents always run in the background (the call returns at once with a `sessionID`, the report arrives later as a separate message), so the `execute.after` hook holds the call through `ctx.session.wait`/`ctx.session.context` until the child goes idle and glues its report into the same tool result between `[subagent ses_… report]` and `[end of report]` — dispatch + wait + report is one tool call inside one turn, and the model continues from the report instead of ending the turn. A `context` hook replaces the stock tool description (which tells the model to end its turn) with one that describes the awaited call. Fail-safe: any failure in the hook leaves the stock asynchronous result untouched and logs `hook failed` — the report still arrives as a `<subagent>` message. Duplicate delivery: when the child goes idle the platform still posts its own `<subagent>` message to the parent, so the same report is seen twice (in the result and as a message); the tool description and the `tdd` skill say it is the same report. Works with `subagent-watchdog`: child activity refreshes the parent through the ancestor chain, a stuck child is aborted before its parent, and the wait then resolves with an `interrupted` frame. `OPENCODE_SUBAGENT_SYNC=off` disables it. Logs carry `service=subagent-sync`: `subagent-sync started` (info, `{maxAttempts, retryDelayMs, tools}`), `subagent-sync disabled by environment`, `subagent synced` (info, `{attempts, outcome?, parentID, sessionID, waitedMs}`), `subagent result without session id` (warn), `subagent produced no report` (warn), `hook failed` (error). `ctx.session.wait`/`ctx.session.context` are an experimental surface (present in the `@opencode/plugin` 2.1.4 types; verified on opencode 2.4.1). Any edit under `.opencode/` needs `opencode service restart` before the plugin is active.
- `foreground-only` (`plugins/foreground-only.ts`, `cervart.foreground-only`) applies two normalizations in one `execute.before` hook. It rewrites every `background: true` request on `shell`/`subagent` (and the V1 `bash`/`task`) back to foreground before execution, and it pins **every** `shell`/`bash` call to `timeout: 0` whatever the command (a `timeout` passed by the model is ignored): a finite `timeout` — the two-minute tool default included — is what moved a longer run to the background, and a backgrounded run is lost because completion notifications do not reliably resume the caller session. The `background` parameter is also stripped from their tool schemas; the rule is universal, there is no command list. Logs carry `service=foreground-only`: `foreground-only started` (info, `{enabled, timeoutTools, tools}`), `forced foreground`, `forced run timeout`, `hook failed`. `OPENCODE_FOREGROUND_ONLY=off` disables it. Long runs now block the calling session until they finish — the plugin sets `timeout: 0` itself, and a command that never ends (a dev server such as `pnpm run-dev` / `pnpm preview`, a REPL, a credential prompt) would block the session until a manual abort: the dev server is started by the user, never by an agent. Any edit under `.opencode/` needs `opencode service restart` before the plugin is active.
- `delete-tool` (`plugins/delete-tool.ts`, `cervart.delete-tool`) registers the `delete_file` tool — the only sanctioned file deletion. It accepts 1–50 paths (absolute or project-relative), refuses anything that is not an existing `.ts`/`.tsx` file under `src/` (all-or-nothing: one invalid path cancels the whole request), then runs one `permission.assert` with the dedicated `delete` action and `save: []` — the permission is never remembered, so a test file asks again on every deletion. `agents/coder.md` and `agents/build.md` allow `src/*.ts`/`src/*.tsx` and route test files (`*.test.ts`, `*.test.tsx`, `*.testHelpers.ts`, `src/shared/testing/*`, `src/shared/api/testing/*`) through `ask`; the global `permissions` rule in `opencode.json` denies `delete` for every other agent. Deletion decisions belong to `plan` (the plan lists exact paths) and `tdd` (the coder prompt carries the list) — `coder` never picks files itself, and its shell rules have no `rm`. Logs carry `service=delete-tool`: `delete-tool started`, `delete refused`, `delete denied`, `delete executed`.
- `browser-guard` (`plugins/browser-guard.ts`, `cervart.browser-guard`) pins live browser checks to the dev server: `browser_browser_navigate` (and `browser_browser_tabs` with `action: "new"` + `url`) may open only `http://localhost:3000` / `http://127.0.0.1:3000` (mirrors `vite.config.ts`, `strictPort`) plus `about:blank`; any other URL (the Vite defaults `5173`/`4173` agents used to guess) is refused by a `tool.execute.before` throw, and the model sees the reason naming the dev-server URL. No permission rule can do this: MCP tool resources are always `*`. Inspection tools (snapshot, find, click, console, network) pass through untouched. `OPENCODE_BROWSER_GUARD=off` disables it. Logs carry `service=browser-guard`: `browser-guard started`, `browser-guard disabled by environment`, `navigation refused`.
- `session-move-guard` (`plugins/session-move-guard.ts`, `cervart.session-move-guard`) registers the `session_move` tool — the only way to move the session working directory. It takes one absolute `directory` and validates the target before anything else: the canonical project root (`project-root`, the way back to the main folder) or a git worktree of the project (`worktree`) — proven by the linked-worktree marker `<wt>/.git` → `gitdir: <root>/.git/worktrees/<name>` (with one plain segment after `worktrees/`, no traversal) or by the native worktree inventory. A proven worktree must also carry the agent kit — `<wt>/.opencode` as a directory or a symlink to one: without the kit the move is refused with a reason naming `worktree.kit` and the service restart (log line `move refused`), so a missing kit is loud before the move instead of a broken session after it; the project root needs no kit (it is the kit source). Every other directory is refused with the allowed list. The dedicated `session_move` action is checked with `permission.assert` and `save: []` before any target details, so a denied agent never sees the list: the global rule in `opencode.json` denies `session_move` for every agent, `agents/tdd.md` allows it, and no prompt can appear (config rules decide, nothing is remembered). The move itself is `ctx.session.move` — the confirmation is the tool message in chat plus the server log. `OPENCODE_SESSION_MOVE_GUARD=off` disables it. Logs carry `service=session-move-guard`: `session-move-guard started`, `session-move-guard disabled by environment`, `move denied`, `move refused`, `move executed`, `move failed`.
- Module tests: `npx vitest run --config foreground/vitest.config.ts`, `npx vitest run --config sync/vitest.config.ts`, `npx vitest run --config watchdog/vitest.config.ts`, `npx vitest run --config delete-tool/vitest.config.ts`, `npx vitest run --config browser-guard/vitest.config.ts`, and `npx vitest run --config session-move-guard/vitest.config.ts` (run from `.opencode/`; `vitest` resolves from the parent project's `node_modules`).
- `experimental.subagent_depth: 2` is required: `tdd` is a subagent that launches `test-generator` and `coder`.
- Sampling lives in model variants, not in the agent frontmatter. `providers.openrouter.models.*.variants` defines `#temp-low` (temperature `0.1`, reasoning off) plus `#low`/`#high` for DeepSeek, and agents select one with `model: provider/model#variant`.
- `execute` (Code Mode) is denied for every agent; tools are reached directly.
- The read-only `plan` profile may run the Figma export: it carries `shell: node .opencode/scripts/figma-dump.js *` together with `edit: .tmp/figma/*`, so the dump can write its gitignored artifacts without opening source, docs, or config. `build`, `tdd`, and `coder` have no `node` rule yet — add one per agent if they must re-run the dump after a design change.

`foreground-only` smoke check, after `opencode service restart`:

1. The server log has exactly one `foreground-only started` line (info, extra `{enabled: true, timeoutTools, tools}`).
2. A `shell` call with `background: true` runs in foreground: the result arrives only on completion and the log has a `forced foreground` line with `{sessionID, tool}`.
3. A trial `shell` call `ls` with `timeout: 120000` runs with `timeout: 0`, and the log has exactly one `forced run timeout` line.
4. The `shell` and `subagent` schemas the model sees carry no `background` parameter.
5. `agent_config_check` reports `fresh: true`.

`subagent-sync` smoke check, after `opencode service restart`:

1. The server log has exactly one `subagent-sync started` line (info, `{maxAttempts, retryDelayMs, tools}`).
2. In a `tdd` session, a `git-manager` dispatch with a read-only command (for example `git -C <main> log --oneline -3`) returns inside the tool result as the frame `[subagent ses_… report] … [end of report]`, the log has a `subagent synced` line, and the turn continues instead of ending.
3. The `subagent` description the model sees starts with “Spawns an agent in a child session … and waits for it”.
4. With `OPENCODE_SUBAGENT_SYNC=off` the log has `subagent-sync disabled by environment` and no hooks are registered.
5. `agent_config_check` reports `fresh: true`.

`delete-tool` smoke check, after `opencode service restart` (scratch files are created and removed by hand):

1. In a `coder` session, `delete_file` on a scratch `src/_deleteSmoke.ts` deletes it without a prompt.
2. On a scratch `src/_deleteSmoke.test.ts` an ask-prompt appears: Allow once → deleted, and the next test deletion asks again (`save: []`); Reject → the file stays.
3. `docs/_deleteSmoke.md` and a directory path are refused with a reason list, nothing is deleted.
4. In a non-coder session (`plan`) the same call is denied by permissions.
5. `agent_config_check` reports `fresh: true`, and scratch files are gone.

`browser-guard` smoke check, after `opencode service restart`:

1. The server log has exactly one `browser-guard started` line (info, `service=browser-guard`).
2. With the dev server up, `browser_browser_navigate` to `http://localhost:3000` runs normally.
3. `browser_browser_navigate` to `http://localhost:5173` is refused with a `browser-guard:` reason naming `http://localhost:3000`, and the log has a `navigation refused` line.
4. Snapshot, click, and console tools are untouched.
5. `agent_config_check` reports `fresh: true`.

`session-move-guard` smoke check, after `opencode service restart`:

1. The server log has exactly one `session-move-guard started` line (info, `service=session-move-guard`).
2. In a `tdd` session, `session_move` with the worktree directory moves the session: the tool replies `session moved to <path> (worktree)` and the log has a `move executed` line (this also confirms the actual `session.move` input shape).
3. `session_move` with a foreign directory (not the project root, not its worktree) is refused with the allowed-target list, and the log has a `move refused` line.
4. In a non-tdd session (`build`) the same call is denied by permissions (`session_move` is denied globally), and the log has a `move denied` line without the allowed list.
5. `session_move` with `directory: <main>` moves the session back; `execute` (Code Mode) still fails for `tdd` (deny).
6. `agent_config_check` reports `fresh: true`.

- **Merge base into the task branch** (`merge-conflicts`): `git-manager` is the only agent with `edit`, and it uses it solely inside the manual `merge-conflicts` mode — on the conflicting paths of a merge in progress. Exactly three canonical forms of merge are allowed: `git merge --no-commit --no-ff origin/develop`, `… origin/test`, `… origin/main`, plus `git merge --abort`; every other merge form is closed by deny pairs (`--quit`, `--continue`, `-s`, `-X`, `--squash`, `--no-verify`, `--no-edit`, any other `git merge …`, all `git -C * merge*`). The mode starts only by a direct user command («смердж `<base>` в ветку», «разреши конфликты `<base>`», «отмени мерж»); `tdd` never dispatches it. A merge into a base branch stays manual.

## Shell permissions and deletions

Common parts of the agent shell allowlists. All six agents (`plan`, `build`, `tdd`, `coder`, `test-generator`, `git-manager`) carry them; agent-specific rules (pnpm builds, the Figma dump, git write operations) stay per agent.

- **Safe-read base**: `cat *`, `echo *`, `grep *`, `head *`, `ls *`, `pwd`, `rg *`, `sed -n *`, `sort *`, `tail *`, `uniq *`, `wc *`, `which *` — every pattern with ` *` except `pwd`. The permission scanner checks a compound command part by part, so the base also covers pipe and separator segments (`| sort | uniq -c`, `; echo '---'`). `find` is deliberately excluded: its `-exec`/`-execdir`/`-ok` actions execute external commands and would bypass the delete model — use the `glob`/`grep` tools, `ls -R`, or `rg --files` instead.
- **Read-only git**: `plan`, `build`, `tdd`, `coder` carry `git -C * status *`, `git -C * diff *`, `git -C * log *`, `git -C * show *`; `git-manager` carries `git -C * log *` and `git -C * show *` (`git -C * status *` / `git -C * diff *` it already had); `test-generator` has no git rules. Plain read-only git (`git status *` etc.) stays as defined per agent.
- **Verification commands**: `pnpm domains-check *` for `plan`, `build`, `tdd`, `coder`; `pnpm typecheck *` for `plan`; exact `pnpm lint` / `pnpm exec eslint` rules are normalized to `pnpm lint *` / `pnpm exec eslint *` everywhere (a ` *` pattern matches the bare command too). Full `pnpm test` / `pnpm test-coverage` stay orchestrator-only (`build`, `tdd`): the `implement` / `test-first` skills exclude them for `coder` / `test-generator`.

Shell fallback — the first `shell` rule of an agent (`resource: "*"`; the last matching rule wins, so the specific allows placed after it still pass):

- `plan`, `build`, `tdd` → **ask**: a command matching no allow rule prompts the user instead of failing with a silent `permission.rejected`. Ask requires a live client — never run these agents headless: an unanswered prompt hangs until the watchdog aborts the session.
- `coder`, `test-generator`, `git-manager` → **deny**: a subagent has nobody to answer its prompt, and `git-manager` also works headless in the worktree kit.

Deletions: `build` mirrors `coder` — `delete_file` on `src/**` `.ts`/`.tsx` files runs without a prompt, and test files (`*.test.ts`, `*.test.tsx`, `*.testHelpers.ts`, `src/shared/testing/**`, `src/shared/api/testing/**`) ask the user on every deletion (`save: []`, nothing is remembered); every other agent keeps the global `delete` deny (see `delete-tool` above). Files outside the `delete_file` set (not under `src/`, or not `.ts`/`.tsx`) go through `git rm` by `git-manager` at the task commit — the sanctioned route for out-of-`src` deletions, always on the explicit list from the plan (`git rm *` / `git -C * rm *` in `agents/git-manager.md`).

## Agent worktree workflow

Task work runs in a user-chosen worktree (`agent` or `agent-2`) or the main folder; the main folder is never switched or pulled.

1. Creating and removing a worktree happens only on the user's direct instruction — the regular `tdd` flow neither creates nor offers a worktree. On the user's request («создай worktree <имя> [от <base>]») `git-manager` runs `worktree.create <branch> <base> <имя>`: `git worktree add <main>/../cervart-wt/<имя> -b <branch> origin/<base>`, then links the agent kit — `<wt>/.opencode → <main>/.opencode` and `<wt>/local.md → <main>/local.md` (the worktree gets all agents, skills, commands, plugins, and the shared `.opencode/plans`; the kit's `node_modules` is shared — no separate `npm i` in the kit) — plus the dependency setup (`.npmrc`, `corepack`, `pnpm install`, `gen-env`). An existing worktree is kitted by the user's command «подготовь кит в worktree [имя]» (`worktree.kit`); after any linking — `opencode service restart` (the config-guard snapshot is bound to the process).
2. Before git preparation `tdd` asks the execution place with the `question` tool — the fixed set: воркри `agent`, воркри `agent-2`, основная папка — and records the choice as the contract's first line (`Worktree: …`); a run continuation uses the recorded choice without asking. The chosen worktree missing → `BLOCKED` (creation is a separate direct command). The main folder choice → the flow without a worktree: if the session cwd sits in a worktree, first `session_move` to `<main>`. Otherwise `tdd` moves the session with the `session_move` tool (`directory: <абс-путь воркри>`; the target is validated by `session-move-guard` — a worktree without the kit `<wt>/.opencode` is rejected before `session.move` is called, the reason names `worktree.kit`; the move is reported in chat, no prompt and no Code Mode) and dispatches `branch.create <branch>` with the start point `origin/<base>`.
3. Contracts and progress always live in `<main>/.tmp/contracts/**` (absolute paths) and survive worktree deletion.
4. Tasks and per-task commits run in the worktree; the commits land on the branch in the main repository immediately (shared `.git`) — no commit transport is needed.
5. WIP sync — only on the user's command: «синхронизируй WIP» applies the task's full diff from `origin/<base>` in the main folder as uncommitted changes (`wip.sync`), «убери WIP-синк» reverts it (`wip.unsync`). The applied state is probed with `git apply --check -R`; patch files accumulate in `<main>/.tmp/wip-sync/`.
6. Close-out (`закрыть <task-number>`) runs in the worktree, then the session moves back to the main folder; a still-applied WIP patch is reported. The worktree stays until the user asks to remove it («удали worktree»).

## Install

```bash
git clone -b ts-react-modules-slices <repo-url> ~/.config/opencode
```

Pick a released state instead of the branch head:

```bash
git checkout ts-react-modules-slices-v1.0.0
```

Create `local.md` in the project root with your two lowercase Latin initials — `plan`, `tdd` and `git-policy` read it.

## Versions

Tags are prefixed with the variant name: `ts-react-modules-slices-v1.0.0`.

```bash
git tag -l
git checkout <tag>
```

## Extending

Create a branch from `main`, add your `agents/`, `commands/`, `skills/`, `plugins/`, commit, and tag it with your own prefix. Keep branch tips deploying-ready: `git clone -b <branch>` must produce a working config.

Shared changes go to `main` first, then are carried into a variant with `git cherry-pick`.
