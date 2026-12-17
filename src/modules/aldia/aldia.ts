import { and, eq, inArray, sql } from "drizzle-orm";
import { runInTenant, type Database } from "@/db/rls";
import {
  aldiaEvents,
  aldiaLinks,
  aldiaPayments,
  aldiaStates,
  athleteGuardians,
  athletes,
  auditLogs,
  enrollments,
  feePlans,
  guardians,
  invoices,
  schools,
} from "@/db/schema";
import { addMonths, type IsoDate } from "@/lib/dates";
import { monthlyChargeLines } from "@/modules/billing/pricing";
import { readBillingPolicy, type BillingPolicy } from "@/modules/billing/policy";
import { AlDiaApiError, type AlDiaClient, type AlDiaEvent, type Payment } from "./sdk";

/**
 * Integración con AlDía (#84, ADR-0010 y ADR-0011 de AlDía).
 *
 * Podium es una app de plataforma: cada escuela conectada es un negocio de AlDía. Con la bandera
 * `enabled`, AlDía genera las mensualidades desde `startsOn`, verifica los pagos y decide "al día / en mora";
 * Podium sigue con la actividad (grupos, asistencia, evaluaciones) y cobra en sus cuentas viejas lo que ya
 * estaba facturado antes de `startsOn`.
 *
 * Referencias externas (las fija AlDía con el sistema `podium`): `g:<guardianId>`, `a:<athleteId>`,
 * `e:<enrollmentId>` y `fee:<feePlanId>`.
 */

type Ctx = { schoolId: string; actorUserId: string | null };

export const ref = {
  guardian: (id: string) => `g:${id}`,
  athlete: (id: string) => `a:${id}`,
  enrollment: (id: string) => `e:${id}`,
  feePlan: (id: string) => `fee:${id}`,
};

/** Estados de AlDía que la escuela ve como "en mora" (ADM-43). */
export const OVERDUE_STATUSES = new Set(["grace", "suspended"]);

export type AldiaLink = typeof aldiaLinks.$inferSelect;

export function getLink(database: Database, schoolId: string): Promise<AldiaLink | null> {
  return runInTenant(database, { schoolId }, async (tx) => {
    const [l] = await tx.select().from(aldiaLinks).where(eq(aldiaLinks.schoolId, schoolId));
    return l ?? null;
  });
}

/** Primer día del mes siguiente: AlDía cobra desde ahí y lo ya facturado sigue en Podium. */
export function nextPeriodStart(today: IsoDate): IsoDate {
  return addMonths(`${today.slice(0, 7)}-01`, 1);
}

/**
 * La política de mora de Podium en términos de AlDía: la mensualidad vence el `dueDay`, y la escuela
 * marca en mora después de `overdueAfterDays`. En AlDía la cuota vence el día 1 y la gracia cubre hasta ahí.
 */
export function aldiaPolicy(p: BillingPolicy) {
  return {
    grace_days: Math.min(60, p.dueDay - 1 + p.overdueAfterDays),
    expiring_days: 5,
    // En una escuela no se le niega la clase a un niño por mora: se marca y se avisa.
    overdue_mode: "warn" as const,
  };
}

/** Conecta la escuela con AlDía (aprovisiona el negocio). No cambia los cobros hasta encender la bandera. */
export async function connectSchool(database: Database, client: AlDiaClient, ctx: Ctx, today: IsoDate) {
  const existing = await getLink(database, ctx.schoolId);
  if (existing) return existing;
  const [school] = await runInTenant(database, { schoolId: ctx.schoolId }, (tx) =>
    tx
      .select({ name: schools.name, timezone: schools.timezone, phone: schools.phone, type: schools.type, settings: schools.settings })
      .from(schools)
      .where(eq(schools.id, ctx.schoolId)),
  );
  if (!school) throw new Error("school_not_found");
  const policy = readBillingPolicy(school.settings?.billing);
  const { business_id } = await client.provisionBusiness({
    external_business_id: ctx.schoolId,
    name: school.name,
    kind: school.type === "GYM" ? "gym" : "school",
    timezone: school.timezone,
    whatsapp_phone: school.phone,
    policy: aldiaPolicy(policy),
  });
  return runInTenant(database, { schoolId: ctx.schoolId }, async (tx) => {
    const [row] = await tx
      .insert(aldiaLinks)
      .values({ schoolId: ctx.schoolId, businessId: business_id, startsOn: nextPeriodStart(today) })
      .onConflictDoNothing()
      .returning();
    await tx.insert(auditLogs).values({
      schoolId: ctx.schoolId,
      actorUserId: ctx.actorUserId,
      action: "aldia.connected",
      entity: "school",
      entityId: ctx.schoolId,
      data: { businessId: business_id },
    });
    return row ?? (await tx.select().from(aldiaLinks).where(eq(aldiaLinks.schoolId, ctx.schoolId)))[0];
  });
}

/** Enciende o apaga la bandera de la escuela (vuelta atrás: apagarla devuelve los cobros a Podium). */
export function setEnabled(database: Database, ctx: Ctx, enabled: boolean, startsOn?: IsoDate) {
  return runInTenant(database, { schoolId: ctx.schoolId }, async (tx) => {
    const [row] = await tx
      .update(aldiaLinks)
      .set({ enabled, enabledAt: enabled ? new Date() : null, ...(startsOn ? { startsOn } : {}), updatedAt: new Date() })
      .where(eq(aldiaLinks.schoolId, ctx.schoolId))
      .returning();
    if (!row) throw new Error("not_connected");
    await tx.insert(auditLogs).values({
      schoolId: ctx.schoolId,
      actorUserId: ctx.actorUserId,
      action: enabled ? "aldia.enabled" : "aldia.disabled",
      entity: "school",
      entityId: ctx.schoolId,
      data: { startsOn: row.startsOn },
    });
    return row;
  });
}

/** ¿AlDía lleva los cobros de esta escuela? */
export async function isEnabled(database: Database, schoolId: string): Promise<boolean> {
  return (await getLink(database, schoolId))?.enabled ?? false;
}

// ---------------------------------------------------------------------------
// Sincronización: planes, personas y matrículas
// ---------------------------------------------------------------------------

type EnrollmentRow = {
  id: string;
  athleteId: string;
  feePlanId: string;
  status: string;
  startDate: string;
  discountPercent: number;
  monthlyAmount: number;
  createdAt: Date;
};

async function loadSchoolData(database: Database, schoolId: string) {
  return runInTenant(database, { schoolId }, async (tx) => {
    const [school] = await tx.select({ settings: schools.settings }).from(schools).where(eq(schools.id, schoolId));
    const plans = await tx.select().from(feePlans);
    const enrolls: EnrollmentRow[] = await tx
      .select({
        id: enrollments.id,
        athleteId: enrollments.athleteId,
        feePlanId: enrollments.feePlanId,
        status: enrollments.status,
        startDate: enrollments.startDate,
        discountPercent: enrollments.discountPercent,
        monthlyAmount: feePlans.monthlyAmount,
        createdAt: enrollments.createdAt,
      })
      .from(enrollments)
      .innerJoin(feePlans, eq(feePlans.id, enrollments.feePlanId));
    const payers = await tx
      .select({ athleteId: athleteGuardians.athleteId, guardian: guardians })
      .from(athleteGuardians)
      .innerJoin(guardians, eq(guardians.id, athleteGuardians.guardianId))
      .where(eq(athleteGuardians.isPayer, true));
    const people = await tx
      .select({ id: athletes.id, firstName: athletes.firstName, lastName: athletes.lastName, birthDate: athletes.birthDate, phone: athletes.phone, email: athletes.email })
      .from(athletes);
    const states = await tx.select().from(aldiaStates);
    return {
      policy: readBillingPolicy(school?.settings?.billing),
      plans,
      enrollments: enrolls,
      payerOf: new Map(payers.map((p) => [p.athleteId, p.guardian])),
      athletes: new Map(people.map((p) => [p.id, p])),
      states: new Map(states.map((s) => [s.enrollmentId, s])),
    };
  });
}

function isMinor(birthDate: string, today: IsoDate) {
  return addMonths(birthDate, 18 * 12) > today;
}

/**
 * Mensualidad de cada matrícula vigente con los descuentos de Podium: el particular de la matrícula y el de
 * hermanos por responsable de pago (paga completo el de mayor valor). Pronto pago y recargo por mora no
 * pasan a AlDía todavía.
 */
export function enrollmentPrices(
  rows: Pick<EnrollmentRow, "id" | "athleteId" | "monthlyAmount" | "discountPercent">[],
  payerOf: (athleteId: string) => string | undefined,
  policy: BillingPolicy,
): Map<string, number> {
  const byPayer = new Map<string, typeof rows>();
  for (const r of rows) {
    const p = payerOf(r.athleteId);
    if (!p) continue;
    byPayer.set(p, [...(byPayer.get(p) ?? []), r]);
  }
  const prices = new Map<string, number>();
  for (const list of byPayer.values()) {
    const lines = monthlyChargeLines(
      list.map((r) => ({ label: r.id, amount: Math.round((r.monthlyAmount * (100 - r.discountPercent)) / 100) })),
      policy,
    );
    lines.forEach((l, i) => prices.set(list[i].id, l.total));
  }
  return prices;
}

export type SyncResult = { plans: number; created: number; cancelled: number; skipped: number; errors: string[] };

/**
 * Lleva a AlDía los planes y las matrículas de la escuela. Es idempotente (referencias externas) y se corre
 * al migrar, después de cada matrícula o retiro y en el proceso diario, para reparar lo que haya fallado.
 */
export async function syncSchool(
  database: Database,
  client: AlDiaClient,
  schoolId: string,
  today: IsoDate,
  opts: { enrollmentIds?: string[] } = {},
): Promise<SyncResult> {
  const link = await getLink(database, schoolId);
  if (!link) throw new Error("not_connected");
  const biz = client.business(link.businessId);
  const data = await loadSchoolData(database, schoolId);
  const result: SyncResult = { plans: 0, created: 0, cancelled: 0, skipped: 0, errors: [] };

  // Planes: uno por tarifa de Podium.
  const remotePlans = new Map((await biz.plans.list()).flatMap((p) => p.external_refs.map((r) => [r.id, p] as const)));
  const planIds = new Map<string, string>();
  for (const fp of data.plans) {
    let plan = remotePlans.get(ref.feePlan(fp.id));
    if (!plan) {
      plan = await biz.plans.create({ name: fp.name, price: fp.monthlyAmount, external_ref: ref.feePlan(fp.id) }, `plan:${fp.id}`);
      result.plans++;
    } else if (plan.price !== fp.monthlyAmount || plan.name !== fp.name || plan.active !== fp.active) {
      plan = await biz.plans.update(plan.id, { name: fp.name, price: fp.monthlyAmount, active: fp.active });
    }
    planIds.set(fp.id, plan.id);
  }

  const current = data.enrollments.filter((e) => e.status === "ACTIVE");
  const prices = enrollmentPrices(current, (a) => data.payerOf.get(a)?.id, data.policy);
  const scope = (id: string) => !opts.enrollmentIds || opts.enrollmentIds.includes(id);

  for (const e of current.filter((x) => scope(x.id))) {
    try {
      const guardian = data.payerOf.get(e.athleteId);
      const athlete = data.athletes.get(e.athleteId);
      if (!guardian || !athlete) {
        result.skipped++;
        continue;
      }
      const holder = await biz.people.create(
        { first_name: guardian.firstName, last_name: guardian.lastName, phone: guardian.phone, email: guardian.email, external_ref: ref.guardian(guardian.id) },
        `person:${ref.guardian(guardian.id)}`,
      );
      const beneficiary = await biz.people.create(
        {
          first_name: athlete.firstName,
          last_name: athlete.lastName,
          birth_date: athlete.birthDate,
          is_minor: isMinor(athlete.birthDate, today),
          external_ref: ref.athlete(athlete.id),
        },
        `person:${ref.athlete(athlete.id)}`,
      );
      const startMonth = `${e.startDate.slice(0, 7)}-01`;
      const startsOn = startMonth > link.startsOn ? startMonth : link.startsOn;
      const sub = await biz.subscriptions.create(
        {
          holder: { id: holder.id },
          beneficiaries: [{ id: beneficiary.id }],
          plan: { id: planIds.get(e.feePlanId)! },
          price: prices.get(e.id),
          starts_on: startsOn,
          external_ref: ref.enrollment(e.id),
        },
        `sub:${e.id}`,
      );
      if (!data.states.has(e.id)) result.created++;
      await saveState(database, schoolId, { enrollmentId: e.id, athleteId: e.athleteId, subscriptionId: sub.id, status: sub.status, price: sub.price, paidThrough: sub.paid_through, at: new Date(0) });
    } catch (err) {
      result.errors.push(`${e.id}: ${err instanceof AlDiaApiError ? `${err.code} ${err.message}` : (err as Error).message}`);
    }
  }

  // Retiros y descartes: se cancela la suscripción.
  for (const e of data.enrollments.filter((x) => ["WITHDRAWN", "DISCARDED"].includes(x.status) && scope(x.id))) {
    const state = data.states.get(e.id);
    if (!state || state.status === "cancelled") continue;
    try {
      const sub = await biz.subscriptions.cancel(state.subscriptionId, e.status === "WITHDRAWN" ? "Retiro del alumno en Podium" : "Matrícula descartada en Podium");
      await saveState(database, schoolId, { enrollmentId: e.id, athleteId: e.athleteId, subscriptionId: sub.id, status: sub.status, price: sub.price, paidThrough: sub.paid_through, at: new Date() });
      result.cancelled++;
    } catch (err) {
      result.errors.push(`${e.id}: ${(err as Error).message}`);
    }
  }

  await runInTenant(database, { schoolId }, (tx) =>
    tx
      .update(aldiaLinks)
      .set({ lastSyncAt: new Date(), lastSyncError: result.errors.length ? result.errors.slice(0, 5).join("\n") : null })
      .where(eq(aldiaLinks.schoolId, schoolId)),
  );
  return result;
}

type StateInput = {
  enrollmentId: string;
  athleteId: string;
  subscriptionId: string;
  status: string;
  price: number;
  paidThrough: string | null;
  at: Date;
};

/** Guarda el estado si es más nuevo que el que hay (los webhooks pueden llegar en desorden). */
async function saveState(database: Database, schoolId: string, s: StateInput) {
  await runInTenant(database, { schoolId }, async (tx) => {
    const [cur] = await tx.select().from(aldiaStates).where(eq(aldiaStates.enrollmentId, s.enrollmentId));
    if (cur && cur.eventAt > s.at && s.at.getTime() !== 0) return;
    const values = { status: s.status, price: s.price, paidThrough: s.paidThrough, subscriptionId: s.subscriptionId, updatedAt: new Date() };
    if (cur) {
      // La sincronización (at = 0) solo completa datos; el estado lo mandan los eventos más nuevos.
      if (s.at.getTime() === 0 && cur.eventAt.getTime() > 0) return;
      await tx.update(aldiaStates).set({ ...values, eventAt: s.at.getTime() === 0 ? cur.eventAt : s.at }).where(eq(aldiaStates.enrollmentId, s.enrollmentId));
    } else {
      await tx.insert(aldiaStates).values({ ...values, enrollmentId: s.enrollmentId, schoolId, athleteId: s.athleteId, eventAt: s.at });
    }
  });
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/** Escuela conectada a un negocio de AlDía (función de la base de datos, sin abrir otras escuelas). */
export async function schoolForBusiness(database: Database, businessId: string): Promise<string | null> {
  const rows = await database.execute<{ school_id: string | null }>(
    sql`select aldia_school_for_business(${businessId}::uuid) as school_id`,
  );
  return rows[0]?.school_id ?? null;
}

/**
 * Aplica un evento de AlDía. Repetidos se ignoran; los eventos de una suscripción solo actualizan su matrícula.
 * Devuelve si hizo algo.
 */
export async function handleEvent(database: Database, event: AlDiaEvent): Promise<"applied" | "duplicate" | "ignored"> {
  const schoolId = await schoolForBusiness(database, event.business_id);
  if (!schoolId) return "ignored";
  const fresh = await runInTenant(database, { schoolId }, async (tx) => {
    const inserted = await tx
      .insert(aldiaEvents)
      .values({ eventId: event.id, schoolId, type: event.type })
      .onConflictDoNothing()
      .returning();
    return inserted.length > 0;
  });
  if (!fresh) return "duplicate";
  const at = new Date(event.created_at);
  switch (event.type) {
    case "subscription.status_changed":
    case "subscription.renewed": {
      const subId = event.data.subscription_id;
      const [state] = await runInTenant(database, { schoolId }, (tx) =>
        tx.select().from(aldiaStates).where(eq(aldiaStates.subscriptionId, subId)),
      );
      if (!state) return "ignored";
      await saveState(database, schoolId, {
        ...state,
        status: event.type === "subscription.status_changed" ? event.data.to : state.status,
        paidThrough: event.data.paid_through,
        at,
      });
      return "applied";
    }
    case "payment.verified":
    case "payment.voided": {
      await mirrorPayment(database, schoolId, event.data.payment, null);
      return "applied";
    }
    case "connection.revoked": {
      await runInTenant(database, { schoolId }, (tx) =>
        tx.update(aldiaLinks).set({ enabled: false, lastSyncError: "AlDía revocó la conexión", updatedAt: new Date() }).where(eq(aldiaLinks.schoolId, schoolId)),
      );
      return "applied";
    }
    default:
      return "ignored";
  }
}

// ---------------------------------------------------------------------------
// Pagos y estado
// ---------------------------------------------------------------------------

/** Espejo local del pago de AlDía. El acudiente solo se conoce si el pago se registró desde Podium. */
async function mirrorPayment(database: Database, schoolId: string, p: Payment, recordedBy: string | null, guardianId: string | null = null) {
  await runInTenant(database, { schoolId }, async (tx) => {
    await tx
      .insert(aldiaPayments)
      .values({
        aldiaPaymentId: p.id,
        schoolId,
        guardianId,
        amount: p.amount,
        channel: p.channel,
        receivedOn: p.received_on,
        receiptNumber: p.receipt_number,
        status: p.status,
        recordedByUserId: recordedBy,
      })
      .onConflictDoUpdate({ target: aldiaPayments.aldiaPaymentId, set: { status: p.status, updatedAt: new Date() } });
  });
}

const METHOD_TO_CHANNEL = { CASH: "cash", TRANSFER: "transfer", DEPOSIT: "transfer", CARD: "card" } as const;

export type AldiaPaymentResult =
  | { ok: true; route: "aldia"; paymentId: string; receiptNumber: number; applied: number; credit: number }
  | { ok: true; route: "podium" }
  | { ok: false; error: "not_connected" | "aldia_error"; message?: string };

/**
 * Decide a dónde va un pago de una escuela migrada: si el acudiente tiene cuentas de Podium abiertas (lo
 * facturado antes de migrar), el pago se queda en Podium; si no, se registra en AlDía. La clave de
 * idempotencia la da quien llama (por ejemplo, el id del formulario) para que un doble clic no cobre dos veces.
 */
export async function routeManualPayment(
  database: Database,
  client: AlDiaClient,
  ctx: Ctx,
  input: { guardianId: string; amount: number; paidOn: IsoDate; method: keyof typeof METHOD_TO_CHANNEL; reference: string | null },
  idempotencyKey: string,
): Promise<AldiaPaymentResult> {
  const link = await getLink(database, ctx.schoolId);
  if (!link?.enabled) return { ok: true, route: "podium" };
  const legacy = await runInTenant(database, { schoolId: ctx.schoolId }, (tx) =>
    tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.guardianId, input.guardianId), inArray(invoices.status, ["PENDING", "PARTIAL"])))
      .limit(1),
  );
  if (legacy.length) return { ok: true, route: "podium" };
  try {
    const p = await client.business(link.businessId).payments.create(
      {
        holder: { external_ref: ref.guardian(input.guardianId) },
        amount: input.amount,
        channel: METHOD_TO_CHANNEL[input.method],
        method_ref: input.reference,
        received_on: input.paidOn,
      },
      `podium:${idempotencyKey}`,
    );
    await mirrorPayment(database, ctx.schoolId, p, ctx.actorUserId, input.guardianId);
    const applied = p.allocations.reduce((s, a) => s + a.amount, 0);
    return { ok: true, route: "aldia", paymentId: p.id, receiptNumber: p.receipt_number, applied, credit: p.unapplied };
  } catch (err) {
    return { ok: false, error: "aldia_error", message: err instanceof Error ? err.message : String(err) };
  }
}

/** "Al día / en mora" según AlDía para las matrículas migradas (ADM-43). */
export function aldiaOverdueByAthlete(database: Database, schoolId: string, athleteIds: string[]) {
  return runInTenant(database, { schoolId }, async (tx) => {
    const result = new Map<string, boolean>();
    if (!athleteIds.length) return result;
    const rows = await tx.select().from(aldiaStates).where(inArray(aldiaStates.athleteId, athleteIds));
    for (const r of rows) {
      if (r.status === "cancelled") continue;
      result.set(r.athleteId, (result.get(r.athleteId) ?? false) || OVERDUE_STATUSES.has(r.status));
    }
    return result;
  });
}

