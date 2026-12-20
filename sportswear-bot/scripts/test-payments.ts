/**
 * Проверка оплаты и админки без настоящих платёжных систем и Telegram: поднимает сайт
 * на временных данных и имитирует запросы Payme, Click, Stripe и браузера администратора.
 * Запуск: npm test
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
  ADMIN_PASSWORD: "admin-test-password",
  TELEGRAM_MANAGER_CHAT_ID: "",
  UPSTASH_REDIS_REST_URL: "",
  KV_REST_API_URL: "",
});

const { createKV } = await import("../src/storage/kv.js");
const { createStore } = await import("../src/domain/store.js");
const { loadQuiz } = await import("../src/domain/quiz.js");
const { startHttp } = await import("../src/server/http.js");
const { createInvoice, payPageUrl } = await import("../src/payments/service.js");
const { clickSign } = await import("../src/payments/click.js");
const { createBot, createAdminActions } = await import("../src/bot/bot.js");
const { verifyManagerPayload, managerStartPayload } = await import("../src/admin/auth.js");
const { PAY_LABEL } = await import("../src/bot/clientQuiz.js");

const dir = mkdtempSync(path.join(tmpdir(), "sportswear-pay-"));
const store = createStore(createKV(dir));
const events: string[] = [];
const base = `http://127.0.0.1:${PORT}`;
// Бот с ненастоящим токеном: в тесте нет менеджера и клиентов в Telegram, поэтому запросов к Telegram не будет.
const botDeps = { store, quiz: loadQuiz(), landingUrl: base, webAppUrl: null, publicUrl: () => base };
const bot = createBot(botDeps);
const admin = createAdminActions(bot, botDeps);

// Вместо Telegram — запись того, что бот отправил.
type Sent = { method: string; payload: Record<string, any> };
const sent: Sent[] = [];
let messageId = 100;
bot.api.config.use(async (_prev, method, payload) => {
  sent.push({ method, payload: payload as Record<string, any> });
  const p = payload as Record<string, any>;
  const result: unknown =
    method === "getMe"
      ? { id: 1, is_bot: true, first_name: "Test", username: "test_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false }
      : method === "sendMessage"
        ? { message_id: ++messageId, date: 0, chat: { id: p.chat_id, type: "private" }, text: p.text }
        : method === "copyMessage"
          ? { message_id: ++messageId }
          : true;
  return { ok: true, result } as any;
});
await bot.init();
let updateId = 1;
async function tgMessage(chatId: number, text: string) {
  sent.length = 0;
  const entities = text.startsWith("/") ? [{ type: "bot_command" as const, offset: 0, length: text.split(" ")[0]!.length }] : undefined;
  await bot.handleUpdate({
    update_id: updateId++,
    message: { message_id: updateId, date: 0, chat: { id: chatId, type: "private", first_name: "Клиент" }, from: { id: chatId, is_bot: false, first_name: "Клиент" }, text, entities },
  } as any);
  return sent.filter((s) => s.method === "sendMessage");
}
const server = await startHttp({
  admin,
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

  console.log("Админка");
  const adminPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/admin/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, ...headers },
      body: JSON.stringify(body),
    });
  await check("без входа данные заказов закрыты", async () => {
    const session = (await (await fetch(`${base}/api/admin/session`)).json()) as { enabled: boolean; authed: boolean };
    assert.deepEqual(session, { enabled: true, authed: false });
    assert.equal((await fetch(`${base}/api/admin/overview`)).status, 401);
  });
  await check("неверный пароль — 401", async () => {
    assert.equal((await adminPost("login", { password: "wrong-password" })).status, 401);
  });
  await check("вход с чужого сайта или не JSON — 403", async () => {
    assert.equal((await adminPost("login", { password: "admin-test-password" }, { Origin: "https://evil.example" })).status, 403);
    const form = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base },
      body: "password=admin-test-password",
    });
    assert.equal(form.status, 403);
  });
  await check("подбор пароля ограничен: шестая попытка за 10 минут — 429", async () => {
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await adminPost("login", { password: "x" }, { "X-Forwarded-For": "10.0.0.9" })).status;
    assert.equal(last, 429);
  });
  let cookie = "";
  await check("верный пароль даёт защищённую cookie", async () => {
    const res = await adminPost("login", { password: "admin-test-password" });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Path=\/api\/admin/);
    cookie = setCookie.split(";")[0] ?? "";
  });
  const authed = { Cookie: () => cookie };
  await check("поддельная cookie не пускает", async () => {
    const res = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: "adm=9999999999.forged" } });
    assert.equal(res.status, 401);
  });
  const lead = await newInvoice(250000);
  await check("список заказов и сводка", async () => {
    const res = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: authed.Cookie() } });
    const data = (await res.json()) as { leads: { id: number; payments: unknown[] }[]; stats: { awaitingPayment: number } };
    assert.equal(res.status, 200);
    const row = data.leads.find((l) => l.id === lead.leadId);
    assert.ok(row);
    assert.equal(row.payments.length, 1);
    assert.ok(data.stats.awaitingPayment >= 1);
    assert.equal(data.leads[0]?.id, lead.leadId, "новые заказы сверху");
  });
  await check("карточка заказа", async () => {
    const res = await fetch(`${base}/api/admin/leads/${lead.leadId}`, { headers: { Cookie: authed.Cookie() } });
    const data = (await res.json()) as { name: string; paymentsFull: { url: string }[] };
    assert.equal(data.name, "Тест");
    assert.match(data.paymentsFull[0]?.url ?? "", /\/api\/pay\/\d+\//);
  });
  await check("смена статуса пишется в историю", async () => {
    const res = await adminPost(`leads/${lead.leadId}/status`, { status: "work" }, { Cookie: authed.Cookie() });
    assert.equal(res.status, 200);
    const stored = await store.get(lead.leadId);
    assert.equal(stored?.status, "work");
    assert.equal(stored?.statusLog.at(-1)?.by, "админка");
    assert.equal((await adminPost(`leads/${lead.leadId}/status`, { status: "boss" }, { Cookie: authed.Cookie() })).status, 422);
  });
  let newPaymentId = 0;
  await check("выставление счёта: проверка суммы и создание", async () => {
    assert.equal((await adminPost(`leads/${lead.leadId}/invoice`, { amount: "12" }, { Cookie: authed.Cookie() })).status, 422);
    const res = await adminPost(`leads/${lead.leadId}/invoice`, { amount: "450 000", description: "Костюм" }, { Cookie: authed.Cookie() });
    const data = (await res.json()) as { payment: { id: number; amount: number; status: string }; sentToClient: boolean };
    assert.equal(res.status, 200);
    assert.equal(data.payment.amount, 450000);
    assert.equal(data.payment.status, "pending");
    assert.equal(data.sentToClient, false);
    newPaymentId = data.payment.id;
  });
  await check("отмена счёта: один раз, оплаченный не отменяется", async () => {
    assert.equal((await adminPost(`payments/${newPaymentId}/cancel`, {}, { Cookie: authed.Cookie() })).status, 200);
    assert.equal((await store.getPayment(newPaymentId))?.status, "cancelled");
    assert.equal((await adminPost(`payments/${newPaymentId}/cancel`, {}, { Cookie: authed.Cookie() })).status, 409);
    assert.equal((await adminPost(`payments/${p4.id}/cancel`, {}, { Cookie: authed.Cookie() })).status, 409);
  });
  await check("отменённый счёт не принимает оплату Payme", async () => {
    const r = await payme("CheckPerformTransaction", { amount: 45000000, account: { order_id: String(newPaymentId) } });
    assert.equal(r.error?.code, -31053);
  });
  await check("ссылка для подключения Telegram подписана и проверяется ботом", async () => {
    const res = await adminPost("telegram/link", {}, { Cookie: authed.Cookie() });
    const { url } = (await res.json()) as { url: string };
    const payload = new URL(url).searchParams.get("start") ?? "";
    assert.ok(url.startsWith("https://t.me/test_bot?start=mgr_"));
    assert.ok(payload.length <= 64, "Telegram принимает start до 64 символов");
    assert.ok(verifyManagerPayload(payload));
    assert.ok(!verifyManagerPayload(payload.slice(0, -1) + (payload.endsWith("A") ? "B" : "A")));
  });
  await check("страница /admin открывается", async () => {
    const res = await fetch(`${base}/admin`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /admin\.js/);
  });
  await check("выход сбрасывает cookie", async () => {
    const res = await adminPost("logout", {}, { Cookie: authed.Cookie() });
    assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);
  });

  console.log("Бот");
  await check("кнопка «Оплатить» есть в клавиатуре клиента", async () => {
    const [reply] = await tgMessage(700, "/start");
    const rows = reply?.payload.reply_markup?.keyboard as { text: string }[][];
    assert.ok(rows.flat().some((b) => b.text === PAY_LABEL));
    assert.ok(!rows.flat().some((b) => /менеджер|счёт/i.test(b.text)), "админских кнопок нет");
  });
  await check("«Оплатить» без заявки — подсказка", async () => {
    const [reply] = await tgMessage(701, PAY_LABEL);
    assert.match(reply?.payload.text ?? "", /Счетов пока нет/);
  });
  const payLead = await newInvoice(330000);
  await store.update(payLead.leadId, (row) => {
    row.clientChatId = 702;
  });
  await check("«Оплатить» показывает неоплаченный счёт с кнопкой на страницу оплаты", async () => {
    const [reply] = await tgMessage(702, PAY_LABEL);
    assert.match(reply?.payload.text ?? "", new RegExp(`Счёт #${payLead.id} — 330 000 сум`));
    const button = reply?.payload.reply_markup?.inline_keyboard?.[0]?.[0];
    assert.equal(button?.url, payPageUrl(base, payLead));
  });
  await check("оплаченный счёт из «Оплатить» пропадает", async () => {
    await store.updatePayment(payLead.id, (row) => {
      row.status = "paid";
    });
    const [reply] = await tgMessage(702, PAY_LABEL);
    assert.match(reply?.payload.text ?? "", /нет счетов к оплате/);
  });
  await check("старые админ-команды бота больше не работают", async () => {
    const replies = await tgMessage(703, "/invoice 1001 450000");
    assert.ok(!replies.some((r) => /Счёт #/.test(r.payload.text)));
    assert.equal(await store.getManager(), null);
  });
  await check("ссылка из админки подключает чат уведомлений", async () => {
    const [reply] = await tgMessage(704, `/start ${managerStartPayload()}`);
    assert.match(reply?.payload.text ?? "", /уведомления о новых заявках/);
    assert.equal(await store.getManager(), 704);
    const [bad] = await tgMessage(705, "/start mgr_zzzzzz_AAAAAAAAAAAAAAAA");
    assert.match(bad?.payload.text ?? "", /устарела/);
    assert.equal(await store.getManager(), 704);
  });
  await check("карточка не новой заявки — без кнопок", async () => {
    sent.length = 0;
    const lead = await store.get(payLead.leadId);
    await admin.setStatus(payLead.leadId, "refused");
    const card = sent.find((s) => s.method === "sendMessage" && s.payload.chat_id === 704);
    assert.ok(card, "карточка ушла менеджеру");
    assert.equal(card.payload.reply_markup, undefined);
    assert.ok(lead);
  });

  const { deliverLead, CONFIRM_PREFIX } = await import("../src/bot/bot.js");
  async function tgButton(chatId: number, data: string, messageId?: number) {
    sent.length = 0;
    await bot.handleUpdate({
      update_id: updateId++,
      callback_query: {
        id: String(updateId),
        chat_instance: "1",
        data,
        from: { id: chatId, is_bot: false, first_name: "Админ" },
        message: { message_id: messageId ?? 1, date: 0, chat: { id: chatId, type: "private", first_name: "Админ" }, text: "карточка" },
      },
    } as any);
    return sent;
  }
  const fresh = await newInvoice(150000);
  await store.update(fresh.leadId, (row) => {
    row.status = "new";
    row.clientChatId = 706;
  });
  await check("новая заявка приходит администратору с кнопкой «Подтвердить заказ»", async () => {
    sent.length = 0;
    await deliverLead(bot, botDeps, (await store.get(fresh.leadId))!);
    const card = sent.find((s) => ["sendMessage", "editMessageText"].includes(s.method) && s.payload.chat_id === 704);
    assert.ok(card, "карточка ушла менеджеру");
    const button = card.payload.reply_markup?.inline_keyboard?.[0]?.[0];
    assert.equal(button?.callback_data, `${CONFIRM_PREFIX}${fresh.leadId}`);
  });
  await check("чужой чат не может подтвердить заказ", async () => {
    const calls = await tgButton(707, `${CONFIRM_PREFIX}${fresh.leadId}`);
    assert.equal((await store.get(fresh.leadId))?.status, "new");
    assert.match(calls.find((c) => c.method === "answerCallbackQuery")?.payload.text ?? "", /только администратор/);
  });
  await check("кнопка в боте подтверждает заказ: статус, история, клиент, кнопка пропадает", async () => {
    const calls = await tgButton(704, `${CONFIRM_PREFIX}${fresh.leadId}`);
    const stored = await store.get(fresh.leadId);
    assert.equal(stored?.status, "work");
    assert.equal(stored?.statusLog.at(-1)?.by, "Telegram");
    assert.match(calls.find((c) => c.method === "answerCallbackQuery")?.payload.text ?? "", /подтверждён/);
    assert.ok(calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === 706), "клиент получил уведомление");
    const card = calls.find((c) => ["sendMessage", "editMessageText"].includes(c.method) && c.payload.chat_id === 704);
    assert.ok(card, "карточка обновилась");
    assert.equal(card.payload.reply_markup, undefined);
  });
  await check("повторное нажатие не меняет статус", async () => {
    const calls = await tgButton(704, `${CONFIRM_PREFIX}${fresh.leadId}`);
    assert.equal((await store.get(fresh.leadId))?.statusLog.filter((r) => r.status === "work").length, 1);
    assert.match(calls.find((c) => c.method === "answerCallbackQuery")?.payload.text ?? "", /уже в статусе/);
  });

  console.log(`\nГотово, пройдено проверок: ${passed}.`);
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
