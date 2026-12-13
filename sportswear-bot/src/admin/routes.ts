import type { IncomingMessage, ServerResponse } from "node:http";
import {
  formatPhone,
  leadFields,
  METHOD_TEXT,
  STATUS_TEXT,
  type Lead,
  type LeadStatus,
} from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import type { QuizConfig } from "../domain/quiz.js";
import { parseSum, PROVIDER_TITLE, type Payment } from "../domain/payment.js";
import { enabledProviders, payPageUrl } from "../payments/service.js";
import type { AdminActions } from "../bot/bot.js";
import {
  adminEnabled,
  checkPassword,
  issueSession,
  managerStartPayload,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  verifySession,
} from "./auth.js";

export type AdminDeps = {
  store: Store;
  quiz: QuizConfig;
  actions: AdminActions;
  botUsername: () => string | null;
  publicUrl: () => string;
  readBody: (req: IncomingMessage) => Promise<string>;
  originAllowed: (req: IncomingMessage) => boolean;
  clientIp: (req: IncomingMessage) => string;
};

const STATUSES: LeadStatus[] = ["new", "work", "sale", "refused", "spam"];

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function paymentView(payment: Payment, base: string) {
  return {
    id: payment.id,
    amount: payment.amount,
    description: payment.description,
    status: payment.status,
    createdAt: payment.createdAt,
    paidAt: payment.paidAt ?? null,
    provider: payment.provider ? PROVIDER_TITLE[payment.provider] : null,
    url: payPageUrl(base, payment),
  };
}

function leadSummary(quiz: QuizConfig, lead: Lead, payments: Payment[]) {
  return {
    id: lead.id,
    createdAt: lead.createdAt,
    name: lead.input.contact.name,
    company: lead.input.contact.company ?? null,
    phone: lead.phoneE164 ? formatPhone(lead.phoneE164) : null,
    audience: quiz.audience[lead.input.audience]?.label ?? lead.input.audience,
    label: lead.label,
    status: lead.status,
    statusText: STATUS_TEXT[lead.status],
    flags: lead.flags,
    source: lead.input.meta.utm_medium === "bot_quiz" ? "bot" : "site",
    payments: payments.map((p) => ({ id: p.id, amount: p.amount, status: p.status })),
  };
}

async function readJson(req: IncomingMessage, deps: AdminDeps): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await deps.readBody(req)) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Обрабатывает всё под /api/admin/. Возвращает false, если адрес не относится к админке. */
export async function handleAdminRoute(req: IncomingMessage, res: ServerResponse, url: URL, deps: AdminDeps): Promise<boolean> {
  const path = url.pathname.replace(/\/$/, "");
  if (!path.startsWith("/api/admin")) return false;
  const { store, quiz, actions } = deps;
  const method = req.method ?? "GET";
  const base = deps.publicUrl();

  // Все изменения — только POST с нашего сайта и с JSON-телом (защита от подделки запросов с чужих сайтов).
  if (method === "POST") {
    const type = req.headers["content-type"] ?? "";
    if (!deps.originAllowed(req) || !type.includes("application/json")) {
      json(res, 403, { ok: false, error: "Запрос отклонён." });
      return true;
    }
  }

  const authed = verifySession(readCookie(req.headers.cookie, SESSION_COOKIE));

  if (method === "GET" && path === "/api/admin/session") {
    json(res, 200, { enabled: adminEnabled(), authed });
    return true;
  }

  if (method === "POST" && path === "/api/admin/login") {
    if (!adminEnabled()) {
      json(res, 503, { ok: false, error: "Админка выключена: задайте ADMIN_PASSWORD в настройках сайта." });
      return true;
    }
    if (await store.rateLimited(`admin-login:${deps.clientIp(req)}`, 5)) {
      json(res, 429, { ok: false, error: "Слишком много попыток. Подождите 10 минут." });
      return true;
    }
    const body = await readJson(req, deps);
    if (!checkPassword(String(body?.password ?? ""))) {
      json(res, 401, { ok: false, error: "Неверный пароль." });
      return true;
    }
    const { token, maxAge } = issueSession();
    const secure = base.startsWith("https://");
    json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(token, maxAge, secure) });
    return true;
  }

  if (method === "POST" && path === "/api/admin/logout") {
    json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0, base.startsWith("https://")) });
    return true;
  }

  if (!authed) {
    json(res, 401, { ok: false, error: "Войдите в админку." });
    return true;
  }

  if (method === "GET" && path === "/api/admin/overview") {
    const [leads, payments, manager] = await Promise.all([store.recent(300), store.recentPayments(1000), store.getManager()]);
    const byLead = new Map<number, Payment[]>();
    for (const payment of payments) byLead.set(payment.leadId, [...(byLead.get(payment.leadId) ?? []), payment]);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tashkent", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const todayStart = new Date(`${day}T00:00:00+05:00`).getTime();
    json(res, 200, {
      leads: leads.reverse().map((lead) => leadSummary(quiz, lead, byLead.get(lead.id) ?? [])),
      stats: {
        today: leads.filter((lead) => new Date(lead.createdAt).getTime() >= todayStart).length,
        fresh: leads.filter((lead) => lead.status === "new").length,
        awaitingPayment: payments.filter((p) => p.status === "pending").length,
      },
      telegram: { connected: Boolean(manager), fixed: store.managerFixed, botUsername: deps.botUsername() },
      providers: enabledProviders().map((p) => PROVIDER_TITLE[p]),
    });
    return true;
  }

  if (method === "POST" && path === "/api/admin/telegram/link") {
    const username = deps.botUsername();
    if (!username) {
      json(res, 503, { ok: false, error: "Бот ещё не на связи с Telegram. Обновите страницу через минуту." });
      return true;
    }
    json(res, 200, { ok: true, url: `https://t.me/${username}?start=${managerStartPayload()}` });
    return true;
  }

  if (method === "POST" && path === "/api/admin/telegram/disconnect") {
    if (store.managerFixed) {
      json(res, 409, { ok: false, error: "Чат задан в настройках (TELEGRAM_MANAGER_CHAT_ID) и отключается только там." });
      return true;
    }
    await store.clearManager();
    json(res, 200, { ok: true });
    return true;
  }

  const leadMatch = /^\/api\/admin\/leads\/(\d{1,12})(?:\/(status|invoice))?$/.exec(path);
  if (leadMatch) {
    const id = Number(leadMatch[1]);
    const action = leadMatch[2];

    if (method === "GET" && !action) {
      const lead = await store.get(id);
      if (!lead) {
        json(res, 404, { ok: false, error: `Заказ #${id} не найден.` });
        return true;
      }
      const payments = await store.paymentsOfLead(id);
      const nick = lead.input.contact.tg_username?.replace(/^@/, "");
      json(res, 200, {
        ...leadSummary(quiz, lead, payments),
        phoneRaw: lead.phoneE164 || null,
        method: METHOD_TEXT[lead.input.contact.method],
        telegram: nick || null,
        inBot: Boolean(lead.clientChatId),
        fields: leadFields(quiz, lead),
        history: lead.statusLog.map((row) => ({ ...row, statusText: STATUS_TEXT[row.status] })),
        paymentsFull: payments.map((p) => paymentView(p, base)).reverse(),
      });
      return true;
    }

    if (method === "POST" && action === "status") {
      const body = await readJson(req, deps);
      const status = String(body?.status ?? "") as LeadStatus;
      if (!STATUSES.includes(status)) {
        json(res, 422, { ok: false, error: "Неизвестный статус." });
        return true;
      }
      const lead = await actions.setStatus(id, status);
      if (!lead) {
        json(res, 404, { ok: false, error: `Заказ #${id} не найден.` });
        return true;
      }
      json(res, 200, { ok: true, status: lead.status, statusText: STATUS_TEXT[lead.status] });
      return true;
    }

    if (method === "POST" && action === "invoice") {
      const body = await readJson(req, deps);
      const amount = parseSum(String(body?.amount ?? ""));
      if (!amount) {
        json(res, 422, { ok: false, error: "Сумма — целое число от 1 000 до 100 000 000 сум.", field: "amount" });
        return true;
      }
      const description = String(body?.description ?? "").trim().slice(0, 200);
      const result = await actions.issueInvoice(id, amount, description);
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.error });
        return true;
      }
      json(res, 200, { ok: true, payment: paymentView(result.payment, base), sentToClient: result.sentToClient });
      return true;
    }
  }

  const cancelMatch = /^\/api\/admin\/payments\/(\d{1,12})\/cancel$/.exec(path);
  if (method === "POST" && cancelMatch) {
    const result = await actions.cancelPayment(Number(cancelMatch[1]));
    if (!result.ok) {
      json(res, 409, { ok: false, error: result.error });
      return true;
    }
    json(res, 200, { ok: true, payment: paymentView(result.payment, base) });
    return true;
  }

  json(res, 404, { ok: false, error: "Не найдено." });
  return true;
}
