import { expect, test } from "@playwright/test";
import WebSocket from "ws";

const PORT = Number(process.env.E2E_PORT ?? 8197);
const id = Math.random().toString(36).slice(2, 8);
const user = { username: `e2e${id}`, email: `e2e${id}@example.test`, password: "quiet-river-41" };

test("sign up, verify from the outbox, sign in, open the socket, send and get an ack", async ({ request }) => {
  const signup = await request.post("/v1/auth/signup", { data: user });
  expect(signup.status()).toBe(202);

  const outbox = await request.get(`/v1/dev/outbox?to=${encodeURIComponent(user.email)}`);
  expect(outbox.ok()).toBe(true);
  const { messages } = (await outbox.json()) as { messages: { kind: string; token: string | null }[] };
  const verifyMail = messages.find((m) => m.kind === "verify_email");
  expect(verifyMail?.token, JSON.stringify(messages)).toBeTruthy();
  const token = verifyMail!.token;

  const verify = await request.post("/v1/auth/verify", { data: { token } });
  expect(verify.status()).toBe(200);

  const login = await request.post("/v1/auth/login", { data: { identifier: user.email, password: user.password } });
  expect(login.status()).toBe(200);
  const session = await login.json();
  expect(session.user.email_verified).toBe(true);
  expect(login.headers()["set-cookie"]).toMatch(/mercury_rt=.*HttpOnly/i);
  const auth = { authorization: `Bearer ${session.access_token}` };

  const convs = (await (await request.get("/v1/conversations", { headers: auth })).json()) as { id: string }[];
  expect(convs.length).toBeGreaterThan(0);
  const conversation_id = convs[0].id;

  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/v1/ws`, { headers: { origin: "http://localhost:5173" } });
  const frames: { t: string; [k: string]: unknown }[] = [];
  const waitFor = (pred: (f: (typeof frames)[number]) => boolean) =>
    new Promise<(typeof frames)[number]>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no frame; got ${JSON.stringify(frames)}`)), 10_000);
      const check = () => {
        const f = frames.find(pred);
        if (f) {
          clearTimeout(t);
          resolve(f);
        } else setTimeout(check, 20);
      };
      check();
    });
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ t: "auth", token: session.access_token }));
  await waitFor((f) => f.t === "ready");

  const client_msg_id = `e2e-${id}`;
  ws.send(JSON.stringify({ t: "msg.send", conversation_id, client_msg_id, device_id: session.session_id, ciphertext: JSON.stringify({ text: "Hello from the e2e run." }), nonce: null }));
  const ack = (await waitFor((f) => f.t === "msg.ack")) as { client_msg_id: string; message: { id: string; conversation_id: string } };
  expect(ack.client_msg_id).toBe(client_msg_id);
  expect(ack.message.conversation_id).toBe(conversation_id);
  ws.close();
});
