/**
 * Проверка оплаты без настоящих платёжных систем: поднимает сайт на временных данных
 * и имитирует запросы Payme, Click и Stripe так, как их шлют сами провайдеры.
 * Запуск: npm run test:payments
 */
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const PORT = 3999;
Object.assign(process.env, {
  PORT: String(PORT),
  TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN_FOR_LOCAL_CHECKS_ONLY_xxxxxxxx",
  LANDING_URL: `http://127.0.0.1:${PORT}`,
  DEEPLINK_SECRET: "test-secret-for-payments-check",
  STRIPE_SECRET_KEY: "sk_test_fake_key_for_checks",
  STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
  PAYME_MERCHANT_ID: "0123456789abcdef01234567",
  PAYME_KEY: "payme-test-key",
  CLICK_SERVICE_ID: "111",
  CLICK_MERCHANT_ID: "222",
  CLICK_SECRET_KEY: "click-secret",
  UPSTASH_REDIS_REST_URL: "",
  KV_REST_API_URL: "",
});

const { createKV } = await import("../src/storage/kv.js");
const { createStore } = await import("../src/domain/store.js");
const { loadQuiz } = await import("../src/domain/quiz.js");
const { startHttp } = await import("../src/server/http.js");
const { createInvoice, payPageUrl } = await import("../src/payments/service.js");
const { clickSign } = await import("../src/payments/click.js");

const dir = mkdtempSync(path.join(tmpdir(), "sportswear-pay-"));
const store = createStore(createKV(dir));
const events: string[] = [];
const base = `http://127.0.0.1:${PORT}`;
const server = await startHttp({
  quiz: loadQuiz(),
  store,
  botUsername: () => "test_bot",
  publicUrl: () => base,
  onLead: async () => {},
  onPaymentEvent: async (payment, event) => {
    events.push(`${payment.id}:${event}:${payment.provider}`);
  },
});

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

async function newInvoice(amount: number) {
  const leadId = await store.nextId();
  await store.create({
    id: leadId,
    createdAt: new Date().toISOString(),
    input: {
      audience: "self",
      answers: {},
      contact: { name: "Тест", phone: "+998901234567", method: "telegram", tg_username: "" },
      consent: true,
      hp: "",
      meta: {},
    },
    phoneE164: "+998901234567",
    score: 0,
    label: "cold",
    flags: [],
    status: "new",
    statusLog: [],
    tgDelivery: "ok",
    clientNotified: false,
  });
  const result = await createInvoice(store, leadId, amount, "Худи и костюм");
  assert.ok(result.ok);
  return result.payment;
}

const paymeAuth = `Basic ${Buffer.from("Paycom:payme-test-key").toString("base64")}`;
async function payme(method: string, params: object, auth = paymeAuth) {
  const res = await fetch(`${base}/api/pay/payme`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: auth },
    body: JSON.stringify({ id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { result?: any; error?: { code: number } };
}

async function click(stage: "prepare" | "complete", fields: Record<string, string>) {
  const p: Record<string, string> = { service_id: "111", sign_time: "2026-12-13 10:00:00", error: "0", error_note: "", ...fields };
  p.sign_string = clickSign(p, "click-secret");
  const res = await fetch(`${base}/api/pay/click/${stage}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(p).toString(),
  });
  return (await res.json()) as { error: number; merchant_prepare_id?: number; merchant_confirm_id?: number };
}

try {
  console.log("Страница оплаты");
  const p1 = await newInvoice(450000);
  await check("страница счёта открывается по подписанной ссылке", async () => {
    const res = await fetch(payPageUrl(base, p1));
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /450 000 сум/);
    assert.match(html, /Payme/);
    assert.match(html, /Click/);
  });
  await check("с неверной подписью — «Счёт не найден»", async () => {
    const res = await fetch(`${base}/api/pay/${p1.id}/AAAAAAAAAAAA`);
    assert.equal(res.status, 404);
  });
  await check("кнопка Payme ведёт в тестовую кассу с суммой в тийинах", async () => {
    const res = await fetch(`${payPageUrl(base, p1)}/payme`, { redirect: "manual" });
    assert.equal(res.status, 303);
    const location = res.headers.get("location") ?? "";
    assert.ok(location.startsWith("https://test.paycom.uz/"));
    const decoded = Buffer.from(location.split("/").pop() ?? "", "base64").toString();
    assert.match(decoded, new RegExp(`ac.order_id=${p1.id};a=45000000;`));
  });
  await check("кнопка Click ведёт на my.click.uz", async () => {
    const res = await fetch(`${payPageUrl(base, p1)}/click`, { redirect: "manual" });
    const location = new URL(res.headers.get("location") ?? "");
    assert.equal(location.host, "my.click.uz");
    assert.equal(location.searchParams.get("transaction_param"), String(p1.id));
    assert.equal(location.searchParams.get("amount"), "450000");
  });
  await check("если Stripe отказал, страница показывает ошибку, а не падает", async () => {
    const res = await fetch(`${payPageUrl(base, p1)}/stripe`, { redirect: "manual" });
    assert.equal(res.status, 502);
    assert.match(await res.text(), /role="alert"/);
  });

  console.log("Payme");
  await check("чужой ключ — отказ -32504", async () => {
    const r = await payme("CheckPerformTransaction", { amount: 45000000, account: { order_id: String(p1.id) } }, "Basic eDp5");
    assert.equal(r.error?.code, -32504);
  });
  await check("неверная сумма — -31001", async () => {
    const r = await payme("CheckPerformTransaction", { amount: 100, account: { order_id: String(p1.id) } });
    assert.equal(r.error?.code, -31001);
  });
  await check("несуществующий счёт — -31050", async () => {
    const r = await payme("CheckPerformTransaction", { amount: 100, account: { order_id: "999999" } });
    assert.equal(r.error?.code, -31050);
  });
  await check("CheckPerformTransaction разрешает оплату", async () => {
    const r = await payme("CheckPerformTransaction", { amount: 45000000, account: { order_id: String(p1.id) } });
    assert.deepEqual(r.result, { allow: true });
  });
  const tx = { id: "payme-tx-1", time: Date.now(), amount: 45000000, account: { order_id: String(p1.id) } };
  let created: any;
  await check("CreateTransaction создаёт транзакцию, повтор возвращает ту же", async () => {
    created = (await payme("CreateTransaction", tx)).result;
    assert.equal(created.state, 1);
    const again = (await payme("CreateTransaction", tx)).result;
    assert.equal(again.transaction, created.transaction);
  });
  await check("вторая транзакция на тот же счёт — отказ (счёт занят)", async () => {
    const r = await payme("CreateTransaction", { ...tx, id: "payme-tx-2" });
    assert.ok(r.error && r.error.code <= -31050 && r.error.code >= -31099);
  });
  await check("PerformTransaction проводит оплату один раз", async () => {
    const r = (await payme("PerformTransaction", { id: tx.id })).result;
    assert.equal(r.state, 2);
    const again = (await payme("PerformTransaction", { id: tx.id })).result;
    assert.equal(again.perform_time, r.perform_time);
    assert.equal((await store.getPayment(p1.id))?.status, "paid");
    assert.deepEqual(events, [`${p1.id}:paid:payme`]);
  });
  await check("оплаченный счёт больше не принимает оплату", async () => {
    const r = await payme("CheckPerformTransaction", { amount: 45000000, account: { order_id: String(p1.id) } });
    assert.equal(r.error?.code, -31051);
  });
  await check("CheckTransaction и GetStatement видят транзакцию", async () => {
    const r = (await payme("CheckTransaction", { id: tx.id })).result;
    assert.equal(r.state, 2);
    const s = (await payme("GetStatement", { from: 0, to: Date.now() + 1000 })).result;
    assert.equal(s.transactions.length, 1);
    assert.equal(s.transactions[0].account.order_id, String(p1.id));
  });
  await check("CancelTransaction после оплаты — возврат (state -2)", async () => {
    const r = (await payme("CancelTransaction", { id: tx.id, reason: 5 })).result;
    assert.equal(r.state, -2);
    assert.equal((await store.getPayment(p1.id))?.status, "pending");
    assert.equal(events.at(-1), `${p1.id}:cancelled:payme`);
  });
  await check("неизвестная транзакция — -31003", async () => {
    const r = await payme("PerformTransaction", { id: "nope" });
    assert.equal(r.error?.code, -31003);
  });

  console.log("Click");
  const p2 = await newInvoice(320000);
  const clickBase = { click_trans_id: "777001", click_paydoc_id: "1", merchant_trans_id: String(p2.id), amount: "320000.00" };
  await check("неверная подпись — -1", async () => {
    const res = await fetch(`${base}/api/pay/click/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...clickBase, service_id: "111", action: "0", sign_time: "x", sign_string: "bad", error: "0" }).toString(),
    });
    assert.equal(((await res.json()) as { error: number }).error, -1);
  });
  await check("неверная сумма — -2", async () => {
    const r = await click("prepare", { ...clickBase, amount: "1000", action: "0" });
    assert.equal(r.error, -2);
  });
  await check("Prepare принимает счёт", async () => {
    const r = await click("prepare", { ...clickBase, action: "0" });
    assert.equal(r.error, 0);
    assert.equal(r.merchant_prepare_id, p2.id);
  });
  await check("Complete отмечает оплату, повтор — «уже оплачен» (-4)", async () => {
    const r = await click("complete", { ...clickBase, action: "1", merchant_prepare_id: String(p2.id) });
    assert.equal(r.error, 0);
    assert.equal((await store.getPayment(p2.id))?.status, "paid");
    assert.equal(events.at(-1), `${p2.id}:paid:click`);
    const again = await click("complete", { ...clickBase, action: "1", merchant_prepare_id: String(p2.id) });
    assert.equal(again.error, -4);
  });
  const p3 = await newInvoice(100000);
  await check("Complete с ошибкой от Click отменяет транзакцию (-9)", async () => {
    const fields = { ...clickBase, click_trans_id: "777002", merchant_trans_id: String(p3.id), amount: "100000" };
    assert.equal((await click("prepare", { ...fields, action: "0" })).error, 0);
    const r = await click("complete", { ...fields, action: "1", merchant_prepare_id: String(p3.id), error: "-5017" });
    assert.equal(r.error, -9);
    assert.equal((await store.getPayment(p3.id))?.status, "pending");
  });

  console.log("Stripe webhook");
  const p4 = await newInvoice(180000);
  const stripeEvent = JSON.stringify({
    type: "checkout.session.completed",
    data: { object: { id: "cs_test_1", payment_status: "paid", metadata: { payment_id: String(p4.id) } } },
  });
  const sign = (body: string, secret: string) => {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  };
  await check("webhook с чужой подписью отклоняется", async () => {
    const res = await fetch(`${base}/api/pay/stripe/webhook`, {
      method: "POST",
      headers: { "Stripe-Signature": sign(stripeEvent, "whsec_other") },
      body: stripeEvent,
    });
    assert.equal(res.status, 400);
    assert.equal((await store.getPayment(p4.id))?.status, "pending");
  });
  await check("webhook с верной подписью отмечает оплату", async () => {
    const res = await fetch(`${base}/api/pay/stripe/webhook`, {
      method: "POST",
      headers: { "Stripe-Signature": sign(stripeEvent, "whsec_test_secret") },
      body: stripeEvent,
    });
    assert.equal(res.status, 200);
    assert.equal((await store.getPayment(p4.id))?.status, "paid");
    assert.equal(events.at(-1), `${p4.id}:paid:stripe`);
  });
  await check("оплаченная страница показывает «Оплачено»", async () => {
    const html = await (await fetch(payPageUrl(base, p4))).text();
    assert.match(html, /Оплачено через Stripe/);
  });

  console.log(`\nГотово, пройдено проверок: ${passed}.`);
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
