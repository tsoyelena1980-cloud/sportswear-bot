import { createHmac } from "node:crypto";
import { env } from "../env.js";
import { safeEqual } from "../domain/lead.js";
import type { Payment } from "../domain/payment.js";

const API = "https://api.stripe.com/v1";

async function stripe<T>(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<T> {
  if (!env.STRIPE_SECRET_KEY) throw new Error("Stripe не настроен");
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const body = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(`Stripe: ${body.error?.message ?? res.status}`);
  return body;
}

/** Сумма для Stripe в минимальных единицах (центах/тийинах) с учётом тестового курса. */
export function stripeAmount(amountSum: number): { currency: string; minor: number; label: string } {
  const currency = env.STRIPE_CURRENCY;
  if (currency === "uzs") {
    return { currency, minor: amountSum * 100, label: "" };
  }
  const minor = Math.max(50, Math.round((amountSum / env.STRIPE_RATE) * 100));
  const sign = currency === "usd" ? "$" : "€";
  return { currency, minor, label: `${sign}${(minor / 100).toFixed(2)}` };
}

export type StripeSession = {
  id: string;
  url: string | null;
  payment_status: "paid" | "unpaid" | "no_payment_required";
  status: "open" | "complete" | "expired";
  metadata?: Record<string, string>;
};

export async function createCheckout(payment: Payment, pageUrl: string): Promise<StripeSession> {
  const { currency, minor } = stripeAmount(payment.amount);
  if (minor > 99_999_999) {
    throw new Error("Сумма слишком большая для Stripe в сумах. Поставьте STRIPE_CURRENCY=usd.");
  }
  const form: Record<string, string> = {
    mode: "payment",
    locale: "auto",
    success_url: `${pageUrl}/done?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: pageUrl,
    client_reference_id: String(payment.id),
    "metadata[payment_id]": String(payment.id),
    "payment_intent_data[metadata][payment_id]": String(payment.id),
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": currency,
    "line_items[0][price_data][unit_amount]": String(minor),
    "line_items[0][price_data][product_data][name]": `Счёт #${payment.id} — спортивная экипировка`,
  };
  if (payment.description) form["line_items[0][price_data][product_data][description]"] = payment.description;
  return stripe<StripeSession>("POST", "/checkout/sessions", form);
}

export function getCheckout(sessionId: string): Promise<StripeSession> {
  return stripe<StripeSession>("GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`);
}

/** Проверка подписи webhook: https://docs.stripe.com/webhooks#verify-manually */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, now = Date.now()): boolean {
  if (!header) return false;
  const parts = header.split(",").map((part) => part.trim().split("="));
  const timestamp = parts.find(([k]) => k === "t")?.[1];
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!timestamp || !signatures.length) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 5 * 60) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return signatures.some((sig) => safeEqual(sig, expected));
}
