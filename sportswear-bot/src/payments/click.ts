import { createHash } from "node:crypto";
import { safeEqual } from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import type { Payment } from "../domain/payment.js";
import { markPaid, type PaymentEvent } from "./service.js";
import { clickCreds } from "./demo.js";

/**
 * Click SHOP API: Click вызывает два наших адреса —
 *   /api/pay/click/prepare  (action=0) — проверить счёт перед списанием;
 *   /api/pay/click/complete (action=1) — списание прошло (или отменено).
 * Документация: https://docs.click.uz/click-api-request/
 */

export function clickCheckoutUrl(payment: Payment, returnUrl: string): string {
  const url = new URL("https://my.click.uz/services/pay");
  const creds = clickCreds();
  url.searchParams.set("service_id", String(creds?.serviceId ?? ""));
  url.searchParams.set("merchant_id", String(creds?.merchantId ?? ""));
  url.searchParams.set("amount", String(payment.amount));
  url.searchParams.set("transaction_param", String(payment.id));
  url.searchParams.set("return_url", returnUrl);
  return url.toString();
}

const NOTE: Record<number, string> = {
  0: "Success",
  [-1]: "SIGN CHECK FAILED!",
  [-2]: "Incorrect parameter amount",
  [-3]: "Action not found",
  [-4]: "Already paid",
  [-5]: "User does not exist",
  [-6]: "Transaction does not exist",
  [-7]: "Failed to update user",
  [-8]: "Error in request from click",
  [-9]: "Transaction cancelled",
};

export function clickSign(p: Record<string, string>, secret: string): string {
  const prepareId = p.action === "1" ? (p.merchant_prepare_id ?? "") : "";
  const source = `${p.click_trans_id}${p.service_id}${secret}${p.merchant_trans_id}${prepareId}${p.amount}${p.action}${p.sign_time}`;
  return createHash("md5").update(source).digest("hex");
}

export async function handleClick(
  stage: "prepare" | "complete",
  p: Record<string, string>,
  store: Store,
  onEvent: PaymentEvent,
): Promise<Record<string, unknown>> {
  const base = { click_trans_id: p.click_trans_id ?? "", merchant_trans_id: p.merchant_trans_id ?? "" };
  const fail = (code: number) => ({ ...base, error: code, error_note: NOTE[code] ?? "Error" });

  const required = ["click_trans_id", "service_id", "merchant_trans_id", "amount", "action", "sign_time", "sign_string"];
  if (stage === "complete") required.push("merchant_prepare_id");
  if (required.some((key) => !p[key])) return fail(-8);
  const creds = clickCreds();
  if (!creds || String(creds.serviceId) !== p.service_id) return fail(-8);
  if (!safeEqual(p.sign_string!.toLowerCase(), clickSign(p, creds.secret))) return fail(-1);
  if ((stage === "prepare" && p.action !== "0") || (stage === "complete" && p.action !== "1")) return fail(-3);

  const payment = /^\d{1,12}$/.test(p.merchant_trans_id!) ? await store.getPayment(Number(p.merchant_trans_id)) : undefined;
  if (!payment) return fail(-5);
  if (Math.abs(Number(p.amount) - payment.amount) > 0.01) return fail(-2);

  if (stage === "prepare") {
    if (payment.status === "paid") return fail(-4);
    if (payment.status === "cancelled") return fail(-9);
    await store.saveClickTx({
      transId: p.click_trans_id!,
      paymentId: payment.id,
      state: "prepared",
      at: new Date().toISOString(),
    });
    return { ...base, merchant_prepare_id: payment.id, error: 0, error_note: NOTE[0] };
  }

  const tx = await store.getClickTx(p.click_trans_id!);
  if (!tx || String(tx.paymentId) !== p.merchant_prepare_id) return fail(-6);
  if (tx.state === "cancelled") return fail(-9);
  if (tx.state === "completed") return fail(-4);
  if (Number(p.error) < 0) {
    // Click сообщает, что списание не прошло.
    await store.saveClickTx({ ...tx, state: "cancelled", at: new Date().toISOString() });
    return fail(-9);
  }
  if (payment.status === "paid") return fail(-4);
  await store.saveClickTx({ ...tx, state: "completed", at: new Date().toISOString() });
  const { payment: paid, changed } = await markPaid(store, payment.id, "click", tx.transId);
  if (paid && changed) await onEvent(paid, "paid").catch((err) => console.error(err));
  return { ...base, merchant_confirm_id: payment.id, error: 0, error_note: NOTE[0] };
}
