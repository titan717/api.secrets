/**
 * Secrets tools Grace can call in agent mode. Every tool runs as the signed-in user and
 * goes through the same access checks as the REST API. Tools that change anything
 * (`writes`) wait for the user's approval unless they turned on auto-approve.
 */
import { openBody, sealBody } from "@secrets/shared";
import { db } from "../../db/index.js";
import { uuid } from "../../lib/http.js";
import { listMessages, sendMessage } from "../messages/service.js";
import { deepResearch, spendWebBudget, webFetch, webSearch } from "./web.js";

const WRITE_TOOLS = new Set(["send_message", "create_task"]);
export const isWriteTool = (name: string) => WRITE_TOOLS.has(name);

const fn = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({
  type: "function" as const,
  function: {
    name,
    description,
    parameters: { type: "object", properties, required },
  },
});

export const TOOLS = [
  fn(
    "list_conversations",
    "List the user's most recent conversations (DMs, groups and Dock channels) with their ids and titles.",
    {
      limit: { type: "integer", description: "How many, 1-30. Default 15." },
    },
  ),
  fn(
    "read_conversation",
    "Read the latest messages of one conversation. Pass the id from list_conversations, or a person's @username for a DM.",
    {
      conversation: { type: "string" },
      limit: { type: "integer", description: "1-60, default 30" },
    },
    ["conversation"],
  ),
  fn(
    "search_notes",
    "Search the user's notes by words in the title or body.",
    { query: { type: "string" } },
    ["query"],
  ),
  fn("list_tasks", "List the user's open tasks, soonest due first.", {
    include_done: { type: "boolean" },
  }),
  fn(
    "create_task",
    "Add a task to the user's list. Needs approval.",
    {
      title: { type: "string" },
      due_date: { type: "string", description: "YYYY-MM-DD" },
      priority: { type: "string", enum: ["high", "normal", "low"] },
    },
    ["title"],
  ),
  fn(
    "send_message",
    "Send a message as the user into one of their conversations. The user sees the exact text and approves it first.",
    {
      conversation: {
        type: "string",
        description: "Conversation id or @username",
      },
      text: { type: "string" },
    },
    ["conversation", "text"],
  ),
];

/** Web tools: public internet, no user data leaves with them except the query text. */
export const WEB_TOOLS = [
  fn(
    "web_search",
    "Search the public web. Returns titles, links and snippets. Use for current facts; cite the links you use.",
    {
      query: { type: "string" },
      limit: { type: "integer", description: "1-10, default 6" },
    },
    ["query"],
  ),
  fn(
    "web_fetch",
    "Read the text of one public web page (http or https). Use after web_search to check details.",
    {
      url: { type: "string" },
    },
    ["url"],
  ),
  fn(
    "deep_research",
    "Research a question properly: plan 2-4 focused search queries, this tool runs them in parallel, reads the best pages and returns numbered sources. Then write a cited report.",
    {
      question: { type: "string" },
      queries: {
        type: "array",
        items: { type: "string" },
        description: "2-4 different search queries that cover the question",
      },
    },
    ["question"],
  ),
];
export const WEB_TOOL_NAMES = new Set(WEB_TOOLS.map((t) => t.function.name));
const WEB_COST: Record<string, number> = {
  web_search: 1,
  web_fetch: 1,
  deep_research: 10,
};

async function runWebTool(
  name: string,
  args: any,
  userId: string,
): Promise<unknown> {
  if (!spendWebBudget(userId, WEB_COST[name] ?? 1)) {
    return {
      error:
        "You've hit this hour's web limit. Try again later, or answer from what you already found.",
    };
  }
  if (name === "web_search")
    return webSearch(String(args.query ?? ""), Number(args.limit) || 6);
  if (name === "web_fetch") return webFetch(String(args.url ?? ""));
  const queries = Array.isArray(args.queries) ? args.queries.map(String) : [];
  return deepResearch(String(args.question ?? ""), queries);
}

async function resolveConversation(
  userId: string,
  ref: unknown,
): Promise<string> {
  const s = String(ref ?? "").trim();
  if (!s) throw new Error("conversation is required");
  if (/^[0-9a-f-]{36}$/i.test(s)) return s;
  const username = s.replace(/^@/, "").toLowerCase();
  const row = await db.one<{ id: string }>(
    `SELECT c.id FROM conversations c
       JOIN conversation_members me ON me.conversation_id = c.id AND me.user_id = $1
       JOIN conversation_members them ON them.conversation_id = c.id AND them.user_id <> $1
       JOIN users u ON u.id = them.user_id
      WHERE c.kind = 'dm' AND u.username = $2 LIMIT 1`,
    [userId, username],
  );
  if (row) return row.id;
  const byTitle = await db.one<{ id: string }>(
    `SELECT c.id FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = $1
      WHERE lower(c.title) = lower($2) LIMIT 1`,
    [userId, s.replace(/^#/, "")],
  );
  if (byTitle) return byTitle.id;
  throw new Error(`No conversation called ${s}`);
}

export async function runTool(
  name: string,
  args: any,
  userId: string,
): Promise<unknown> {
  if (WEB_TOOL_NAMES.has(name)) return runWebTool(name, args, userId);
  switch (name) {
    case "list_conversations": {
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 30);
      const rows = await db.query<any>(
        `SELECT c.id, c.kind, c.title, c.last_message_at,
                (SELECT string_agg(u.display_name || ' (@' || u.username || ')', ', ')
                   FROM conversation_members o JOIN users u ON u.id = o.user_id
                  WHERE o.conversation_id = c.id AND o.user_id <> $1) AS others
           FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = $1
          ORDER BY c.last_message_at DESC NULLS LAST LIMIT $2`,
        [userId, limit],
      );
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        title: r.title || (r.kind === "dm" ? r.others : null) || "Untitled",
        with: r.kind === "dm" ? r.others : undefined,
        last_message_at: r.last_message_at,
      }));
    }
    case "read_conversation": {
      const id = await resolveConversation(userId, args.conversation);
      const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 60);
      const msgs = await listMessages(userId, id, undefined, limit);
      const ids = [...new Set(msgs.map((m) => m.sender_id))];
      const people = ids.length
        ? await db.query<{ id: string; username: string }>(
            `SELECT id, username FROM users WHERE id = ANY($1::uuid[])`,
            [ids],
          )
        : [];
      const who = new Map(
        people.map((p) => [p.id, p.id === userId ? "you" : `@${p.username}`]),
      );
      return {
        conversation_id: id,
        messages: msgs
          .filter((m) => !m.deleted)
          .reverse()
          .map((m) => {
            const b = openBody(m);
            return {
              from: who.get(m.sender_id) ?? "someone",
              at: m.created_at,
              text: b.text ?? (b.attachments?.length ? "[attachment]" : ""),
            };
          }),
      };
    }
    case "search_notes": {
      const q = `%${String(args.query ?? "")
        .slice(0, 100)
        .replace(/[%_]/g, "")}%`;
      const rows = await db.query<any>(
        `SELECT id, title, left(body, 600) AS body, updated_at FROM notes
          WHERE user_id = $1 AND (title ILIKE $2 OR body ILIKE $2) ORDER BY updated_at DESC LIMIT 8`,
        [userId, q],
      );
      return rows;
    }
    case "list_tasks": {
      const rows = await db.query<any>(
        `SELECT id, title, due_date, priority, done FROM tasks WHERE user_id = $1 ${args.include_done ? "" : "AND done = false"}
          ORDER BY due_date ASC NULLS LAST, created_at DESC LIMIT 30`,
        [userId],
      );
      return rows.map((r) => ({
        ...r,
        due_date: r.due_date
          ? new Date(r.due_date).toISOString().slice(0, 10)
          : null,
      }));
    }
    case "create_task": {
      const title = String(args.title ?? "")
        .trim()
        .slice(0, 200);
      if (!title) throw new Error("title is required");
      const due =
        typeof args.due_date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(args.due_date)
          ? args.due_date
          : null;
      const priority = ["high", "normal", "low"].includes(args.priority)
        ? args.priority
        : "normal";
      const id = uuid();
      await db.query(
        `INSERT INTO tasks (id, user_id, title, due_date, priority) VALUES ($1,$2,$3,$4,$5)`,
        [id, userId, title, due, priority],
      );
      return { id, title, due_date: due, priority };
    }
    case "send_message": {
      const id = await resolveConversation(userId, args.conversation);
      const text = String(args.text ?? "")
        .trim()
        .slice(0, 4000);
      if (!text) throw new Error("text is required");
      const env = sealBody({ text });
      const { message } = await sendMessage(userId, "grace", id, {
        ...env,
        client_msg_id: `grace-${uuid()}`,
      });
      return { sent: true, message_id: message.id, conversation_id: id };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
