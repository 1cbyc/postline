# Changelog

## Unreleased

- New `x` channel: posts to X through API v2 with OAuth 2.0 user tokens, with image upload and alt text. X charges for each post; see the channels guide for prices and setup. Unclear results are recorded as `uncertain` and never retried automatically
- `refreshTokenEnv` keeps an X sign-in alive. X replaces the refresh token on every use, so the current one is saved outside the project, in `~/.config/postline/tokens`
- Lint counts X posts the way X does and fails them over 280 characters, or over 25,000 when the channel sets `longPosts: true`. Alt text over 1,000 characters also fails. Nothing is shortened
- An answer from X that a retry can't change is marked failed at once

## 0.4.0

Work with a project from Claude, and publishing you can trust when nobody is watching.

- `postline mcp-http` is a remote MCP server: Claude can list accounts, schedule, edit and cancel posts, upload images, and see what went out or needs attention. `postline mcp-key` manages who can use it and which projects they see. See [docs/mcp.md](docs/mcp.md)
- Channels take an optional `name`, shown to people and tools
- `postline attention` lists posts that failed, are stuck, were missed or are blocked, with the platform's error and the next step (`--json` for scripts)
- Failed sends wait before the next attempt: 5 minutes, doubling (`publish.retryMinutes`), or as long as the platform asks. An answer from LinkedIn that won't change is marked failed at once
- LinkedIn posts with an image wait until LinkedIn has processed it; if it can't, nothing is posted
- Platform errors show the platform's own sentence when its JSON has one, instead of the raw JSON
- `postline doctor` checks that the LinkedIn token's owner has a role on the page that may post
- `postline retry` now works on a post whose slot was hours ago (it used to be skipped as late), refuses a published post, and says so when there is no such entry
- An HTTP 408 on the request that creates a post counts as uncertain
- `rules.allowSlashLists: false` makes a line numbered `1 //` a lint error, in post text, variants and cards. Numbered lists are written `1.`
- `rules.stalePhrases` lists wording that dates a post ("tomorrow", "this week"). Lint warns when a post or its card uses one, unless the post sets `timely: true`
- `postline mcp`: an MCP server over stdin and stdout for one project, for Claude Desktop and Claude Code. Tools: `status`, `brief`, `list_posts`, `get_post`, `write_post`, `lint`, `render`, `publish` (a dry run by default), `retry` and `mark`. It edits the same post files, keeps the lint gate, won't change a post that has gone out, and never returns tokens. See `docs/guides/mcp.md`
- `sharedSlot: true` in a post allows a second post in the same slot on purpose; other collisions in that slot are still errors
- `at:` also accepts ISO 8601 with an offset, such as `2026-10-27T09:00-04:00`
- A real `publish` run reads the posts after it takes the publish lock, so an edit made a moment earlier is never missed. Real runs, `retry` and `mark` wait up to 10 seconds for a busy lock instead of stopping at once

## 0.3.2

Safer rendering, and fewer ways for a post to go wrong.

- Cards render with JavaScript off and can only load `data:` URLs, the font host and hosts listed in `card.allowedHosts`, over HTTPS. Post text inserted unescaped with a triple-stash tag can no longer run scripts or send data anywhere during rendering. `brand.font.url` must now be `https://`
- A card that can never render now counts towards `maxAttempts` and stops retrying, instead of failing on every run
- Mastodon: an unclear failure is retried only while Mastodon still remembers the idempotency key (50 minutes from the attempt that had the unclear result). The deadline is kept through later failures and checked again just before sending; after it, the post is recorded as `uncertain`
- A process that finds the publish lock just created by another waits briefly for its details, and takes the lock if it's released meanwhile, instead of reporting it as unreadable
- Webhook replies that claim to be JSON but don't parse are logged as a warning instead of silently ignored
- `rules.requireAlt` makes missing alt text on image posts an error
- `postline doctor` checks brand colours against WCAG AA contrast as the layouts draw them, and lists colours it can't read

Found by running postline end to end for a real brand (GitHub's changelog, with Primer's published design tokens):

- Drafts made by `postline plan` no longer fail `lint` (their empty fields are warnings), so a PR full of fresh drafts passes the check. A mistyped status is still an error
- Token CSS variables keep the token's own spelling as well as lowercase, so `var(--fgColor-default)` works for design systems that use capitals, as Primer does
- `postline render` skips drafts unless you name one or pass `--drafts` (and says how many it skipped), so placeholder cards don't fill the graphics library
- Two design tokens that would become the same CSS variable are now a config error instead of one silently winning
- The renderer warns when a card's content doesn't fit: long text that spills off the card or eats more than half of its margin. `render`, `preview` and the PR report all show it
- A post that has used up `maxAttempts` now says so and how to fix it; before, the run exited with an error and no message
- The same problem on several channels is reported once, and error messages no longer repeat the channel name

## 0.3.1

Same code as 0.3.0, republished under the maintainer's public address. 0.3.0 and
earlier npm versions recorded a private email in their publish metadata and are
withdrawn. Projects pinned to 0.3.0 should move to 0.3.1 (`POSTLINE_VERSION` and
`uses: 1cbyc/postline@v0.3.1` in the workflow).

## 0.3.0

See it before it ships, and hear about problems before a post fails.

- `postline preview`: a local page per post with the card, lint results and each channel's text the way that network will show it: length against the limit, highlighted links and hashtags, where LinkedIn folds behind "see more", the webhook payload and the files channel's Markdown. Reloads on save
- Pull request previews: a GitHub Action (`uses: 1cbyc/postline@v0.3.0`) that comments the changed posts' rendered cards, per-channel lengths and lint results on pull requests that change posts, kept up to date on every push. Lint errors in other posts still fail the check. `postline init` workflows use it. `postline pr-report` produces the same report locally
- `postline doctor`: checks the config, lint, drafts due soon, Chromium, each channel's secrets and login, LinkedIn API version age and token expiry, stuck ledger entries, stale locks and the workflow's postline version
- Alerts: `notify:` sends failed, uncertain and blocked sends and doctor errors and warnings to Slack, Discord, ntfy or a signed JSON endpoint, at most once a day per problem, even when it repeats every run
- The daemon runs doctor once a day, even when publishing fails, and sends its errors and warnings, including the 14-day token-expiry warning
- LinkedIn channels accept `tokenExpires:` so doctor can warn 14 days before the token stops working

## 0.2.2

A website, and a clearer license.

- postline now has a website with the full guides: https://postline.nsisong.com
- License 1.2 says plainly what was intended: anyone may install and run postline, including commercially, edit the files `postline init` creates, and keep everything postline produces. Copying, modifying or redistributing the code, offering it as a hosted service, and AI training still need written permission

## 0.2.1

Safer delivery.

- A send that ends without a clear answer (timeout, dropped connection, 5xx, or LinkedIn accepting a post without returning its id) is now recorded as `uncertain` and never retried automatically; previously it was `failed` and retried, which could post twice
- Bluesky posts use a fixed record key per post, and postline looks it up before posting, so retries can't create a duplicate
- Webhook timeouts and 5xx responses are `uncertain` too; 4xx responses are still retried
- `publish`, daemon checks, `retry` and `mark` hold `.postline/publish.lock`, so two processes on one project can't send the same post
- A card that fails to render no longer uses up a publish attempt
- The ledger is flushed to disk before it replaces the old one
- `postline init` pins the generated GitHub workflow to its own version and installs it from npm; the workflow no longer adds a maintainer `Co-authored-by` line to your ledger commits
- Install from npm: `npm install --global postline`
- New license: the Nsisong Source-Available License 1.1 (see `LICENSE`). Earlier grants are preserved in `LICENSE.previous`

## 0.2.0

Bring your own design system, and keep every graphic.

- `design.tokens`: read design tokens (W3C DTCG, Style Dictionary or plain JSON) and reference them from brand settings as `"{color.brand.blue}"`; every token is also a CSS variable on every card
- `design.stylesheet`: your own CSS applied on top of every card
- `design.templates`: custom card layouts as HTML templates (Mustache syntax), with free-form `card.data` in posts; a template can also replace a built-in layout
- Local graphics library: every rendered card is saved as a lossless 3x PNG with a JSON sidecar and an `index.html` gallery, in `~/Pictures/postline/<brand>` by default; edited cards are kept as new versions, and publishing records where each card went
- `postline export` renders any card at another scale, size or format
- `postline library [--open]` and `postline layouts`
- `render --no-library`
- Nsisong Labs example now uses tokens, a stylesheet and a custom `quote` layout

## 0.1.0

First release.

- `init`, `plan`, `status`, `brief`, `lint`, `render`, `publish`, `retry`, `mark`
- Card layouts: rows, grid, statement; square, landscape and portrait sizes
- Channels: LinkedIn, Bluesky, Mastodon, webhook, files
- Ledger with at-most-once delivery and late-post skipping
- Built-in `daemon` for scheduling without GitHub Actions or usage credits
- GitHub Actions and systemd workflow templates
