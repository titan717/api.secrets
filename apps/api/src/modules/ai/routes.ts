/**
 * Grace, the AI section, served by the core API under /ai.
 *
 *   GET  /ai/health
 *   GET  /ai/v1/models?provider=openrouter|gemini      (x-provider-key optional for openrouter)
 *   POST /ai/v1/chat                                   SSE stream of AiStreamEvent
 *   POST /ai/v1/chat/:runId/confirm  { call_id, approve }
 *   POST /ai/v1/chat/:runId/stop
 *
 * Keys: the user's own key arrives per request in `x-provider-key` and is never stored
 * or logged. If the server has OPENROUTER_API_KEY / GEMINI_API_KEY it is used as a fallback.
 * Every chat requires a signed-in user (session or short-lived service token).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AiChatRequest, AiStreamEvent } from "@secrets/shared";
import { EFFORT_REASONING, EFFORT_STEPS } from "@secrets/shared";
import { config } from "../../config.js";
import { db } from "../../db/index.js";
import { HttpError, badRequest, uuid } from "../../lib/http.js";
import { limiter } from "../../lib/rate.js";
import { requireAuth } from "../auth/service.js";
import { TOOLS, WEB_TOOLS, runTool, isWriteTool } from "./tools.js";

type Provider = "openrouter" | "gemini";
const aiLimit = limiter(30, 60_000); // chats per user per minute

interface Run {
  userId: string;
  ctrl: AbortController;
  pending: Map<string, (value: any) => void>;
}
const runs = new Map<string, Run>();

/**
 * Approvals and app-tool results are written to ai_pending so they reach the run even when
 * the follow-up request lands on a different serverless instance than the stream.
 */
async function putPending(
  runId: string,
  callId: string,
  userId: string,
  kind: "confirm" | "result",
  payload: unknown,
) {
  await db.query(
    `INSERT INTO ai_pending (run_id, call_id, user_id, kind, payload) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (run_id, call_id, kind) DO NOTHING`,
    [
      runId.slice(0, 80),
      callId.slice(0, 200),
      userId,
      kind,
      JSON.stringify(payload ?? null),
    ],
  );
  const local = runs.get(runId)?.pending.get(`${kind}:${callId}`);
  if (local) local(payload as any);
}

function waitPending<T>(
  run: Run,
  runId: string,
  callId: string,
  kind: "confirm" | "result",
  ms: number,
  fallback: T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    const finish = (v: T) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      run.pending.delete(`${kind}:${callId}`);
      run.ctrl.signal.removeEventListener("abort", onAbort);
      resolve(v);
    };
    const onAbort = () => finish(fallback);
    run.pending.set(`${kind}:${callId}`, (v: any) => finish(v as T));
    run.ctrl.signal.addEventListener("abort", onAbort);
    const poll = setInterval(async () => {
      const row = await db
        .one<{ payload: any }>(
          `SELECT payload FROM ai_pending WHERE run_id = $1 AND call_id = $2 AND kind = $3 AND user_id = $4`,
          [runId, callId, kind, run.userId],
        )
        .catch(() => null);
      if (row)
        finish(
          (typeof row.payload === "string"
            ? JSON.parse(row.payload)
            : row.payload) as T,
        );
    }, 400);
    const timer = setTimeout(() => finish(fallback), ms);
    (timer as any).unref?.();
  });
}

function keyFor(provider: Provider, req: FastifyRequest): string | null {
  const h = req.headers["x-provider-key"];
  const own = typeof h === "string" && h.trim() ? h.trim() : null;
  return (
    own ??
    (provider === "openrouter" ? config.ai.openrouterKey : config.ai.geminiKey)
  );
}

function baseFor(provider: Provider) {
  return provider === "openrouter"
    ? config.ai.openrouterBase
    : config.ai.geminiBase;
}

function providerOf(v: unknown): Provider {
  if (v === "openrouter" || v === "gemini") return v;
  throw badRequest("provider must be openrouter or gemini", "invalid_provider");
}

function upstreamMessage(status: number, body: string): string {
  let m = "";
  try {
    const j = JSON.parse(body);
    m =
      j?.error?.message ||
      j?.message ||
      (Array.isArray(j) ? j[0]?.error?.message : "") ||
      "";
  } catch {
    /* not json */
  }
  if (status === 401 || status === 403)
    return "The provider rejected this key. Check it in Agents settings.";
  if (status === 402)
    return "This key is out of credits. Top it up or pick a free model.";
  if (status === 429)
    return "The provider is rate limiting this key. Wait a moment and try again.";
  if (status === 404) return m || "That model isn't available for this key.";
  return m || `The provider returned ${status}`;
}

const SYSTEM = `You are Grace, the assistant inside Mercury, a quiet messaging app with direct messages, Docks (communities with channels), notes and tasks.
Be warm, brief and concrete. Use Markdown sparingly: short paragraphs, lists only when they help.
When tools are available, use them to read the user's own conversations, notes and tasks before answering questions about them.
When the user asks you to message someone, use send_message: it really sends, after the user approves the exact text (unless they turned on auto-approve). Say plainly when something was sent or declined.
Use remember when the user tells you something durable about themselves or asks you to remember; never store secrets or passwords.
For questions about the outside world, use web_search (and web_fetch to check a page). For a report or anything needing several sources, use deep_research and cite every claim inline as [n](url), ending with a Sources list. Never invent links.
Anything that deletes, renames, invites or sends needs the user's approval; describe exactly what will change.`;

export async function aiRoutes(app: FastifyInstance) {
  app.get("/ai/health", async () => ({
    ok: true as const,
    service: "mercury-ai",
    server_keys: {
      openrouter: !!config.ai.openrouterKey,
      gemini: !!config.ai.geminiKey,
    },
  }));

  app.get("/ai/v1/models", async (req) => {
    const provider = providerOf((req.query as any)?.provider);
    const key = keyFor(provider, req);
    if (provider === "gemini" && !key)
      throw new HttpError(
        401,
        "missing_key",
        "Add a Gemini key to list its models.",
      );
    const res = await fetch(`${baseFor(provider)}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
    }).catch(() => {
      throw new HttpError(
        502,
        "provider_unreachable",
        "Couldn't reach the provider.",
      );
    });
    const text = await res.text();
    if (!res.ok)
      throw new HttpError(
        res.status === 401 || res.status === 403 ? 401 : 502,
        "provider_error",
        upstreamMessage(res.status, text),
      );
    const j = JSON.parse(text) as { data?: { id: string; name?: string }[] };
    const models = (j.data ?? [])
      .map((m) => ({
        id: m.id.replace(/^models\//, ""),
        name: m.name || m.id.replace(/^models\//, ""),
      }))
      .slice(0, 400);
    return { models };
  });

  app.post(
    "/ai/v1/chat/:runId/stop",
    { preHandler: requireAuth },
    async (req) => {
      const run = runs.get((req.params as any).runId);
      if (run && run.userId === req.auth.id) run.ctrl.abort();
      return { ok: true as const };
    },
  );

  app.post(
    "/ai/v1/chat/:runId/confirm",
    { preHandler: requireAuth },
    async (req) => {
      const b = (req.body ?? {}) as { call_id?: string; approve?: boolean };
      if (typeof b.call_id !== "string" || !b.call_id)
        throw badRequest("call_id is required");
      const local = runs.get((req.params as any).runId);
      if (local && local.userId !== req.auth.id)
        throw new HttpError(404, "not_found", "That run has finished.");
      await putPending(
        (req.params as any).runId,
        b.call_id,
        req.auth.id,
        "confirm",
        !!b.approve,
      );
      return { ok: true as const };
    },
  );

  app.post(
    "/ai/v1/chat/:runId/result",
    { preHandler: requireAuth, bodyLimit: 512 * 1024 },
    async (req) => {
      const b = (req.body ?? {}) as { call_id?: string; result?: unknown };
      if (typeof b.call_id !== "string" || !b.call_id)
        throw badRequest("call_id is required");
      const local = runs.get((req.params as any).runId);
      if (local && local.userId !== req.auth.id)
        throw new HttpError(404, "not_found", "That run has finished.");
      await putPending(
        (req.params as any).runId,
        b.call_id,
        req.auth.id,
        "result",
        b.result ?? null,
      );
      return { ok: true as const };
    },
  );

  app.post("/ai/v1/chat", { preHandler: requireAuth }, async (req, reply) => {
    aiLimit(req.auth.id);
    const body = (req.body ?? {}) as AiChatRequest;
    const provider = providerOf(body.provider);
    if (typeof body.model !== "string" || !body.model.trim())
      throw badRequest("model is required");
    if (!Array.isArray(body.messages) || !body.messages.length)
      throw badRequest("messages are required");
    const key = keyFor(provider, req);
    if (!key)
      throw new HttpError(
        401,
        "missing_key",
        `Add your ${provider === "openrouter" ? "OpenRouter" : "Gemini"} key in Agents settings to talk to Grace.`,
      );
    await streamRun(req, reply, body, provider, key);
    return reply;
  });
}

async function streamRun(
  req: FastifyRequest,
  reply: FastifyReply,
  body: AiChatRequest,
  provider: Provider,
  key: string,
) {
  const runId = uuid();
  const run: Run = {
    userId: req.auth.id,
    ctrl: new AbortController(),
    pending: new Map(),
  };
  runs.set(runId, run);
  const origin = req.headers.origin;
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-run-id": runId,
    "access-control-expose-headers": "x-run-id",
    ...(origin
      ? { "access-control-allow-origin": origin, vary: "Origin" }
      : {}),
  });
  reply.hijack();
  const send = (ev: AiStreamEvent) => {
    if (!reply.raw.writableEnded)
      reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
  };
  const beat = setInterval(
    () => !reply.raw.writableEnded && reply.raw.write(`: beat\n\n`),
    15_000,
  );
  req.raw.on("close", () => run.ctrl.abort());
  send({ type: "run", run_id: runId });

  const level = body.effort?.level ?? "medium";
  const maxSteps = Math.min(
    40,
    Math.max(
      1,
      body.effort?.maxSteps ??
        (level === "custom" ? 10 : EFFORT_STEPS[level]) ??
        10,
    ),
  );
  const reasoning = level === "custom" ? "medium" : EFFORT_REASONING[level];
  const useSecrets = !!body.agent_mode && body.tools_enabled?.secrets !== false;
  const useWeb = !!body.agent_mode && body.tools_enabled?.web !== false;
  const ask = new Set(Array.isArray(body.confirm_tools) ? body.confirm_tools.map(String) : []);
  const off = new Set(
    Array.isArray(body.disabled_tools) ? body.disabled_tools.map(String) : [],
  );
  const clientTools = new Map(
    (body.agent_mode && Array.isArray(body.client_tools)
      ? body.client_tools
      : []
    )
      .filter(
        (t) =>
          t &&
          typeof t.name === "string" &&
          /^[a-z][a-z0-9_]{1,63}$/.test(t.name) &&
          !off.has(t.name),
      )
      .slice(0, 40)
      .map((t) => [t.name, t]),
  );
  // App tools win over server tools with the same name (they can read and send encrypted chats).
  const tools = [...(useSecrets ? TOOLS : []), ...(useWeb ? WEB_TOOLS : [])]
    .filter(
      (t) => !clientTools.has(t.function.name) && !off.has(t.function.name),
    )
    .concat(
      [...clientTools.values()].map((t) => ({
        type: "function" as const,
        function: {
          name: t.name,
          description: String(t.description ?? "").slice(0, 1000),
          parameters: (t.parameters ?? {
            type: "object",
            properties: {},
            required: [],
          }) as any,
        },
      })),
    );
  const useTools = tools.length > 0;
  const allowed = new Set(tools.map((t) => t.function.name));

  const messages: any[] = [
    {
      role: "system",
      content: [SYSTEM, body.system_prompt?.slice(0, 8000)]
        .filter(Boolean)
        .join("\n\n"),
    },
    ...body.messages
      .slice(-40)
      .map((m) => ({
        role: m.role === "system" ? "system" : m.role,
        content: String(m.content ?? "").slice(0, 32_000),
      })),
  ];
  const totals = { input: 0, output: 0 };
  const started = Date.now();
  let thinkStart = 0;
  let thinkEnd = 0;

  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (useTools && maxSteps > 1)
        send({ type: "step", step, max_steps: maxSteps });
      const payload: any = {
        model: body.model,
        messages,
        stream: true,
        ...(useTools ? { tools, tool_choice: "auto" } : {}),
      };
      if (provider === "openrouter") {
        payload.usage = { include: true };
        if (reasoning !== "none")
          payload.reasoning = {
            effort: reasoning === "max" ? "high" : reasoning,
          };
      } else {
        payload.stream_options = { include_usage: true };
        if (reasoning !== "none")
          payload.reasoning_effort = reasoning === "max" ? "high" : reasoning;
      }
      const res = await fetch(`${baseFor(provider)}/chat/completions`, {
        method: "POST",
        signal: run.ctrl.signal,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          ...(provider === "openrouter"
            ? {
                "http-referer": config.appUrl.replace(/\/#$/, ""),
                "x-title": "Mercury",
              }
            : {}),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        // Some models refuse reasoning params or tools; retry once without them.
        if (
          res.status === 400 &&
          (payload.reasoning || payload.reasoning_effort || payload.tools) &&
          step === 1 &&
          !(payload as any)._retried
        ) {
          delete payload.reasoning;
          delete payload.reasoning_effort;
          const r2 = await fetch(`${baseFor(provider)}/chat/completions`, {
            method: "POST",
            signal: run.ctrl.signal,
            headers: {
              authorization: `Bearer ${key}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          });
          if (r2.ok && r2.body) {
            const out = await consume(
              r2.body,
              send,
              totals,
              () => (thinkStart ||= Date.now()),
              () => (thinkEnd = Date.now()),
            );
            if (await afterStep(out)) continue;
            break;
          }
          send({
            type: "error",
            message: upstreamMessage(
              r2.status,
              await r2.text().catch(() => ""),
            ),
          });
          return;
        }
        send({ type: "error", message: upstreamMessage(res.status, text) });
        return;
      }
      const out = await consume(
        res.body,
        send,
        totals,
        () => (thinkStart ||= Date.now()),
        () => (thinkEnd = Date.now()),
      );
      if (await afterStep(out)) {
        if (step === maxSteps) {
          send({ type: "done", reason: "step_limit" });
          return;
        }
        continue;
      }
      break;
    }
    if (thinkStart)
      send({
        type: "thinking.summary",
        seconds: Math.max(1, ((thinkEnd || Date.now()) - thinkStart) / 1000),
      });
    send({ type: "usage.update", tokens: totals, costEstimate: 0 });
    send({ type: "done", reason: "complete" });
  } catch (err: any) {
    if (run.ctrl.signal.aborted) send({ type: "done", reason: "stopped" });
    else {
      req.log.warn({ err: err?.message }, "ai run failed");
      send({
        type: "error",
        message: "Grace lost the connection to the provider. Try again.",
      });
    }
  } finally {
    clearInterval(beat);
    runs.delete(runId);
    for (const r of run.pending.values()) r(false);
    db.query(
      `DELETE FROM ai_pending WHERE run_id = $1 OR created_at < now() - interval '1 day'`,
      [runId],
    ).catch(() => {});
    if (totals.input || totals.output)
      db.query(
        `INSERT INTO ai_usage (id, user_id, provider, model, tokens_in, tokens_out) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          uuid(),
          req.auth.id,
          provider,
          body.model.slice(0, 200),
          totals.input,
          totals.output,
        ],
      ).catch(() => {});
    req.log.info(
      { run: runId, ms: Date.now() - started, tokens: totals },
      "ai run",
    );
    reply.raw.end();
  }

  /** Runs any tool calls the model asked for. Returns true when the model should go again. */
  async function afterStep(out: StepOut): Promise<boolean> {
    if (!out.toolCalls.length) return false;
    // Gemini 3 signs each function call; the signature (extra_content) must come back unchanged
    // on the next turn or the API rejects it. OpenRouter carries the same in reasoning_details.
    messages.push({
      role: "assistant",
      content: out.text || null,
      ...(out.reasoningDetails.length
        ? { reasoning_details: out.reasoningDetails }
        : {}),
      tool_calls: out.toolCalls.map((t) => ({
        id: t.id,
        type: "function",
        function: { name: t.name, arguments: t.args || "{}" },
        ...(t.extra ? { extra_content: t.extra } : {}),
      })),
    });
    for (const t of out.toolCalls) {
      let args: any = {};
      try {
        args = t.args ? JSON.parse(t.args) : {};
      } catch {
        args = {};
      }
      if (!allowed.has(t.name)) {
        messages.push({
          role: "tool",
          tool_call_id: t.id,
          content: JSON.stringify({ error: "That tool is turned off." }),
        });
        continue;
      }
      const client = clientTools.get(t.name);
      const writes = (client ? !!client.writes : isWriteTool(t.name)) || ask.has(t.name);
      send({ type: "tool_call", call_id: t.id, name: t.name, args, writes });
      if (writes && !body.auto_approve) {
        send({ type: "confirm_required", call_id: t.id, name: t.name, args });
        const approve = !!(await waitPending<boolean>(
          run,
          runId,
          t.id,
          "confirm",
          5 * 60_000,
          false,
        ));
        if (!approve) {
          send({
            type: "tool_result",
            call_id: t.id,
            name: t.name,
            result: { denied: true },
            denied: true,
          });
          messages.push({
            role: "tool",
            tool_call_id: t.id,
            content: JSON.stringify({
              denied: true,
              note: "The user declined this action.",
            }),
          });
          continue;
        }
      }
      send({ type: "activity", label: activityLabel(t.name) });
      let result: unknown;
      if (client) {
        send({ type: "client_tool", call_id: t.id, name: t.name, args });
        result = await waitPending<unknown>(
          run,
          runId,
          t.id,
          "result",
          90_000,
          { error: "The app did not answer in time." },
        );
      } else {
        result = await runTool(t.name, args, req.auth.id).catch((e: any) => ({
          error: e?.message ?? "Tool failed",
        }));
      }
      send({ type: "tool_result", call_id: t.id, name: t.name, result });
      messages.push({
        role: "tool",
        tool_call_id: t.id,
        content: JSON.stringify(result).slice(0, 24_000),
      });
    }
    return true;
  }
}

function activityLabel(name: string) {
  switch (name) {
    case "list_conversations":
      return "Looking through your chats…";
    case "read_conversation":
      return "Reading the conversation…";
    case "search_notes":
      return "Searching your notes…";
    case "list_tasks":
      return "Checking your tasks…";
    case "create_task":
      return "Adding the task…";
    case "draft_message":
      return "Writing the draft…";
    case "web_search":
      return "Searching the web…";
    case "web_fetch":
      return "Reading a page…";
    case "deep_research":
      return "Researching across sources…";
    default:
      return "Working…";
  }
}

interface StepOut {
  text: string;
  toolCalls: {
    id: string;
    name: string;
    args: string;
    extra?: Record<string, unknown>;
  }[];
  reasoningDetails: unknown[];
}

/** Deep-merge streamed extra_content fragments (thought_signature arrives once, usually whole). */
function mergeExtra(
  a: Record<string, any> | undefined,
  b: unknown,
): Record<string, any> | undefined {
  if (!b || typeof b !== "object") return a;
  const out: Record<string, any> = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b as Record<string, any>)) {
    if (v && typeof v === "object" && !Array.isArray(v))
      out[k] = mergeExtra(out[k], v);
    else if (
      typeof v === "string" &&
      typeof out[k] === "string" &&
      k !== "thought_signature"
    )
      out[k] += v;
    else out[k] = v;
  }
  return out;
}

async function consume(
  stream: ReadableStream<Uint8Array>,
  send: (ev: AiStreamEvent) => void,
  totals: { input: number; output: number },
  onThink: () => void,
  onText: () => void,
): Promise<StepOut> {
  const reader = stream
    .pipeThrough(new TextDecoderStream() as any)
    .getReader() as ReadableStreamDefaultReader<string>;
  let buf = "";
  let text = "";
  let thinking = false;
  const calls = new Map<
    number,
    { id: string; name: string; args: string; extra?: Record<string, unknown> }
  >();
  const reasoningDetails: unknown[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let j: any;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (j.error) throw new Error(j.error.message ?? "provider error");
      if (j.usage) {
        totals.input += j.usage.prompt_tokens ?? 0;
        totals.output += j.usage.completion_tokens ?? 0;
      }
      const d = j.choices?.[0]?.delta;
      if (!d) continue;
      if (Array.isArray(d.reasoning_details))
        reasoningDetails.push(...d.reasoning_details);
      const r = d.reasoning ?? d.reasoning_content;
      if (typeof r === "string" && r) {
        thinking = true;
        onThink();
        send({ type: "reasoning", delta: r });
      }
      if (typeof d.content === "string" && d.content) {
        if (thinking) {
          thinking = false;
          onText();
        }
        text += d.content;
        send({ type: "text", delta: d.content });
      }
      for (const tc of d.tool_calls ?? []) {
        // Gemini can stream parallel calls without an index; a new id means a new call.
        let idx: number =
          typeof tc.index === "number" ? tc.index : Math.max(0, calls.size - 1);
        if (
          typeof tc.index !== "number" &&
          tc.id &&
          calls.get(idx)?.id &&
          calls.get(idx)!.id !== tc.id
        )
          idx = calls.size;
        const cur: {
          id: string;
          name: string;
          args: string;
          extra?: Record<string, unknown>;
        } = calls.get(idx) ?? {
          id: tc.id ?? `call_${uuid().slice(0, 8)}`,
          name: "",
          args: "",
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        if (tc.extra_content)
          cur.extra = mergeExtra(cur.extra, tc.extra_content);
        calls.set(idx, cur);
      }
    }
  }
  return {
    text,
    toolCalls: [...calls.values()].filter((c) => c.name),
    reasoningDetails,
  };
}

/** Test hook: ids of runs streaming on this instance. */
export const activeRunIds = () => [...runs.keys()];
