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
