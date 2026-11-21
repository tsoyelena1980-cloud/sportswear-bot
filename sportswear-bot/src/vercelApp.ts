import type { IncomingMessage, ServerResponse } from "node:http";
import { webhookCallback } from "grammy";
import { env } from "./env.js";
import { loadQuiz } from "./domain/quiz.js";
import { createStore } from "./domain/lead.js";
import { createBot, deliverLead } from "./bot/bot.js";
import { handleRequest } from "./server/http.js";

const quiz = loadQuiz();
const store = createStore(env.TELEGRAM_MANAGER_CHAT_ID);

function siteUrl(): string {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (host) return `https://${host}`;
  return env.LANDING_URL;
}

const landingUrl = siteUrl();
const mini = new URL(landingUrl);
mini.searchParams.set("mini", "1");
mini.searchParams.set("utm_source", "telegram");
mini.searchParams.set("utm_medium", "miniapp");
const webAppUrl = mini.toString();

let botUsername: string | null = null;
const bot = createBot({ store, quiz, landingUrl, webAppUrl });

let ready: Promise<void> | null = null;
function ensureReady(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    const me = await bot.api.getMe();
    botUsername = me.username ?? null;
    await bot.api.setMyCommands([
      { command: "start", description: "Начать" },
      { command: "manager", description: "Получать заявки с сайта" },
      { command: "new", description: "Новые заявки" },
      { command: "today", description: "Заявки за сегодня" },
    ]);
    if (process.env.VERCEL_ENV === "production") {
      const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
      if (host) {
        await bot.api.setWebhook(`https://${host}/api/telegram`, {
          allowed_updates: ["message", "callback_query"],
        });
      }
    }
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

const hook = webhookCallback(bot, "http");

export default async function vercelHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await ensureReady();
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/telegram") {
    await hook(req, res);
    return;
  }
  await handleRequest(req, res, {
    quiz,
    store,
    botUsername: () => botUsername,
    onLead: (lead) => deliverLead(bot, { store, quiz, landingUrl, webAppUrl }, lead),
  });
}
