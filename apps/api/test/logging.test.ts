import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { loadConfig } from "../src/config.js";
import { loggerOptions, scrubUrl } from "../src/app.js";

describe("logging", () => {
  it("redacts authorization, cookies, passwords and tokens", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (c, _e, cb) => (lines.push(c.toString()), cb()) });
    const opts = loggerOptions(loadConfig({ NODE_ENV: "test", LOG_LEVEL: "info" })) as object;
    const app = Fastify({ logger: { ...opts, stream } });
    app.log.info(
      {
        req: { headers: { authorization: "Bearer secret-jwt", cookie: "mercury_rt=secret-rt" } },
        body: { password: "hunter2-secret", token: "secret-token" },
        payload: { new_password: "secret-new", access_token: "secret-at", username: "ava" },
      },
      "probe",
    );
    await app.close();
    const out = lines.join("");
    expect(out).toContain("probe");
    expect(out).toContain("ava");
    expect(out).not.toMatch(/secret-|hunter2/);
    expect(out).toContain("[redacted]");
  });

  it("scrubs tokens from logged URLs", () => {
    expect(scrubUrl("/v1/ws?token=abc.def&x=1")).toBe("/v1/ws?token=[redacted]&x=1");
    expect(scrubUrl("/v1/vault/1?sig=zzz")).toBe("/v1/vault/1?sig=[redacted]");
  });
});
