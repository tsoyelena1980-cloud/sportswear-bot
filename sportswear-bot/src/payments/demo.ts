import { createHmac, randomBytes } from "node:crypto";
import { env } from "../env.js";
import type { Store } from "../domain/store.js";
import type { Payment } from "../domain/payment.js";
import type { PaymentEvent } from "./service.js";

/**
 * Имитация Payme и Click (DEMO_PAYMENTS=1) для систем, у которых нет ключей.
 * Демо-страница отправляет в наши обработчики handlePayme и handleClick те же запросы,
 * что прислали бы настоящие Payme и Click, с подписью демо-ключом. Деньги не списываются.
 */

export type DemoProvider = "payme" | "click";
export type DemoOutcome = "pay" | "decline";

/** Номера транзакций имитации начинаются с этого префикса: по нему видно, что оплата не настоящая. */
export const DEMO_REF_PREFIX = "demo";

const derive = (label: string) => createHmac("sha256", env.DEEPLINK_SECRET).update(`demo-payments:${label}`).digest("hex");

export type PaymeCreds = { merchantId: string; key: string; demo: boolean };
export type ClickCreds = { serviceId: number; merchantId: number; secret: string; demo: boolean };

export function paymeCreds(): PaymeCreds | null {
  if (env.PAYME_MERCHANT_ID && env.PAYME_KEY) return { merchantId: env.PAYME_MERCHANT_ID, key: env.PAYME_KEY, demo: false };
  if (env.DEMO_PAYMENTS) return { merchantId: derive("payme-id").slice(0, 24), key: derive("payme-key"), demo: true };
  return null;
}

export function clickCreds(): ClickCreds | null {
  if (env.CLICK_SERVICE_ID && env.CLICK_MERCHANT_ID && env.CLICK_SECRET_KEY) {
    return { serviceId: env.CLICK_SERVICE_ID, merchantId: env.CLICK_MERCHANT_ID, secret: env.CLICK_SECRET_KEY, demo: false };
  }
  if (env.DEMO_PAYMENTS) return { serviceId: 1, merchantId: 1, secret: derive("click-secret"), demo: true };
  return null;
}

export function isDemo(provider: string): provider is DemoProvider {
  if (provider === "payme") return paymeCreds()?.demo === true;
  if (provider === "click") return clickCreds()?.demo === true;
  return false;
}

export function isDemoRef(ref: string | undefined): boolean {
  return Boolean(ref?.startsWith(DEMO_REF_PREFIX));
}

type Handlers = {
  payme: (body: string, auth: string | undefined, store: Store, onEvent: PaymentEvent) => Promise<Record<string, unknown>>;
  click: (
    stage: "prepare" | "complete",
    params: Record<string, string>,
    store: Store,
    onEvent: PaymentEvent,
  ) => Promise<Record<string, unknown>>;
  clickSign: (params: Record<string, string>, secret: string) => string;
};

export type DemoResult = { ok: true } | { ok: false; error: string };

/** Проводит платёж (или отказ банка) так, как это сделал бы Payme или Click. */
export async function runDemo(
  provider: DemoProvider,
  outcome: DemoOutcome,
  payment: Payment,
  store: Store,
  onEvent: PaymentEvent,
  handlers: Handlers,
): Promise<DemoResult> {
  return provider === "payme"
    ? demoPayme(outcome, payment, store, onEvent, handlers)
    : demoClick(outcome, payment, store, onEvent, handlers);
}

async function demoPayme(
  outcome: DemoOutcome,
  payment: Payment,
  store: Store,
  onEvent: PaymentEvent,
  { payme }: Handlers,
): Promise<DemoResult> {
  const creds = paymeCreds();
  if (!creds?.demo) return { ok: false, error: "Имитация Payme выключена." };
  const auth = `Basic ${Buffer.from(`Paycom:${creds.key}`).toString("base64")}`;
  const txId = `${DEMO_REF_PREFIX}${randomBytes(10).toString("hex")}`;
  const amount = payment.amount * 100;
  const account = { order_id: String(payment.id) };
  let rpcId = 0;
  const call = async (method: string, params: Record<string, unknown>) => {
    const res = await payme(JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }), auth, store, onEvent);
    const error = res.error as { message?: { ru?: string } } | undefined;
    if (error) throw new Error(error.message?.ru ?? "Ошибка Payme");
    return res.result;
  };
  try {
    await call("CheckPerformTransaction", { amount, account });
    await call("CreateTransaction", { id: txId, time: Date.now(), amount, account });
    if (outcome === "pay") await call("PerformTransaction", { id: txId });
    // Отказ банка: Payme отменяет созданную транзакцию (причина 5 — ошибка при проведении).
    else await call("CancelTransaction", { id: txId, reason: 5 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function signTime(date = new Date()): string {
  // Click присылает время по Ташкенту в виде «2026-12-13 10:46:38».
  const t = new Date(date.getTime() + 5 * 60 * 60 * 1000);
  return t.toISOString().replace("T", " ").slice(0, 19);
}

async function demoClick(
  outcome: DemoOutcome,
  payment: Payment,
  store: Store,
  onEvent: PaymentEvent,
  { click, clickSign }: Handlers,
): Promise<DemoResult> {
  const creds = clickCreds();
  if (!creds?.demo) return { ok: false, error: "Имитация Click выключена." };
  const base: Record<string, string> = {
    click_trans_id: `${DEMO_REF_PREFIX}${randomBytes(6).toString("hex")}`,
    service_id: String(creds.serviceId),
    click_paydoc_id: String(Date.now()),
    merchant_trans_id: String(payment.id),
    amount: String(payment.amount),
    error: "0",
    error_note: "Success",
    sign_time: signTime(),
  };
  const send = async (stage: "prepare" | "complete", extra: Record<string, string>) => {
    const params = { ...base, ...extra };
    params.sign_string = clickSign(params, creds.secret);
    const res = await click(stage, params, store, onEvent);
    if (Number(res.error) !== 0) throw new Error(String(res.error_note ?? "Ошибка Click"));
    return res;
  };
  try {
    const prepared = await send("prepare", { action: "0" });
    const prepareId = String(prepared.merchant_prepare_id);
    if (outcome === "pay") {
      await send("complete", { action: "1", merchant_prepare_id: prepareId });
      return { ok: true };
    }
    // Отказ банка: Click сообщает об ошибке списания (-5017 — недостаточно средств).
    const params: Record<string, string> = { ...base, action: "1", merchant_prepare_id: prepareId, error: "-5017", error_note: "Insufficient funds" };
    params.sign_string = clickSign(params, creds.secret);
    await click("complete", params, store, onEvent);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
