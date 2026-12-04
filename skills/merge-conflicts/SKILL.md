---
name: merge-conflicts
description: Use when merging origin/<base> into the task branch, resolving merge conflicts and creating the merge commit.
---

# Merge conflicts

A manual-only mode of `git-manager`: merge `origin/<base>` **into the task branch** with a real merge commit and resolve the conflicts by editing files. It is the single exception from the `git-policy` rules «You never edit files» and «Never merge». Everything else from `git-policy` — no rebase, no cherry-pick, no reset, no push in this mode — still holds.

## Inputs

- The mode comes only from the user's direct message, never from a `tdd` dispatch: «смердж `<base>` в ветку», «разреши конфликты `<base>`», «отмени мерж».
- `<base>` ∈ {`develop`, `test`, `main`} and is taken only from the user's message. Never infer it from the branch, the reflog, or `MERGE_HEAD`.
- Task number — only when the user names it; a merge without a number is fine. Initials from `local.md` are not needed: no branch name is built.
- The skill is loaded only in this mode: in a `git-policy` session the command «смердж … в ветку» means — additionally load `merge-conflicts` with the `skill` tool and act by it.

## Preconditions

- The command runs with cwd where the work happens (the worktree or the main folder on the task branch). `-C` forms are not used here: a merge and conflict resolution always happen in cwd.
- `git branch --show-current` names the task branch; `git status --porcelain` shows a clean tree (untracked `??` entries are allowed). Tracked changes → `BLOCKED` with the paths: a merge is never started on a dirty tree.
- If `git status` already shows a merge in progress (an unmerged path list or `MERGE_HEAD`), do not start a new `git merge` — continue from «Resolution».

## Process

### Merge

1. `git fetch origin`.
2. `git merge --no-commit --no-ff origin/<base>` — one command, exactly this form.
3. «Already up to date» → `DONE`, no commit is created. Any other refusal from git → `BLOCKED` with the output.

### Resolution

The conflict list: `git status --porcelain` and `git ls-files -u` (stages 1/2/3). Per path:

- `git diff -- <путь>` — the conflict hunks;
- `git log --oneline --merge -- <путь>` — the commits that touched the path on both sides;
- `git show :2:<путь>` — ours, the task branch;
- `git show :3:<путь>` — theirs, the base.

Rules:

- Combine the intentions of both sides; neither side «wins» by default.
- Modified here + deleted in base (and the other way round) → ask the user, unless the commit history proves the deletion unambiguously.
- `pnpm-lock.yaml` → the base version, then report it (no `pnpm install` in this mode).
- Generated files → the version of the side that changed them last, with a re-run of the generator when it is part of `verify`.
- An unclear conflict → `BLOCKED` with a question, never a guess.
- Remove the markup completely. Control: `grep -n "^<<<<<<<\|^=======$\|^>>>>>>>" <пути>` is empty.

### Finalization

1. `git add <явные пути>` for every resolved file; `git rm <путь>` for the files removed in the resolution. Glob and `-A`/`.` forms stay forbidden.
2. Checks: `pnpm typecheck`, `pnpm lint`, `pnpm domains-check`, and one `pnpm exec vitest run` call over the tests touched by the merge (`git diff --name-only HEAD`). A failing check is fixed inside the same merge or reported as `BLOCKED`; `--no-verify` is never used.
3. `git commit -m "Merge remote-tracking branch 'origin/<base>' into <ветка>"`. `@commitlint/config-conventional` ignores this form by default, so the hooks (`lint-staged`, `pnpm typecheck`, `vitest run --changed`) pass as is. If the `commit-msg` hook still rejects the message, repeat with `chore: <номер-или-без> merge origin/<base> into <branch>` and report the substitution.

### Abort

`git merge --abort` — only on an explicit «отмени мерж», or when the conflicts turn out to be unmanageable (after the report). Afterwards `git status --porcelain` is clean.

## Forbidden

- `git checkout --ours` / `--theirs` blindly, `-X ours|theirs`, `-s <strategy>`.
- `--squash`, `--no-verify`, `--continue`, `--quit`, rebase, cherry-pick, reset, force forms.
- Push: not in this mode (push is `закрыть` or a manual command). The MR and the merge into a base branch stay manual, with the user.
- Editing files is allowed only inside the running merge and only along the conflicting paths.

## Output

`DONE` or `BLOCKED` with a short summary: the base, the list of resolved paths with a line per path on how it was resolved, the checks run and their results, the merge commit hash. Answer the user in Russian.

## BLOCKED

- The tree is dirty, the current branch is not a task branch, or `<base>` is not named by the user.
- `git merge` refuses for a reason other than «Already up to date».
- A delete/modify conflict without an unambiguous history, or any conflict whose correct resolution is unclear.
- A check from Finalization fails and cannot be fixed inside the merge.

## Out of scope

Push, MRs, merging into a base branch, rebase, cherry-pick, squash.
