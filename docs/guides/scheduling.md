# Scheduling

GitHub Actions is optional. Postline is a one-shot CLI with a built-in daemon, so
publishing can run on your laptop, a small VPS, a home server, a container, or any
job scheduler. No GitHub Actions minutes or credits are required.

## Choose a runner

- **Persistent machine:** run `postline daemon --every 15`. This is the simplest
  option and never overlaps its own publishing checks.
- **Operating-system service:** use systemd, launchd, cron, or Task Scheduler. See
  [self-hosted scheduling](self-hosted-scheduling.md).
- **GitHub Actions:** use the workflow created by `postline init` if Actions is
  available for the repository.
- **Another CI provider:** run the same one-shot or two-phase commands described
  below.

## GitHub Actions

postline doesn't run a server. A workflow wakes up every 15 minutes and publishes
in two phases. It first records every due delivery as `attempting`, signs and pushes
that ledger commit, then calls the networks and signs and pushes the final outcomes.
If the runner dies during a network call, the durable `attempting` state blocks an
automatic retry instead of risking a duplicate.

`postline init` writes `.github/workflows/postline.yml`. In short:

```yaml
on:
  schedule:
    - cron: "*/15 * * * *"
concurrency:
  group: postline-publish
  cancel-in-progress: false
permissions:
  contents: write
```

The `concurrency` block matters: it guarantees two runs never publish at once.

## Secrets

Add each token your channels use under Settings > Secrets and variables > Actions,
then make sure the workflow passes it in `env:`.

The workflow also refuses to publish until signed Git commits are configured. Add:

- `POSTLINE_GPG_PRIVATE_KEY`: an ASCII-armored private signing key dedicated to CI
- `POSTLINE_GPG_PASSPHRASE`: its passphrase; omit this for an unencrypted CI subkey
- `POSTLINE_GPG_KEY_ID`: the signing key fingerprint
- `POSTLINE_GIT_NAME`: the Git committer name
- `POSTLINE_GIT_EMAIL`: an email associated with that key and verified by GitHub

Add the public key to the corresponding GitHub account. Every ledger commit is
created with `git commit -S` and checked with `git verify-commit`. The workflow
stops before sending if signing is not configured.

## Timing

GitHub's scheduler is best effort and can start runs several minutes late under
load. With a 15 minute cron, expect posts within roughly 5 to 20 minutes of their
slot. If you need tighter timing, run `postline publish` from any cron you control;
it is safe to run as often as you like.

Posts more than `publish.lateMinutes` (default 180) past their slot are skipped and
marked as such, so a broken workflow that comes back after a weekend doesn't fire
three days of posts in a row. Use `postline publish --catch-up` to send them anyway.

## When something fails

- **failed**: the post certainly did not go out. Either the network turned it down (a 4xx other than 408), or something failed before the request that publishes it (login, image upload, rendering the card). By default postline retries after 5 minutes, then 10, for three attempts in all; set `publish.retryMinutes` and `publish.maxAttempts` to change that (see [retries](health-and-alerts.md#retries)). If LinkedIn rejected the post for a reason that won't change, it is not retried. The error is in the ledger and the job log.
- **uncertain**: the request that publishes the post timed out, lost its connection or got a 5xx, so it may be live. postline does not retry it. Check the network. If it went out, run `postline mark <id> <channel> published --url <link>`. If it didn't, run `postline retry <id> <channel>`.
- **attempting**: a run started sending and died before recording the result. Resolve it the same way as **uncertain**.
- **skipped**: too late. Run `postline retry <id> <channel>` if you still want it.

## Pull requests

The same workflow runs `postline lint` on pull requests, so a post with a broken
link domain or too many hashtags can't be merged without someone noticing.

## Other stateless schedulers

Any scheduler works: a Kubernetes CronJob, GitLab CI, CircleCI, or another hosted
runner. Run `postline publish` from the project directory and keep `.postline/` on
disk between runs (or commit it, as the GitHub workflow does).

For a scheduler whose filesystem disappears between commands, use the same durable
two-phase sequence as the bundled workflow: `publish --prepare-only`, persist the
ledger, then `publish --resume-prepared`, then persist the outcome. A normal
`postline publish` remains appropriate when `.postline/` is on persistent storage.
