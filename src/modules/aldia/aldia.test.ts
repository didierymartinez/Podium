import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runInTenant } from "@/db/rls";
import { enrollments } from "@/db/schema";
import { listGuardians } from "@/modules/athletes/guardians";
import { changeEnrollmentStatus } from "@/modules/athletes/athletes";
import { athleteBillingStatus } from "@/modules/billing/statement";
import { DEFAULT_BILLING_POLICY } from "@/modules/billing/policy";
import { connectTestDb, testDatabaseUrl } from "@/test/db";
import { randomMobile, schoolFixture } from "@/test/fixtures";
import {
  aldiaPolicy,
  connectSchool,
  enrollmentPrices,
  getLink,
  handleEvent,
  nextPeriodStart,
  ref,
  routeManualPayment,
  setEnabled,
  syncSchool,
} from "./aldia";
import { AlDiaClient, type AlDiaEvent } from "./sdk";

describe("traducción de la política de Podium a AlDía", () => {
  it("AlDía cobra desde el mes siguiente", () => {
    expect(nextPeriodStart("2026-12-16")).toBe("2027-01-01");
    expect(nextPeriodStart("2027-01-31")).toBe("2027-02-01");
  });

  it("la gracia cubre hasta el día de vencimiento más los días de mora tolerados", () => {
    expect(aldiaPolicy({ ...DEFAULT_BILLING_POLICY, dueDay: 10, overdueAfterDays: 0 })).toEqual({
      grace_days: 9,
      expiring_days: 5,
      overdue_mode: "warn",
    });
    expect(aldiaPolicy({ ...DEFAULT_BILLING_POLICY, dueDay: 28, overdueAfterDays: 90 }).grace_days).toBe(60);
  });

  it("aplica el descuento particular y el de hermanos por responsable de pago", () => {
    const policy = { ...DEFAULT_BILLING_POLICY, siblingDiscount: { type: "percent" as const, value: 10 } };
    const prices = enrollmentPrices(
      [
        { id: "e1", athleteId: "sofia", monthlyAmount: 180_000, discountPercent: 0 },
        { id: "e2", athleteId: "tomas", monthlyAmount: 120_000, discountPercent: 0 },
        { id: "e3", athleteId: "otro", monthlyAmount: 120_000, discountPercent: 50 },
      ],
      (a) => (a === "otro" ? "g2" : "g1"),
      policy,
    );
    expect(Object.fromEntries(prices)).toEqual({ e1: 180_000, e2: 108_000, e3: 60_000 });
  });
});

/**
 * Integración real contra una API de AlDía (por ejemplo `pnpm --filter @aldia/web start` del repositorio
 * de AlDía) con una credencial de la app `podium`. Sin estas variables se omite.
 */
const aldiaUrl = process.env.ALDIA_TEST_URL;
describe.skipIf(!testDatabaseUrl || !aldiaUrl)("escuela migrada a AlDía (integración)", () => {
  let conn: ReturnType<typeof connectTestDb>;
  let client: AlDiaClient;
  beforeAll(() => {
    conn = connectTestDb();
    client = new AlDiaClient({
      baseUrl: aldiaUrl!,
      clientId: process.env.ALDIA_TEST_CLIENT_ID!,
      clientSecret: process.env.ALDIA_TEST_CLIENT_SECRET!,
    });
  });
  afterAll(() => conn.close());

  it("conecta, sincroniza, cobra en AlDía y marca la mora por evento", async () => {
    const f = await schoolFixture(conn.db, "Club AlDía");
    const phone = randomMobile("30");
    const sofia = await f.athlete("Sofía", { guardianPhone: phone, startDate: "2026-09-01" });
    await f.athlete("Tomás", { guardianPhone: phone, startDate: "2026-09-01" });
    const [laura] = await listGuardians(conn.db, f.ctx.schoolId);

    const link = await connectSchool(conn.db, client, f.ctx, "2026-12-16");
    expect(link.startsOn).toBe("2027-01-01");
    expect((await connectSchool(conn.db, client, f.ctx, "2026-12-16")).businessId).toBe(link.businessId);

    const first = await syncSchool(conn.db, client, f.ctx.schoolId, "2026-12-16");
    expect(first).toMatchObject({ created: 2, errors: [] });
    expect(await syncSchool(conn.db, client, f.ctx.schoolId, "2026-12-16")).toMatchObject({ created: 0, errors: [] });

    const biz = client.business(link.businessId);
    const subs = await biz.subscriptions.list();
    expect(subs).toHaveLength(2);
    expect(subs.every((s) => s.starts_on === "2027-01-01" && s.status === "pending_payment")).toBe(true);
    const holder = await biz.people.findByRef(ref.guardian(laura.id));
    expect(holder?.first_name).toBeTruthy();

    // Sin bandera, los pagos siguen en Podium.
    const before = await routeManualPayment(
      conn.db,
      client,
      f.ctx,
      { guardianId: laura.id, amount: 1000, paidOn: "2026-12-16", method: "CASH", reference: null },
      "x",
    );
    expect(before).toEqual({ ok: true, route: "podium" });

    await setEnabled(conn.db, f.ctx, true);
    const paid = await routeManualPayment(
      conn.db,
      client,
      f.ctx,
      { guardianId: laura.id, amount: 200_000, paidOn: "2026-12-16", method: "CASH", reference: null },
      crypto.randomUUID(),
    );
    expect(paid).toMatchObject({ ok: true, route: "aldia", applied: 200_000 });

    // El webhook de AlDía cambia el estado; repetido no hace nada.
    const sub = subs.find((s) => s.external_refs.some((r) => r.id.startsWith("e:")))!;
    const event = {
      id: crypto.randomUUID(),
      type: "subscription.status_changed",
      created_at: new Date().toISOString(),
      business_id: link.businessId,
      external_business_id: f.ctx.schoolId,
      data: { subscription_id: sub.id, from: "active", to: "grace", paid_through: "2027-01-31" },
    } as AlDiaEvent;
    expect(await handleEvent(conn.db, event)).toBe("applied");
    expect(await handleEvent(conn.db, event)).toBe("duplicate");
    const athleteOf = sub.beneficiary_ids[0];
    const person = await biz.people.get(athleteOf);
    const athleteId = person.external_refs[0].id.slice(2);
    const status = await athleteBillingStatus(conn.db, f.ctx.schoolId, [athleteId, sofia], "2027-02-03");
    expect(status.get(athleteId)?.overdue).toBe(true);

    // Un evento viejo que llega tarde no pisa el estado.
    await handleEvent(conn.db, { ...event, id: crypto.randomUUID(), created_at: "2020-01-01T00:00:00Z", data: { ...event.data, to: "active" } } as AlDiaEvent);
    expect((await athleteBillingStatus(conn.db, f.ctx.schoolId, [athleteId], "2027-02-03")).get(athleteId)?.overdue).toBe(true);

    // Retiro en Podium: la suscripción se cancela en AlDía.
    const [enr] = await runInTenant(conn.db, { schoolId: f.ctx.schoolId }, (tx) =>
      tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.athleteId, sofia)),
    );
    await changeEnrollmentStatus(conn.db, f.ctx, enr.id, { to: "WITHDRAWN", date: "2026-12-16", reason: "SCHEDULE", notes: null });
    expect(await syncSchool(conn.db, client, f.ctx.schoolId, "2026-12-16")).toMatchObject({ cancelled: 1 });
    expect((await biz.subscriptions.list({ external_ref: ref.enrollment(enr.id) }))[0].status).toBe("cancelled");

    // Vuelta atrás.
    await setEnabled(conn.db, f.ctx, false);
    expect((await getLink(conn.db, f.ctx.schoolId))?.enabled).toBe(false);
  });
});
