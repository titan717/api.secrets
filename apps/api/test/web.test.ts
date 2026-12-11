import { describe, expect, it } from "vitest";
import {
  htmlToText,
  parseBing,
  isPrivateAddress,
  parseDuckDuckGo,
  spendWebBudget,
  webFetch,
} from "../src/modules/ai/web.js";

describe("web tools", () => {
  it("parses DuckDuckGo results and unwraps redirect links", () => {
    const html = `<div><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&amp;rut=x">Example &amp; Co</a>
      <a class="result__snippet" href="#">A <b>useful</b> page</a></div>
      <div><a class="result__a" href="https://second.org/">Second</a></div>`;
    const r = parseDuckDuckGo(html);
    expect(r).toEqual([
      {
        title: "Example & Co",
        url: "https://example.com/a?b=1",
        snippet: "A useful page",
      },
      { title: "Second", url: "https://second.org/", snippet: "" },
    ]);
  });

  it("parses Bing results and decodes its redirect links", () => {
    const enc = Buffer.from("https://flutter.dev/").toString("base64url");
    const html = `<ol><li class="b_algo" data-id><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1${enc}&amp;ntb=1">Flutter</a></h2><p class="b_lineclamp2">Build apps</p></li></ol>`;
    expect(parseBing(html)).toEqual([
      { title: "Flutter", url: "https://flutter.dev/", snippet: "Build apps" },
    ]);
  });

  it("turns HTML into readable text without scripts or nav", () => {
    const { title, text } = htmlToText(
      `<html><head><title>Hi &amp; bye</title><script>evil()</script></head><body><nav>menu</nav><p>One</p><p>Two&nbsp;three</p></body></html>`,
    );
    expect(title).toBe("Hi & bye");
    expect(text).toContain("One");
    expect(text).toContain("Two three");
    expect(text).not.toContain("evil");
    expect(text).not.toContain("menu");
  });

  it("flags private addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.2.3.4",
      "192.168.1.1",
      "172.20.0.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "::ffff:10.0.0.1",
    ])
      expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"])
      expect(isPrivateAddress(ip)).toBe(false);
  });

  it("refuses to read private or non-http links", async () => {
    await expect(webFetch("http://127.0.0.1:8080/")).rejects.toThrow(/private/);
    await expect(webFetch("http://localhost/")).rejects.toThrow(/private/);
    await expect(webFetch("file:///etc/passwd")).rejects.toThrow(/http/);
  });

  it("caps web calls per user per hour", () => {
    expect(spendWebBudget("u-cap", 10, 15)).toBe(true);
    expect(spendWebBudget("u-cap", 10, 15)).toBe(false);
    expect(spendWebBudget("u-cap", 5, 15)).toBe(true);
    expect(spendWebBudget("u-other", 1, 15)).toBe(true);
  });
});
