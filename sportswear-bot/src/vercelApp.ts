import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { webhookCallback } from "grammy";
import { env } from "./env.js";
import { loadQuiz, projectRoot } from "./domain/quiz.js";
import { createStore } from "./domain/store.js";
import { createKV } from "./storage/kv.js";
import { BOT_COMMANDS, createAdminActions, createBot, deliverLead, notifyPayment, type BotDeps } from "./bot/bot.js";
import { handleRequest } from "./server/http.js";

const quiz = loadQuiz();
const store = createStore(createKV(projectRoot), { managerOverride: env.TELEGRAM_MANAGER_CHAT_ID });

// env.LANDING_URL на Vercel уже равен https://<адрес проекта>.
const landingUrl = env.LANDING_URL;
const mini = new URL(landingUrl);
mini.searchParams.set("mini", "1");
mini.searchParams.set("utm_source", "telegram");
mini.searchParams.set("utm_medium", "miniapp");

const deps: BotDeps = {
  store,
  quiz,
  landingUrl,
  webAppUrl: mini.toString(),
  publicUrl: () => landingUrl,
};

let botUsername: string | null = null;
const bot = createBot(deps);
const admin = createAdminActions(bot, deps);

let ready: Promise<void> | null = null;
function ensureReady(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    await store.ready;
    const me = await bot.api.getMe();
    botUsername = me.username ?? null;
    if (await store.firstTime("commands:v3")) await bot.api.setMyCommands(BOT_COMMANDS);
    if (process.env.VERCEL_ENV === "production") {
      const target = `${landingUrl}/api/telegram`;
      const version = createHash("sha256").update(`${target}|${env.TELEGRAM_WEBHOOK_SECRET}`).digest("hex").slice(0, 16);
      const info = await bot.api.getWebhookInfo();
      // Ставим webhook, если он слетел (например, бота запускали локально) или поменялся адрес/секрет.
      if (info.url !== target || (await store.firstTime(`webhook:${version}`))) {
        await bot.api.setWebhook(target, {
          allowed_updates: ["message", "callback_query"],
          secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        });
      }
    }
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

// Без верного секрета запрос на /api/telegram отклоняется: подделать сообщение «от менеджера» нельзя.
const hook = webhookCallback(bot, "http", { secretToken: env.TELEGRAM_WEBHOOK_SECRET });

export default async function vercelHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/telegram") {
    await ensureReady();
    await hook(req, res);
    return;
  }
  // Сайт, оплата и админка работают, даже если Telegram сейчас недоступен (попробуем снова при следующем запросе).
  await ensureReady().catch((err) => console.error("Telegram недоступен:", err instanceof Error ? err.message : err));
  await handleRequest(req, res, {
    quiz,
    store,
    botUsername: () => botUsername,
    publicUrl: () => landingUrl,
    onLead: (lead) => deliverLead(bot, deps, lead),
    onPaymentEvent: (payment, event) => notifyPayment(bot, deps, payment, event),
    admin,
  });
}
