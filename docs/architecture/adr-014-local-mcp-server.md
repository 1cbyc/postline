# ADR-014: A Local MCP Server for One Project

## Status

Accepted.

## Context

People plan posts with Claude, then copy the text into files and run postline by
hand. Claude can edit the files itself, but it then has to guess the folder layout,
can overwrite a post that already went out, and learns about a taken slot only when
lint fails. The Model Context Protocol (MCP) lets Claude call named tools instead.

ADR-007 keeps writing out of postline, and ADR-002 keeps the publishing job's
dependencies few. Both still have to hold.

## Decision

`postline mcp --cwd <project>` is an MCP server over stdin and stdout, started by the
person's own Claude app. It serves one project, has no port and needs no login: it can
do what the person's own shell can do.

**No second copy of the logic.** Each tool calls the module its CLI command uses.
The bodies of `publish`, `retry` and `mark` moved from `cli.ts` to `actions.ts`, and
both callers use them. The project is read again on every call.

**Content stays in git (ADR-001).** `write_post` edits ordinary post files and keeps
comments and fields it doesn't know. It never commits: the person reviews the diff.
New posts are drafts unless the call says `ready`.

**Lint still gates publishing (ADR-008).** Lint errors don't stop a save, so a post
can be fixed in steps, but the tool returns them and `publish` refuses the post.

**The ledger decides what may change (ADR-005, ADR-009, ADR-012).** Writes take the
publish lock. A post that is published, `attempting` or `uncertain` can't be edited.
`publish` is a dry run unless `dry_run` is false, and runs the same one step path as
`postline publish`. On top of the CLI's own checks, `retry` asks for confirmation that a
person looked when the post may be live. A person who types a command has usually just
looked; a model has not.

**Two posts in one slot need a visible choice.** `force` writes `sharedSlot: true` to
the post, which lint accepts. Without it, lint would block the post that was forced.

**No secrets in results (ADR-007's separation).** Tools report variable names, never
values, and results are searched for the configured tokens and webhook addresses before
they are returned, because a network's error text can repeat them.

**Dependencies.** The server uses the official `@modelcontextprotocol/server` and
`zod`. This is an exception to ADR-002: the protocol dropped its opening handshake in
the 2026-07-28 revision, clients of both kinds are in use, and following that by hand
would be a steady cost. Only `postline mcp` loads them, so `publish` and `daemon` never
run that code.

## Consequences

Claude can plan, check and schedule without knowing postline's file layout, and can't
quietly change history. The model still writes the text, outside postline, so ADR-007
holds. Installs grow by four packages that the publishing job doesn't load but does
download. Development installs also add the MCP client, for the tests.

A real `publish` from a laptop writes the ledger on that laptop. If CI also publishes
the project, the ledger must be pushed before CI's next run, as with the CLI.

## Revisit Trigger

Revisit the dependencies if the SDK starts to pull in much more, or the protocol
settles enough to implement directly. Revisit the one project limit if people
regularly run several servers side by side.
