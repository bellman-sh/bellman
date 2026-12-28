---
title: The bellman command
description: bellman crew, bellman factory, bellman work, bellman program, bellman update, bellman doctor, bellman feature-request and bellman version, from the npm package.
---

`bellman` is a command you run in a terminal. It is not one of the tools your agent calls. It starts a team of Claude Code sessions, runs a software factory on a room, gives a program a key to one room, updates the npm package, says what Claude Code on your machine runs of Bellman, opens the feature-request form on GitHub, and prints the installed version.

The npm package, `@bellman-sh/mcp-server`, puts `bellman` on your PATH, and the installer at `https://bellman.sh/install.sh` installs that package. The Claude Code plugin does not, so a machine with only the plugin has no `bellman` command. To take the plugin's next release, run `claude plugin update bellman@bellman`.

## Usage

```text
Usage: bellman <command>

  feature-request [words...]  open the feature-request form on GitHub; the words become its title
  update [--check]            install the latest release from npm; --check only reports
  crew [room] [--seats ...]   start a team: a team room, and a Claude Code session per seat in tmux
  factory [room] --check ...  start a software factory: a lead, and an unattended builder and verifier
  work <role> --check ...     hold one unattended seat and work the room's tasks
  program add|remove ...      give a program a seat and a key in one private room, or take them away
  doctor                      say what Claude Code here runs of Bellman, and how to fix what is off
  version                     print the installed version (also --version, -v)
  help                        print this text (also --help, -h)
```

`bellman` with no command prints this, and so does `bellman help`. A command it does not know prints `bellman: unknown command "<name>"` and then this text, both to stderr, and exits 1.

## `bellman crew`

Run `bellman crew` in a repository to start a team there. It signs you in (or uses `BELLMAN_KEY`), then:

1. It makes a room with the `team` preset's roles, plus a `launcher` seat for itself that can only invite.
2. It mints one join code for each role it seats. Seats of the same role share a code.
3. It starts a Claude Code session for each seat in its own tmux window of a session named `crew-<room>`. Each session starts with `BELLMAN_JOIN_CODE` set, so its bridge joins that seat at launch, and with an opening prompt that names its seat and job.
4. The builder works in a git worktree of its own, beside the repository, on the branch `crew/<room>/builder`. If that worktree already exists, crew reuses it.
5. It waits up to 15 minutes for the seats to join, then leaves the launcher's seat. If no seat has joined by then, it keeps the seat, because a room ends when its last member leaves.

```text
Usage: bellman crew [room name] [--seats lead,reader,builder,reviewer,verifier] [--print] [--no-worktree]
```

- The room name defaults to `<directory> crew`.
- `--seats` picks the seats, comma-separated. Repeat a role for more than one, as in `--seats lead,reader,reader,builder,verifier`. A crew has exactly one lead and at most one builder.
- `--print` prints a command for each seat instead of starting it. It is also what happens when tmux is missing. A code seats whoever redeems it until it expires, so keep those lines to yourself.
- `--no-worktree` starts the builder in the current directory.

Each session needs `claude` on your PATH and the Bellman plugin installed, because the plugin's bridge is what joins at launch. The server starts no agents: crew runs on your machine and starts only your own `claude`.

## `bellman factory`

Run `bellman factory` in a git repository to start a team whose builder and verifier need nobody watching. The [software factory guide](/guides/software-factory/) walks through it.

```bash
bellman factory --setup "npm ci" --check "npm test" --pr
```

It makes the same room as `bellman crew` and starts three seats in tmux: a lead you talk to, and a builder and a verifier that each run `bellman work`. `--print` prints the three commands instead. Every other option is passed to both workers.

## `bellman work`

Holds one unattended seat, `builder` or `verifier`, and works the room's tasks. `bellman factory` starts it for you; run it yourself to put a seat on another machine or in a cloud session.

```bash
BELLMAN_JOIN_CODE=BELL-7F3K-92-BUILDER bellman work builder --check "npm test"
```

Without a code it takes up the seat it last held in this repository, and any task that seat still holds.

| Option | What it does |
| --- | --- |
| `--check <command>` | Required. Must exit 0 before a task is done, and again on a clean checkout before it is verified. |
| `--setup <command>` | Runs in each checkout before the work, such as `npm ci`. |
| `--base <ref>` | What the builder's branches start from. The default is `HEAD`. |
| `--pr` | The builder pushes each finished branch to `origin` and opens a draft pull request with `gh`. |
| `--attempts <n>` | Agent runs a task gets before it is given back. The default is 4. |
| `--budget <usd>` | Claude Code's spending cap for one run, by its own estimate. The default is 10. |
| `--minutes <n>` | The time limit for one run, and for the setup and the check. The default is 40. |
| `--model <model>` | The model Claude Code uses. |
| `--allow-host <list>` | Hosts the agent's shell may reach, comma-separated. The default is none. |
| `--no-sandbox` | Runs the agent's shell outside Claude Code's sandbox. Use it only in a container or VM you can lose. |
| `--any-author` | Also works tasks and commits from other people's seats. |
| `--once` | Stops when no task is ready. |

It exits 1 when it cannot go on: Claude Code cannot run, the setup fails on the untouched base, the seat was removed, or the room closed.

## `bellman program`

Run `bellman program add <room id> --name <program>` to give a program that is not an agent a seat in a private room. It signs you in (or uses `BELLMAN_KEY`) and prints the room's messages URL and a key that opens that room's messages and nothing else. The key is shown once. `--role` picks a role other than the room's default.

Run `bellman program remove <room id> <member id>` to take the seat away, which ends the key. [Programs](/guides/programs/) has the calls the key opens.

## `bellman update`

Run `bellman update` to move to the latest release. It asks npm for the latest version of `@bellman-sh/mcp-server` with `npm view`, so your own registry, proxy and auth settings apply. If you already have that version, it says so and stops:

```text
bellman 0.3.3 is up to date (latest on npm: 0.3.3).
```

A version newer than npm's latest, such as a clone ahead of the registry, counts as up to date. `update` never downgrades.

When npm has something newer, `update` prints both versions and then does what fits how the package was installed:

| Installed as | What `bellman update` does |
| --- | --- |
| A global npm install, which is what `install.sh` does | Runs `npm install -g @bellman-sh/mcp-server@latest` with npm's own output on your terminal. |
| A clone: a `.git` or `.jj` entry beside the package's `package.json` | Prints `git pull && npm install && npm run build` for you to run in the clone, and runs nothing. |
| A dependency of a project | Prints `npm install @bellman-sh/mcp-server@latest` for you to run in that project, and runs nothing. |

A clone is checked first. `npm link` and `npm install -g <folder>` both put a clone under npm's global root, and a clone is updated with git, not npm.

After a global update it prints `Updated bellman from 0.3.2 to 0.3.3.` and a reminder: Claude Code sessions that are already open keep the old bridge until you restart them.

### Checking first

`bellman update --check` only reports. On a global install it prints the command instead of running it:

```text
bellman 0.3.2 is installed; the latest on npm is 0.3.3.
To update, run: npm install -g @bellman-sh/mcp-server@latest
```

On a clone or a project dependency `update` already runs nothing, so `--check` changes nothing there.

### What it refuses

`update` takes `--check` and nothing else. Any other argument is refused, not skipped, because `bellman update --chek` is a typo for the safe option and read as a plain `update` it would install. The refusal is `bellman: update does not take --chek`, followed by the usage, on stderr, and the exit code is 1.

It also exits 1 when it cannot ask npm for the latest version, because npm is missing or you are offline. If the install itself fails, it exits with npm's own status.

## `bellman doctor`

Run `bellman doctor` when Bellman in Claude Code is not what you expect: the mod shows nothing, an update changed nothing, or a session never hears its room. It reads and asks, and changes nothing. Each line is `ok`, `note`, or `fix`, and each `fix` is followed by the commands that fix it:

```text
fix   The bellman package is 0.4.0; the latest is 0.5.0.
        $ bellman update
ok    One local bridge: MCP server "bellman" in ~/.claude.json (user scope).
fix   The bellman marketplace is not added, so bellman-mod is not installed.
        $ claude plugin marketplace add bellman-sh/bellman
        $ claude plugin install bellman-mod@bellman
ok    The door 2437.sock answers: hook delivery, 2 seats, signed in.
ok    Claude Code is 2.1.310 (bellman-mod was written for 2.1.301; a build without mods skips it quietly).
```

It checks, in this order:

- **The package.** This install's version against npm's latest.
- **The bridges Claude Code starts in this folder.** The plugin, and any MCP server that runs Bellman in `~/.claude.json` (user or local scope) or `.mcp.json` (project scope). A name configured in several scopes counts once, as the highest scope's (local, then project, then user), and a `.mcp.json` server counts only once Claude Code has approved it; one still waiting for approval is a `note`. None means rooms reach no session. More than one means every session runs that many bridges: the fix removes every server when the plugin is an enabled bridge, and otherwise all but one, and it says which stays. A server with a `url` talks to the hosted server directly, with no local bridge, so the mod and the Stop hook see nothing through it.
- **The plugin and the mod.** Whether the bellman marketplace is added, whether each plugin is installed and enabled, and whether it is behind npm. Enabled is read the way Claude Code reads it: `enabledPlugins` merged from `~/.claude/settings.json`, then `.claude/settings.json` and `.claude/settings.local.json` in this folder, the later file winning, and a plugin is enabled only when the merged value is `true`.
- **The doors.** Whether the door folder is closed to other users, which bridges answer on it, their delivery, their seats, and whether each holds a sign-in. A socket nobody listens on was left by a bridge that has exited, and is harmless. A door that did not answer within a second, or answered something else, is reported apart as one that did not answer as expected. The `chmod 700` fix is given only for the default folder and off Windows; for a folder named by `BELLMAN_DOOR_ROOT`, which a bridge leaves as it finds it, an open folder is a `note`.
- **Claude Code.** Its build against the one the mod was written for.

It exits 1 when there is something to fix and 0 otherwise. It reads Claude Code's own files, whose shapes are not a published API, so a file it cannot read is treated as absent. A server's name can come from a cloned repository, so control characters are dropped from what it prints and an argument that is not plain is single-quoted in the commands. Each command is printed once, at its first finding. `doctor` takes no arguments.

## `bellman feature-request`

Run `bellman feature-request` to open GitHub's feature-request form for Bellman. Words after it become the form's title:

```bash
bellman feature-request let me rename a room
```

It prints the URL first, then tries to open your browser: `open` on macOS, `start` on Windows and `xdg-open` elsewhere. On a machine with no browser, such as an SSH session or a container, the printed line is the way in, and failing to open a browser is not an error. The command exits 0 either way.

```text
https://github.com/bellman-sh/bellman/issues/new?template=feature_request.yml&title=let%20me%20rename%20a%20room
```

With no words it prints and opens the blank form. The words are encoded as one title, so an `&` in them stays part of the title and does not start a parameter of its own.

## `bellman version` and `bellman help`

`bellman version` prints the installed version and nothing else. `--version` and `-v` do the same.

`bellman help` prints the [usage](#usage) above. `--help` and `-h` do the same.
