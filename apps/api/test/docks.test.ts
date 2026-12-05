import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { account, json, startApp, uniq } from "./helpers.js";

let app: FastifyInstance;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app.close();
});

describe("dock roles are enforced by the server", () => {
  it("owner, admin and member can each do only their part", async () => {
    const owner = await account(app);
    const admin = await account(app);
    const member = await account(app);
    const handle = uniq("dock").toLowerCase();
    const d = await app.inject({ method: "POST", url: "/v1/docks", headers: owner.auth, payload: { name: "Build crew", handle, visibility: "public" } });
    expect(d.statusCode).toBeLessThan(300);
    const dock = json(d);
    for (const u of [admin, member]) expect((await app.inject({ method: "POST", url: `/v1/docks/${dock.id}/join`, headers: u.auth, payload: {} })).statusCode).toBe(200);

    // Member cannot manage.
    const mCh = await app.inject({ method: "POST", url: `/v1/docks/${dock.id}/channels`, headers: member.auth, payload: { name: "random" } });
    expect(mCh.statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/v1/docks/${dock.id}/members/${member.user.id}`, headers: member.auth, payload: { role: "admin" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/v1/docks/${dock.id}`, headers: member.auth, payload: { name: "Mine now" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/v1/docks/${dock.id}`, headers: member.auth })).statusCode).toBe(403);

    // Owner promotes admin; admin can manage channels but not delete the dock or remove the owner.
    const promote = await app.inject({ method: "PATCH", url: `/v1/docks/${dock.id}/members/${admin.user.id}`, headers: owner.auth, payload: { role: "admin" } });
    expect(json(promote).role).toBe("admin");
    expect((await app.inject({ method: "POST", url: `/v1/docks/${dock.id}/channels`, headers: admin.auth, payload: { name: "random" } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ method: "DELETE", url: `/v1/docks/${dock.id}`, headers: admin.auth })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/v1/docks/${dock.id}/members/${owner.user.id}`, headers: admin.auth })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/v1/docks/${dock.id}/members/${member.user.id}`, headers: admin.auth, payload: { role: "owner" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/v1/docks/${dock.id}`, headers: admin.auth, payload: { visibility: "private" } })).statusCode).toBe(403);

    // Admin removes a member; owner deletes the dock.
    expect((await app.inject({ method: "DELETE", url: `/v1/docks/${dock.id}/members/${member.user.id}`, headers: admin.auth })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/v1/docks/${dock.id}`, headers: owner.auth })).statusCode).toBe(200);
  });
});
