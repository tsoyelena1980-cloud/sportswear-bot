import { Bot, GrammyError, InlineKeyboard } from "grammy";
import { env } from "../env.js";
import {
  formatPhone,
  leadMessage,
  clientStatusNotice,
  clientStatusText,
  statusTitle,
  verifyLeadSig,
  workStatus,
  type Lead,
  type LeadStatus,
  type Store,
} from "../domain/lead.js";
import type { QuizConfig } from "../domain/quiz.js";
import { homeKeyboard, onQuizCallback, onQuizMessage } from "./clientQuiz.js";

const STATUSES = new Set<LeadStatus>(["work", "sale", "refused", "spam"]);

export type BotDeps = {
  store: Store;
  quiz: QuizConfig;
  landingUrl: string;
  webAppUrl: string | null;
};

function usernameOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/^@/, "");
}

export function leadKeyboard(lead: Lead): InlineKeyboard {
  const kb = new InlineKeyboard();
  const nick = usernameOf(lead.input.contact.tg_username);
  if (nick) kb.url("Написать в TG", `https://t.me/${nick}`);
  kb.url("Позвонить", `tel:${lead.phoneE164}`);
  if (lead.status === "new" || lead.status === "work") {
    kb.row()
      .text("В работу", `st:${lead.id}:work`)
      .text("Продажа", `st:${lead.id}:sale`)
      .row()
      .text("Отказ", `st:${lead.id}:refused`)
      .text("Спам", `st:${lead.id}:spam`);
  }
  return kb;
}

async function sendLeadToManager(bot: Bot, store: Store, quiz: QuizConfig, lead: Lead): Promise<void> {
  const manager = store.getManager();
  if (!manager) {
    await store.update(lead.id, (row) => {
      row.tgDelivery = "no_manager";
    });
    console.log(`Заявка #${lead.id} сохранена. Менеджер не назначен — напишите боту /manager.`);
    return;
  }
  const text = leadMessage(quiz, lead);
  const hours = workStatus(new Date(lead.createdAt));
  try {
    const sent = await bot.api.sendMessage(manager, text, {
      parse_mode: "HTML",
      reply_markup: leadKeyboard(lead),
      link_preview_options: { is_disabled: true },
      disable_notification: !hours.open,
    });
    await store.update(lead.id, (row) => {
      row.tgDelivery = "ok";
      row.tgMessageId = sent.message_id;
      row.tgText = text;
    });
  } catch (err) {
    const description = err instanceof GrammyError ? err.description : String(err);
    if (description.toLowerCase().includes("url") || description.toLowerCase().includes("button")) {
      const plain = new InlineKeyboard();
      if (lead.status === "new" || lead.status === "work") {
        plain
          .text("В работу", `st:${lead.id}:work`)
          .text("Продажа", `st:${lead.id}:sale`)
          .row()
          .text("Отказ", `st:${lead.id}:refused`)
          .text("Спам", `st:${lead.id}:spam`);
      }
      const withPhone = `${text}\n\n📞 ${formatPhone(lead.phoneE164)}`;
      try {
        const sent = await bot.api.sendMessage(manager, withPhone, {
          parse_mode: "HTML",
          reply_markup: plain,
          link_preview_options: { is_disabled: true },
        });
        await store.update(lead.id, (row) => {
          row.tgDelivery = "ok";
          row.tgMessageId = sent.message_id;
          row.tgText = withPhone;
        });
        return;
      } catch (retryErr) {
        console.error("Не удалось отправить заявку менеджеру:", retryErr);
      }
    } else {
      console.error("Не удалось отправить заявку менеджеру:", err);
    }
    await store.update(lead.id, (row) => {
      row.tgDelivery = "failed";
      row.tgText = text;
    });
  }
}

export function createBot(deps: BotDeps): Bot {
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
  const { store, quiz } = deps;

  bot.command("start", async (ctx) => {
    const payload = String(ctx.match ?? "").trim();
    const linked = /^lead_(\d+)_([A-Za-z0-9_-]{8})$/.exec(payload);
    if (linked) {
      const id = Number(linked[1]);
      const sig = linked[2] ?? "";
      if (!verifyLeadSig(id, sig, env.DEEPLINK_SECRET)) {
        await ctx.reply("Ссылка на заявку не подошла. Откройте подбор ещё раз с сайта.");
        return;
      }
      const lead = await store.update(id, (row) => {
        row.clientChatId = ctx.chat.id;
      });
      if (!lead) {
        await ctx.reply("Заявку с этим номером не нашли. Пройдите подбор на сайте ещё раз.");
        return;
      }
      const hours = workStatus();
      const when = hours.open
        ? "Менеджер свяжется в течение 15 минут."
        : "Менеджер работает с 9:00 до 18:00 и ответит утром.";
      const fresh = !lead.clientNotified;
      await store.update(id, (row) => {
        row.clientNotified = true;
      });
      await ctx.reply(
        `Здравствуйте, ${lead.input.contact.name}! Заявка #${lead.id} принята.\nСтатус: ${clientStatusText(lead.status)}\nВаш промокод на 5%: ${env.PROMO_CODE}\n${when}\nМожете написать вопрос прямо сюда.`,
        { reply_markup: homeKeyboard(deps.webAppUrl) },
      );
      const manager = store.getManager();
      if (fresh && manager && manager !== ctx.chat.id) {
        const note = `🤝 Клиент по заявке #${lead.id} подключился к боту. Ответьте на это сообщение — ответ уйдёт клиенту.`;
        const sent = await bot.api.sendMessage(manager, note, {
          reply_parameters: lead.tgMessageId ? { message_id: lead.tgMessageId } : undefined,
        });
        await store.rememberRelay(sent.message_id, ctx.chat.id);
      }
      return;
    }

    const hello = "Здравствуйте! Подберём спортивную экипировку за 1 минуту и дадим скидку 5%.";
    await ctx.reply(hello, { reply_markup: homeKeyboard(deps.webAppUrl) });
  });

  bot.command("manager", async (ctx) => {
    const result = await store.claimManager(ctx.chat.id);
    if (result === "taken") {
      await ctx.reply("Менеджер уже назначен в другом чате.");
      return;
    }
    await ctx.reply("Этот чат будет получать заявки с сайта. Команды: /new — новые, /today — за сегодня.");
    const pending = store.pendingNotify();
    for (const lead of pending) await sendLeadToManager(bot, store, quiz, lead);
  });

  bot.command("new", async (ctx) => {
    if (store.getManager() !== ctx.chat.id) {
      await ctx.reply("Команда доступна менеджеру. Сначала отправьте /manager.");
      return;
    }
    const fresh = store.listSince(0).filter((lead) => lead.status === "new").slice(-10);
    if (!fresh.length) {
      await ctx.reply("Новых заявок нет.");
      return;
    }
    const lines = fresh.map((lead) => `#${lead.id} · ${lead.input.contact.name} · ${formatPhone(lead.phoneE164)}`);
    await ctx.reply(lines.join("\n"));
  });

  bot.command("today", async (ctx) => {
    if (store.getManager() !== ctx.chat.id) {
      await ctx.reply("Команда доступна менеджеру. Сначала отправьте /manager.");
      return;
    }
    const start = new Date();
    const z = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tashkent",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(start);
    const from = new Date(`${z}T00:00:00+05:00`).getTime();
    const rows = store.listSince(from);
    const hot = rows.filter((lead) => lead.label === "hot").length;
    await ctx.reply(`Сегодня заявок: ${rows.length}. Горячих: ${hot}.`);
  });

  const quizDeps = {
    store,
    webAppUrl: deps.webAppUrl,
    landingUrl: deps.landingUrl,
    notifyLead: (lead: Lead) => deliverLead(bot, deps, lead),
  };

  bot.callbackQuery(/^qz:/, (ctx) => onQuizCallback(ctx, quizDeps));

  bot.callbackQuery(/^st:(\d+):(work|sale|refused|spam)$/, async (ctx) => {
    if (store.getManager() !== ctx.chat?.id) {
      await ctx.answerCallbackQuery({ text: "Недоступно" });
      return;
    }
    const id = Number(ctx.match[1]);
    const status = ctx.match[2] as LeadStatus;
    if (!STATUSES.has(status)) {
      await ctx.answerCallbackQuery({ text: "Неизвестный статус" });
      return;
    }
    const current = store.get(id);
    if (!current) {
      await ctx.answerCallbackQuery({ text: "Заявка не найдена" });
      return;
    }
    if (current.status === status) {
      await ctx.answerCallbackQuery({ text: "Уже установлен" });
      return;
    }
    const by = ctx.from?.username ? `@${ctx.from.username}` : ctx.from?.first_name || "менеджер";
    const updated = await store.update(id, (row) => {
      row.status = status;
      row.statusLog.push({ status, at: new Date().toISOString(), by });
    });
    if (!updated) {
      await ctx.answerCallbackQuery({ text: "Заявка не найдена" });
      return;
    }
    const text = leadMessage(quiz, updated);
    try {
      await ctx.editMessageText(text, {
        parse_mode: "HTML",
        reply_markup: leadKeyboard(updated),
        link_preview_options: { is_disabled: true },
      });
      await store.update(id, (row) => {
        row.tgText = text;
      });
    } catch (err) {
      console.error("Не удалось обновить сообщение заявки:", err);
    }
    await ctx.answerCallbackQuery({ text: `Статус: ${statusTitle(status)}` });
    const notice = updated.clientChatId ? clientStatusNotice(updated.id, updated.status) : null;
    if (notice && updated.clientChatId && updated.clientChatId !== ctx.chat?.id) {
      try {
        await bot.api.sendMessage(updated.clientChatId, notice);
      } catch (err) {
        const blocked = err instanceof GrammyError && err.error_code === 403;
        console.error(blocked ? `Клиент заявки #${updated.id} заблокировал бота.` : `Не удалось отправить статус клиенту #${updated.id}:`, err);
      }
    }
  });

  bot.on("message", async (ctx) => {
    if (await onQuizMessage(ctx, quizDeps)) return;
    const manager = store.getManager();
    if (manager && ctx.chat.id === manager) {
      const replyId = ctx.message.reply_to_message?.message_id;
      if (!replyId) {
        await ctx.reply('Чтобы ответить клиенту, нажмите «Ответить» на его сообщение.');
        return;
      }
      const clientId = store.relayClient(replyId);
      if (!clientId) {
        await ctx.reply("Это сообщение не связано с клиентом.");
        return;
      }
      try {
        await ctx.api.copyMessage(clientId, ctx.chat.id, ctx.message.message_id);
      } catch (err) {
        const blocked = err instanceof GrammyError && err.error_code === 403;
        await ctx.reply(blocked ? "Клиент заблокировал бота. Свяжитесь по телефону." : "Не удалось отправить ответ клиенту.");
      }
      return;
    }

    const lead = store.findByClient(ctx.chat.id);
    if (!manager) {
      await ctx.reply("Сообщение сохранено у бота. Менеджер ответит, когда подключится.");
      return;
    }
    const title = lead
      ? `💬 #${lead.id} · ${lead.input.contact.name}`
      : `💬 Новый клиент · ${ctx.from?.username ? `@${ctx.from.username}` : ctx.from?.first_name || "без имени"}`;
    const head = await ctx.api.sendMessage(manager, title);
    const copied = await ctx.api.copyMessage(manager, ctx.chat.id, ctx.message.message_id);
    await store.rememberRelay(head.message_id, ctx.chat.id);
    await store.rememberRelay(copied.message_id, ctx.chat.id);
  });

  bot.catch((err) => {
    console.error("Ошибка при обработке сообщения:", err.error);
  });

  return bot;
}

export async function deliverLead(bot: Bot, deps: BotDeps, lead: Lead): Promise<void> {
  await sendLeadToManager(bot, deps.store, deps.quiz, lead);
}
