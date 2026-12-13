import { env } from "../env.js";
import { signPayment, type Lead } from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import { PROVIDER_TITLE, type Payment, type Provider } from "../domain/payment.js";
import { clickCreds, isDemo, isDemoRef, paymeCreds } from "./demo.js";

export type PaymentEvent = (payment: Payment, event: "paid" | "cancelled") => Promise<void>;

/** Какие способы оплаты включены: те, для которых в .env есть ключи. */
export function enabledProviders(): Provider[] {
  const list: Provider[] = [];
  if (env.STRIPE_SECRET_KEY) list.push("stripe");
  if (paymeCreds()) list.push("payme");
  if (clickCreds()) list.push("click");
  return list;
}

/** Название способа оплаты для людей; у имитации — с пометкой. */
export function providerLabel(provider: Provider): string {
  return isDemo(provider) ? `${PROVIDER_TITLE[provider]} (имитация)` : PROVIDER_TITLE[provider];
}

/** Чем оплачен счёт: «Payme», «Click (имитация)» и т. п. */
export function paidVia(payment: Pick<Payment, "provider" | "providerRef">): string | null {
  if (!payment.provider) return null;
  const title = PROVIDER_TITLE[payment.provider];
  return isDemoRef(payment.providerRef) ? `${title} (имитация)` : title;
}

export function payPath(payment: Pick<Payment, "id">): string {
  return `/api/pay/${payment.id}/${signPayment(payment.id, env.DEEPLINK_SECRET)}`;
}

export function payPageUrl(base: string, payment: Pick<Payment, "id">): string {
  return `${base.replace(/\/$/, "")}${payPath(payment)}`;
}

export async function createInvoice(
  store: Store,
  leadId: number,
  amount: number,
  description: string,
): Promise<{ ok: true; payment: Payment; lead: Lead } | { ok: false; error: string }> {
  const lead = await store.get(leadId);
  if (!lead) return { ok: false, error: `Заявку #${leadId} не нашли.` };
  if (lead.status === "spam") return { ok: false, error: `Заявка #${leadId} помечена как спам — счёт не выставлен.` };
  const payment: Payment = {
    id: await store.nextPaymentId(),
    leadId,
    amount,
    description: description.slice(0, 200),
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  await store.createPayment(payment);
  return { ok: true, payment, lead };
}

/**
 * Отмечает счёт оплаченным. Возвращает changed=false, если он уже был оплачен:
 * платёжные системы повторяют уведомления, и второй раз сообщать об оплате не нужно.
 */
export async function markPaid(
  store: Store,
  paymentId: number,
  provider: Provider,
  ref: string,
): Promise<{ payment: Payment | undefined; changed: boolean }> {
  let changed = false;
  const payment = await store.updatePayment(paymentId, (row) => {
    if (row.status === "paid") return;
    row.status = "paid";
    row.paidAt = new Date().toISOString();
    row.provider = provider;
    row.providerRef = ref;
    changed = true;
  });
  return { payment, changed };
}

/** Оплата отменена платёжной системой уже после проведения (возврат). Счёт снова можно оплатить. */
export async function markRefunded(store: Store, paymentId: number, ref: string): Promise<Payment | undefined> {
  return store.updatePayment(paymentId, (row) => {
    if (row.status === "paid" && row.providerRef === ref) {
      row.status = "pending";
      row.paidAt = undefined;
      row.providerRef = undefined;
    }
  });
}
