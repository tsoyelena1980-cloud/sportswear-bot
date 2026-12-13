import path from "node:path";
import { GrammyError, HttpError, type Bot } from "grammy";
import { env } from "./env.js";
import { loadQuiz, projectRoot } from "./domain/quiz.js";
import { createStore } from "./domain/store.js";
import { createKV } from "./storage/kv.js";
import {
  BOT_COMMANDS,
  createAdminActions,
  createBot,
  deliverLead,
  notifyPayment,
  type AdminActions,
  type BotDeps,
} from "./bot/bot.js";
import { startHttp } from "./server/http.js";
import { startTunnel, stopTunnel } from "./tunnel.js";
import { enabledProviders } from "./payments/service.js";

// Защита рабочего сайта от локального запуска.
// 1. Локально данные хранятся в data/kv.json, даже если в окружении оказались ключи рабочей базы Redis
//    (например, после `vercel env pull`). Работать с Redis локально можно только явно: LOCAL_USE_REDIS=1.
const REDIS_VARS = ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN"];
if (process.env.LOCAL_USE_REDIS !== "1" && REDIS_VARS.some((name) => process.env[name])) {
  for (const name of REDIS_VARS) delete process.env[name];
  console.log("Ключи Redis в окружении пропущены: локально данные хранятся в data/kv.json (LOCAL_USE_REDIS=1 — использовать Redis).");
}

// 2. Если у этого бота есть webhook (бот работает на сайте), локальный запуск его не перехватывает:
//    иначе бот на сайте перестанет отвечать клиентам. Для локальной проверки заведите отдельного тестового бота.
async function webhookUrl(): Promise<string | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`);
    const data = (await res.json()) as { ok: boolean; result?: { url?: string } };
    return data.ok && data.result?.url ? data.result.url : null;
  } catch {
    return null; // Нет связи с Telegram: дальше бот всё равно не запустится и сообщит об ошибке.
  }
}
const liveWebhook = await webhookUrl();
if (liveWebhook && process.env.LOCAL_TAKE_OVER_BOT !== "1") {
  console.error(
    `\n⛔ Этот бот уже работает на сайте (${new URL(liveWebhook).host}).\n` +
      "   Локальный запуск отключил бы его там, и клиенты перестали бы получать ответы.\n" +
      "   Для проверки на компьютере создайте отдельного тестового бота в @BotFather\n" +
      "   и укажите его токен в TELEGRAM_BOT_TOKEN в файле .env.\n" +
      "   Перехватить рабочего бота всё же можно: LOCAL_TAKE_OVER_BOT=1 (сайт вернёт его при следующем деплое).\n",
  );
  process.exit(1);
}

const dataDir = path.join(projectRoot, "data");
const quiz = loadQuiz();
const store = createStore(createKV(dataDir), {
  managerOverride: env.TELEGRAM_MANAGER_CHAT_ID,
  legacyFile: path.join(dataDir, "state.json"),
});
await store.ready;

function miniUrl(base: string): string {
  const url = new URL(base);
  url.searchParams.set("mini", "1");
  url.searchParams.set("utm_source", "telegram");
  url.searchParams.set("utm_medium", "miniapp");
  return url.toString();
}

let botUsername: string | null = null;
let publicBase = env.LANDING_URL;
let bot: Bot | null = null;

const deps: BotDeps = {
  store,
  quiz,
  landingUrl: env.LANDING_URL,
  webAppUrl: null,
  publicUrl: () => publicBase,
};

// Сайт запускается раньше бота (боту нужен адрес туннеля), поэтому действия админки берём «на лету».
let adminActions: AdminActions | null = null;
function actions(): AdminActions {
  if (!adminActions) throw new Error("Бот ещё запускается, повторите через несколько секунд.");
  return adminActions;
}
const admin: AdminActions = {
  setStatus: (...args) => actions().setStatus(...args),
  issueInvoice: (...args) => actions().issueInvoice(...args),
  cancelPayment: (...args) => actions().cancelPayment(...args),
};

const server = await startHttp({
  admin,
  quiz,
  store,
  botUsername: () => botUsername,
  publicUrl: () => publicBase,
  onLead: async (lead) => {
    if (bot) await deliverLead(bot, deps, lead);
  },
  onPaymentEvent: async (payment, event) => {
    if (bot) await notifyPayment(bot, deps, payment, event);
  },
});

if (env.WEBAPP_URL?.startsWith("https://")) publicBase = new URL(env.WEBAPP_URL).origin;
else if (env.LANDING_URL.startsWith("https://")) publicBase = env.LANDING_URL;
else {
  console.log("Открываю https-адрес для мини-приложения и оплаты...");
  const publicOrigin = await startTunnel(env.PORT);
  if (publicOrigin) publicBase = publicOrigin;
  else console.log("Публичный https-адрес не открылся: мини-приложение и уведомления Payme/Click работать не будут. Подбор в боте работает.");
}
if (publicBase.startsWith("https://")) deps.webAppUrl = miniUrl(publicBase);

bot = createBot(deps);
adminActions = createAdminActions(bot, deps);
const runningBot = bot;

console.log(`Сайт: ${env.LANDING_URL}`);
if (deps.webAppUrl) console.log(`Мини-приложение: ${deps.webAppUrl}`);
console.log(`Проверка: ${env.LANDING_URL}/health`);
console.log(env.ADMIN_PASSWORD ? `Админка: ${env.LANDING_URL}/admin` : "Админка выключена: задайте ADMIN_PASSWORD в .env.");
console.log(`Хранилище: ${store.kind === "redis" ? "Upstash Redis" : "файл data/kv.json"}`);
const providers = enabledProviders();
if (providers.length) {
  console.log(`Оплата (тест): ${providers.join(", ")}`);
  if (providers.includes("payme")) console.log(`  Адрес для Payme: ${publicBase}/api/pay/payme`);
  if (providers.includes("click")) console.log(`  Адреса для Click: ${publicBase}/api/pay/click/prepare и /complete`);
  if (providers.includes("stripe")) console.log(`  Webhook для Stripe (необязательно): ${publicBase}/api/pay/stripe/webhook`);
} else {
  console.log("Оплата не настроена: ключи Stripe/Payme/Click не заданы в .env.");
}

const stop = () => {
  stopTunnel();
  runningBot.stop();
  server.close();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  // Локально бот сам забирает сообщения. Внимание: это снимает webhook, если тот же бот развёрнут на Vercel.
  await runningBot.api.deleteWebhook();
  const me = await runningBot.api.getMe();
  botUsername = me.username;
  await runningBot.api.setMyCommands(BOT_COMMANDS);
  await runningBot.start({
    allowed_updates: ["message", "callback_query"],
    onStart: async (info) => {
      console.log(`Бот @${info.username} запущен.`);
      if (!(await store.getManager())) {
        console.log("Уведомления о заявках не подключены: админка → «Подключить Telegram».");
      }
      console.log("Остановить: Ctrl+C");
    },
  });
} catch (err) {
  if (err instanceof GrammyError && err.error_code === 401) {
    console.error("\nTelegram не принял токен. Проверьте TELEGRAM_BOT_TOKEN в файле .env.\n");
  } else if (err instanceof HttpError) {
    console.error("\nНет связи с Telegram. Сайт работает локально, бот запустится, когда связь появится.\n");
  } else {
    console.error(err);
  }
}
