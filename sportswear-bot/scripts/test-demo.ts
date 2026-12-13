/**
 * Проверка имитации Payme и Click (DEMO_PAYMENTS=1): ключей этих систем нет,
 * а платёж проходит через те же обработчики, что и с настоящей кассой.
 * Запускается из npm test отдельным процессом: настройки читаются один раз при старте.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const PORT = 3998;
Object.assign(process.env, {
  PORT: String(PORT),
  TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN_FOR_LOCAL_CHECKS_ONLY_xxxxxxxx",
  LANDING_URL: `http://127.0.0.1:${PORT}`,
  DEEPLINK_SECRET: "test-secret-for-demo-check",
  DEMO_PAYMENTS: "1",
  STRIPE_SECRET_KEY: "",
  PAYME_MERCHANT_ID: "",
  PAYME_KEY: "",
  CLICK_SERVICE_ID: "",
  CLICK_MERCHANT_ID: "",
  CLICK_SECRET_KEY: "",
  ADMIN_PASSWORD: "",
  TELEGRAM_MANAGER_CHAT_ID: "",
  UPSTASH_REDIS_REST_URL: "",
  KV_REST_API_URL: "",
});

const { createKV } = await import("../src/storage/kv.js");
const { createStore } = await import("../src/domain/store.js");
const { loadQuiz } = await import("../src/domain/quiz.js");
const { startHttp } = await import("../src/server/http.js");
const { createInvoice, enabledProviders, payPath, paidVia } = await import("../src/payments/service.js");
const { paymeCreds } = await import("../src/payments/demo.js");
const { createBot, createAdminActions } = await import("../src/bot/bot.js");

const dir = mkdtempSync(path.join(tmpdir(), "sportswear-demo-"));
const store = createStore(createKV(dir));
const base = `http://127.0.0.1:${PORT}`;
const botDeps = { store, quiz: loadQuiz(), landingUrl: base, webAppUrl: null, publicUrl: () => base };
const bot = createBot(botDeps);
const events: string[] = [];
const server = await startHttp({
  admin: createAdminActions(bot, botDeps),
  quiz: loadQuiz(),
  store,
  botUsername: () => "test_bot",
  publicUrl: () => base,
  onLead: async () => {},
  onPaymentEvent: async (payment, event) => {
    events.push(`${payment.id}:${event}:${paidVia(payment)}`);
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
  const result = await createInvoice(store, leadId, amount, "Форма для команды");
  assert.ok(result.ok);
  return result.payment;
}

const get = (p: string) => fetch(`${base}${p}`, { redirect: "manual" });
const post = (p: string, outcome: string, origin = base) =>
  fetch(`${base}${p}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: new URLSearchParams({ outcome }).toString(),
  });

try {
  console.log("Имитация Payme и Click");

  await check("без ключей, но с DEMO_PAYMENTS=1 включены Payme и Click (имитация)", async () => {
    assert.deepEqual(enabledProviders(), ["payme", "click"]);
    const payment = await newInvoice(150_000);
    const html = await (await get(payPath(payment))).text();
    assert.match(html, /Имитация: Payme не открывается/);
    assert.match(html, /Имитация: Click не открывается/);
    assert.doesNotMatch(html, /тестовые карты из их песочниц/);
  });

  for (const provider of ["payme", "click"] as const) {
    await check(`${provider}: кнопка ведёт на страницу имитации, а не к платёжной системе`, async () => {
      const payment = await newInvoice(200_000);
      const res = await get(`${payPath(payment)}/${provider}`);
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("location"), `${payPath(payment)}/demo/${provider}`);
      const page = await (await get(`${payPath(payment)}/demo/${provider}`)).text();
      assert.match(page, /Оплата прошла/);
      assert.match(page, /Банк отклонил платёж/);
      assert.doesNotMatch(page, /type="(text|tel|number|password)"/, "на странице нет полей для карты");
    });

    await check(`${provider}: «Оплата прошла» проводит счёт через обработчик ${provider}`, async () => {
      const payment = await newInvoice(250_000);
      events.length = 0;
      const res = await post(`${payPath(payment)}/demo/${provider}`, "pay");
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("location"), `${payPath(payment)}/done`);
      const saved = await store.getPayment(payment.id);
      assert.equal(saved?.status, "paid");
      assert.equal(saved?.provider, provider);
      assert.match(saved?.providerRef ?? "", /^demo/);
      const title = provider === "payme" ? "Payme" : "Click";
      assert.deepEqual(events, [`${payment.id}:paid:${title} (имитация)`]);
      const done = await (await get(`${payPath(payment)}/done`)).text();
      assert.match(done, new RegExp(`Оплачено через ${title} \\(имитация\\)`));
      const again = await post(`${payPath(payment)}/demo/${provider}`, "pay");
      assert.equal(again.status, 303, "оплаченный счёт второй раз не проводится");
      assert.equal(events.length, 1);
    });

    await check(`${provider}: «Банк отклонил» оставляет счёт неоплаченным, его можно оплатить снова`, async () => {
      const payment = await newInvoice(300_000);
      events.length = 0;
      const res = await post(`${payPath(payment)}/demo/${provider}`, "decline");
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("location"), `${payPath(payment)}?result=declined`);
      assert.equal((await store.getPayment(payment.id))?.status, "pending");
      assert.equal(events.length, 0);
      const page = await (await get(`${payPath(payment)}?result=declined`)).text();
      assert.match(page, /Банк отклонил платёж \(имитация\)/);
      const retry = await post(`${payPath(payment)}/demo/${provider}`, "pay");
      assert.equal(retry.status, 303);
      assert.equal((await store.getPayment(payment.id))?.status, "paid");
    });
  }

  await check("форма с чужого сайта и неверная подпись не проводят оплату", async () => {
    const payment = await newInvoice(100_000);
    const foreign = await post(`${payPath(payment)}/demo/payme`, "pay", "https://evil.example");
    assert.equal(foreign.status, 403);
    const badSig = await post(`/api/pay/${payment.id}/AAAAAAAAAAAA/demo/payme`, "pay");
    assert.equal(badSig.status, 404);
    const unknown = await post(`${payPath(payment)}/demo/payme`, "maybe");
    assert.equal(unknown.status, 400);
    assert.equal((await store.getPayment(payment.id))?.status, "pending");
  });

  await check("демо-ключ Payme нельзя угадать: чужой ключ получает -32504", async () => {
    const res = await fetch(`${base}/api/pay/payme`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from("Paycom:demo").toString("base64")}` },
      body: JSON.stringify({ id: 1, method: "CheckPerformTransaction", params: {} }),
    });
    const body = (await res.json()) as { error?: { code: number } };
    assert.equal(body.error?.code, -32504);
    assert.ok((paymeCreds()?.key.length ?? 0) >= 32);
  });

  console.log(`\nГотово, пройдено проверок имитации: ${passed}.`);
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
