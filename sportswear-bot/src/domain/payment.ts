export type Provider = "stripe" | "payme" | "click";
export type PaymentStatus = "pending" | "paid" | "cancelled";

/** Счёт, который менеджер выставил по заявке. Сумма — в сумах, целым числом. */
export type Payment = {
  id: number;
  leadId: number;
  amount: number;
  description: string;
  status: PaymentStatus;
  createdAt: string;
  paidAt?: string;
  provider?: Provider;
  /** Чем закрыт счёт: номер сессии Stripe, транзакции Payme или Click. */
  providerRef?: string;
  stripeSessionId?: string;
  /** Активная (не отменённая) транзакция Payme по этому счёту. */
  paymeTxId?: string;
};

/** Транзакция Payme. Состояния: 1 создана, 2 проведена, -1 отменена до проведения, -2 после. */
export type PaymeTx = {
  /** Номер транзакции в Payme. */
  id: string;
  /** Наш номер этой транзакции (Payme просит его в ответах). */
  transaction: string;
  paymentId: number;
  time: number;
  amount: number;
  state: 1 | 2 | -1 | -2;
  createTime: number;
  performTime: number;
  cancelTime: number;
  reason: number | null;
};

export type ClickTx = {
  transId: string;
  paymentId: number;
  state: "prepared" | "completed" | "cancelled";
  at: string;
};

export const PROVIDER_TITLE: Record<Provider, string> = {
  stripe: "Stripe (карта)",
  payme: "Payme",
  click: "Click",
};

export function formatSum(amount: number): string {
  return `${new Intl.NumberFormat("ru-RU").format(amount).replace(/ /g, " ")} сум`;
}

/** Сумма из сообщения менеджера: «450000», «450 000», «450.000». */
export function parseSum(raw: string): number | null {
  const digits = raw.replace(/[\s.,_]/g, "");
  if (!/^\d+$/.test(digits)) return null;
  const value = Number(digits);
  if (!Number.isSafeInteger(value) || value < 1000 || value > 100_000_000) return null;
  return value;
}
