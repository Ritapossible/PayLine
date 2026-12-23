// Account type, verified email and invites by email (email-invites.ts).
import type { FastifyInstance } from "fastify";
import { ACCOUNT_KINDS, setAccountKind, setVerifiedEmail } from "./accounts.js";
import type { Authenticator } from "./auth.js";
import type { Db } from "./db.js";
import { emailInviteBody, type EmailInviteService } from "./email-invites.js";
import { ApiError } from "./errors.js";
import type { RateLimiter } from "./rate-limit.js";
import { transactionBody } from "./routes-payroll.js";

export interface InviteRoutesOptions {
  readonly db: Db;
  readonly auth: Authenticator;
  readonly invites: EmailInviteService;
  readonly limiter: RateLimiter;
  readonly networkPassphrase: string;
  /** The full /v1/me body, so these routes answer like GET /v1/me. */
  readonly me: (authorization: string | undefined) => Promise<unknown>;
}

export function registerInviteRoutes(app: FastifyInstance, o: InviteRoutesOptions): void {
  app.put<{ Body: { kind: (typeof ACCOUNT_KINDS)[number] } }>(
    "/v1/organization/kind",
    { schema: { body: { type: "object", required: ["kind"], additionalProperties: false, properties: { kind: { type: "string", enum: [...ACCOUNT_KINDS] } } } } },
    async (request) => {
      const session = await o.auth.session(request.headers.authorization);
      await setAccountKind(o.db, session, request.body.kind);
      return o.me(request.headers.authorization);
    },
  );

  // The browser sends Privy's identity token; only the email Privy signed is stored.
  app.post<{ Body: { identity_token: string } }>(
    "/v1/me/email",
    { schema: { body: { type: "object", required: ["identity_token"], additionalProperties: false, properties: { identity_token: { type: "string", maxLength: 16384 } } } } },
    async (request) => {
      await o.limiter.hitIp("auth", request.ip);
      const session = await o.auth.session(request.headers.authorization);
      const { subject, email } = await o.auth.privyEmail(request.body.identity_token);
      if (!email) throw new ApiError("invalid_request", "this Privy sign-in has no verified email");
      await setVerifiedEmail(o.db, session, subject, email);
      return o.me(request.headers.authorization);
    },
  );

  app.get("/v1/me/invites", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    const received = await o.invites.received(session);
    return { data: received.map((r) => ({ id: r.id, organization: r.organization, state: r.state, created_at: r.createdAt.toISOString() })) };
  });

  app.get("/v1/email-invites", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return { data: (await o.invites.list(session)).map(emailInviteBody) };
  });

  app.post<{ Body: { email: string; name?: string } }>(
    "/v1/email-invites",
    {
      schema: {
        body: {
          type: "object",
          required: ["email"],
          additionalProperties: false,
          properties: { email: { type: "string", minLength: 3, maxLength: 254 }, name: { type: "string", maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const session = await o.auth.session(request.headers.authorization);
      await o.limiter.hit("invites", session.userId);
      const { invite, created } = await o.invites.create(session, { email: request.body.email, name: request.body.name ?? null });
      return reply.status(created ? 201 : 200).send(emailInviteBody(invite));
    },
  );

  app.delete<{ Params: { id: string } }>("/v1/email-invites/:id", async (request, reply) => {
    const session = await o.auth.session(request.headers.authorization);
    await o.invites.cancel(session, request.params.id);
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>("/v1/email-invites/:id/send", async (request, reply) => {
    const session = await o.auth.session(request.headers.authorization);
    return reply.status(201).send(transactionBody(await o.invites.send(session, request.params.id), o.networkPassphrase));
  });
}
