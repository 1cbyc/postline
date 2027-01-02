# ADR-015: A Remote MCP Server over the Same Files

## Status

Accepted. OAuth sign-in was added later, in ADR-016.

## Context

People want Claude to schedule and manage posts in conversation, from the web and
phone apps as well as a terminal. Those apps connect to a remote MCP server over
HTTPS. postline has no server, database or user accounts, and ADR-001 and ADR-005
make post files and the ledger the record of what is planned and sent.

## Decision

`postline mcp-http` serves Streamable HTTP on one machine, next to the daemon and
the content projects. It is a thin layer: tools call `src/manage.ts`, which uses the
existing parser, lint, ledger, attention list and state lock. It adds no store of its
own for posts.

- A scheduled post is an ordinary Markdown file in `posts/mcp/`, with its time in
  UTC. Cancelling moves the file to `posts/_cancelled/`, which postline ignores.
- The MCP server never sends anything. The daemon or `postline publish` does, with
  every gate it already has. Lint runs when a post is saved, so a post that could not
  be sent is refused while the person is still there to fix it.
- A post that is, or might be, live can't be changed or cancelled (ADR-012).
- Two posts in one slot need `force`, recorded as `sharedSlot: true` so lint lets both through.
- Access is by API key, one or more per user, each tied to a list of projects. Only
  hashes are stored, and the file is read on every request, so revoking is immediate.
- The protocol comes from the official SDK (`@modelcontextprotocol/server`, with
  `zod` for schemas), loaded only by this command.

OAuth was left out of this version. It needs accounts, sign-in and consent pages,
and token storage, none of which postline has, and Claude's custom connectors accept
a fixed key in a request header.

## Consequences

Claude, the CLI, an editor and git all see the same posts. Files written over MCP are
uncommitted until someone commits them, so a project published by GitHub Actions
won't send them until they are pushed. Two more runtime dependencies are installed
(ADR-002). A key shared by a whole Claude organization can't tell its members apart.

## Revisit Trigger

Add OAuth when people who don't share a key need their own sign-in, or if Claude
stops supporting request headers. Revisit file storage if one server holds so many
posts that reading them on each call becomes slow.
