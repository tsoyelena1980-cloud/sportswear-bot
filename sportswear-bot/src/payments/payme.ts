import { env } from "../env.js";
import { safeEqual } from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import type { Payment, PaymeTx } from "../domain/payment.js";
import { markPaid, markRefunded, type PaymentEvent } from "./service.js";
import { paymeCreds } from "./demo.js";

/**
 * Payme Merchant API (JSON-RPC): Payme сам вызывает наш адрес /api/pay/payme.
 * Документация: https://developer.help.paycom.uz/metody-merchant-api/
 * Суммы у Payme — в тийинах (1 сум = 100 тийинов).
 */

const TX_TIMEOUT_MS = 12 * 60 * 60 * 1000;

type Msg = { ru: string; uz: string; en: string };

class PaymeError extends Error {
  constructor(
    readonly code: number,
    readonly text: Msg,
    readonly data?: string,
  ) {
    super(text.en);
  }
}

const E = {
  auth: () => new PaymeError(-32504, { ru: "Недостаточно привилегий", uz: "Ruxsat yo'q", en: "Insufficient privileges" }),
  parse: () => new PaymeError(-32700, { ru: "Ошибка разбора JSON", uz: "JSON xatosi", en: "Parse error" }),
  method: () => new PaymeError(-32601, { ru: "Метод не найден", uz: "Metod topilmadi", en: "Method not found" }),
  amount: () => new PaymeError(-31001, { ru: "Неверная сумма", uz: "Noto'g'ri summa", en: "Incorrect amount" }),
  notFoundTx: () => new PaymeError(-31003, { ru: "Транзакция не найдена", uz: "Tranzaksiya topilmadi", en: "Transaction not found" }),
  cantPerform: () =>
    new PaymeError(-31008, { ru: "Невозможно выполнить операцию", uz: "Amalni bajarib bo'lmaydi", en: "Unable to perform operation" }),
  order: () =>
    new PaymeError(-31050, { ru: "Счёт не найден", uz: "Hisob topilmadi", en: "Order not found" }, "order_id"),
  orderPaid: () =>
    new PaymeError(-31051, { ru: "Счёт уже оплачен", uz: "Hisob allaqachon to'langan", en: "Order already paid" }, "order_id"),
  orderBusy: () =>
    new PaymeError(
      -31052,
      { ru: "Счёт ожидает оплаты по другой транзакции", uz: "Hisob boshqa tranzaksiyani kutmoqda", en: "Order awaits another transaction" },
      "order_id",
    ),
  orderCancelled: () =>
    new PaymeError(-31053, { ru: "Счёт отменён", uz: "Hisob bekor qilingan", en: "Order cancelled" }, "order_id"),
};

export function paymeCheckoutUrl(payment: Payment, returnUrl: string): string {
  const params = `m=${paymeCreds()?.merchantId ?? ""};ac.order_id=${payment.id};a=${payment.amount * 100};c=${returnUrl};l=ru`;
  return `${env.PAYME_CHECKOUT_URL.replace(/\/$/, "")}/${Buffer.from(params).toString("base64")}`;
}

function authorized(header: string | undefined): boolean {
  const key = paymeCreds()?.key;
  if (!key || !header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  return safeEqual(decoded, `Paycom:${key}`);
}

function txView(tx: PaymeTx) {
  return {
    create_time: tx.createTime,
    perform_time: tx.performTime,
    cancel_time: tx.cancelTime,
    transaction: tx.transaction,
    state: tx.state,
    reason: tx.reason,
  };
}

type Params = {
  id?: string;
  time?: number;
  amount?: number;
  reason?: number;
  from?: number;
  to?: number;
  account?: { order_id?: string | number };
};

export async function handlePayme(
  rawBody: string,
  authHeader: string | undefined,
  store: Store,
  onEvent: PaymentEvent,
): Promise<Record<string, unknown>> {
  let id: unknown = null;
  try {
    let request: { id?: unknown; method?: string; params?: Params };
    try {
      request = JSON.parse(rawBody);
    } catch {
      throw E.parse();
    }
    id = request.id ?? null;
    if (!authorized(authHeader)) throw E.auth();
    const params = request.params ?? {};
    const result = await dispatch(request.method ?? "", params, store, onEvent);
    return { jsonrpc: "2.0", id, result };
  } catch (err) {
    if (err instanceof PaymeError) {
      return { jsonrpc: "2.0", id, error: { code: err.code, message: err.text, data: err.data } };
    }
    console.error("Payme:", err);
    return { jsonrpc: "2.0", id, error: { code: -32400, message: { ru: "Системная ошибка", uz: "Tizim xatosi", en: "System error" } } };
  }
}

async function findOrder(store: Store, params: Params): Promise<Payment> {
  const raw = String(params.account?.order_id ?? "");
  if (!/^\d{1,12}$/.test(raw)) throw E.order();
  const payment = await store.getPayment(Number(raw));
  if (!payment) throw E.order();
  return payment;
}

async function checkPerform(store: Store, params: Params): Promise<Payment> {
  const payment = await findOrder(store, params);
  if (payment.status === "paid") throw E.orderPaid();
  if (payment.status === "cancelled") throw E.orderCancelled();
  if (params.amount !== payment.amount * 100) throw E.amount();
  return payment;
}

async function expireIfStale(store: Store, tx: PaymeTx): Promise<boolean> {
  if (tx.state !== 1 || Date.now() - tx.createTime <= TX_TIMEOUT_MS) return false;
  tx.state = -1;
  tx.cancelTime = Date.now();
  tx.reason = 4;
  await store.savePaymeTx(tx);
  await store.updatePayment(tx.paymentId, (row) => {
    if (row.paymeTxId === tx.id) row.paymeTxId = undefined;
  });
  return true;
}

async function dispatch(method: string, params: Params, store: Store, onEvent: PaymentEvent): Promise<unknown> {
  switch (method) {
    case "CheckPerformTransaction": {
      await checkPerform(store, params);
      return { allow: true };
    }

    case "CreateTransaction": {
      const txId = String(params.id ?? "");
      if (!txId) throw E.notFoundTx();
      const existing = await store.getPaymeTx(txId);
      if (existing) {
        if (existing.state !== 1) throw E.cantPerform();
        if (await expireIfStale(store, existing)) throw E.cantPerform();
        return { create_time: existing.createTime, transaction: existing.transaction, state: existing.state };
      }
      const payment = await checkPerform(store, params);
      if (payment.paymeTxId) {
        const active = await store.getPaymeTx(payment.paymeTxId);
        if (active && active.state === 1 && !(await expireIfStale(store, active))) throw E.orderBusy();
      }
      const now = Date.now();
      const tx: PaymeTx = {
        id: txId,
        transaction: `${payment.id}-${now}`,
        paymentId: payment.id,
        time: Number(params.time ?? now),
        amount: Number(params.amount),
        state: 1,
        createTime: now,
        performTime: 0,
        cancelTime: 0,
        reason: null,
      };
      await store.savePaymeTx(tx, true);
      await store.updatePayment(payment.id, (row) => {
        row.paymeTxId = txId;
      });
      return { create_time: tx.createTime, transaction: tx.transaction, state: tx.state };
    }

    case "PerformTransaction": {
      const tx = await store.getPaymeTx(String(params.id ?? ""));
      if (!tx) throw E.notFoundTx();
      if (tx.state === 2) return { transaction: tx.transaction, perform_time: tx.performTime, state: tx.state };
      if (tx.state !== 1) throw E.cantPerform();
      if (await expireIfStale(store, tx)) throw E.cantPerform();
      const payment = await store.getPayment(tx.paymentId);
      if (!payment || payment.status === "paid") throw E.cantPerform();
      tx.state = 2;
      tx.performTime = Date.now();
      await store.savePaymeTx(tx);
      const { payment: paid, changed } = await markPaid(store, tx.paymentId, "payme", tx.id);
      if (paid && changed) await onEvent(paid, "paid").catch((err) => console.error(err));
      return { transaction: tx.transaction, perform_time: tx.performTime, state: tx.state };
    }

    case "CancelTransaction": {
      const tx = await store.getPaymeTx(String(params.id ?? ""));
      if (!tx) throw E.notFoundTx();
      if (tx.state === 1 || tx.state === 2) {
        const wasPerformed = tx.state === 2;
        tx.state = wasPerformed ? -2 : -1;
        tx.cancelTime = Date.now();
        tx.reason = Number(params.reason ?? 0) || null;
        await store.savePaymeTx(tx);
        await store.updatePayment(tx.paymentId, (row) => {
          if (row.paymeTxId === tx.id) row.paymeTxId = undefined;
        });
        if (wasPerformed) {
          const payment = await markRefunded(store, tx.paymentId, tx.id);
          if (payment) await onEvent({ ...payment, provider: "payme" }, "cancelled").catch((err) => console.error(err));
        }
      }
      return { transaction: tx.transaction, cancel_time: tx.cancelTime, state: tx.state };
    }

    case "CheckTransaction": {
      const tx = await store.getPaymeTx(String(params.id ?? ""));
      if (!tx) throw E.notFoundTx();
      return txView(tx);
    }

    case "GetStatement": {
      const rows = await store.paymeTxBetween(Number(params.from ?? 0), Number(params.to ?? Date.now()));
      return {
        transactions: rows.map((tx) => ({
          id: tx.id,
          time: tx.time,
          amount: tx.amount,
          account: { order_id: String(tx.paymentId) },
          ...txView(tx),
        })),
      };
    }

    default:
      throw E.method();
  }
}
