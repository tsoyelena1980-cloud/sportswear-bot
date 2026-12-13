import { GrammyError, InlineKeyboard, Keyboard, type Context } from "grammy";
import { env } from "../env.js";
import { clientStatusText, normalizePhone, scoreLead, workStatus, type Lead } from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import { formatSum } from "../domain/payment.js";
import { payPageUrl } from "../payments/service.js";
import type { LeadInput } from "../domain/quiz.js";

type QuizDeps = {
  store: Store;
  webAppUrl: string | null;
  landingUrl: string;
  publicUrl: () => string;
  notifyLead: (lead: Lead) => Promise<void>;
};

export const PICK_LABEL = "Подобрать экипировку";
export const SITE_LABEL = "Перейти на сайт";
export const STATUS_LABEL = "Статус заявки";
export const PAY_LABEL = "💳 Оплатить";

type Audience = "self" | "gift" | "team" | "corp";
type Field = "audience" | "sport" | "items" | "size" | "timing" | "budget" | "b_sport" | "b_items" | "quantity" | "sizes_known" | "deadline";

type Session = {
  phase: "quiz" | "phone";
  field: Field;
  audience?: Audience;
  answers: Record<string, string>;
  startedAt: number;
  leadId?: number;
};

const QUESTIONS: Record<Field, { title: string; options: [string, string][] }> = {
  audience: {
    title: "Для кого подбираем экипировку?",
    options: [
      ["self", "Для себя"],
      ["gift", "В подарок"],
      ["team", "Для команды"],
      ["corp", "Для компании"],
    ],
  },
  sport: {
    title: "Каким спортом занимаетесь?",
    options: [
      ["fitness", "Фитнес / зал"],
      ["running", "Бег"],
      ["yoga", "Йога / пилатес"],
      ["football", "Футбол"],
      ["combat", "Единоборства"],
      ["casual", "На каждый день"],
    ],
  },
  items: {
    title: "Что нужно?",
    options: [
      ["tshirt", "Футболка"],
      ["bottoms", "Леггинсы или шорты"],
      ["suit", "Спортивный костюм"],
      ["hoodie", "Худи"],
      ["jacket", "Ветровка"],
      ["full_kit", "Комплект"],
    ],
  },
  size: {
    title: "Какой размер?",
    options: [
      ["s", "S"],
      ["m", "M"],
      ["l", "L"],
      ["xl", "XL"],
      ["xxl", "XXL"],
      ["unknown", "Не знаю"],
    ],
  },
  timing: {
    title: "Когда нужна обновка?",
    options: [
      ["urgent", "В ближайшие дни"],
      ["2w", "В течение 2 недель"],
      ["month", "В течение месяца"],
      ["browsing", "Пока присматриваюсь"],
    ],
  },
  budget: {
    title: "Какой бюджет?",
    options: [
      ["lt_300", "До 300 000 сум"],
      ["300_700", "300–700 тыс."],
      ["700_1500", "700 тыс. – 1,5 млн"],
      ["gt_1500", "Больше 1,5 млн"],
      ["consult", "Нужна консультация"],
    ],
  },
  b_sport: {
    title: "Для какого вида спорта форма?",
    options: [
      ["football", "Футбол"],
      ["basket_volley", "Баскетбол / волейбол"],
      ["running", "Бег"],
      ["combat", "Единоборства"],
      ["corporate", "Корпоратив"],
      ["other", "Другое"],
    ],
  },
  b_items: {
    title: "Что нужно команде?",
    options: [
      ["game_kit", "Игровая форма"],
      ["training_suit", "Тренировочные костюмы"],
      ["tshirt_hoodie", "Футболки / худи"],
      ["jacket", "Куртки"],
      ["accessories", "Аксессуары"],
    ],
  },
  quantity: {
    title: "Сколько комплектов?",
    options: [
      ["5_10", "5–10"],
      ["11_25", "11–25"],
      ["26_50", "26–50"],
      ["51_100", "51–100"],
      ["gt_100", "Больше 100"],
    ],
  },
  sizes_known: {
    title: "Размеры уже известны?",
    options: [
      ["list", "Есть список"],
      ["help", "Нужна помощь"],
      ["unknown", "Пока не знаю"],
    ],
  },
  deadline: {
    title: "К какому сроку?",
    options: [
      ["lt_2w", "До 2 недель"],
      ["2_4w", "2–4 недели"],
      ["1_2m", "1–2 месяца"],
      ["no_rush", "Не срочно"],
    ],
  },
};

const FLOW_A: Field[] = ["audience", "sport", "items", "size", "timing", "budget"];
const FLOW_B: Field[] = ["audience", "b_sport", "b_items", "quantity", "sizes_known", "deadline"];

const GOODS = [
  { name: "Футболка для зала", price: "180 000 сум", fit: ["fitness", "tshirt", "combat", "casual"] },
  { name: "Леггинсы", price: "220 000 сум", fit: ["yoga", "bottoms"] },
  { name: "Спортивный костюм", price: "650 000 сум", fit: ["suit", "training_suit", "casual"] },
  { name: "Худи", price: "320 000 сум", fit: ["hoodie", "tshirt_hoodie", "fitness"] },
  { name: "Ветровка", price: "480 000 сум", fit: ["jacket", "running"] },
  { name: "Комплект для бега", price: "890 000 сум", fit: ["running", "full_kit"] },
  { name: "Белая форма с знаком", price: "от 5 комплектов", fit: ["team", "corp", "football", "game_kit", "basket_volley"] },
];

export function homeKeyboard(webAppUrl: string | null) {
  const kb = new Keyboard().text(PICK_LABEL).row();
  if (webAppUrl) kb.webApp(SITE_LABEL, webAppUrl);
  else kb.text(SITE_LABEL);
  kb.row().text(STATUS_LABEL).text(PAY_LABEL);
  return kb.resized();
}

function flowOf(audience: Audience | undefined): Field[] {
  return audience === "team" || audience === "corp" ? FLOW_B : FLOW_A;
}

function questionText(field: Field, audience?: Audience): string {
  const flow = flowOf(audience);
  const index = Math.max(flow.indexOf(field), 0) + 1;
  return `Вопрос ${index} из ${flow.length}\n${QUESTIONS[field].title}`;
}

function questionKeyboard(field: Field): InlineKeyboard {
  const kb = new InlineKeyboard();
  QUESTIONS[field].options.forEach(([id, label], index) => {
    kb.text(label, `qz:${field}:${id}`);
    if (index % 2 === 1) kb.row();
  });
  return kb;
}

function picksFor(session: Session): { name: string; price: string }[] {
  const tokens = new Set<string>([session.audience ?? "", ...Object.values(session.answers)]);
  const ranked = GOODS.map((item) => ({
    item,
    score: item.fit.reduce((sum, key) => sum + (tokens.has(key) ? 1 : 0), 0),
  })).sort((a, b) => b.score - a.score);
  const chosen = ranked.filter((row) => row.score > 0).slice(0, 3);
  const fill = ranked.filter((row) => !chosen.includes(row));
  return [...chosen, ...fill].slice(0, 3).map((row) => row.item);
}

function resultText(session: Session): string {
  const lines = picksFor(session).map((item, index) => `${index + 1}. ${item.name} — ${item.price}`);
  const print =
    session.audience === "team" || session.audience === "corp"
      ? "На форму нанесём номера, фамилии и логотип."
      : "Можно добавить номер или логотип, если форма командная.";
  return ["Подбор", "", ...lines, "", print, `Скидка 5%: ${env.PROMO_CODE}`].join("\n");
}

export async function beginQuiz(ctx: Context, deps: QuizDeps): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const session: Session = { phase: "quiz", field: "audience", answers: {}, startedAt: Date.now() };
  await deps.store.setSession(chatId, session);
  await ctx.reply(questionText("audience"), { reply_markup: questionKeyboard("audience") });
}

export async function onQuizCallback(ctx: Context, deps: QuizDeps): Promise<void> {
  const chatId = ctx.chat?.id;
  const data = ctx.callbackQuery?.data ?? "";
  const match = /^qz:([a-z_]+):([a-z0-9_]+)$/.exec(data);
  if (!chatId || !match) {
    await ctx.answerCallbackQuery();
    return;
  }
  const session = await deps.store.getSession<Session>(chatId);
  const field = match[1] as Field;
  const value = match[2] ?? "";
  const known = QUESTIONS[field]?.options.some(([id]) => id === value);
  if (!session || session.phase !== "quiz" || session.field !== field || !known) {
    await ctx.answerCallbackQuery({ text: "Этот шаг уже пройден" });
    return;
  }
  if (field === "audience") session.audience = value as Audience;
  else session.answers[field] = value;
  const flow = flowOf(session.audience);
  const next = flow[flow.indexOf(field) + 1];
  if (next) {
    session.field = next;
    await deps.store.setSession(chatId, session);
    await ctx.editMessageText(questionText(next, session.audience), { reply_markup: questionKeyboard(next) });
    await ctx.answerCallbackQuery();
    return;
  }
  session.phase = "phone";
  const lead = await ensureQuizLead(ctx, deps, session, null);
  await deps.store.setSession(chatId, session);
  const tail = lead
    ? `\n\nЗаявка #${lead.id} принята.\nНапишите телефон — менеджер подтвердит размеры и наличие.`
    : "\n\nНапишите телефон — менеджер подтвердит размеры и наличие.";
  await ctx.editMessageText(resultText(session) + tail);
  await ctx.answerCallbackQuery({ text: "Подбор готов" });
}

async function statusReply(deps: QuizDeps, lead: Lead): Promise<string> {
  const lines = [`Заявка #${lead.id}`, `Статус: ${clientStatusText(lead.status)}`];
  const unpaid = (await deps.store.paymentsOfLead(lead.id)).filter((p) => p.status === "pending");
  for (const payment of unpaid) {
    lines.push(`Счёт #${payment.id} на ${formatSum(payment.amount)} ждёт оплаты.`);
  }
  if (unpaid.length) lines.push("", `Нажмите «${PAY_LABEL}», чтобы оплатить.`);
  return lines.join("\n");
}

/** Кнопка «Оплатить»: неоплаченные счета клиента со ссылками на страницу оплаты. */
async function payReply(ctx: Context, deps: QuizDeps, lead: Lead | undefined): Promise<void> {
  const unpaid = lead ? (await deps.store.paymentsOfLead(lead.id)).filter((p) => p.status === "pending") : [];
  if (!lead || !unpaid.length) {
    await ctx.reply(
      lead
        ? `По заявке #${lead.id} нет счетов к оплате. Менеджер выставит счёт, когда подтвердит размеры и наличие, — он придёт сюда.`
        : "Счетов пока нет. Сначала нажмите «Подобрать экипировку» или оставьте заявку на сайте.",
    );
    return;
  }
  const base = deps.publicUrl();
  const lines = unpaid.map(
    (p) => `Счёт #${p.id} — ${formatSum(p.amount)}${p.description ? ` (${p.description})` : ""}`,
  );
  const text = [`Счета к оплате по заявке #${lead.id}:`, ...lines, "", "🧪 Тестовый режим: настоящие деньги не списываются."].join("\n");
  const kb = new InlineKeyboard();
  for (const p of unpaid) kb.url(`Оплатить ${formatSum(p.amount)} · #${p.id}`, payPageUrl(base, p)).row();
  try {
    await ctx.reply(text, { reply_markup: kb });
  } catch (err) {
    // Telegram не принимает в кнопках адреса вроде http://127.0.0.1 — тогда даём ссылки текстом.
    if (!(err instanceof GrammyError)) throw err;
    const links = unpaid.map((p) => `#${p.id}: ${payPageUrl(base, p)}`);
    await ctx.reply([text, "", ...links].join("\n"), { link_preview_options: { is_disabled: true } });
  }
}

export async function onQuizMessage(ctx: Context, deps: QuizDeps): Promise<boolean> {
  const chatId = ctx.chat?.id;
  const text = ctx.message?.text?.trim();
  if (!chatId || !text) return false;
  if (text === PICK_LABEL) {
    await beginQuiz(ctx, deps);
    return true;
  }
  if (text === SITE_LABEL) {
    const url = deps.webAppUrl ?? deps.landingUrl;
    await ctx.reply(`Сайт: ${url}`);
    return true;
  }
  const session = await deps.store.getSession<Session>(chatId);
  if (text === PAY_LABEL) {
    const lead =
      (await deps.store.bindClient(chatId, ctx.from?.username)) ??
      (session?.leadId ? await deps.store.get(session.leadId) : undefined);
    await payReply(ctx, deps, lead);
    return true;
  }
  if (text === STATUS_LABEL) {
    const lead =
      (await deps.store.bindClient(chatId, ctx.from?.username)) ??
      (session?.leadId ? await deps.store.get(session.leadId) : undefined);
    if (!lead) {
      await ctx.reply("Заявок пока нет. Нажмите «Подобрать экипировку».");
      return true;
    }
    await ctx.reply(await statusReply(deps, lead), { reply_markup: homeKeyboard(deps.webAppUrl) });
    return true;
  }
  if (!session) return false;
  if (session.phase === "quiz") {
    await ctx.reply("Нажмите один из вариантов под вопросом.");
    return true;
  }
  const phone = normalizePhone(text);
  if (!phone || !session.audience) {
    // Не телефон — значит, вопрос менеджеру. Сессию закрываем, сообщение уйдёт менеджеру.
    await deps.store.clearSession(chatId);
    return false;
  }
  const lead = await ensureQuizLead(ctx, deps, session, phone);
  await deps.store.clearSession(chatId);
  if (!lead) return true;
  const hours = workStatus();
  const when = hours.open ? "Менеджер напишет в течение 15 минут." : "Менеджер ответит в рабочее время: пн–сб, 9:00–18:00.";
  await ctx.reply(`Спасибо! Телефон добавлен к заявке #${lead.id}.\n${when}\nПромокод: ${env.PROMO_CODE}`, {
    reply_markup: homeKeyboard(deps.webAppUrl),
  });
  return true;
}

async function ensureQuizLead(ctx: Context, deps: QuizDeps, session: Session, phone: string | null): Promise<Lead | undefined> {
  if (session.leadId && phone) {
    const duplicate = await deps.store.recentDuplicate(phone);
    const updated = await deps.store.update(session.leadId, (row) => {
      row.phoneE164 = phone;
      row.input.contact.phone = phone;
      if (duplicate && !row.flags.includes("dup")) row.flags.push("dup");
    });
    if (updated) {
      await deps.store.markPhone(phone, updated.id);
      // Карточка у менеджера обновится на месте, второй раз не придёт.
      await deps.notifyLead(updated);
    }
    return updated;
  }
  if (session.leadId) return deps.store.get(session.leadId);
  const audience = session.audience ?? "self";
  const branchB = audience === "team" || audience === "corp";
  const name = (ctx.from?.first_name || "Клиент").trim().slice(0, 50);
  const safeName = name.length >= 2 ? name : "Клиент";
  const username = ctx.from?.username;
  const answers: LeadInput["answers"] = {};
  if (!branchB) {
    if (session.answers.sport) answers.sport = [session.answers.sport];
    if (session.answers.items) answers.items = [session.answers.items];
    if (session.answers.size) answers.size = session.answers.size;
    if (session.answers.timing) answers.timing = session.answers.timing;
    if (session.answers.budget) answers.budget = session.answers.budget;
  } else {
    if (session.answers.b_sport) answers.b_sport = session.answers.b_sport;
    if (session.answers.b_items) answers.b_items = [session.answers.b_items];
    if (session.answers.quantity) answers.quantity = session.answers.quantity;
    if (session.answers.sizes_known) answers.sizes_known = session.answers.sizes_known;
    if (session.answers.deadline) answers.deadline = session.answers.deadline;
  }
  const input: LeadInput = {
    audience,
    answers,
    contact: {
      name: safeName,
      phone: phone || "уточняется",
      method: "telegram",
      tg_username: username ? `@${username}` : "",
      company: branchB ? "Команда из бота" : undefined,
      comment: `Подбор в боте: ${picksFor(session).map((item) => item.name).join(", ")}`,
    },
    consent: true,
    hp: "",
    meta: {
      utm_source: "telegram",
      utm_medium: "bot_quiz",
      device: "mobile",
      quiz_duration_sec: Math.max(8, Math.round((Date.now() - session.startedAt) / 1000)),
    },
  };
  const flags: string[] = [];
  if (phone && (await deps.store.recentDuplicate(phone))) flags.push("dup");
  const { score, label } = scoreLead(input);
  const id = await deps.store.nextId();
  const lead: Lead = {
    id,
    createdAt: new Date().toISOString(),
    input,
    phoneE164: phone || "",
    score,
    label,
    flags,
    status: "new",
    statusLog: [],
    tgDelivery: "pending",
    clientNotified: true,
    clientChatId: ctx.chat?.id,
  };
  await deps.store.create(lead);
  session.leadId = id;
  await deps.notifyLead(lead);
  return deps.store.get(id);
}
