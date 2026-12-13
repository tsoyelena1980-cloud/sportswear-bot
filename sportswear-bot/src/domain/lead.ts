import { createHmac, timingSafeEqual } from "node:crypto";
import type { LeadInput, QuizConfig } from "./quiz.js";
import { labelOf, labelsOf } from "./quiz.js";

export type LeadStatus = "new" | "work" | "sale" | "refused" | "spam";
export type ScoreLabel = "hot" | "warm" | "cold";

export type Lead = {
  id: number;
  createdAt: string;
  input: LeadInput;
  phoneE164: string;
  score: number;
  label: ScoreLabel;
  flags: string[];
  status: LeadStatus;
  statusLog: { status: LeadStatus; at: string; by: string }[];
  tgDelivery: "pending" | "ok" | "failed" | "no_manager";
  tgMessageId?: number;
  tgText?: string;
  clientChatId?: number;
  clientNotified: boolean;
};

export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("998") && digits.length === 12) return `+${digits}`;
  if (digits.length === 9) return `+998${digits}`;
  if (raw.trim().startsWith("+") && digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

export function formatPhone(e164: string): string {
  if (!e164) return "не указан";
  if (e164.startsWith("+998") && e164.length === 13) {
    const d = e164.slice(4);
    return `+998 ${d.slice(0, 2)} ${d.slice(2, 5)}-${d.slice(5, 7)}-${d.slice(7)}`;
  }
  return e164;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const TZ = "Asia/Tashkent";

type Zoned = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

function zonedParts(date: Date): Zoned {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: weekdayMap[get("weekday")] ?? 0,
  };
}

function atTashkent(year: number, month: number, day: number, hour: number): Date {
  const m = String(month).padStart(2, "0");
  const d = String(day).padStart(2, "0");
  const h = String(hour).padStart(2, "0");
  return new Date(`${year}-${m}-${d}T${h}:00:00+05:00`);
}

export function workStatus(now = new Date()): { open: boolean; nextOpen: string | null } {
  const z = zonedParts(now);
  const workday = z.weekday >= 1 && z.weekday <= 6;
  const open = workday && z.hour >= 9 && z.hour < 18;
  if (open) return { open: true, nextOpen: null };
  let cursor = atTashkent(z.year, z.month, z.day, 9);
  if (!(workday && z.hour < 9)) cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  for (let i = 0; i < 8; i++) {
    const parts = zonedParts(cursor);
    if (parts.weekday >= 1 && parts.weekday <= 6) {
      const start = atTashkent(parts.year, parts.month, parts.day, 9);
      return { open: false, nextOpen: start.toISOString() };
    }
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }
  return { open: false, nextOpen: null };
}

export function formatTashkent(date: Date): string {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(date)
    .replace(",", "");
}

export function signLead(id: number, secret: string): string {
  return createHmac("sha256", secret).update(String(id)).digest("base64url").slice(0, 8);
}

export function verifyLeadSig(id: number, sig: string, secret: string): boolean {
  return safeEqual(sig, signLead(id, secret));
}

/** Подпись ссылки на оплату: без неё чужой счёт по номеру не открыть. */
export function signPayment(id: number, secret: string): string {
  return createHmac("sha256", secret).update(`pay:${id}`).digest("base64url").slice(0, 12);
}

export function verifyPaymentSig(id: number, sig: string, secret: string): boolean {
  return safeEqual(sig, signPayment(id, secret));
}

/** Сравнение строк за одинаковое время, чтобы подпись нельзя было подобрать по задержке ответа. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function daysUntil(isoDate: string, now: Date): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const target = new Date(`${isoDate}T00:00:00+05:00`).getTime();
  const todayParts = zonedParts(now);
  const today = atTashkent(todayParts.year, todayParts.month, todayParts.day, 0).getTime();
  return Math.round((target - today) / (24 * 60 * 60 * 1000));
}

export function scoreLead(input: LeadInput, now = new Date()): { score: number; label: ScoreLabel } {
  let score = 0;
  const a = input.answers;
  if (a.timing === "urgent") score += 3;
  else if (a.timing === "2w") score += 2;
  if (a.deadline === "lt_2w") score += 3;
  else if (a.deadline === "2_4w") score += 2;
  else if (a.deadline && /^\d{4}-\d{2}-\d{2}$/.test(a.deadline)) {
    const days = daysUntil(a.deadline, now);
    if (days !== null && days <= 14) score += 3;
    else if (days !== null && days <= 30) score += 2;
  }
  if (a.budget === "700_1500" || a.budget === "gt_1500") score += 2;
  if (a.items?.includes("full_kit")) score += 2;
  if (a.quantity === "26_50" || a.quantity === "51_100" || a.quantity === "gt_100") score += 3;
  else if (a.quantity === "11_25") score += 2;
  if (input.contact.tg_username) score += 1;
  if (input.contact.comment) score += 1;
  const label: ScoreLabel = score >= 7 ? "hot" : score >= 4 ? "warm" : "cold";
  return { score, label };
}

const LABEL_TEXT: Record<ScoreLabel, string> = {
  hot: "🔥 Горячий лид",
  warm: "🌤 Тёплый лид",
  cold: "❄️ Холодный лид",
};

export const METHOD_TEXT: Record<"telegram" | "whatsapp" | "call", string> = { telegram: "Telegram", whatsapp: "WhatsApp", call: "Звонок" };

export function leadMessage(quiz: QuizConfig, lead: Lead): string {
  const input = lead.input;
  const audience = quiz.audience[input.audience];
  const lines: string[] = [];
  lines.push(`<b>${LABEL_TEXT[lead.label]} · Заявка #${lead.id}</b>`);
  lines.push(escapeHtml(audience?.label ?? input.audience));
  if (input.audience === "gift") lines.push("🎁 Подарок");
  if (lead.flags.includes("bot")) lines.push("🤖 Подозрение на бота");
  if (lead.flags.includes("dup")) lines.push("🔁 Повторная заявка");
  lines.push("");
  const who = [escapeHtml(input.contact.name)];
  if (input.contact.company) who.push(escapeHtml(input.contact.company));
  lines.push(`👤 ${who.join(" · ")}`);
  lines.push(`📞 ${escapeHtml(formatPhone(lead.phoneE164))}`);
  const method = METHOD_TEXT[input.contact.method];
  const nick = input.contact.tg_username
    ? ` — ${escapeHtml(input.contact.tg_username.startsWith("@") ? input.contact.tg_username : `@${input.contact.tg_username}`)}`
    : "";
  lines.push(`💬 Связь: ${method}${nick}`);
  lines.push("");
  lines.push("━━━━━━━━━━━━━━");

  const push = (label: string, value: string | undefined) => {
    if (value) lines.push(`${label}: ${escapeHtml(value)}`);
  };

  if (input.audience === "self" || input.audience === "gift") {
    push("🏷 Спорт", labelsOf(quiz, "sport", input.answers.sport));
    push("👕 Нужно", labelsOf(quiz, "items", input.answers.items));
    const gender = labelOf(quiz, "gender", input.answers.gender);
    const size = labelOf(quiz, "size", input.answers.size);
    const extra = [
      input.answers.height_cm ? `${input.answers.height_cm} см` : "",
      input.answers.weight_kg ? `${input.answers.weight_kg} кг` : "",
    ]
      .filter(Boolean)
      .join(" / ");
    const sizeLine = [gender, size].filter(Boolean).join(" · ");
    if (sizeLine) lines.push(`📏 ${escapeHtml(extra ? `${sizeLine} (${extra})` : sizeLine)}`);
    push("⏱ Сроки", labelOf(quiz, "timing", input.answers.timing));
    push("💰 Бюджет", labelOf(quiz, "budget", input.answers.budget));
    push("⭐ Важно", labelOf(quiz, "priority", input.answers.priority));
  } else {
    push("📦 Нужно", labelsOf(quiz, "b_items", input.answers.b_items));
    const sport = labelOf(quiz, "b_sport", input.answers.b_sport);
    const other = input.answers.b_sport_other;
    push("🏷 Спорт", [sport, other].filter(Boolean).join(": "));
    push("🔢 Количество", labelOf(quiz, "quantity", input.answers.quantity));
    push("📏 Размеры", labelOf(quiz, "sizes_known", input.answers.sizes_known));
    if (input.answers.deadline) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(input.answers.deadline)) {
        const [y, m, d] = input.answers.deadline.split("-");
        const days = daysUntil(input.answers.deadline, new Date(lead.createdAt));
        const tail = days === null ? "" : ` (через ${days} дн.)`;
        lines.push(`📅 Дедлайн: ${d}.${m}.${y}${tail}`);
      } else {
        push("📅 Дедлайн", labelOf(quiz, "deadline", input.answers.deadline));
      }
    }
  }

  if (input.meta.product_ref) push("Товар", input.meta.product_ref);
  if (input.contact.comment) push("📝 Комментарий", input.contact.comment);
  lines.push("━━━━━━━━━━━━━━");
  const utm = [input.meta.utm_source, input.meta.utm_medium, input.meta.utm_campaign]
    .filter(Boolean)
    .join(" / ");
  if (utm) lines.push(`📊 Источник: ${escapeHtml(utm)}`);
  const device = [input.meta.device, input.meta.quiz_duration_sec != null ? `квиз за ${input.meta.quiz_duration_sec} сек` : ""]
    .filter(Boolean)
    .join(" · ");
  if (device) lines.push(`📱 ${escapeHtml(device)}`);
  lines.push(`🕒 ${formatTashkent(new Date(lead.createdAt))}`);
  for (const row of lead.statusLog) {
    lines.push("");
    lines.push(`${statusTitle(row.status)} · ${escapeHtml(row.by)} · ${formatTashkent(new Date(row.at))}`);
  }
  let text = lines.join("\n");
  if (text.length > 4000) text = text.slice(0, 3990) + "…";
  return text;
}

export function clientStatusText(status: LeadStatus): string {
  switch (status) {
    case "work":
      return "В работе";
    case "sale":
      return "Оформлена";
    case "refused":
    case "spam":
      return "Закрыта";
    default:
      return "Принята";
  }
}

export function clientStatusNotice(id: number, status: LeadStatus, asked = false): string | null {
  if (status === "spam" && !asked) return null;
  const lines = [`Заявка #${id}`, `Статус: ${clientStatusText(status)}`];
  if (status === "work") lines.push("Менеджер взял в работу.");
  if (status === "sale") lines.push("Заказ оформлен.");
  if (status === "refused" || (status === "spam" && asked)) lines.push("Если вопрос остался, напишите в этот чат.");
  return lines.join("\n");
}

export function statusTitle(status: LeadStatus): string {
  switch (status) {
    case "work":
      return "✅ В работе";
    case "sale":
      return "🏁 Продажа";
    case "refused":
      return "❌ Отказ";
    case "spam":
      return "🚫 Спам";
    default:
      return "🆕 Новая";
  }
}

/** Ответы квиза по полям — для карточки заказа в админке. */
export function leadFields(quiz: QuizConfig, lead: Lead): { label: string; value: string }[] {
  const input = lead.input;
  const a = input.answers;
  const rows: { label: string; value: string | undefined }[] = [];
  if (input.audience === "self" || input.audience === "gift") {
    const body = [a.height_cm ? `${a.height_cm} см` : "", a.weight_kg ? `${a.weight_kg} кг` : ""].filter(Boolean).join(" / ");
    const size = [labelOf(quiz, "gender", a.gender), labelOf(quiz, "size", a.size)].filter(Boolean).join(" · ");
    rows.push(
      { label: "Спорт", value: labelsOf(quiz, "sport", a.sport) },
      { label: "Нужно", value: labelsOf(quiz, "items", a.items) },
      { label: "Размер", value: [size, body].filter(Boolean).join(" ") || undefined },
      { label: "Сроки", value: labelOf(quiz, "timing", a.timing) },
      { label: "Бюджет", value: labelOf(quiz, "budget", a.budget) },
      { label: "Важно", value: labelOf(quiz, "priority", a.priority) },
    );
  } else {
    let deadline = labelOf(quiz, "deadline", a.deadline);
    if (a.deadline && /^\d{4}-\d{2}-\d{2}$/.test(a.deadline)) {
      const [y, m, d] = a.deadline.split("-");
      deadline = `${d}.${m}.${y}`;
    }
    rows.push(
      { label: "Компания", value: input.contact.company },
      { label: "Спорт", value: [labelOf(quiz, "b_sport", a.b_sport), a.b_sport_other].filter(Boolean).join(": ") || undefined },
      { label: "Нужно", value: labelsOf(quiz, "b_items", a.b_items) },
      { label: "Количество", value: labelOf(quiz, "quantity", a.quantity) },
      { label: "Размеры", value: labelOf(quiz, "sizes_known", a.sizes_known) },
      { label: "Дедлайн", value: deadline },
    );
  }
  rows.push(
    { label: "Товар", value: input.meta.product_ref },
    { label: "Комментарий", value: input.contact.comment },
    {
      label: "Источник",
      value: [input.meta.utm_source, input.meta.utm_medium, input.meta.utm_campaign].filter(Boolean).join(" / ") || undefined,
    },
    {
      label: "Устройство",
      value:
        [input.meta.device, input.meta.quiz_duration_sec != null ? `квиз за ${input.meta.quiz_duration_sec} сек` : ""]
          .filter(Boolean)
          .join(" · ") || undefined,
    },
  );
  return rows.filter((row): row is { label: string; value: string } => Boolean(row.value));
}

export const STATUS_TEXT: Record<LeadStatus, string> = {
  new: "Новая",
  work: "В работе",
  sale: "Продажа",
  refused: "Отказ",
  spam: "Спам",
};
