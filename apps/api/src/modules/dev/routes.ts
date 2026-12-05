/**
 * Development-only outbox: the console mailer keeps the last 100 emails in memory.
 * Registered only when config.devOutbox (never in production; config refuses it).
 */
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../../config.js";
import { devOutbox, clearOutbox } from "../mail/mailer.js";

export async function devRoutes(fastify: FastifyInstance) {
  if (!config.devOutbox || config.isProd) return;
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.get(
    "/v1/dev/outbox",
    {
      schema: {
        tags: ["dev"],
        summary: "Development only: emails the console mailer would have sent, newest first.",
        querystring: z.object({ to: z.string().optional(), kind: z.string().optional() }),
      },
    },
    async (req) => {
      const to = req.query.to?.toLowerCase();
      const messages = devOutbox().filter((m) => (!to || m.to === to) && (!req.query.kind || m.kind === req.query.kind));
      return {
        messages: messages.map((m) => ({
          ...m,
          token: m.link ? new URL(m.link).searchParams.get("token") : null,
        })),
      };
    },
  );
  app.delete("/v1/dev/outbox", { schema: { tags: ["dev"], summary: "Development only: clear the outbox." } }, async (_req, reply) => {
    clearOutbox();
    return reply.code(204).send();
  });
}
