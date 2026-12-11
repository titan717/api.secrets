/**
 * Web tools for agents: search, read a page, and a deep-research pass that runs several
 * searches in parallel and hands the model numbered sources to cite.
 *
 * Search uses Tavily or Brave when a key is set (TAVILY_API_KEY / BRAVE_SEARCH_API_KEY),
 * otherwise DuckDuckGo's HTML endpoint, then Bing, with Wikipedia as the last fallback, so it works
 * with no keys at all. Every fetch is time-boxed, size-capped and refuses private hosts.
 */
import dns from "node:dns/promises";
import net from "node:net";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

const UA =
  "Mozilla/5.0 (compatible; MercuryAgent/0.7; +https://secretsgg.vercel.app)";
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

export const decodeEntities = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const stripTags = (s: string) =>
  decodeEntities(s.replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();

async function timed(
  url: string,
  init: RequestInit = {},
  ms = 8000,
): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { "user-agent": UA, ...(init.headers ?? {}) },
    });
  } finally {
    clearTimeout(t);
  }
}

/** Parses DuckDuckGo's no-JS results page. Exported for tests. */
export function parseDuckDuckGo(html: string, limit = 8): SearchHit[] {
  const out: SearchHit[] = [];
  const re =
    /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="result__a"|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < limit) {
    let href = decodeEntities(m[1]);
    const u = href.match(/[?&]uddg=([^&]+)/);
    if (u) href = decodeURIComponent(u[1]);
    if (href.startsWith("//")) href = `https:${href}`;
    if (!/^https?:\/\//.test(href) || /duckduckgo\.com\/y\.js/.test(href))
      continue;
    const sn = m[3].match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    out.push({
      title: stripTags(m[2]),
      url: href,
      snippet: sn ? stripTags(sn[1]) : "",
    });
  }
  return out;
}

/** Parses Bing's results page, unwrapping its /ck/a redirect links. Exported for tests. */
export function parseBing(html: string, limit = 8): SearchHit[] {
  const out: SearchHit[] = [];
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    if (out.length >= limit) break;
    const a = block.match(
      /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/,
    );
    if (!a) continue;
    let href = decodeEntities(a[1]);
    const u = href.match(/[?&]u=a1([^&]+)/);
    if (u) {
      try {
        href = Buffer.from(
          u[1].replace(/-/g, "+").replace(/_/g, "/"),
          "base64",
        ).toString("utf8");
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//.test(href)) continue;
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    out.push({
      title: stripTags(a[2]),
      url: href,
      snippet: p
        ? stripTags(p[1]).replace(/^\w{3} \d{1,2}, \d{4}\s*·\s*/, "")
        : "",
    });
  }
  return out;
}

async function bing(q: string, n: number): Promise<SearchHit[]> {
  const r = await timed(
    `https://www.bing.com/search?setlang=en&count=${n}&q=${encodeURIComponent(q)}`,
    {
      headers: {
        accept: "text/html",
        "accept-language": "en-US,en;q=0.8",
        "user-agent": BROWSER_UA,
      },
    },
  );
  if (!r.ok) throw new Error(`search ${r.status}`);
  return parseBing(await r.text(), n);
}

async function tavily(q: string, n: number, key: string): Promise<SearchHit[]> {
  const r = await timed("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ query: q, max_results: n }),
  });
  if (!r.ok) throw new Error(`search ${r.status}`);
  const j = (await r.json()) as {
    results?: { title: string; url: string; content?: string }[];
  };
  return (j.results ?? []).map((x) => ({
    title: x.title,
    url: x.url,
    snippet: clip(x.content ?? "", 300),
  }));
}

async function brave(q: string, n: number, key: string): Promise<SearchHit[]> {
  const r = await timed(
    `https://api.search.brave.com/res/v1/web/search?count=${n}&q=${encodeURIComponent(q)}`,
    {
      headers: { accept: "application/json", "x-subscription-token": key },
    },
  );
  if (!r.ok) throw new Error(`search ${r.status}`);
  const j = (await r.json()) as {
    web?: { results?: { title: string; url: string; description?: string }[] };
  };
  return (j.web?.results ?? []).map((x) => ({
    title: stripTags(x.title),
    url: x.url,
    snippet: stripTags(x.description ?? ""),
  }));
}

async function duck(q: string, n: number): Promise<SearchHit[]> {
  const r = await timed(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    { headers: { accept: "text/html", "user-agent": BROWSER_UA } },
  );
  if (r.status !== 200) throw new Error(`search ${r.status}`);
  return parseDuckDuckGo(await r.text(), n);
}

async function wikipedia(q: string, n: number): Promise<SearchHit[]> {
  const r = await timed(
    `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${n}&srsearch=${encodeURIComponent(q)}`,
  );
  if (!r.ok) throw new Error(`search ${r.status}`);
  const j = (await r.json()) as {
    query?: { search?: { title: string; snippet: string }[] };
  };
  return (j.query?.search ?? []).map((x) => ({
    title: x.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(x.title.replace(/ /g, "_"))}`,
    snippet: stripTags(x.snippet),
  }));
}

export async function webSearch(
  query: string,
  limit = 6,
): Promise<{ provider: string; results: SearchHit[] }> {
  const q = query.trim().slice(0, 300);
  if (!q) throw new Error("query is required");
  const n = Math.min(Math.max(limit, 1), 10);
  const chain: [string, () => Promise<SearchHit[]>][] = [];
  if (process.env.TAVILY_API_KEY)
    chain.push(["tavily", () => tavily(q, n, process.env.TAVILY_API_KEY!)]);
  if (process.env.BRAVE_SEARCH_API_KEY)
    chain.push(["brave", () => brave(q, n, process.env.BRAVE_SEARCH_API_KEY!)]);
  chain.push(
    ["duckduckgo", () => duck(q, n)],
    ["bing", () => bing(q, n)],
    ["wikipedia", () => wikipedia(q, n)],
  );
  let lastErr: unknown;
  for (const [provider, run] of chain) {
    try {
      const results = await run();
      if (results.length) return { provider, results };
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw new Error("Web search is unavailable right now.");
  return { provider: "none", results: [] };
}

/** True for loopback, private, link-local and other non-public addresses. Exported for tests. */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return (
    v === "::" ||
    v === "::1" ||
    v.startsWith("fc") ||
    v.startsWith("fd") ||
    v.startsWith("fe80")
  );
}

async function assertPublic(u: URL) {
  if (!/^https?:$/.test(u.protocol))
    throw new Error("Only http and https links can be read.");
  if (u.username || u.password)
    throw new Error("Links with credentials can't be read.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host))
    throw new Error("That address is private.");
  const addrs = net.isIP(host)
    ? [host]
    : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length || addrs.some(isPrivateAddress))
    throw new Error("That address is private.");
}

/** Readable text from an HTML page. Exported for tests. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = stripTags(
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "",
  );
  const main =
    html.match(/<(article|main)[\s\S]*?<\/\1>/i)?.[0] ??
    html.match(/<body[\s\S]*<\/body>/i)?.[0] ??
    html;
  const text = decodeEntities(
    main
      .replace(
        /<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi,
        " ",
      )
      .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
  return { title, text };
}

export async function webFetch(
  raw: string,
  maxChars = 12_000,
): Promise<{ url: string; title: string; text: string; truncated: boolean }> {
  let url = new URL(String(raw ?? "").trim());
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(url);
    const r = await timed(
      url.toString(),
      {
        redirect: "manual",
        headers: { accept: "text/html,text/plain;q=0.9,*/*;q=0.5" },
      },
      10_000,
    );
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      url = new URL(r.headers.get("location")!, url);
      continue;
    }
    if (!r.ok) throw new Error(`The page returned ${r.status}.`);
    const type = r.headers.get("content-type") ?? "";
    if (!/text\/|json|xml/.test(type))
      throw new Error("That link isn't a web page.");
    const reader = r.body?.getReader();
    let body = "";
    if (reader) {
      const dec = new TextDecoder();
      while (body.length < 600_000) {
        const { done, value } = await reader.read();
        if (done) break;
        body += dec.decode(value, { stream: true });
      }
      reader.cancel().catch(() => {});
    }
    const { title, text } = /html/.test(type)
      ? htmlToText(body)
      : { title: "", text: body };
    return {
      url: url.toString(),
      title,
      text: text.slice(0, maxChars),
      truncated: text.length > maxChars,
    };
  }
  throw new Error("Too many redirects.");
}

export interface ResearchSource {
  n: number;
  title: string;
  url: string;
  excerpt: string;
}

/** Parallel searches, then the best pages read in parallel. Returns numbered sources to cite. */
export async function deepResearch(
  question: string,
  queries: string[],
): Promise<{ question: string; sources: ResearchSource[]; note: string }> {
  const qs = [
    ...new Set(
      [question, ...queries].map((q) => String(q ?? "").trim()).filter(Boolean),
    ),
  ].slice(0, 5);
  if (!qs.length) throw new Error("question is required");
  const searched = await Promise.allSettled(qs.map((q) => webSearch(q, 5)));
  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  for (let i = 0; i < 5; i++) {
    for (const s of searched) {
      const h = s.status === "fulfilled" ? s.value.results[i] : undefined;
      if (!h) continue;
      const key = h.url.replace(/#.*$/, "").replace(/\/$/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(h);
    }
  }
  const top = hits.slice(0, 8);
  const pages = await Promise.allSettled(top.map((h) => webFetch(h.url, 2500)));
  const sources = top.map((h, i) => {
    const p = pages[i];
    const text = p.status === "fulfilled" ? p.value.text : "";
    return {
      n: i + 1,
      title: h.title || (p.status === "fulfilled" ? p.value.title : h.url),
      url: h.url,
      excerpt: clip(text || h.snippet, 2000),
    };
  });
  return {
    question,
    sources,
    note: sources.length
      ? "Write a structured report that answers the question. Cite sources inline as [n](url) using these numbers, end with a Sources list, and say where sources disagree or are thin."
      : "No sources were found. Say so and suggest better search terms.",
  };
}

/** Simple per-user budget so one person can't run up unbounded fetches (per server instance). */
const budget = new Map<string, { start: number; used: number }>();
export function spendWebBudget(
  userId: string,
  cost: number,
  perHour = Number(process.env.AI_WEB_CALLS_PER_HOUR) || 150,
): boolean {
  const now = Date.now();
  const b = budget.get(userId);
  if (!b || now - b.start > 3_600_000) {
    budget.set(userId, { start: now, used: cost });
    return cost <= perHour;
  }
  if (b.used + cost > perHour) return false;
  b.used += cost;
  return true;
}
