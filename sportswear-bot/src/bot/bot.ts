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
} from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import type { QuizConfig } from "../domain/quiz.js";
import { formatSum, parseSum, PROVIDER_TITLE, type Payment } from "../domain/payment.js";
import { createInvoice, enabledProviders, payPageUrl } from "../payments/service.js";
import { homeKeyboard, onQuizCallback, onQuizMessage } from "./clientQuiz.js";

const STATUSES = new Set<LeadStatus>(["work", "sale", "refused", "spam"]);

export type BotDeps = {
  store: Store;
  quiz: QuizConfig;
  landingUrl: string;
  webAppUrl: string | null;
  /** Публичный адрес сайта: на него ведут ссылки на оплату и возвраты от платёжных систем. */
  publicUrl: () => string;
};

export const BOT_COMMANDS = [
  { command: "start", description: "Начать" },
  { command: "manager", description: "Получать заявки с сайта" },
  { command: "new", description: "Новые заявки" },
  { command: "today", description: "Заявки за сегодня" },
  { command: "invoice", description: "Выставить счёт: /invoice 1001 450000" },
];

function usernameOf(raw: string | undefined): string | undefined {
  const nick = raw?.replace(/^@/, "");
  return nick && /^[A-Za-z0-9_]{5,32}$/.test(nick) ? nick : undefined;
}

function statusButtons(kb: InlineKeyboard, lead: Lead): InlineKeyboard {
  if (lead.status === "new" || lead.status === "work") {
    kb.row()
      .text("В работу", `st:${lead.id}:work`)
      .text("Продажа", `st:${lead.id}:sale`)
      .row()
      .text("Отказ", `st:${lead.id}:refused`)
      .text("Спам", `st:${lead.id}:spam`)
      .row()
      .text("💳 Выставить счёт", `inv:${lead.id}`);
  }
  return kb;
}

/** Кнопки под карточкой заявки. Телефон — в тексте: ссылки tel: Telegram в кнопках не принимает. */
export function leadKeyboard(lead: Lead, withLinks = true): InlineKeyboard {
  const kb = new InlineKeyboard();
  const nick = usernameOf(lead.input.contact.tg_username);
  if (withLinks && nick) kb.url("Написать в TG", `https://t.me/${nick}`);
  return statusButtons(kb, lead);
}

function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && err.description.includes("message is not modified");
}

function isBadButton(err: unknown): boolean {
  if (!(err instanceof GrammyError)) return false;
  const text = err.description.toLowerCase();
  return text.includes("url") || text.includes("button");
}

/**
 * Отправляет менеджеру карточку заявки. Если карточка уже отправлялась — обновляет её,
 * а не шлёт вторую (например, когда клиент дописал телефон в боте).
 */
export async function deliverLead(bot: Bot, deps: BotDeps, lead: Lead): Promise<void> {
  const { store, quiz } = deps;
  const manager = await store.getManager();
  if (!manager) {
    await store.update(lead.id, (row) => {
      row.tgDelivery = "no_manager";
    });
    console.log(`Заявка #${lead.id} сохранена. Менеджер не назначен — напишите боту /manager.`);
    return;
  }
  const text = leadMessage(quiz, lead);
  const options = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };

  if (lead.tgMessageId && lead.tgDelivery === "ok") {
    try {
      await bot.api.editMessageText(manager, lead.tgMessageId, text, { ...options, reply_markup: leadKeyboard(lead) });
      await store.update(lead.id, (row) => {
        row.tgText = text;
      });
      return;
    } catch (err) {
      if (isNotModified(err)) return;
      console.error(`Не удалось обновить карточку #${lead.id}, отправляю заново:`, err);
    }
  }

  const hours = workStatus(new Date(lead.createdAt));
  for (const withLinks of [true, false]) {
    try {
      const sent = await bot.api.sendMessage(manager, text, {
        ...options,
        reply_markup: leadKeyboard(lead, withLinks),
        disable_notification: !hours.open,
      });
      await store.update(lead.id, (row) => {
        row.tgDelivery = "ok";
        row.tgMessageId = sent.message_id;
        row.tgText = text;
      });
      return;
    } catch (err) {
      if (withLinks && isBadButton(err)) continue;
      console.error("Не удалось отправить заявку менеджеру:", err);
      break;
    }
  }
  await store.update(lead.id, (row) => {
    row.tgDelivery = "failed";
    row.tgText = text;
  });
}

/** Отправляет сообщение с кнопкой-ссылкой; если Telegram не принял ссылку (например, http://127.0.0.1), — ссылкой в тексте. */
async function sendWithLink(bot: Bot, chatId: number, text: string, label: string, url: string): Promise<void> {
  try {
    await bot.api.sendMessage(chatId, text, { reply_markup: new InlineKeyboard().url(label, url) });
  } catch (err) {
    if (!isBadButton(err)) throw err;
    await bot.api.sendMessage(chatId, `${text}\n\n${label}: ${url}`, { link_preview_options: { is_disabled: true } });
  }
}

/** Создаёт счёт и отправляет его клиенту в бот (если клиент подключён). Отчитывается менеджеру. */
async function issueInvoice(
  bot: Bot,
  deps: BotDeps,
  managerChat: number,
  leadId: number,
  amount: number,
  description: string,
): Promise<void> {
  const providers = enabledProviders();
  if (!providers.length) {
    await bot.api.sendMessage(
      managerChat,
      "Оплата не настроена: впишите в .env ключи Stripe, Payme или Click (образец — .env.example) и перезапустите бота.",
    );
    return;
  }
  const result = await createInvoice(deps.store, leadId, amount, description);
  if (!result.ok) {
    await bot.api.sendMessage(managerChat, result.error);
    return;
  }
  const payment = result.payment;
  const lead = result.lead;
  const url = payPageUrl(deps.publicUrl(), payment);
  const ways = providers.map((p) => PROVIDER_TITLE[p]).join(", ");
  let clientNote = "Клиент не подключён к боту — отправьте ему ссылку сами.";
  if (lead.clientChatId) {
    const text = [
      `Счёт #${payment.id} по заявке #${lead.id}`,
      `Сумма: ${formatSum(payment.amount)}`,
      payment.description ? `За что: ${payment.description}` : "",
      `Способы: ${ways}.`,
      "",
      "🧪 Тестовый режим: настоящие деньги не списываются.",
    ]
      .filter((line, i, all) => line || all[i - 1])
      .join("\n");
    try {
      await sendWithLink(bot, lead.clientChatId, text, "💳 Оплатить", url);
      clientNote = "Клиент получил счёт в боте.";
    } catch (err) {
      const blocked = err instanceof GrammyError && err.error_code === 403;
      clientNote = blocked ? "Клиент заблокировал бота — отправьте ссылку сами." : "Не удалось отправить счёт клиенту — отправьте ссылку сами.";
      console.error(`Счёт #${payment.id} не ушёл клиенту:`, err);
    }
  }
  await bot.api.sendMessage(
    managerChat,
    `💳 Счёт #${payment.id} на ${formatSum(payment.amount)} по заявке #${lead.id} создан.\n${clientNote}\nСсылка на оплату: ${url}`,
    { link_preview_options: { is_disabled: true } },
  );
}

/** Сообщает менеджеру и клиенту об оплате или её отмене. Вызывается из обработчиков платёжных систем. */
export async function notifyPayment(bot: Bot, deps: BotDeps, payment: Payment, event: "paid" | "cancelled"): Promise<void> {
  const { store } = deps;
  const provider = payment.provider ? PROVIDER_TITLE[payment.provider] : "оплата";
  let lead = await store.get(payment.leadId);
  if (event === "paid" && lead && lead.status !== "sale") {
    lead = await store.update(lead.id, (row) => {
      row.status = "sale";
      row.statusLog.push({ status: "sale", at: new Date().toISOString(), by: `оплата ${provider}` });
    });
  }
  if (lead) await deliverLead(bot, deps, lead).catch((err) => console.error(err));

  const manager = await store.getManager();
  const managerText =
    event === "paid"
      ? `✅ Оплачен счёт #${payment.id} по заявке #${payment.leadId}: ${formatSum(payment.amount)} через ${provider}.`
      : `↩️ ${provider} отменил оплату счёта #${payment.id} по заявке #${payment.leadId} (${formatSum(payment.amount)}).`;
  if (manager) await bot.api.sendMessage(manager, managerText).catch((err) => console.error(err));

  if (lead?.clientChatId && lead.clientChatId !== manager) {
    const clientText =
      event === "paid"
        ? `✅ Оплата получена: счёт #${payment.id}, ${formatSum(payment.amount)}. Спасибо! Менеджер свяжется по доставке.`
        : `Оплата счёта #${payment.id} отменена. Если это ошибка, напишите в этот чат.`;
    await bot.api.sendMessage(lead.clientChatId, clientText).catch((err) => console.error(err));
  }
}

async function isManager(store: Store, chatId: number | undefined): Promise<boolean> {
  return Boolean(chatId) && (await store.getManager()) === chatId;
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
      const before = await store.get(id);
      if (!before) {
        await ctx.reply("Заявку с этим номером не нашли. Пройдите подбор на сайте ещё раз.");
        return;
      }
      const lead = await store.update(id, (row) => {
        row.clientChatId = ctx.chat.id;
        row.clientNotified = true;
      });
      if (!lead) return;
      const hours = workStatus();
      const when = hours.open
        ? "Менеджер свяжется в течение 15 минут."
        : "Менеджер работает пн–сб с 9:00 до 18:00 и ответит в рабочее время.";
      await ctx.reply(
        `Здравствуйте, ${lead.input.contact.name}! Заявка #${lead.id} принята.\nСтатус: ${clientStatusText(lead.status)}\nВаш промокод на 5%: ${env.PROMO_CODE}\n${when}\nМожете написать вопрос прямо сюда.`,
        { reply_markup: homeKeyboard(deps.webAppUrl) },
      );
      const manager = await store.getManager();
      if (!before.clientNotified && manager && manager !== ctx.chat.id) {
        const note = `🤝 Клиент по заявке #${lead.id} подключился к боту. Ответьте на это сообщение — ответ уйдёт клиенту.`;
        const sent = await bot.api.sendMessage(manager, note, {
          reply_parameters: lead.tgMessageId ? { message_id: lead.tgMessageId, allow_sending_without_reply: true } : undefined,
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
    await ctx.reply(
      "Этот чат будет получать заявки с сайта.\nКоманды: /new — новые, /today — за сегодня, /invoice 1001 450000 — счёт клиенту.\nСчёт можно выставить и кнопкой «💳 Выставить счёт» под заявкой.",
    );
    for (const lead of await store.pendingNotify()) await deliverLead(bot, deps, lead);
  });

  bot.command("new", async (ctx) => {
    if (!(await isManager(store, ctx.chat.id))) {
      await ctx.reply("Команда доступна менеджеру. Сначала отправьте /manager.");
      return;
    }
    const fresh = (await store.recent(200)).filter((lead) => lead.status === "new").slice(-10);
    if (!fresh.length) {
      await ctx.reply("Новых заявок нет.");
      return;
    }
    const lines = fresh.map((lead) => `#${lead.id} · ${lead.input.contact.name} · ${formatPhone(lead.phoneE164)}`);
    await ctx.reply(lines.join("\n"));
  });

  bot.command("today", async (ctx) => {
    if (!(await isManager(store, ctx.chat.id))) {
      await ctx.reply("Команда доступна менеджеру. Сначала отправьте /manager.");
      return;
    }
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tashkent",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const from = new Date(`${day}T00:00:00+05:00`).getTime();
    const rows = await store.listSince(from);
    const hot = rows.filter((lead) => lead.label === "hot").length;
    await ctx.reply(`Сегодня заявок: ${rows.length}. Горячих: ${hot}.`);
  });

  bot.command("invoice", async (ctx) => {
    if (!(await isManager(store, ctx.chat.id))) {
      await ctx.reply("Команда доступна менеджеру. Сначала отправьте /manager.");
      return;
    }
    const match = /^#?(\d+)\s+([\d\s.,]+?)(?:\s+([^\d\s].*))?$/s.exec(String(ctx.match ?? "").trim());
    const amount = match ? parseSum(match[2] ?? "") : null;
    if (!match || !amount) {
      await ctx.reply("Формат: /invoice <номер заявки> <сумма в сумах> [за что]\nНапример: /invoice 1001 450000 Худи и костюм\nСумма — от 1 000 до 100 000 000 сум.");
      return;
    }
    await issueInvoice(bot, deps, ctx.chat.id, Number(match[1]), amount, (match[3] ?? "").trim());
  });

  const quizDeps = {
    store,
    webAppUrl: deps.webAppUrl,
    landingUrl: deps.landingUrl,
    publicUrl: deps.publicUrl,
    notifyLead: (lead: Lead) => deliverLead(bot, deps, lead),
  };

  bot.callbackQuery(/^qz:/, (ctx) => onQuizCallback(ctx, quizDeps));

  bot.callbackQuery(/^inv:(\d+)$/, async (ctx) => {
    if (!(await isManager(store, ctx.chat?.id))) {
      await ctx.answerCallbackQuery({ text: "Недоступно" });
      return;
    }
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    const prompt = await ctx.reply(
      `Счёт по заявке #${id}. Ответьте на это сообщение суммой в сумах, можно с описанием.\nНапример: 450000 Худи и костюм`,
      { reply_markup: { force_reply: true, input_field_placeholder: "450000 Худи и костюм" } },
    );
    await store.rememberInvoicePrompt(prompt.message_id, id);
  });

  bot.callbackQuery(/^st:(\d+):(work|sale|refused|spam)$/, async (ctx) => {
    if (!(await isManager(store, ctx.chat?.id))) {
      await ctx.answerCallbackQuery({ text: "Недоступно" });
      return;
    }
    const id = Number(ctx.match[1]);
    const status = ctx.match[2] as LeadStatus;
    if (!STATUSES.has(status)) {
      await ctx.answerCallbackQuery({ text: "Неизвестный статус" });
      return;
    }
    const current = await store.get(id);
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
      if (!isNotModified(err)) console.error("Не удалось обновить сообщение заявки:", err);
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
    const manager = await store.getManager();
    const replyId = ctx.message.reply_to_message?.message_id;
    const isManagerChat = Boolean(manager) && ctx.chat.id === manager;

    // Ответ менеджера на «Счёт по заявке #…» — сумма счёта.
    const invoiceLead = isManagerChat && replyId ? await store.invoicePromptLead(replyId) : undefined;
    if (invoiceLead && manager) {
      const match = /^([\d\s.,]+?)(?:\s+([^\d\s].*))?$/s.exec(ctx.message.text?.trim() ?? "");
      const amount = match ? parseSum(match[1] ?? "") : null;
      if (!match || !amount) {
        await ctx.reply("Не поняла сумму. Ответьте на сообщение ещё раз, например: 450000 Худи и костюм");
        return;
      }
      await issueInvoice(bot, deps, manager, invoiceLead, amount, (match[2] ?? "").trim());
      return;
    }

    // Кнопки и квиз клиента (менеджер тоже может пройти подбор, чтобы проверить бота).
    if (await onQuizMessage(ctx, quizDeps)) return;

    if (isManagerChat) {
      if (!replyId) {
        await ctx.reply("Чтобы ответить клиенту, нажмите «Ответить» на его сообщение.");
        return;
      }
      const clientId = await store.relayClient(replyId);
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

    const lead = await store.findByClient(ctx.chat.id);
    if (!manager) {
      await ctx.reply("Сообщение получено. Менеджер ответит, когда подключится.");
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
