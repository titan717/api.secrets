import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type WebSocket from "ws";
import { resetAllLimits } from "../src/lib/rate.js";
import { account, json, startApp } from "./helpers.js";

let app: FastifyInstance;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => resetAllLimits());

interface Client {
  ws: WebSocket;
  frames: any[];
  next(pred: (f: any) => boolean, ms?: number): Promise<any>;
  closed: Promise<{ code: number; reason: string }>;
  send(f: object | string): void;
}

async function open(url = "/v1/ws"): Promise<Client> {
  const ws = (await app.injectWS(url)) as unknown as WebSocket;
  const frames: any[] = [];
  const waiters: { pred: (f: any) => boolean; resolve: (f: any) => void }[] = [];
  ws.on("message", (d) => {
    const f = JSON.parse(d.toString());
    frames.push(f);
    for (const w of [...waiters]) if (w.pred(f)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(f);
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  return {
    ws,
    frames,
    closed,
    send: (f) => ws.send(typeof f === "string" ? f : JSON.stringify(f)),
    next: (pred, ms = 3000) =>
      new Promise((resolve, reject) => {
        const hit = frames.find(pred);
        if (hit) return resolve(hit);
        const t = setTimeout(() => reject(new Error(`timeout; frames: ${JSON.stringify(frames)}`)), ms);
        waiters.push({ pred, resolve: (f) => (clearTimeout(t), resolve(f)) });
      }),
  };
}

async function authed(token: string) {
  const c = await open();
  c.send({ t: "auth", token });
  await c.next((f) => f.t === "ready");
  return c;
}

async function dmBetween(a: Awaited<ReturnType<typeof account>>, b: Awaited<ReturnType<typeof account>>) {
  const r = await app.inject({ method: "POST", url: "/v1/conversations/dm", headers: a.auth, payload: { user_id: b.user.id } });
  expect(r.statusCode).toBeLessThan(300);
  return json(r).id as string;
}

const textEnvelope = (text: string) => ({ ciphertext: JSON.stringify({ text }), nonce: null });

describe("websocket auth (first frame)", () => {
  it("authenticates with { t: auth } and answers ready", async () => {
    const a = await account(app);
    const c = await authed(a.token);
    expect(c.frames.find((f) => f.t === "ready").user_id).toBe(a.user.id);
    c.ws.close();
  });

  it("closes 4001 when the first frame is not auth", async () => {
    const c = await open();
    c.send({ t: "sync", since: null });
    const err = await c.next((f) => f.t === "error");
    expect(err.code).toBe("unauthorized");
    expect((await c.closed).code).toBe(4001);
  });

  it("closes 4001 for a bad token", async () => {
    const c = await open();
    c.send({ t: "auth", token: "nope.nope.nope" });
    expect((await c.closed).code).toBe(4001);
  });

  it("closes 4008 when no auth frame arrives within 5 s", async () => {
    const c = await open();
    const { code } = await c.closed;
    expect(code).toBe(4008);
  }, 10_000);

  it("still accepts ?token= outside production (legacy)", async () => {
    const a = await account(app);
    const c = await open(`/v1/ws?token=${a.token}`);
    // `ready` can arrive before the test listener attaches, so prove auth with a sync.
    c.send({ t: "sync", since: null });
    await c.next((f) => f.t === "sync.batch");
    c.ws.close();
  });

  it("rejects bad frames with bad_frame and keeps the socket open", async () => {
    const a = await account(app);
    const c = await authed(a.token);
    c.send("not json");
    expect((await c.next((f) => f.t === "error" && /JSON/.test(f.message))).code).toBe("bad_frame");
    c.send({ t: "msg.send", conversation_id: "not-a-uuid", client_msg_id: "c1", ciphertext: "x", nonce: null });
    const e2 = await c.next((f) => f.t === "error" && f.client_msg_id === "c1");
    expect(e2.code).toBe("bad_frame");
    expect(e2.message).toMatch(/conversation_id/);
    c.send({ t: "teleport" });
    await c.next((f) => f.t === "error" && f.code === "bad_frame" && /\(t\)|t:|Bad frame/.test(f.message) && f !== e2);
    c.send({ t: "pong" });
    c.send({ t: "sync", since: null });
    expect((await c.next((f) => f.t === "sync.batch")).messages).toEqual([]);
    c.ws.close();
  });

  it("drops the socket when its session is revoked", async () => {
    const a = await account(app);
    const c = await authed(a.token);
    await app.inject({ method: "POST", url: "/v1/auth/logout", headers: a.auth });
    expect((await c.closed).code).toBe(4001);
  });
});

describe("websocket messaging", () => {
  it("acks sends, delivers to the peer, and is idempotent on client_msg_id", async () => {
    const a = await account(app);
    const b = await account(app);
    const conv = await dmBetween(a, b);
    const ca = await authed(a.token);
    const cb = await authed(b.token);
    ca.send({ t: "msg.send", conversation_id: conv, client_msg_id: "m-1", device_id: a.sessionId, ...textEnvelope("hello") });
    const ack1 = await ca.next((f) => f.t === "msg.ack" && f.client_msg_id === "m-1");
    const got = await cb.next((f) => f.t === "msg.new" && f.message.client_msg_id === "m-1");
    expect(got.message.id).toBe(ack1.message.id);
    // Resend after a dropped ack: same message, no duplicate delivery.
    ca.send({ t: "msg.send", conversation_id: conv, client_msg_id: "m-1", device_id: a.sessionId, ...textEnvelope("hello") });
    const acks = async () => ca.frames.filter((f) => f.t === "msg.ack" && f.client_msg_id === "m-1");
    await ca.next(() => false, 300).catch(() => {});
    const all = await acks();
    expect(all.length).toBe(2);
    expect(all[1].message.id).toBe(ack1.message.id);
    expect(cb.frames.filter((f) => f.t === "msg.new" && f.message.client_msg_id === "m-1").length).toBe(1);
    // REST history holds exactly one copy.
    const hist = json(await app.inject({ url: `/v1/conversations/${conv}/messages`, headers: a.auth }));
    expect(hist.filter((m: any) => m.client_msg_id === "m-1").length).toBe(1);
    ca.ws.close();
    cb.ws.close();
  });

  it("resumes with sync since a cursor", async () => {
    const a = await account(app);
    const b = await account(app);
    const conv = await dmBetween(a, b);
    const since = new Date(Date.now() - 1000).toISOString();
    await app.inject({ method: "POST", url: `/v1/conversations/${conv}/messages`, headers: a.auth, payload: { client_msg_id: "rest-1", device_id: a.sessionId, ...textEnvelope("while you were away") } });
    const cb = await authed(b.token);
    cb.send({ t: "sync", since });
    const batch = await cb.next((f) => f.t === "sync.batch");
    expect(batch.messages.map((m: any) => m.client_msg_id)).toContain("rest-1");
    cb.ws.close();
  });

  it("refuses sends to a conversation you are not in", async () => {
    const a = await account(app);
    const b = await account(app);
    const outsider = await account(app);
    const conv = await dmBetween(a, b);
    const c = await authed(outsider.token);
    c.send({ t: "msg.send", conversation_id: conv, client_msg_id: "x-1", ...textEnvelope("let me in") });
    const e = await c.next((f) => f.t === "error" && f.client_msg_id === "x-1");
    expect(["not_found", "forbidden"]).toContain(e.code);
    c.ws.close();
  });
});
