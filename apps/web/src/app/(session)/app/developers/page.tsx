"use client";

import { useState, type FormEvent } from "react";
import { ChevronDown, KeyRound, ShieldAlert, Webhook } from "lucide-react";
import { ConfirmButton, ErrorPanel, formatDate, InlineError, LoadingCard, SectionTitle } from "@/components/app/common";
import { Button, Card, CopyButton, cx, EmptyState, Field, Input, Mono, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { API_URL, errorMessage } from "@/lib/source";
import type { WebhookEndpoint, WebhookEvent } from "@/lib/types";

const EVENTS: WebhookEvent[] = ["payout.settled", "payout.paid", "payout.refunded", "payout.expired", "payout.needs_support", "payroll_run.settled"];

function Secret({ label, value, onDismiss }: { label: string; value: string; onDismiss: () => void }) {
  return (
    <div className="rounded-2xl border border-warn/25 bg-warn-soft p-4">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{label}</p>
          <p className="text-xs text-muted">Copy it now. It is shown once and stored only as a hash.</p>
          <div className="mt-3 flex items-center gap-2 rounded-xl bg-card px-3 py-2">
            <Mono className="truncate">{value}</Mono>
            <CopyButton value={value} label="Copy secret" />
          </div>
        </div>
      </div>
      <Button variant="ghost" size="sm" className="mt-2" onClick={onDismiss}>
        I&apos;ve saved it
      </Button>
    </div>
  );
}

function Deliveries({ endpoint }: { endpoint: WebhookEndpoint }) {
  const data = useData((s) => s.webhookDeliveries(endpoint.id), [endpoint.id]);
  if (data.error) return <p className="px-5 py-4 text-sm text-bad">{errorMessage(data.error)}</p>;
  if (!data.data) return <p className="px-5 py-4 text-sm text-muted">Loading deliveries…</p>;
  if (data.data.length === 0) return <p className="px-5 py-4 text-sm text-muted">No deliveries yet.</p>;
  return (
    <ul className="divide-y divide-line/70 bg-canvas/50">
      {data.data.map((d) => (
        <li key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-sm">
          <Mono className="w-40">{d.event_type}</Mono>
          <StatusBadge status={d.status} />
          <span className="text-muted">
            {d.attempts} attempt{d.attempts === 1 ? "" : "s"}
            {d.last_status !== null && ` · HTTP ${d.last_status}`}
          </span>
          {d.last_error && <span className="text-bad">{d.last_error}</span>}
          <span className="ml-auto text-muted">{formatDate(d.created_at)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function Developers() {
  const { source, session } = useSession();
  const keys = useData((s) => s.apiKeys());
  const hooks = useData((s) => s.webhookEndpoints());
  const [keyName, setKeyName] = useState("");
  const [secret, setSecret] = useState<{ label: string; value: string } | null>(null);
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<WebhookEvent[]>(["payout.paid", "payout.refunded", "payroll_run.settled"]);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(kind: string, run: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await run();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  function createKey(e: FormEvent) {
    e.preventDefault();
    if (!source || !keyName.trim()) return;
    void act("key", async () => {
      const key = await source.createApiKey(keyName.trim());
      setSecret({ label: `API key "${key.name}"`, value: key.secret });
      setKeyName("");
      keys.reload();
    });
  }

  function createHook(e: FormEvent) {
    e.preventDefault();
    if (!source) return;
    void act("hook", async () => {
      const hook = await source.createWebhookEndpoint(url.trim(), events.length === EVENTS.length ? undefined : events);
      setSecret({ label: `Signing secret for ${hook.url}`, value: hook.secret });
      setUrl("");
      hooks.reload();
    });
  }

  return (
    <div className="space-y-10">
      <PageHeader
        back={{ href: "/app", label: "Overview" }}
        eyebrow="Developers"
        title="API keys and webhooks"
        description={
          <>
            Test keys start with <Mono>pl_test_</Mono>. Base URL <Mono>{session?.mode === "sample" ? "https://api.payline.r3ta.xyz" : API_URL}/v1</Mono>
          </>
        }
      />

      {secret && <Secret label={secret.label} value={secret.value} onDismiss={() => setSecret(null)} />}
      <InlineError message={error} />

      <section>
        <SectionTitle>API keys</SectionTitle>
        <div className="grid items-start gap-4 xl:grid-cols-[1.6fr_1fr]">
          {keys.error ? (
            <ErrorPanel error={keys.error} retry={keys.reload} />
          ) : !keys.data ? (
            <LoadingCard />
          ) : (
            <Card className="overflow-hidden">
              {keys.data.length === 0 ? (
                <EmptyState icon={<KeyRound className="size-5" />} title="No keys yet">
                  Create a key to call the API from your server.
                </EmptyState>
              ) : (
                <Table head={["Name", "Key", "Last used", ""]}>
                  {keys.data.map((k) => (
                    <tr key={k.id} className={cx(k.revoked_at && "opacity-55")}>
                      <td className="px-5 py-3.5">
                        <p className="font-medium">{k.name}</p>
                        <p className="text-xs text-muted">Created {formatDate(k.created_at, false)}</p>
                      </td>
                      <td className="px-5 py-3.5">
                        <Mono>{k.hint}</Mono>
                      </td>
                      <td className="px-5 py-3.5 text-muted">{k.last_used_at ? formatDate(k.last_used_at) : "Never"}</td>
                      <td className="px-5 py-3.5 text-right">
                        {k.revoked_at ? (
                          <StatusBadge status="cancelled" />
                        ) : (
                          <ConfirmButton
                            label="Revoke"
                            confirm="Revoke key"
                            warning="Calls with this key stop working at once. This can't be undone."
                            busy={busy === k.id}
                            onConfirm={() =>
                              void act(k.id, async () => {
                                await source?.revokeApiKey(k.id);
                                keys.reload();
                              })
                            }
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          )}
          <Card className="p-6">
            <form onSubmit={createKey} className="space-y-4">
              <p className="font-semibold">Create a key</p>
              <Field label="Name" hint="So you know where it's used.">
                <Input value={keyName} onChange={(e) => setKeyName(e.target.value)} maxLength={60} placeholder="Backend (production)" />
              </Field>
              <Button type="submit" className="w-full" busy={busy === "key"} disabled={!keyName.trim()}>
                Create key
              </Button>
            </form>
          </Card>
        </div>
      </section>

      <section>
        <SectionTitle>Webhook endpoints</SectionTitle>
        <div className="grid items-start gap-4 xl:grid-cols-[1.6fr_1fr]">
          {hooks.error ? (
            <ErrorPanel error={hooks.error} retry={hooks.reload} />
          ) : !hooks.data ? (
            <LoadingCard />
          ) : (
            <Card className="overflow-hidden">
              {hooks.data.length === 0 ? (
                <EmptyState icon={<Webhook className="size-5" />} title="No endpoints yet">
                  Add an https endpoint to hear about payouts as they move.
                </EmptyState>
              ) : (
                <ul className="divide-y divide-line">
                  {hooks.data.map((h) => (
                    <li key={h.id}>
                      <div className="flex flex-wrap items-center gap-3 px-5 py-4">
                        <div className="min-w-0 flex-1 basis-full sm:basis-0">
                          <Mono className="block truncate text-sm">{h.url}</Mono>
                          <p className="mt-1 text-xs text-muted">{h.events.join(" · ")}</p>
                        </div>
                        <Button variant="ghost" size="sm" onClick={() => setOpen(open === h.id ? null : h.id)}>
                          Deliveries <ChevronDown className={cx("size-4 transition-transform", open === h.id && "rotate-180")} aria-hidden />
                        </Button>
                        <ConfirmButton
                          label="Disable"
                          confirm="Disable endpoint"
                          warning="No more events are sent to this URL."
                          busy={busy === h.id}
                          onConfirm={() =>
                            void act(h.id, async () => {
                              await source?.deleteWebhookEndpoint(h.id);
                              hooks.reload();
                            })
                          }
                        />
                      </div>
                      {open === h.id && <Deliveries endpoint={h} />}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}
          <Card className="p-6">
            <form onSubmit={createHook} className="space-y-4">
              <p className="font-semibold">Add an endpoint</p>
              <Field label="URL" hint="https only, on a public host. PayLine signs each delivery and retries for 24 hours.">
                <Input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hooks/payline" />
              </Field>
              <fieldset>
                <legend className="mb-2 text-sm font-medium">Events</legend>
                <div className="flex flex-wrap gap-2">
                  {EVENTS.map((ev) => {
                    const on = events.includes(ev);
                    return (
                      <button
                        key={ev}
                        type="button"
                        aria-pressed={on}
                        onClick={() => setEvents((list) => (on ? list.filter((x) => x !== ev) : [...list, ev]))}
                        className={cx("rounded-full border px-3 py-1 font-mono text-xs transition-colors", on ? "border-ink bg-ink text-white" : "border-line-strong text-muted hover:text-ink")}
                      >
                        {ev}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
              <Button type="submit" className="w-full" busy={busy === "hook"} disabled={!url || events.length === 0}>
                Add endpoint
              </Button>
            </form>
          </Card>
        </div>
      </section>
    </div>
  );
}
