// Copia de @aldia/sdk 0.1.0 (didierymartinez/aldia, packages/sdk/src/index.ts). No editar aquí: actualizar desde AlDía.
/**
 * @aldia/sdk · cliente de la API de AlDía para apps de plataforma (RF-INT-15).
 *
 * Sin dependencias: usa `fetch` y Web Crypto, así que corre en Node 18+, Deno (funciones de Supabase) y Bun.
 * El `client_secret` solo vive en el servidor de la app; nunca en una app móvil (ADR-0011).
 */

export type Scope = "read" | "people" | "plans" | "subscriptions" | "entitlements" | "payments" | "access_list" | "webhooks";

export type SubscriptionStatus = "trial" | "pending_payment" | "active" | "expiring" | "grace" | "suspended" | "frozen" | "cancelled";

export type ExternalRef = { system: string; id: string };

export type Person = {
  id: string;
  first_name: string;
  last_name: string;
  document_number: string | null;
  phone: string | null;
  email: string | null;
  birth_date: string | null;
  is_minor: boolean;
  external_refs: ExternalRef[];
};

export type Plan = {
  id: string;
  name: string;
  kind: "period" | "visits";
  period_unit: "day" | "month";
  period_count: number;
  visits: number | null;
  price: number;
  max_beneficiaries: number;
  services: string[];
  auto_renew: boolean;
  active: boolean;
  external_refs: ExternalRef[];
};

export type Installment = {
  id: string;
  subscription_id: string;
  holder_id: string;
  period_start: string;
  period_end: string;
  due_on: string;
  amount: number;
  paid_amount: number;
  balance: number;
  reference: string;
  status: "open" | "paid" | "void";
};

export type Subscription = {
  id: string;
  status: SubscriptionStatus;
  plan: { id: string; name: string; kind: "period" | "visits" };
  holder_id: string;
  beneficiary_ids: string[];
  price: number;
  starts_on: string;
  paid_through: string | null;
  visits_total: number | null;
  visits_used: number;
  provisional_until: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  external_refs: ExternalRef[];
  open_installments: Installment[];
};

export type Payment = {
  id: string;
  holder_id: string;
  amount: number;
  unapplied: number;
  channel: "cash" | "card" | "transfer" | "gateway" | "other";
  method_ref: string | null;
  received_on: string;
  receipt_number: number;
  status: "verified" | "voided";
  allocations: { installment_id: string; amount: number }[];
};

export type Entitlement = {
  decision: "allowed" | "allowed_with_warning" | "denied";
  reason: string;
  message: string;
  valid_until: string | null;
  uses_remaining: number | null;
  subscription_id: string | null;
  person: { id: string; first_name: string };
};

export type Statement = {
  holder_id: string;
  balance_due: number;
  overdue: number;
  credit: number;
  open_installments: Installment[];
  recent_payments: Array<Pick<Payment, "id" | "amount" | "unapplied" | "channel" | "received_on" | "receipt_number" | "status">>;
  as_of: string;
  next_due_on: string | null;
  grace_ends_on: string | null;
};

export type Connection = {
  id: string;
  business_id: string;
  scopes: Scope[];
  mode: "provisioned" | "authorized";
  external_business_id: string | null;
  created_at: string;
  revoked_at: string | null;
};

type Ref = { id: string } | { external_ref: string };

export type PersonInput = {
  first_name: string;
  last_name?: string;
  document_number?: string | null;
  phone?: string | null;
  email?: string | null;
  birth_date?: string | null;
  is_minor?: boolean;
  external_ref?: string | null;
};

export type PlanInput = {
  name: string;
  kind?: "period" | "visits";
  period_unit?: "day" | "month";
  period_count?: number;
  visits?: number | null;
  price: number;
  max_beneficiaries?: number;
  services?: string[];
  external_ref?: string | null;
};

export type SubscriptionInput = {
  holder: Ref;
  plan: Ref;
  beneficiaries?: Ref[];
  price?: number;
  starts_on?: string;
  provisional_access?: boolean;
  external_ref?: string | null;
};

export type PaymentInput = {
  holder: Ref;
  amount: number;
  channel: Payment["channel"];
  method_ref?: string | null;
  received_on?: string;
  installment_reference?: string | null;
  subscription_id?: string | null;
};

export type ProvisionInput = {
  external_business_id: string;
  name: string;
  kind?: "gym" | "school" | "academy" | "studio" | "other";
  timezone?: string;
  whatsapp_phone?: string | null;
  policy?: { grace_days?: number; expiring_days?: number; overdue_mode?: "block" | "warn"; provisional_hours?: number };
  owner?: { email: string; invite?: boolean } | null;
};

/** Error de la API con su código estable (05-api §1). */
export class AlDiaApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AlDiaApiError";
  }
}

export type ClientOptions = {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: Scope[];
  fetch?: typeof fetch;
  /** Reintentos ante errores de red o 5xx en llamadas idempotentes. */
  retries?: number;
};

type RequestOpts = { idempotencyKey?: string; business?: string; query?: Record<string, string | undefined> };

export class AlDiaClient {
  private token: { value: string; expiresAt: number } | null = null;
  private pending: Promise<string> | null = null;
  private readonly f: typeof fetch;

  constructor(private readonly opts: ClientOptions) {
    this.f = opts.fetch ?? fetch;
  }

  /** Token de 15 minutos por client credentials; se renueva solo un minuto antes de vencer. */
  async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.value;
    this.pending ??= (async () => {
      const res = await this.f(new URL("/oauth/token", this.opts.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.opts.clientId,
          client_secret: this.opts.clientSecret,
          ...(this.opts.scope ? { scope: this.opts.scope.join(" ") } : {}),
        }),
      });
      const body = (await res.json()) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
      if (!res.ok || !body.access_token) throw new AlDiaApiError(res.status, body.error ?? "token_error", body.error_description ?? "No se pudo obtener el token");
      this.token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 900) * 1000 };
      return body.access_token;
    })().finally(() => (this.pending = null));
    return this.pending;
  }

  async request<T>(method: string, path: string, body?: unknown, o: RequestOpts = {}): Promise<T> {
    const url = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const retries = method === "GET" || o.idempotencyKey ? (this.opts.retries ?? 2) : 0;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${await this.accessToken()}`, accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (o.business) headers["aldia-business"] = o.business;
      if (o.idempotencyKey) headers["idempotency-key"] = o.idempotencyKey;
      let res: Response;
      try {
        res = await this.f(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch (e) {
        if (attempt < retries) {
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw e;
      }
      if (res.status === 401 && attempt === 0) {
        this.token = null; // token vencido o rotado
        continue;
      }
      if (res.status >= 500 && attempt < retries) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      if (!res.ok) {
        const e = data?.error ?? {};
        throw new AlDiaApiError(res.status, e.code ?? "http_error", e.message ?? `HTTP ${res.status}`, e.details);
      }
      return data as T;
    }
  }

  // ---------- Plataforma
  provisionBusiness(input: ProvisionInput, idempotencyKey?: string) {
    return this.request<{ business_id: string; connection: Connection }>("POST", "/v1/platform/businesses", input, {
      idempotencyKey: idempotencyKey ?? `provision:${input.external_business_id}`,
    });
  }
  async connections(externalBusinessId?: string) {
    return (await this.request<{ data: Connection[] }>("GET", "/v1/platform/connections", undefined, { query: { external_business_id: externalBusinessId } })).data;
  }
  disconnect(businessId: string) {
    return this.request<Connection>("DELETE", `/v1/platform/connections/${businessId}`);
  }
  createWebhookEndpoint(url: string, events: (EventType | "*")[]) {
    return this.request<{ id: string; url: string; events: string[]; secret: string }>("POST", "/v1/platform/webhook-endpoints", { url, events });
  }
  rotateWebhookSecret(endpointId: string) {
    return this.request<{ id: string; secret: string }>("POST", `/v1/platform/webhook-endpoints/${endpointId}/rotate-secret`);
  }

  /** Cliente fijado a un negocio conectado (encabezado `AlDia-Business`). */
  business(businessId: string) {
    const r = <T>(method: string, path: string, body?: unknown, o: Omit<RequestOpts, "business"> = {}) =>
      this.request<T>(method, path, body, { ...o, business: businessId });
    return {
      id: businessId,
      plans: {
        list: async () => (await r<{ data: Plan[] }>("GET", "/v1/plans")).data,
        create: (input: PlanInput, idempotencyKey?: string) => r<Plan>("POST", "/v1/plans", input, { idempotencyKey }),
        update: (id: string, input: { name?: string; price?: number; active?: boolean }) => r<Plan>("PATCH", `/v1/plans/${id}`, input),
      },
      people: {
        create: (input: PersonInput, idempotencyKey?: string) => r<Person>("POST", "/v1/people", input, { idempotencyKey }),
        get: (id: string) => r<Person>("GET", `/v1/people/${id}`),
        update: (id: string, input: Partial<PersonInput>) => r<Person>("PATCH", `/v1/people/${id}`, input),
        findByRef: async (externalRef: string) =>
          (await r<{ data: Person[] }>("GET", "/v1/people", undefined, { query: { external_ref: externalRef } })).data[0] ?? null,
      },
      subscriptions: {
        create: (input: SubscriptionInput, idempotencyKey?: string) => r<Subscription>("POST", "/v1/subscriptions", input, { idempotencyKey }),
        get: (id: string) => r<Subscription>("GET", `/v1/subscriptions/${id}`),
        list: async (q: { holder?: string; person?: string; status?: SubscriptionStatus; external_ref?: string } = {}) =>
          (await r<{ data: Subscription[] }>("GET", "/v1/subscriptions", undefined, { query: q })).data,
        cancel: (id: string, reason: string, idempotencyKey?: string) =>
          r<Subscription>("POST", `/v1/subscriptions/${id}/cancel`, { reason }, { idempotencyKey: idempotencyKey ?? `cancel:${id}` }),
      },
      statement: (holderId: string) => r<Statement>("GET", `/v1/holders/${holderId}/statement`),
      payments: {
        /** Pago recibido en la recepción de la app. La clave de idempotencia es obligatoria (RN-17). */
        create: (input: PaymentInput, idempotencyKey: string) => r<Payment>("POST", "/v1/payments", input, { idempotencyKey }),
        get: (id: string) => r<Payment>("GET", `/v1/payments/${id}`),
        list: async (q: { from?: string; to?: string; status?: "verified" | "voided"; holder?: string } = {}) =>
          (await r<{ data: Payment[] }>("GET", "/v1/payments", undefined, { query: q })).data,
        void: (id: string, reason: string) => r<Payment>("POST", `/v1/payments/${id}/void`, { reason }, { idempotencyKey: `void:${id}` }),
      },
      entitlements: {
        check: (input: { person_id?: string; external_ref?: string; subscription_id?: string; service?: string; at?: string }) =>
          r<Entitlement>("POST", "/v1/entitlement-checks", input),
      },
      usages: {
        record: (
          input: { person_id?: string; external_ref?: string; subscription_id?: string; service?: string; channel?: "reception" | "qr" | "device" | "integration" | "roll_call"; at?: string; force_reason?: string },
          idempotencyKey?: string,
        ) => r<{ id: string; decision: Entitlement["decision"]; reason: string; counted: boolean; uses_remaining: number | null; already_counted_today?: boolean; entitlement?: Entitlement }>("POST", "/v1/usages", input, { idempotencyKey }),
      },
    };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Webhooks

export type EventType =
  | "subscription.created"
  | "subscription.status_changed"
  | "subscription.renewed"
  | "subscription.cancelled"
  | "installment.created"
  | "installment.paid"
  | "payment.verified"
  | "payment.voided"
  | "usage.recorded"
  | "usage.voided"
  | "connection.created"
  | "connection.revoked";

export type EventData = {
  "subscription.created": { subscription_id: string; holder_id: string; beneficiary_ids: string[]; plan_id: string; price: number; starts_on: string; external_ref: string | null };
  "subscription.status_changed": { subscription_id: string; from: SubscriptionStatus; to: SubscriptionStatus; paid_through: string | null };
  "subscription.renewed": { subscription_id: string; paid_through: string; previous_paid_through: string };
  "subscription.cancelled": { subscription_id: string; reason: string };
  "installment.created": { installment: Installment };
  "installment.paid": { installment_id: string; subscription_id: string; reference: string };
  "payment.verified": { payment: Payment };
  "payment.voided": { payment: Payment; reason: string };
  "usage.recorded": { usage_id: string; person_id: string; subscription_id: string | null; service: string; decision: Entitlement["decision"]; reason: string; forced: boolean; counted: boolean };
  "usage.voided": { usage_id: string; reason: string };
  "connection.created": { connection_id: string; app: string; mode: "provisioned" | "authorized"; scopes: Scope[]; external_business_id: string | null };
  "connection.revoked": { connection_id: string; app: string; by: string; external_business_id: string | null };
};

export type AlDiaEvent = {
  [K in EventType]: { id: string; type: K; created_at: string; business_id: string; external_business_id?: string | null; data: EventData[K] };
}[EventType];

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookSignatureError";
  }
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/**
 * Verifica `AlDia-Signature` (`t=<unix>,v1=<hmac>[,v1=…]`) contra el cuerpo crudo y devuelve el evento.
 * Acepta cualquiera de los secretos (útil al rotar) y rechaza firmas de hace más de `toleranceSeconds`.
 */
export async function verifyWebhook(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secrets: string | string[],
  toleranceSeconds = 300,
  now = Date.now(),
): Promise<AlDiaEvent> {
  if (!signatureHeader) throw new WebhookSignatureError("Falta AlDia-Signature");
  const parts = signatureHeader.split(",").map((p) => p.trim());
  const t = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  const sigs = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isFinite(t) || !sigs.length) throw new WebhookSignatureError("Firma mal formada");
  if (Math.abs(now / 1000 - t) > toleranceSeconds) throw new WebhookSignatureError("Firma vencida");
  for (const secret of Array.isArray(secrets) ? secrets : [secrets]) {
    const expected = await hmacHex(secret, `${t}.${rawBody}`);
    if (sigs.some((s) => constantTimeEqual(s, expected))) return JSON.parse(rawBody) as AlDiaEvent;
  }
  throw new WebhookSignatureError("Firma no válida");
}
