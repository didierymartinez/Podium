import "server-only";
import { serverEnv } from "@/env";
import { AlDiaClient } from "./sdk";

let cached: AlDiaClient | null | undefined;

/** Cliente de AlDía con las credenciales de la app `podium`; `null` si no está configurado. */
export function aldiaClient(): AlDiaClient | null {
  if (cached !== undefined) return cached;
  const env = serverEnv();
  cached =
    env.ALDIA_API_URL && env.ALDIA_CLIENT_ID && env.ALDIA_CLIENT_SECRET
      ? new AlDiaClient({ baseUrl: env.ALDIA_API_URL, clientId: env.ALDIA_CLIENT_ID, clientSecret: env.ALDIA_CLIENT_SECRET })
      : null;
  return cached;
}

export function aldiaWebhookSecrets(): string[] {
  return (serverEnv().ALDIA_WEBHOOK_SECRETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
