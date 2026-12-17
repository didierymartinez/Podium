/**
 * Integración con AlDía (#84), para soporte de Podium mientras no hay pantalla en la consola.
 *
 *   pnpm aldia webhook <url>          registra el endpoint de webhooks de la app (imprime el secreto una vez)
 *   pnpm aldia connect <slug>         aprovisiona la escuela en AlDía (no cambia los cobros)
 *   pnpm aldia sync <slug>            sube tarifas, personas y matrículas vigentes (idempotente)
 *   pnpm aldia enable <slug> [desde]  AlDía cobra desde `desde` (por defecto el mes siguiente)
 *   pnpm aldia disable <slug>         vuelta atrás: Podium vuelve a generar las mensualidades
 *   pnpm aldia status <slug>
 *
 * Usa DATABASE_URL (rol de la app), MIGRATIONS_DATABASE_URL (solo para buscar la escuela por slug) y ALDIA_*.
 */
import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema";
import type { Database } from "../src/db/rls";
import { todayIn } from "../src/lib/dates";
import { connectSchool, getLink, setEnabled, syncSchool } from "../src/modules/aldia/aldia";
import { AlDiaClient } from "../src/modules/aldia/sdk";

const [cmd, arg, extra] = process.argv.slice(2);
const env = process.env;
if (!env.ALDIA_API_URL || !env.ALDIA_CLIENT_ID || !env.ALDIA_CLIENT_SECRET) {
  console.error("Faltan ALDIA_API_URL, ALDIA_CLIENT_ID o ALDIA_CLIENT_SECRET");
  process.exit(1);
}
const client = new AlDiaClient({ baseUrl: env.ALDIA_API_URL, clientId: env.ALDIA_CLIENT_ID, clientSecret: env.ALDIA_CLIENT_SECRET });
const appSql = postgres(env.DATABASE_URL!, { max: 2, prepare: false, onnotice: () => {} });
const db = drizzle(appSql, { schema }) as unknown as Database;

async function school(slug: string) {
  const admin = postgres(env.MIGRATIONS_DATABASE_URL ?? env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  const [s] = await admin<{ id: string; timezone: string }[]>`select id, timezone from schools where slug = ${slug}`;
  await admin.end();
  if (!s) throw new Error(`No existe la escuela ${slug}`);
  return s;
}

try {
  if (cmd === "webhook") {
    const ep = await client.createWebhookEndpoint(arg, [
      "subscription.status_changed",
      "subscription.renewed",
      "payment.verified",
      "payment.voided",
      "connection.revoked",
    ]);
    console.log("Guarda el secreto en ALDIA_WEBHOOK_SECRETS (no se vuelve a mostrar):");
    console.log(JSON.stringify(ep, null, 2));
  } else {
    const s = await school(arg);
    const ctx = { schoolId: s.id, actorUserId: null };
    const today = todayIn(s.timezone);
    if (cmd === "connect") console.log(await connectSchool(db, client, ctx, today));
    else if (cmd === "sync") console.log(await syncSchool(db, client, s.id, today));
    else if (cmd === "enable") console.log(await setEnabled(db, ctx, true, extra));
    else if (cmd === "disable") console.log(await setEnabled(db, ctx, false));
    else if (cmd === "status") console.log(await getLink(db, s.id));
    else {
      console.log("Comandos: webhook, connect, sync, enable, disable, status");
      process.exitCode = 1;
    }
  }
} finally {
  await appSql.end();
}
