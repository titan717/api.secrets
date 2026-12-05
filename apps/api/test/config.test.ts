import { describe, expect, it } from "vitest";
import { loadConfig, ConfigError, DEV_JWT_SECRET } from "../src/config.js";

const prod = {
  NODE_ENV: "production",
  JWT_SECRET: "x".repeat(48),
  CORS_ORIGIN: "https://mercury.example",
  APP_URL: "https://mercury.example",
  RESEND_API_KEY: "re_test",
  MAIL_FROM: "Mercury <hello@mercury.example>",
};

const problems = (env: Record<string, string | undefined>) => {
  try {
    loadConfig(env);
    return [];
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as ConfigError).problems;
  }
};

describe("config", () => {
  it("boots with zero config in development", () => {
    const c = loadConfig({});
    expect(c.env).toBe("development");
    expect(c.usingDevSecret).toBe(true);
    expect(c.mailer.kind).toBe("console");
    expect(c.corsOrigins).toContain("http://localhost:5173");
    expect(c.devOutbox).toBe(true);
  });

  it("accepts a complete production config", () => {
    const c = loadConfig(prod);
    expect(c.isProd).toBe(true);
    expect(c.mailer.kind).toBe("resend");
    expect(c.devOutbox).toBe(false);
  });

  it("refuses the dev JWT secret and weak secrets in production", () => {
    expect(problems({ ...prod, JWT_SECRET: undefined }).join()).toMatch(/JWT_SECRET is required/);
    expect(problems({ ...prod, JWT_SECRET: DEV_JWT_SECRET }).join()).toMatch(/placeholder/);
    expect(problems({ ...prod, JWT_SECRET: "change-me" }).join()).toMatch(/placeholder/);
    expect(problems({ ...prod, JWT_SECRET: "short-secret" }).join()).toMatch(/at least 32/);
  });

  it('refuses CORS "*" and a missing allow-list in production', () => {
    expect(problems({ ...prod, CORS_ORIGIN: "*" }).join()).toMatch(/refused in production/);
    expect(problems({ ...prod, CORS_ORIGIN: undefined }).join()).toMatch(/CORS_ORIGIN is required/);
    expect(problems({ ...prod, CORS_ORIGIN: "https://a.example/path" }).join()).toMatch(/bare origin/);
  });

  it("needs a real mailer, APP_URL and MAIL_FROM in production, and no dev outbox", () => {
    expect(problems({ ...prod, RESEND_API_KEY: undefined }).join()).toMatch(/real mailer/);
    expect(problems({ ...prod, APP_URL: undefined }).join()).toMatch(/APP_URL/);
    expect(problems({ ...prod, MAIL_FROM: undefined }).join()).toMatch(/MAIL_FROM/);
    expect(problems({ ...prod, DEV_OUTBOX: "1" }).join()).toMatch(/DEV_OUTBOX/);
  });

  it("lists every problem at once with readable messages", () => {
    const p = problems({ NODE_ENV: "production" });
    expect(p.length).toBeGreaterThanOrEqual(4);
    expect(problems({ PORT: "abc" }).join()).toMatch(/PORT: must be an integer/);
    expect(problems({ NODE_ENV: "staging" }).join()).toMatch(/NODE_ENV/);
  });
});

describe("feature flags", () => {
  it("read FEATURE_* variables; email verification defaults on only in production", () => {
    expect(loadConfig({}).features.emailVerification).toBe(false);
    expect(loadConfig(prod).features.emailVerification).toBe(true);
    expect(loadConfig({ FEATURE_EXPERIMENTAL: "1", FEATURE_CALLS: "0" }).features).toMatchObject({ experimental: true, calls: false });
  });
});
