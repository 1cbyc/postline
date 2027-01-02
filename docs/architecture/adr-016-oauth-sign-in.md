# ADR-016: OAuth Sign-in on the Remote MCP Server

## Status

Accepted. Extends ADR-015, which left OAuth out.

## Context

ChatGPT's custom MCP servers accept OAuth or no sign-in, not a fixed key. In Claude's
apps, sending a fixed key is a beta that not every account has. Both, and Codex, support
the MCP authorization spec: OAuth 2.1 with PKCE, found through metadata documents.

## Decision

`postline mcp-http --public-url https://.../mcp` is its own small authorization server.
Without the flag only keys work, as before.

- People prove who they are with the API key they already have, entered on a page this
  server serves. There are no new accounts or passwords. The app never sees the key.
- The app gets an access token for an hour and a refresh token that changes on each use
  and lasts 90 days. Only hashes are stored, in `mcp-oauth.json` beside the access file.
- Every sign-in belongs to a key. Revoking the key ends all of them at once.
- Apps are public clients. They identify themselves with a client metadata URL, or by
  registering. A registration is returned inside the `client_id`, not stored, so
  strangers can't fill the disk. Metadata is fetched with the same checks as image URLs.
- Redirects must match one the app published. Only the port may differ, and only for an
  address on the person's own device. The page always names where it will send them.
- Reusing an old refresh token or a code ends that sign-in. Refresh tokens have a minute's
  grace, because apps refresh twice at once or repeat a request whose answer was lost.

It is written here rather than taken from a library. The MCP SDK covers clients and token
checks but not an authorization server, and a full identity provider is more to run than
one person's posts need.

## Consequences

One key works everywhere, entered once per app. The proxy in front must also forward
`/mcp/*` and `/.well-known/oauth-*`. The sign-in page is public, so its safety rests on
keys being long random values. Anyone can send a person a sign-in link for their own app,
which is why the page names the destination.

## Revisit Trigger

Use a separate identity provider if several people need their own accounts, or if apps
need different permissions.
