/**
 * GIF search for the composer.
 *
 *   GET /v1/gifs?q=<text>&limit=24   -> { provider, results: Gif[] }   (empty q = trending)
 *
 * Uses GIPHY (GIPHY_API_KEY) or Tenor (TENOR_API_KEY) when configured, otherwise animated GIFs
 * from Wikimedia Commons, which needs no key. Keys never leave the server.
 */
import type { FastifyInstance } from "fastify";
import { HttpError } from "../../lib/http.js";
import { limiter } from "../../lib/rate.js";
import { requireAuth } from "../auth/service.js";

export interface Gif {
  id: string;
  url: string;
  preview: string;
  width: number;
  height: number;
  title: string;
}

const gifLimit = limiter(60, 60_000);
const cache = new Map<string, { at: number; body: { provider: string; results: Gif[] } }>();
const UA = "Mercury/0.6 (https://secretsgg.vercel.app; iamamit2official@gmail.com)";

async function giphy(key: string, q: string, limit: number): Promise<Gif[]> {
  const u = q
    ? `https://api.giphy.com/v1/gifs/search?api_key=${key}&q=${encodeURIComponent(q)}&limit=${limit}&rating=pg-13`
    : `https://api.giphy.com/v1/gifs/trending?api_key=${key}&limit=${limit}&rating=pg-13`;
  const j: any = await (await fetch(u)).json();
  return (j.data ?? []).map((g: any) => ({
    id: `giphy:${g.id}`,
    url: g.images?.original?.url ?? g.images?.downsized?.url,
    preview: g.images?.fixed_width?.url ?? g.images?.original?.url,
    width: Number(g.images?.original?.width) || 200,
    height: Number(g.images?.original?.height) || 200,
    title: g.title || "GIF",
  }));
}

async function tenor(key: string, q: string, limit: number): Promise<Gif[]> {
  const base = q ? `https://tenor.googleapis.com/v2/search?q=${encodeURIComponent(q)}&` : `https://tenor.googleapis.com/v2/featured?`;
  const j: any = await (await fetch(`${base}key=${key}&client_key=mercury&limit=${limit}&media_filter=gif,tinygif&contentfilter=medium`)).json();
  return (j.results ?? []).map((g: any) => ({
    id: `tenor:${g.id}`,
    url: g.media_formats?.gif?.url,
    preview: g.media_formats?.tinygif?.url ?? g.media_formats?.gif?.url,
    width: g.media_formats?.gif?.dims?.[0] ?? 200,
    height: g.media_formats?.gif?.dims?.[1] ?? 200,
    title: g.content_description || "GIF",
  }));
}

async function commons(q: string, limit: number): Promise<Gif[]> {
  const term = q || "emoticon";
  const u =
    `https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6` +
    `&gsrsearch=${encodeURIComponent(`filemime:image/gif ${term}`)}&gsrlimit=${limit}&prop=imageinfo&iiprop=url|size&iiurlwidth=240`;
  const j: any = await (await fetch(u, { headers: { "user-agent": UA } })).json();
  const pages = Object.values(j.query?.pages ?? {}) as any[];
  return pages
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((p) => {
      const ii = p.imageinfo?.[0];
      if (!ii?.url || (ii.size ?? 0) > 6_000_000) return null;
      return {
        id: `commons:${p.pageid}`,
        url: ii.url,
        preview: ii.thumburl ?? ii.url,
        width: ii.width ?? 240,
        height: ii.height ?? 240,
        title: String(p.title ?? "GIF").replace(/^File:/, "").replace(/\.gif$/i, ""),
      } satisfies Gif;
    })
    .filter((g): g is Gif => !!g);
}

export async function gifRoutes(app: FastifyInstance) {
  app.get("/v1/gifs", { preHandler: requireAuth }, async (req) => {
    gifLimit(req.auth.id);
    const q = String((req.query as any)?.q ?? "").trim().slice(0, 60);
    const limit = Math.min(Math.max(Number((req.query as any)?.limit) || 24, 1), 40);
    const giphyKey = process.env.GIPHY_API_KEY?.trim();
    const tenorKey = process.env.TENOR_API_KEY?.trim();
    const provider = giphyKey ? "giphy" : tenorKey ? "tenor" : "commons";
    const ck = `${provider}:${q.toLowerCase()}:${limit}`;
    const hit = cache.get(ck);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.body;
    let results: Gif[];
    try {
      results = giphyKey ? await giphy(giphyKey, q, limit) : tenorKey ? await tenor(tenorKey, q, limit) : await commons(q, limit);
    } catch {
      throw new HttpError(502, "gif_unavailable", "GIF search is not answering right now.");
    }
    const body = { provider, results: results.filter((r) => r.url?.startsWith("https://")) };
    if (cache.size > 300) cache.clear();
    cache.set(ck, { at: Date.now(), body });
    return body;
  });
}
