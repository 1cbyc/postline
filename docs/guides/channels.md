# Channels

Channels are named in the config. The name is what posts reference in `channels:`;
`type` picks the adapter. You can have two channels of the same type, for example
two LinkedIn pages.

```yaml
channels:
  linkedin:
    type: linkedin
    organization: "123456"
  founder:
    type: linkedin
    person: "abc123"
    tokenEnv: FOUNDER_LINKEDIN_TOKEN
```

Every channel accepts `maxChars` to override its length limit, and `name`, a display
name such as the page's, which Claude shows in place of the brand name.

## LinkedIn

```yaml
linkedin:
  type: linkedin
  organization: "123456"   # the number in linkedin.com/company/<id>/admin
  # person: "<member id>"     # post as a member instead
  # version: "202609"         # LinkedIn-Version header (YYYYMM)
  # tokenEnv: LINKEDIN_ACCESS_TOKEN
  # tokenExpires: 2026-12-31  # when the token stops working; doctor warns 14 days ahead
```

You need a LinkedIn developer app with the Community Management API product for
company pages (scope `w_organization_social`), or "Share on LinkedIn" for a member
(`w_member_social`). Generate a token for an admin of the page and store it as
`LINKEDIN_ACCESS_TOKEN`.

To post on several pages, add one channel per page. They can share a token when
the same person has a role on each page:

```yaml
company:
  type: linkedin
  organization: "<page id>"
studio:
  type: linkedin
  organization: "<other page id>"
```

The token's owner needs the page role Administrator, Content administrator or
Direct sponsored content poster. `postline doctor` checks this without posting
when the token also has `r_organization_admin` or `rw_organization_admin`.

An image is uploaded first, and the post is only created once LinkedIn reports the
image as ready. If LinkedIn can't process it, nothing is posted.

LinkedIn tokens expire (60 days by default) and can't be inspected, so tell
postline when yours runs out with `tokenExpires:`. `postline doctor` then warns
14 days ahead, and with alerts configured the daemon tells you on its daily check.
See [health checks and alerts](health-and-alerts.md).

LinkedIn retires API versions roughly a year after release; `postline doctor`
warns when the configured version is 10 months old. postline defaults
to the September 2026 API (`202609`). Check [LinkedIn's versioning page](https://learn.microsoft.com/en-us/linkedin/marketing/versioning)
before each postline release and update `version:` when migrating deliberately.

## Bluesky

```yaml
bluesky:
  type: bluesky
  # service: https://bsky.social
  # lang: en
```

Create an app password under Settings > Privacy and security > App passwords.
Set `BLUESKY_IDENTIFIER` (your handle) and `BLUESKY_APP_PASSWORD`.

Bluesky posts are limited to 300 characters, so most posts need a `variants.bluesky`.
Images must be under 1 MB; if your PNG cards are larger, use `card.format: jpeg`.

Each post gets a fixed record key built from its id, channel and scheduled time.
Before posting, postline checks whether a record with that key already exists, so
a retry after a timeout finds the first post instead of creating a second one. If
it finds a record with different text (you edited the post after a lost attempt),
it stops and asks you to check the account.

## Mastodon

```yaml
mastodon:
  type: mastodon
  instance: https://mastodon.social
  # visibility: public        # public | unlisted | private
```

Create an application under Preferences > Development with `write:statuses` and
`write:media`. Store the access token as `MASTODON_ACCESS_TOKEN`.

Every status carries an `Idempotency-Key`, so a retry can't create a second
status, even after a timeout or a 5xx. Mastodon remembers keys for about an hour,
so postline only retries an unclear failure within 50 minutes of the first
attempt. After that it records the post as `uncertain` and asks you to check,
rather than risk a duplicate.

## X

```yaml
x:
  type: x
  handle: examplebrand           # used for links; doctor checks the token belongs to it
  refreshTokenEnv: X_REFRESH_TOKEN
  # clientIdEnv: X_CLIENT_ID
  # clientSecretEnv: X_CLIENT_SECRET
  # longPosts: true              # only for accounts with X Premium
  # tokenEnv: X_ACCESS_TOKEN     # a ready-made access token, instead of refreshTokenEnv
```

### What it costs

X has no free API tier. Posting needs a developer account on **pay-per-use**, with
credits bought in advance. There is no subscription and no minimum spend. Prices on
[X's pricing page](https://docs.x.com/x-api/getting-started/pricing), checked on
1 January 2027:

| Request | Price |
| --- | --- |
| A post without a link | $0.015 |
| A post with a link in it | $0.20 |
| Alt text for an image | $0.005 |
| The account check in `postline doctor` | $0.01 |

The page lists no price for uploading an image. So 30 image posts a month cost about
$0.60 without links and about $6.15 with them. The daemon runs doctor once a day,
which adds about $0.30 a month for each X channel. Without credits, X answers
HTTP 402 and the post is recorded as `failed` until you run `postline retry`.

To post to X without paying for the API, leave the channel out and either schedule
the post by hand on x.com, or use the [webhook](#webhook) with a service that has
its own X access.

### Signing in

1. In the [X developer console](https://console.x.com), create an app, turn on OAuth
   2.0 in its authentication settings, and add a redirect address. Note the client
   ID, and the client secret (web and bot apps have one).
2. Sign in as the account that will post, with the scopes `tweet.read`,
   `tweet.write`, `users.read`, `media` and `offline.access`. X's own command line
   tool, [xurl](https://github.com/xdevplatform/xurl), can do this on a server with
   `xurl auth oauth2 --headless`, and keeps the tokens in `~/.xurl/auth.yml`.
3. Put the refresh token in `X_REFRESH_TOKEN` and the client ID in `X_CLIENT_ID`
   (and the secret in `X_CLIENT_SECRET`).

For several accounts, sign in once per account and give each channel its own
`refreshTokenEnv`. They can share one app. X's
[developer policy](https://docs.x.com/developer-terms/policy) forbids posting
identical or very similar text from several accounts, so write a variant for each.

Access tokens last two hours. With `refreshTokenEnv`, postline gets new ones by
itself. X refresh tokens work only once: each use returns the next one and ends the
old one. postline saves the current token in `~/.config/postline/tokens`, readable
only by you (`POSTLINE_TOKENS_DIR` moves it). This means:

- Keep that folder. If it is lost, sign in again and set the new refresh token.
- After postline has used a refresh token, don't use it in another tool, xurl included.
- X needs a machine that stays up, such as one running
  [`postline daemon`](self-hosted-scheduling.md). GitHub Actions runners are wiped
  after each run, so postline refuses to spend a refresh token there.

`tokenEnv` takes an access token as it is, and it stops working after two hours. Use
it for a one-off `postline publish`, or when something else supplies fresh tokens.

### Length and images

Posts are limited to 280 characters, counted the way X does: a link is 23, and an
emoji or a Chinese, Japanese or Korean character is 2. `postline lint` fails a longer
post, and postline never shortens one. `longPosts: true` raises the limit to 25,000.
X accepts long posts only from accounts with X Premium; doctor warns if the account
has none. `maxChars` can lower the limit but not raise it.

postline recognises links without `https://` by common endings such as `.com` or
`.ng`. Write the full address for a rarer one, so that it is counted correctly.

Images can be up to 5 MB and alt text up to 1,000 characters.

X documents no idempotency key. As with LinkedIn, a timeout, 408, dropped connection or
5xx while creating the post is recorded as `uncertain` and not retried. Check the
account, then run `postline mark` or `postline retry`.

## Webhook

```yaml
instagram:
  type: webhook
  url: https://hooks.zapier.com/hooks/catch/...
  # secretEnv: POSTLINE_WEBHOOK_SECRET
```

postline POSTs:

```json
{
  "delivery": "post-id::channel",
  "id": "post-id",
  "channel": "instagram",
  "at": "2026-10-27T13:00:00.000Z",
  "topic": "launch",
  "text": "...",
  "image": { "mime": "image/png", "alt": "...", "base64": "..." }
}
```

Headers: `X-Postline-Delivery` (stable, use it to de-duplicate) and, when the secret
is set, `X-Postline-Signature: sha256=<hex HMAC of the raw body>`. Any 2xx counts
as success. If the response is JSON with `id` or `url`, those are recorded.

A 4xx other than 408 is retried after a wait (`publish.retryMinutes`, or longer when your receiver sends `Retry-After` with a 429). A timeout, 408, dropped connection or 5xx is recorded
as `uncertain` and not retried, because your receiver may already have acted on it.
Check it, then run `postline mark` or `postline retry`.

Use this for networks postline doesn't cover directly (Instagram, Facebook,
Threads, TikTok) through Zapier, Make or n8n, to reach X without your own API
account, or to route posts into a Slack approval step.

## Files

```yaml
blog:
  type: files
  dir: ../website/src/content/social
  assetsDir: ../website/public/social
  assetsUrl: /social
```

Writes `<id>.md` with `title`, `date`, `topic`, `image` and `imageAlt` front matter,
plus the image. Useful for mirroring posts onto a static site or keeping an archive.
