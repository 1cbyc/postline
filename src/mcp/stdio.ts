import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { LIST_STATUSES, ProjectTools, type ToolContext } from "./project-tools.js";

// `postline mcp`: one project over stdin and stdout. Stdout carries the
// protocol, so nothing in this process may print to it.

const date = z.string().describe("YYYY-MM-DD in the project's time zone");
const id = z.string().min(1).describe("Post id, as returned by status or list_posts");
const ids = z.array(z.string().min(1)).min(1);
const channel = z.string().min(1);

const INSTRUCTIONS = `Plans and publishes social posts for one postline project. Posts are Markdown files in the project's git repository; the ledger records what was sent.

Usual order: brief or status to find an open slot, write_post as a draft, lint, render to check the card, show the user the text and card, then write_post with status=ready once they approve. A scheduler outside this server normally publishes ready posts when their time comes, so do not call publish to schedule something.

Changes are only saved to files. Tell the user to commit and push them if their posts are published from another machine or from CI.`;

/** Replace secret values anywhere in a result. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    // The result is JSON, where a secret with quotes or backslashes is escaped.
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) out = out.replaceAll(form, "[hidden]");
  }
  return out;
}

/** `running` collects calls in progress, so the process can finish them before it exits. */
export function createProjectServer(context: ToolContext, version: string, running = new Set<Promise<unknown>>()): McpServer {
  const tools = new ProjectTools(context);
  const server = new McpServer({ name: "postline", title: "postline", version }, { instructions: INSTRUCTIONS });

  const reply = (work: () => unknown) => {
    const call = answer(work);
    running.add(call);
    void call.finally(() => running.delete(call));
    return call;
  };
  const answer = async (work: () => unknown) => {
    let text: string;
    let isError = false;
    try {
      const result = await work();
      text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    } catch (error) {
      isError = true;
      text = error instanceof Error ? error.message : String(error);
    }
    return { content: [{ type: "text" as const, text: redact(text, tools.secrets()) }], ...(isError ? { isError } : {}) };
  };

  server.registerTool(
    "status",
    {
      title: "Show the calendar",
      description:
        "Use this to see what is planned or sent in a date range, which slots are empty, and which channels the project has. Returns every slot in order with its posts: id, time, channels, status (draft or ready) and the ledger entry per channel. A ledger status of queued means not sent yet; uncertain or attempting means it may be live and a person has to check. Defaults to 7 days from today. Does not return post text; use list_posts or get_post for that.",
      inputSchema: z.strictObject({ from: date.optional(), to: date.optional().describe("Last day, included. Default: 6 days after from") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.status(input)),
  );

  server.registerTool(
    "brief",
    {
      title: "Get the writing brief",
      description:
        "Use this before writing new posts. Returns the same Markdown as `postline brief` for one posting week: open slots, house rules (length, hashtags, links, banned phrases) and recently used topics to avoid repeating. Defaults to the next posting week.",
      inputSchema: z.strictObject({ week: date.optional().describe("YYYY-MM-DD; moves forward to the project's first day of the week") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.brief(input)),
  );

  server.registerTool(
    "list_posts",
    {
      title: "Find posts",
      description:
        "Use this to search posts or read several at once. Returns front matter, body and ledger state for each match, oldest first, with total and next_offset for paging. Use status instead for an overview of a week, and get_post for one known id.",
      inputSchema: z.strictObject({
        from: date.optional(),
        to: date.optional().describe("Last day, included"),
        status: z
          .enum(LIST_STATUSES)
          .optional()
          .describe("draft or ready is the post's own status. The others match the delivery state on any channel: queued (ready, not sent), attempting or uncertain (may be live), published, failed, skipped"),
        query: z.string().optional().describe("Text to find in the id, front matter or body, ignoring case"),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
        offset: z.number().int().min(0).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.listPosts(input)),
  );

  server.registerTool(
    "get_post",
    {
      title: "Read one post",
      description: "Use this to read one post in full before editing it or showing it to the user. Returns its front matter, body, file path, ledger entry per channel and lint results.",
      inputSchema: z.strictObject({ id }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.getPost(input.id)),
  );

  server.registerTool(
    "write_post",
    {
      title: "Create or update a post",
      description:
        "Use this to create a post or change one that has not been sent. With an existing id it updates that post and leaves every field you omit as it is; otherwise it creates a file in the project's posts folder and needs at and body. New posts are drafts unless status=ready. Only set ready when the user has approved the text: a running scheduler publishes ready posts at their time without asking again. Refuses a post that was published or may be live, and refuses a slot that another post holds on the same channel. Returns the saved post, its lint results and notes. Lint errors do not stop the save, but they do stop publishing, so fix them.",
      inputSchema: z.strictObject({
        id: z.string().min(1).optional().describe("The post to update, or an id for the new one: letters, numbers, dot, underscore, hyphen. Leave out to name it after its slot"),
        at: z.string().optional().describe('Local time in the project\'s time zone, such as "2026-10-27 09:00", or ISO 8601 with an offset. Needed for a new post'),
        channels: z.array(channel).optional().describe("Channel names from status. Default for a new post: every channel"),
        topic: z.string().nullable().optional().describe("Short topic for the repeat check. null removes it"),
        status: z.enum(["draft", "ready"]).optional(),
        card: z
          .record(z.string(), z.unknown())
          .nullable()
          .optional()
          .describe("Replaces the whole image card. Keys: layout (rows, grid, statement or a custom one), eyebrow, headline (list of 1 or 2 lines), subline, items (list of {title, note, label, chip}), footer, size (square, landscape, portrait), data (values for custom layouts). null removes it"),
        body: z.string().optional().describe("The post text, exactly as it should appear. Needed for a new post"),
        variants: z.record(z.string(), z.string()).nullable().optional().describe("Different text for some channels, by channel name. Replaces all variants; null removes them"),
        force: z.boolean().optional().describe("true puts a second post in a taken slot. Only when the user asked for both"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (input) => reply(() => tools.writePost(input)),
  );

  server.registerTool(
    "lint",
    {
      title: "Check posts against the rules",
      description:
        "Use this after writing posts and before telling the user they are ready. Runs the same checks that gate publishing: length per channel, hashtags, links, banned phrases, slot collisions, repeated topics. A post with an error will not be published; warnings never block. Checks every post unless you pass ids.",
      inputSchema: z.strictObject({ ids: ids.optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.lint(input)),
  );

  server.registerTool(
    "render",
    {
      title: "Render image cards",
      description:
        "Use this to make the image cards so you or the user can look at them. Returns the absolute path of each image on this computer, plus warnings when the text does not fit the card. Without ids it renders every post with a card except drafts; pass ids to render a draft. Needs Chromium and can take a few seconds per card.",
      inputSchema: z.strictObject({ ids: ids.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.render(input)),
  );

  server.registerTool(
    "publish",
    {
      title: "Publish posts that are due",
      description:
        "Sends ready posts whose time has already come, with the same gates as `postline publish`: lint errors, lateness, and never resending something that may be live. By default it is a dry run that sends nothing and returns what would happen. Pass dry_run=false only when the user has asked you to publish now: posts become public at once and cannot be unsent from here. A real run returns the ledger entries. Do not use this to schedule a future post; set its time and status=ready with write_post instead.",
      inputSchema: z.strictObject({
        dry_run: z.boolean().default(true).describe("false sends for real"),
        id: id.optional().describe("Only this post. Without it, every due post is sent"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (input) => reply(() => tools.publish(input)),
  );

  server.registerTool(
    "retry",
    {
      title: "Let a post send again",
      description:
        "Use this when a send failed or was skipped and the user wants it to go out after all. Clears the ledger entry; it does not send anything itself. Refuses a published post. If the entry is attempting or uncertain, the post may be live: ask the user to check the account first, and pass confirmed_not_live=true only after they say it is not there.",
      inputSchema: z.strictObject({
        id,
        channel: channel.optional().describe("Needed only when several channels could be retried"),
        confirmed_not_live: z.boolean().optional().describe("true only when a person has checked the account and the post is not there"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (input) => reply(() => tools.retry(input)),
  );

  server.registerTool(
    "mark",
    {
      title: "Record an outcome by hand",
      description:
        "Use this when the user tells you what really happened to a post: published (it is live, for example after an uncertain send or when they posted it themselves) or skipped (it should never be sent on that channel). Writes the ledger and sends nothing. Either state stops postline from sending the post there, so never guess it.",
      inputSchema: z.strictObject({
        id,
        state: z.enum(["published", "skipped"]),
        channel: channel.optional().describe("Needed when the post has several channels and not exactly one of them is unclear"),
        url: z.url({ protocol: /^https?$/ }).optional().describe("Link to the live post, if the user has it"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) => reply(() => tools.mark(input)),
  );

  return server;
}

export async function serveProject(options: { cwd: string; configFile?: string; version: string }): Promise<void> {
  const context: ToolContext = {
    cwd: options.cwd,
    ...(options.configFile ? { configFile: options.configFile } : {}),
    env: process.env,
    fetch: globalThis.fetch,
    now: () => new Date(),
  };
  // Fail at start, where the client shows stderr, when this isn't a project.
  const cfg = new ProjectTools(context).config();
  const closed = new Promise<void>((done) => {
    process.stdin.once("end", done);
    process.stdin.once("close", done);
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  const running = new Set<Promise<unknown>>();
  const handle = serveStdio(() => createProjectServer(context, options.version, running), { onerror: (error) => console.error(`postline mcp: ${error.message}`) });
  console.error(`postline ${options.version} mcp: serving ${cfg.brand.name} (${cfg.root})`);
  await closed;
  await handle.close();
  // Closing Claude in the middle of a send must not leave its result unrecorded.
  await Promise.all(running);
}
