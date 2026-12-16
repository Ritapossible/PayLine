import type { FastifyInstance } from "fastify";
import type { Authenticator } from "./auth.js";
import { WEBHOOK_EVENTS, type WebhookDelivery, type WebhookEndpoint, type WebhookEvent, type WebhookService } from "./webhooks.js";

export interface WebhookRoutesOptions {
  readonly auth: Authenticator;
  readonly webhooks: WebhookService;
}

const endpointBody = (e: WebhookEndpoint) => ({
  id: e.id,
  url: e.url,
  events: e.events,
  created_at: e.createdAt.toISOString(),
  disabled_at: e.disabledAt?.toISOString() ?? null,
});

const deliveryBody = (d: WebhookDelivery) => ({
  id: d.id,
  event_id: d.eventId,
  event_type: d.eventType,
  status: d.status,
  attempts: d.attempts,
  next_attempt_at: d.nextAttemptAt?.toISOString() ?? null,
  last_status: d.lastStatus,
  last_error: d.lastError,
  delivered_at: d.deliveredAt?.toISOString() ?? null,
  created_at: d.createdAt.toISOString(),
});

/** Webhook endpoints are managed by a signed-in person, like API keys: a leaked key cannot add a place for events to go. */
export function registerWebhookRoutes(app: FastifyInstance, o: WebhookRoutesOptions): void {
  app.post<{ Body: { url: string; events?: WebhookEvent[] } }>(
    "/v1/webhook-endpoints",
    {
      schema: {
        body: {
          type: "object",
          required: ["url"],
          additionalProperties: false,
          properties: {
            url: { type: "string", minLength: 8, maxLength: 2048 },
            events: { type: "array", minItems: 1, maxItems: WEBHOOK_EVENTS.length, items: { type: "string", enum: [...WEBHOOK_EVENTS] } },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await o.auth.session(request.headers.authorization);
      const { endpoint, secret } = await o.webhooks.create(session, request.body.url, request.body.events);
      return reply.status(201).send({ ...endpointBody(endpoint), secret });
    },
  );

  app.get("/v1/webhook-endpoints", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return { data: (await o.webhooks.list(session.organizationId)).map(endpointBody) };
  });

  app.delete<{ Params: { id: string } }>("/v1/webhook-endpoints/:id", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return endpointBody(await o.webhooks.disable(session.organizationId, request.params.id));
  });

  app.get<{ Params: { id: string } }>("/v1/webhook-endpoints/:id/deliveries", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return { data: (await o.webhooks.deliveries(session.organizationId, request.params.id)).map(deliveryBody) };
  });
}
