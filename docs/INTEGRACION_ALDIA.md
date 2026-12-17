# Integración con AlDía

> Issue #84 · Épica #9. AlDía es el servicio de suscripciones compartido con GymRat ([ADR-0010 y ADR-0011 de AlDía](https://github.com/didierymartinez/aldia/tree/main/docs/adr)).

Podium es una **app de plataforma** de AlDía: cada escuela conectada es un negocio de AlDía. Con la bandera de la escuela encendida, AlDía genera las mensualidades, verifica los pagos y decide "al día / en mora". Podium sigue con la actividad (grupos, asistencia, evaluaciones, competencias) y con lo que facturó antes de migrar.

Esto cambia una regla de [PLAN.md](PLAN.md) ("nada de microservicios"): los cobros quedan en un servicio aparte, en Railway, porque los comparten Podium, GymRat y los negocios que compran AlDía directo.

## Qué hace cada lado

| Momento | Podium | AlDía |
|---|---|---|
| Conectar la escuela | `pnpm aldia connect <slug>` | Crea el negocio y la conexión (`POST /v1/platform/businesses`) |
| Tarifas | Siguen en Podium | Un plan por tarifa (`fee:<id>`) |
| Matrícula activa | Igual que hoy; después de responder sincroniza la matrícula | Acudiente responsable de pago = titular (`g:<id>`), alumno = beneficiario (`a:<id>`), suscripción por matrícula (`e:<id>`) con el descuento particular y el de hermanos |
| Retiro o descarte | Igual que hoy | Cancela la suscripción |
| Mensualidades | No genera desde `startsOn` (el mes siguiente a conectar) | Genera la cuota de cada periodo |
| Pago en caja | Si el acudiente debe cuentas de Podium, el pago va a Podium; si no, a AlDía | Aplica el pago, numera el recibo y avisa `payment.verified` |
| "Al día / en mora" | Junta lo de Podium con el estado de AlDía (`aldia_states`) | Avisa `subscription.status_changed` |
| Proceso diario | Tarea `aldiaSynced`: repara lo que no se sincronizó | Su propio proceso diario |

## Migrar una escuela

```bash
pnpm aldia webhook https://<podium>/api/webhooks/aldia   # una vez por entorno: guarda el secreto en ALDIA_WEBHOOK_SECRETS
pnpm aldia connect <slug>                                 # aprovisiona; no cambia los cobros
pnpm aldia sync <slug>                                    # sube tarifas, personas y matrículas (se puede repetir)
pnpm aldia enable <slug> [AAAA-MM-01]                     # AlDía cobra desde ese mes
pnpm aldia disable <slug>                                 # vuelta atrás: Podium vuelve a generar las mensualidades
```

Lo facturado antes de `startsOn` se sigue cobrando en Podium hasta que se pague. Nada se borra al apagar la bandera.

## Limitaciones conocidas (cada una con su issue)

- Pronto pago y recargo por mora no pasan a AlDía; congelar una matrícula no congela la suscripción.
- Caja, cierre y reportes de Podium todavía no suman los pagos de AlDía (están en `aldia_payments`).
- El portal del acudiente y el estado de cuenta siguen mostrando solo lo de Podium.
- Pagos en línea con el Wompi de la escuela y factura electrónica con Alegra siguen en Podium.
- La vertical gimnasio (membresías y check-in) todavía no usa AlDía.
