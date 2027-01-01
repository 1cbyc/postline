# Schedule posts from Claude (remote MCP server)

`postline mcp-http` lets Claude schedule and manage posts as a custom connector. It
works on the same post files, rules and ledger as the command line. It only manages
the schedule: `postline daemon` still does the sending, so run both on the same machine.

**Connector URL:** your own host's `/mcp`, such as `https://social.example.com/mcp`.
`https://postline.nsisong.com/mcp` is the maintainer's own server and accepts only its own keys.

## Set up the server

1. Create a key for each person, listing the project folders they may use. The key is
   shown once; only a hash is kept.

   ```sh
   postline mcp-key create alex acme=/srv/acme-social studio=/srv/studio-social
   ```

   `acme` and `studio` become the first part of account and post ids. Without a
   name, the folder's name is used.

2. Start the server. It listens on `127.0.0.1:4410`; change that with `--host` and `--port`.

   ```sh
   postline mcp-http
   ```

3. Put HTTPS in front of it with a tunnel or reverse proxy that forwards `/mcp`. Don't
   expose the plain HTTP port. `GET /healthz` answers `{"ok":true}` for monitoring.

4. Keep `postline daemon` running for each project, with that project's tokens in its
   environment. The MCP server doesn't need the tokens. To see a Bluesky handle in
   `list_accounts`, give it `BLUESKY_IDENTIFIER`.

The project's website can also forward `/mcp` to a machine: set `MCP_ORIGIN` in
`web/wrangler.jsonc` to the tunnel's `https://` address and deploy the site.

`postline mcp-key list` shows keys and `postline mcp-key revoke <key-id>` stops one at
once. Keys live in `~/.config/postline/mcp-access.json` (`--access FILE` or
`POSTLINE_MCP_ACCESS` to change it), with uploaded images in `mcp-media/` beside it.

## Add it to Claude

In Claude, go to **Settings > Connectors > Add custom connector** and enter the URL.
For sign-in choose **API key**, paste the key, and send it as **Authorization: Bearer**.
If the dialog only offers **Request headers**, add `authorization` with the value
`Bearer pl_...`, including the word `Bearer`. On a Team or Enterprise plan everyone who
uses the connector shares that key and its projects.

In Claude Code:

```sh
claude mcp add --transport http postline https://social.example.com/mcp \
  --header "Authorization: Bearer pl_..."
```

## How it behaves

- **Times** need an offset (`2027-01-05T09:00:00-05:00` or `...Z`). They are stored in
  UTC, to the minute. A post's scheduled time is also shown in the project's time zone.
- **One image per post**, PNG or JPEG, up to 5 MB (1 MB on Bluesky).
- **Your rules apply.** Length limits and the config's `rules` are checked before
  anything is saved. If `requireImage` is on, a post needs an image.
- **Errors** end with a code: `slot_taken`, `rejected`, `in_past`, `already_sent`,
  `needs_review`, `needs_new_time`, `cancelled`, `not_found`, `busy`, `locked`, `nothing_to_change`,
  `invalid_input`, `config` (the project's config needs fixing) or `internal`.
- **Git:** new posts are files in `posts/mcp/`. Commit them when you want them in
  history. If GitHub Actions does your publishing, they only go out once pushed.

## Tools, with an example of each

### list_accounts

```json
{}
```

```json
{ "accounts": [{ "account_id": "acme/linkedin", "platform": "linkedin", "name": "Acme",
  "handle": "organization 123456", "time_zone": "America/New_York", "max_characters": 3000 }] }
```

Set a channel's `name` in `postline.config.yaml` to show a page name other than the brand's.

### schedule_post

```json
{ "account_id": "acme/linkedin", "text": "Your post text #Security",
  "scheduled_at": "2027-01-05T09:00:00-05:00", "media_ids": ["m_0f3c..."], "idempotency_key": "launch-linkedin" }
```

```json
{ "created": true, "post": { "post_id": "acme/20270105T1400-linkedin-1a2b3c4d",
  "scheduled_at": "2027-01-05T14:00:00Z", "scheduled_at_local": "2027-01-05T09:00:00-05:00", "...": "..." } }
```

If the minute is taken: `Slot taken: linkedin already has post 20270105T1400-linkedin-1a2b3c4d
at ... [slot_taken]`. Pass `"force": true` to post both. Repeating an `idempotency_key` on the
same account returns the first post with `"created": false`.

### list_scheduled

```json
{ "account_id": "acme/linkedin", "from": "2027-01-04T00:00:00-05:00", "to": "2027-01-11T00:00:00-05:00", "query": "launch" }
```

Returns `posts`, `total` and `next_cursor`. Pass `next_cursor` back as `cursor` for the next page.
`from` is included and `to` is not. `limit` sets the page size, up to 200.

### get_post

```json
{ "post_id": "acme/20270105T1400-linkedin-1a2b3c4d" }
```

### update_post

```json
{ "post_id": "acme/20270105T1400-linkedin-1a2b3c4d", "text": "Better text", "scheduled_at": "2027-01-06T09:00:00-05:00" }
```

Only the fields you pass change. `"media_ids": []` removes the image. A failed post is tried again
once it has a new time.

### delete_post

```json
{ "post_id": "acme/20270105T1400-linkedin-1a2b3c4d" }
```

Cancels a post that hasn't gone out. The file moves to `posts/_cancelled/`. Published posts are refused.

### upload_media

```json
{ "filename": "launch.png", "mime_type": "image/png", "url": "https://example.com/launch.png", "alt_text": "Dashboard showing blocked attacks" }
```

Or `data_base64` in place of `url`. Returns `media_id`, which expires after 30 days if unused.
URLs must be public `https://` addresses.

### list_published

```json
{ "account_id": "acme/linkedin", "from": "2027-01-01T00:00:00Z" }
```

```json
{ "results": [{ "post_id": "acme/20270105T1400-linkedin-1a2b3c4d", "account_id": "acme/linkedin",
  "status": "published", "url": "https://www.linkedin.com/feed/update/urn:li:share:1/", "published_at": "2027-01-05T14:00:09Z", "...": "..." }],
  "total": 1, "next_cursor": null }
```

Failed sends are listed too, with the network's answer in `reason`.

### list_attention

```json
{}
```

Posts that failed, are stuck, were missed or are blocked, with what happened and whether a person
needs to act. The same list as `postline attention`.
