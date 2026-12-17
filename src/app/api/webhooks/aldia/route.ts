import { db } from "@/db/client";
import { handleEvent } from "@/modules/aldia/aldia";
import { aldiaWebhookSecrets } from "@/modules/aldia/config";
import { verifyWebhook, WebhookSignatureError } from "@/modules/aldia/sdk";

/** Eventos de AlDía (#84): estado de las suscripciones y pagos de las escuelas migradas. */
export async function POST(request: Request) {
  const secrets = aldiaWebhookSecrets();
  if (!secrets.length) return Response.json({ error: "not_configured" }, { status: 503 });
  const body = await request.text();
  try {
    const event = await verifyWebhook(body, request.headers.get("aldia-signature"), secrets);
    const result = await handleEvent(db, event);
    return Response.json({ ok: true, result });
  } catch (err) {
    if (err instanceof WebhookSignatureError) return Response.json({ error: "invalid_signature" }, { status: 400 });
    console.error("[aldia] webhook", err instanceof Error ? err.message : err);
    // 500: AlDía reintenta con espera creciente.
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
