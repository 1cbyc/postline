# Use postline from Claude, ChatGPT or Codex

`postline mcp` lets an AI app work with a postline project: see the calendar, write
posts as files, check them, render cards and publish. It runs on your computer, serves
one project and opens no port.

It is a standard MCP server, so any app that can start one with a command can use it:

| App | Set up with | Checked with the real app |
| --- | --- | --- |
| Claude Code | [One command](#claude-code) | Yes |
| Codex CLI | [One command](#codex) | Connection and tools, not a full conversation |
| Claude Desktop | [Its config file](#claude-desktop) | Not yet |
| ChatGPT desktop app | [Its settings, or the Codex command](#chatgpt) | Not yet |
| Other MCP apps | [The same command](#other-apps) | No |

ChatGPT on the web can't start a program on your computer. See [ChatGPT](#chatgpt).

The app edits the same Markdown files you do. Nothing is committed for you, lint still
decides what may be published, and a post that has gone out can't be changed.

## Before you start

You need Node 20 or newer, postline installed, and a project with a
`postline.config.yaml` ([getting started](getting-started.md)). Install postline so its
command has a fixed path:

```sh
npm install -g postline
which postline        # Windows: where postline
postline lint --cwd /path/to/project
```

Rendering cards also needs Chromium: `npx playwright-core install chromium`.

## Claude Code

Run this once, with your project's absolute path:

```sh
claude mcp add postline -- postline mcp --cwd /path/to/project
claude mcp list
```

`claude mcp list` should show `postline` as connected. By default the server is only
there when you start Claude Code in the same folder. Add `--scope user` before the name
to have it everywhere, or `--scope project` to share it with your team in `.mcp.json`.

## Codex

Run this once, with your project's absolute path:

```sh
codex mcp add postline -- postline mcp --cwd /path/to/project
codex mcp list
```

This adds the server to `~/.codex/config.toml`, so it is there in every folder. In a
session, `/mcp` shows whether it is connected. The Codex IDE extension and the ChatGPT
desktop app on the same computer read the same file.

## ChatGPT

**Desktop app.** If you ran the Codex command above, restart the app and type `/mcp` to
check that postline is there. Otherwise open **Settings**, then **MCP servers**, then
**Add server**. Choose **STDIO**, enter the full path that `which postline` printed as the
command, with `mcp --cwd /path/to/project` as its arguments, then save and restart.

**On the web.** ChatGPT needs a postline server that you host at a public `https://`
address, with OAuth sign-in. That sign-in is not in postline 0.4.0 and comes in the next
release. The steps are in
[the remote server guide](https://github.com/1cbyc/postline/blob/main/docs/mcp.md).

## Claude Desktop

Open **Settings**, then **Developer**, then **Edit Config**. This opens
`claude_desktop_config.json`, which is in `~/Library/Application Support/Claude/` on
macOS and `%APPDATA%\Claude\` on Windows. Add postline under `mcpServers`:

```json
{
  "mcpServers": {
    "postline": {
      "command": "/usr/local/bin/postline",
      "args": ["mcp", "--cwd", "/path/to/project"]
    }
  }
}
```

Use the full path that `which postline` printed, because the app doesn't read your shell
settings. If its log says `node` was not found, set `command` to the full path of `node`
and put the path of postline's `dist/src/cli.js` first in `args`. Quit Claude Desktop
completely and open it again.

### The project is on another machine

Claude Desktop can start the server over SSH, if you sign in with a key and no prompt:

```json
{
  "mcpServers": {
    "postline": {
      "command": "ssh",
      "args": ["my-server", "/usr/local/bin/postline", "mcp", "--cwd", "/path/to/project"]
    }
  }
}
```

Card paths that `render` returns are then on that machine. SSH doesn't pass on an `env`
block from this file, so to publish this way, set the variables on that machine, for
example in a small script that loads them and then runs `postline mcp`.

### Several projects

Add one server per project, each with its own name and `--cwd`.

## Other apps

Most MCP apps ask for a command and its arguments. Use the full path of `postline` as the
command, and `mcp`, `--cwd` and your project's absolute path as three arguments. Many
accept the same `mcpServers` block as [Claude Desktop](#claude-desktop).

## What the app can do

| Tool | What it does |
| --- | --- |
| `status(from?, to?)` | The calendar: slots, posts, channels and ledger state. Default: 7 days from today |
| `brief(week?)` | What `postline brief` prints: open slots, rules, recent topics |
| `list_posts(from?, to?, status?, query?, limit?, offset?)` | Front matter and text of matching posts |
| `get_post(id)` | One post in full, with lint results |
| `write_post(id?, at, channels?, topic?, status?, card?, body, variants?, force?)` | Creates or updates a post file |
| `lint(ids?)` | The checks that gate publishing |
| `render(ids?)` | Renders cards and returns the image paths |
| `publish(dry_run=true, id?)` | Publishes due posts. Sends only with `dry_run=false` |
| `retry(id, channel?, confirmed_not_live?)` | Clears a failed, skipped or unclear entry |
| `mark(id, state, channel?, url?)` | Records `published` or `skipped` by hand |

Things to ask for:

- "What is missing from next week's calendar?"
- "Draft three posts for the open slots, then show me the cards."
- "Mark Thursday's post as ready."

## Safety

- **New posts are drafts.** The app has to set `status: ready` before a post can go out.
  If a daemon runs on the same files, it sends ready posts at their time without waiting
  for a commit.
- **Updates keep the rest.** On an update, fields the app leaves out stay as they are,
  including ones postline doesn't know.
- **Sent posts are closed.** A post that is published, or may be live, can't be edited.
- **One post per slot and channel.** A second one is refused unless you ask for both;
  the file then gets `sharedSlot: true`.
- **Unclear sends need you.** For an `uncertain` or `attempting` entry, the app must ask
  you to check the account before it can use `retry`.
- **No secrets in answers.** Tokens, passwords and webhook addresses from your config
  are replaced with `[hidden]` if an error message contains one.

Most apps can ask you before they run a tool. Keep that on for `publish`.

## Publishing from the app

Most projects don't need this: the [scheduler](scheduling.md) publishes ready posts, and
the MCP server needs no tokens to plan and write.

To publish from the app as well, the server needs the variables your channels use, such
as `LINKEDIN_ACCESS_TOKEN`. Claude Code passes on the ones set in the shell you start it
from. For Claude Desktop, put them in an `"env": { ... }` block next to `args`; the file
stores them as plain text. Codex and the ChatGPT desktop app need the names of the
variables to pass on, in `~/.codex/config.toml`:

```toml
[mcp_servers.postline]
command = "postline"
args = ["mcp", "--cwd", "/path/to/project"]
env_vars = ["LINKEDIN_ACCESS_TOKEN"]
```

Never paste a token into the conversation.

After a real run, commit and push `.postline/ledger.json` before your scheduler runs
again. If GitHub Actions publishes the same project, it only knows a post went out from
that file.

## When it doesn't work

- **The server doesn't connect:** run `postline mcp --cwd /path/to/project` in a
  terminal. It should print `serving <your brand>` and wait. Any config error is shown
  there. Press Ctrl+C to stop it.
- **Claude Desktop's logs** are in `~/Library/Logs/Claude` on macOS and
  `%APPDATA%\Claude\logs` on Windows.
- **"another postline process is using ...":** a publish run is busy. Try again in a
  minute.
