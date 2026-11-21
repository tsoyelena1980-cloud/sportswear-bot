import { GrammyError, HttpError } from "grammy";
import { env } from "./env.js";
import { loadQuiz } from "./domain/quiz.js";
import { createStore } from "./domain/lead.js";
import { createBot, deliverLead } from "./bot/bot.js";
import { startHttp } from "./server/http.js";
import { startTunnel, stopTunnel } from "./tunnel.js";

const quiz = loadQuiz();
const store = createStore(env.TELEGRAM_MANAGER_CHAT_ID);

function miniUrl(base: string): string {
  const url = new URL(base);
  url.searchParams.set("mini", "1");
  url.searchParams.set("utm_source", "telegram");
  url.searchParams.set("utm_medium", "miniapp");
  return url.toString();
}

let botUsername: string | null = null;

let bot: ReturnType<typeof createBot>;

const server = await startHttp({
  quiz,
  store,
  botUsername: () => botUsername,
  onLead: (lead) => deliverLead(bot, { store, quiz, landingUrl: env.LANDING_URL, webAppUrl: null }, lead),
});

let webAppUrl: string | null = null;
if (env.WEBAPP_URL?.startsWith("https://")) webAppUrl = miniUrl(env.WEBAPP_URL);
else if (env.LANDING_URL.startsWith("https://")) webAppUrl = miniUrl(env.LANDING_URL);
else {
  console.log("Открываю https-адрес для мини-приложения...");
  const publicOrigin = await startTunnel(env.PORT);
  if (publicOrigin) webAppUrl = miniUrl(publicOrigin);
  else console.log("Мини-приложение не открылось: Telegram принимает только https. Подбор в боте работает.");
}

bot = createBot({ store, quiz, landingUrl: env.LANDING_URL, webAppUrl });

console.log(`Сайт: ${env.LANDING_URL}`);
if (webAppUrl) console.log(`Мини-приложение: ${webAppUrl}`);
console.log(`Проверка: ${env.LANDING_URL}/health`);

const stop = () => {
  stopTunnel();
  bot.stop();
  server.close();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  await bot.api.deleteWebhook();
  const me = await bot.api.getMe();
  botUsername = me.username;
  await bot.api.setMyCommands([
    { command: "start", description: "Начать" },
    { command: "manager", description: "Получать заявки с сайта" },
    { command: "new", description: "Новые заявки" },
    { command: "today", description: "Заявки за сегодня" },
  ]);
  await bot.start({
    allowed_updates: ["message", "callback_query"],
    onStart: (info) => {
      console.log(`Бот @${info.username} запущен.`);
      if (!store.getManager()) {
        console.log("Напишите боту команду /manager в Telegram — в этот чат придут заявки с сайта.");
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
