# ADR-006: Few Native Channels, a Webhook for the Rest

## Status

Accepted. Amended in January 2027: X is now a native channel (see below).

## Context

Every adapter is code to maintain against an API that changes. Some networks have
open, stable APIs (Bluesky, Mastodon). LinkedIn is the main network for B2B posts.
Others are expensive or restrictive: X charges for write access, Instagram and
Facebook require Meta app review and a business account, and Medium stopped issuing
new integration tokens.

## Decision

Ship native adapters for LinkedIn, Bluesky and Mastodon. Ship a signed webhook
channel so any automation service or custom endpoint can carry posts elsewhere, and
a files channel that writes Markdown for static sites and archives. Adapters share
one small interface: take text and an optional image, return an id and URL.

### Amendment: X (January 2027)

The webhook detour became a burden for X: a second service to pay for and watch, and
no clear answer about whether a post went out. X's API also moved from monthly plans
to pay-per-use credits, so posting no longer needs a subscription. X is now a native
adapter, `src/adapters/x.ts`. It stays optional, because X has no free tier.

- **API**: v2 only, with OAuth 2.0 user-context tokens. X has closed OAuth 1.0a to new apps.
- **Tokens**: the channel config names the environment variables, as for other
  channels. But access tokens last two hours, and each refresh token works once and
  is replaced, so a fixed variable can't keep a sign-in alive. With
  `refreshTokenEnv`, the variable holds the first refresh token and postline saves
  each later one in a file outside the project, under a lock. This is the only secret
  postline writes to disk. `tokenEnv` takes a ready-made access token and writes nothing.
- **GitHub Actions**: a hosted runner would lose the new refresh token and leave a
  dead one behind, so the adapter refuses to refresh there. Writing the token back as
  a repository secret would need a token that can change secrets, which is worse.
- **Length**: lint counts the way X does and fails a post over 280 characters, unless
  the channel sets `longPosts: true`. Nothing is ever cut. 25,000 is the limit in X's
  help pages for Premium accounts; the API reference gives no number.
- **Unclear sends**: the create call uses `deliver()`, as in ADR-012.

## Consequences

The core stays small and every built-in channel can be fully tested. Users who need
Instagram or Threads use Zapier, Make, n8n or their own service through the
webhook, which also covers approval flows. Adding a native adapter later is one file.

## Revisit Trigger

Move X back to webhook-only if its API becomes subscription-only again. Otherwise,
add a native adapter when a network has a stable public API and enough users ask
for it that the webhook detour is a real burden.
