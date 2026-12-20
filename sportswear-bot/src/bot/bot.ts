import { Bot, GrammyError, InlineKeyboard } from "grammy";
import { env } from "../env.js";
import {
  leadMessage,
  clientStatusNotice,
  clientStatusText,
  STATUS_TEXT,
  verifyLeadSig,
  workStatus,
  type Lead,
  type LeadStatus,
} from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import type { QuizConfig } from "../domain/quiz.js";
import { formatSum, type Payment } from "../domain/payment.js";
import { createInvoice, enabledProviders, paidVia, payPageUrl, providerLabel } from "../payments/service.js";
import { verifyManagerPayload } from "../admin/auth.js";
import { homeKeyboard, onQuizCallback, onQuizMessage } from "./clientQuiz.js";

export type BotDeps = {
  store: Store;
  quiz: QuizConfig;
  landingUrl: string;
  webAppUrl: string | null;
  /** Публичный адрес сайта: на него ведут ссылки на оплату, админку и возвраты от платёжных систем. */
  publicUrl: () => string;
};

/** Меню бота — только для клиентов. Подтвердить заказ можно кнопкой в карточке, остальное — в админке на сайте. */
export const BOT_COMMANDS = [{ command: "start", description: "Начать" }];

function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && err.description.includes("message is not modified");
}

function isBadButton(err: unknown): boolean {
  if (!(err instanceof GrammyError)) return false;
  const text = err.description.toLowerCase();
  return text.includes("url") || text.includes("button");
}

/** Ссылка на заказ в админке. Telegram не даёт кликать по http://127.0.0.1, поэтому только для https. */
function adminLink(deps: BotDeps, lead: Lead): string {
  const base = deps.publicUrl().replace(/\/$/, "");
  if (!base.startsWith("https://")) return "";
  return `\n\n<a href="${base}/admin#lead-${lead.id}">Открыть в админке →</a>`;
}

/** Префикс кнопки «Подтвердить заказ» в карточке заявки у администратора. */
export const CONFIRM_PREFIX = "ord:ok:";

/** Кнопка «Подтвердить заказ» — только у новых заявок. После подтверждения кнопка пропадает. */
function managerKeyboard(lead: Lead): InlineKeyboard | undefined {
  if (lead.status !== "new") return undefined;
  return new InlineKeyboard().text("✅ Подтвердить заказ", `${CONFIRM_PREFIX}${lead.id}`);
}

/**
 * Уведомление о заявке в чат менеджера. У новой заявки есть кнопка «Подтвердить заказ»,
 * остальное (другие статусы, счета) — в админке.
 * Если карточка уже отправлялась — обновляет её, а не шлёт вторую.
 */
export async function deliverLead(bot: Bot, deps: BotDeps, lead: Lead): Promise<void> {
  const { store, quiz } = deps;
  const manager = await store.getManager();
  if (!manager) {
    await store.update(lead.id, (row) => {
      row.tgDelivery = "no_manager";
    });
    return;
  }
  const text = leadMessage(quiz, lead) + adminLink(deps, lead);
  const keyboard = managerKeyboard(lead);
  const options = {
    parse_mode: "HTML" as const,
    link_preview_options: { is_disabled: true },
    ...(keyboard ? { reply_markup: keyboard } : {}),
  };

  if (lead.tgMessageId && lead.tgDelivery === "ok") {
    try {
      await bot.api.editMessageText(manager, lead.tgMessageId, text, options);
      await store.update(lead.id, (row) => {
        row.tgText = text;
      });
      return;
    } catch (err) {
      if (isNotModified(err)) return;
      console.error(`Не удалось обновить уведомление #${lead.id}, отправляю заново:`, err);
    }
  }

  try {
    const sent = await bot.api.sendMessage(manager, text, {
      ...options,
      disable_notification: !workStatus(new Date(lead.createdAt)).open,
    });
    await store.update(lead.id, (row) => {
      row.tgDelivery = "ok";
      row.tgMessageId = sent.message_id;
      row.tgText = text;
    });
  } catch (err) {
    console.error("Не удалось отправить заявку менеджеру:", err);
    await store.update(lead.id, (row) => {
      row.tgDelivery = "failed";
      row.tgText = text;
    });
  }
}

/** Сообщение клиенту с кнопкой-ссылкой; если Telegram не принял ссылку (например, http://127.0.0.1), — ссылкой в тексте. */
async function sendWithLink(bot: Bot, chatId: number, text: string, label: string, url: string): Promise<void> {
  try {
    await bot.api.sendMessage(chatId, text, { reply_markup: new InlineKeyboard().url(label, url) });
  } catch (err) {
    if (!isBadButton(err)) throw err;
    await bot.api.sendMessage(chatId, `${text}\n\n${label}: ${url}`, { link_preview_options: { is_disabled: true } });
  }
}

async function tellClient(bot: Bot, lead: Lead, text: string): Promise<boolean> {
  if (!lead.clientChatId) return false;
  try {
    await bot.api.sendMessage(lead.clientChatId, text);
    return true;
  } catch (err) {
    const blocked = err instanceof GrammyError && err.error_code === 403;
    console.error(blocked ? `Клиент заявки #${lead.id} заблокировал бота.` : `Не удалось написать клиенту #${lead.id}:`, err);
    return false;
  }
}

/** Сообщает менеджеру и клиенту об оплате или её отмене. Вызывается из обработчиков платёжных систем. */
export async function notifyPayment(bot: Bot, deps: BotDeps, payment: Payment, event: "paid" | "cancelled"): Promise<void> {
  const { store } = deps;
  const provider = paidVia(payment) ?? "оплата";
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

  if (lead && lead.clientChatId !== manager) {
    await tellClient(
      bot,
      lead,
      event === "paid"
        ? `✅ Оплата получена: счёт #${payment.id}, ${formatSum(payment.amount)}. Спасибо! Менеджер свяжется по доставке.`
        : `Оплата счёта #${payment.id} отменена. Если это ошибка, напишите в этот чат.`,
    );
  }
}

/** Действия, которые админка на сайте выполняет через бота (уведомить клиента, обновить карточку). */
export type AdminActions = ReturnType<typeof createAdminActions>;

export function createAdminActions(bot: Bot, deps: BotDeps) {
  const { store } = deps;
  return {
    /** by — кто поменял статус: «админка» (сайт) или «Telegram» (кнопка в боте). */
    async setStatus(id: number, status: LeadStatus, by = "админка"): Promise<Lead | undefined> {
      const current = await store.get(id);
      if (!current) return undefined;
      if (current.status === status) return current;
      const updated = await store.update(id, (row) => {
        row.status = status;
        row.statusLog.push({ status, at: new Date().toISOString(), by });
      });
      if (!updated) return undefined;
      await deliverLead(bot, deps, updated).catch((err) => console.error(err));
      const notice = clientStatusNotice(updated.id, updated.status);
      if (notice && updated.clientChatId !== (await store.getManager())) await tellClient(bot, updated, notice);
      return store.get(id);
    },

    /** Создаёт счёт и отправляет его клиенту в бот, если клиент подключён к боту. */
    async issueInvoice(
      leadId: number,
      amount: number,
      description: string,
    ): Promise<{ ok: true; payment: Payment; url: string; sentToClient: boolean } | { ok: false; error: string }> {
      const providers = enabledProviders();
      if (!providers.length) {
        return { ok: false, error: "Оплата не настроена: добавьте ключи Stripe, Payme или Click в настройки сайта." };
      }
      const result = await createInvoice(store, leadId, amount, description);
      if (!result.ok) return result;
      const { payment, lead } = result;
      const url = payPageUrl(deps.publicUrl(), payment);
      let sentToClient = false;
      if (lead.clientChatId) {
        const text = [
          `Счёт #${payment.id} по заявке #${lead.id}`,
          `Сумма: ${formatSum(payment.amount)}`,
          ...(payment.description ? [`За что: ${payment.description}`] : []),
          `Способы: ${providers.map(providerLabel).join(", ")}.`,
          "",
          "🧪 Тестовый режим: настоящие деньги не списываются.",
          "Счета к оплате всегда под кнопкой «💳 Оплатить» внизу чата.",
        ].join("\n");
        try {
          await sendWithLink(bot, lead.clientChatId, text, "💳 Оплатить", url);
          sentToClient = true;
        } catch (err) {
          console.error(`Счёт #${payment.id} не ушёл клиенту:`, err);
        }
      }
      return { ok: true, payment, url, sentToClient };
    },

    /** Отменяет неоплаченный счёт и сообщает клиенту. */
    async cancelPayment(paymentId: number): Promise<{ ok: true; payment: Payment } | { ok: false; error: string }> {
      const before = await store.getPayment(paymentId);
      if (!before) return { ok: false, error: "Счёт не найден." };
      if (before.status !== "pending") return { ok: false, error: "Отменить можно только неоплаченный счёт." };
      const payment = await store.updatePayment(paymentId, (row) => {
        if (row.status === "pending") row.status = "cancelled";
      });
      if (!payment || payment.status !== "cancelled") return { ok: false, error: "Счёт уже изменился, обновите страницу." };
      const lead = await store.get(payment.leadId);
      if (lead) await tellClient(bot, lead, `Счёт #${payment.id} на ${formatSum(payment.amount)} отменён.`);
      return { ok: true, payment };
    },
  };
}

export function createBot(deps: BotDeps): Bot {
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
  const { store } = deps;

  bot.command("start", async (ctx) => {
    const payload = String(ctx.match ?? "").trim();

    // Ссылка «Подключить уведомления» из админки.
    if (payload.startsWith("mgr_")) {
      if (!verifyManagerPayload(payload)) {
        await ctx.reply("Ссылка для уведомлений устарела. Откройте админку на сайте и нажмите «Подключить» ещё раз.");
        return;
      }
      const result = await store.setManager(ctx.chat.id);
      if (result === "fixed") {
        await ctx.reply("Чат для заявок задан в настройках сайта (TELEGRAM_MANAGER_CHAT_ID) и из админки не меняется.");
        return;
      }
      await ctx.reply(
        "Готово: уведомления о новых заявках и оплатах будут приходить в этот чат.\nНовую заявку можно подтвердить кнопкой «✅ Подтвердить заказ» прямо здесь. Остальные статусы и счета — в админке на сайте. Чтобы ответить клиенту, нажмите «Ответить» на его сообщение.",
      );
      for (const lead of await store.pendingNotify()) await deliverLead(bot, deps, lead);
      return;
    }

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
      const when = workStatus().open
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

    await ctx.reply("Здравствуйте! Подберём спортивную экипировку за 1 минуту и дадим скидку 5%.", {
      reply_markup: homeKeyboard(deps.webAppUrl),
    });
  });

  const quizDeps = {
    store,
    webAppUrl: deps.webAppUrl,
    landingUrl: deps.landingUrl,
    publicUrl: deps.publicUrl,
    notifyLead: (lead: Lead) => deliverLead(bot, deps, lead),
  };

  bot.callbackQuery(/^qz:/, (ctx) => onQuizCallback(ctx, quizDeps));
  // Кнопка «✅ Подтвердить заказ» в карточке заявки у администратора.
  const adminActions = createAdminActions(bot, deps);
  bot.callbackQuery(/^ord:ok:(\d{1,12})$/, async (ctx) => {
    const manager = await store.getManager();
    if (!manager || ctx.chat?.id !== manager) {
      await ctx.answerCallbackQuery({ text: "Подтверждать заказы может только администратор.", show_alert: true });
      return;
    }
    const id = Number(ctx.match[1]);
    const lead = await store.get(id);
    if (!lead) {
      await ctx.answerCallbackQuery({ text: `Заказ #${id} не найден.`, show_alert: true });
      return;
    }
    if (lead.status !== "new") {
      // Уже подтвердили (например, в админке) — просто обновляем карточку, чтобы кнопка пропала.
      await deliverLead(bot, deps, lead).catch((err) => console.error(err));
      await ctx.answerCallbackQuery({ text: `Заказ #${id} уже в статусе «${STATUS_TEXT[lead.status]}».` });
      return;
    }
    await adminActions.setStatus(id, "work", "Telegram");
    await ctx.answerCallbackQuery({ text: `Заказ #${id} подтверждён ✅` });
  });

  // Кнопки из старых карточек заявок (статусы, счёт) больше не работают — подсказываем, где теперь управление.
  bot.callbackQuery(/^(st|inv):/, (ctx) => ctx.answerCallbackQuery({ text: "Управление заказами теперь в админке на сайте.", show_alert: true }));

  bot.on("message", async (ctx) => {
    // Кнопки и квиз клиента (менеджер тоже может пройти подбор, чтобы проверить бота).
    if (await onQuizMessage(ctx, quizDeps)) return;

    const manager = await store.getManager();
    if (manager && ctx.chat.id === manager) {
      const replyId = ctx.message.reply_to_message?.message_id;
      const clientId = replyId ? await store.relayClient(replyId) : undefined;
      if (!clientId) {
        await ctx.reply("Чтобы ответить клиенту, нажмите «Ответить» на его сообщение. Заказы и счета — в админке на сайте.");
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
