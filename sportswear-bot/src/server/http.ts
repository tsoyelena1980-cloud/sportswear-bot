import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../env.js";
import { LeadInput, unknownAnswerIds, type QuizConfig } from "../domain/quiz.js";
import { projectRoot } from "../domain/quiz.js";
import { normalizePhone, scoreLead, signLead, workStatus, type Lead } from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import { handlePaymentRoute } from "../payments/routes.js";
import type { PaymentEvent } from "../payments/service.js";
import { handleAdminRoute } from "../admin/routes.js";
import type { AdminActions } from "../bot/bot.js";

const webRoot = path.join(projectRoot, "web");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function send(res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8"): void {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

export function readBody(req: IncomingMessage, limit = 16 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("too_large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length) return forwarded.split(",")[0]!.trim();
  return req.socket.remoteAddress ?? "unknown";
}

function telegramUserId(initData: string): number | null {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const data = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(env.TELEGRAM_BOT_TOKEN).digest();
  const check = createHmac("sha256", secret).update(data).digest("hex");
  if (check !== hash) return null;
  const raw = params.get("user");
  if (!raw) return null;
  try {
    const id = Number(JSON.parse(raw).id);
    return Number.isSafeInteger(id) ? id : null;
  } catch {
    return null;
  }
}

function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  const clean = origin.replace(/\/$/, "");
  const allowed = new Set([
    `http://127.0.0.1:${env.PORT}`,
    `http://localhost:${env.PORT}`,
    env.LANDING_URL.replace(/\/$/, ""),
  ]);
  if (host) {
    allowed.add(`https://${host}`);
    allowed.add(`http://${host}`);
  }
  return allowed.has(clean);
}

export type HttpDeps = {
  quiz: QuizConfig;
  store: Store;
  botUsername: () => string | null;
  onLead: (lead: Lead) => Promise<void>;
  onPaymentEvent: PaymentEvent;
  publicUrl: () => string;
  admin: AdminActions;
};

export async function handleRequest(req: IncomingMessage, res: ServerResponse, deps: HttpDeps): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${env.PORT}`);
      if (req.method === "GET" && url.pathname === "/health") {
        send(res, 200, { ok: true, uptime_sec: Math.round(process.uptime()), storage: deps.store.kind });
        return;
      }
      if (
        await handlePaymentRoute(req, res, url, {
          store: deps.store,
          publicUrl: deps.publicUrl,
          onPaymentEvent: deps.onPaymentEvent,
          readBody: (r) => readBody(r, 64 * 1024),
        })
      ) {
        return;
      }
      if (
        await handleAdminRoute(req, res, url, {
          store: deps.store,
          quiz: deps.quiz,
          actions: deps.admin,
          botUsername: deps.botUsername,
          publicUrl: deps.publicUrl,
          readBody: (r) => readBody(r),
          originAllowed: (r) => originAllowed(r.headers.origin, r.headers.host),
          clientIp,
        })
      ) {
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/quiz-config") {
        send(res, 200, deps.quiz);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/public-config") {
        const username = deps.botUsername();
        send(res, 200, {
          botUsername: username,
          botUrl: username ? `https://t.me/${username}` : null,
          promoPercent: deps.quiz.bonus.percent,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/lead") {
        const origin = req.headers.origin;
        if (!originAllowed(origin, req.headers.host)) {
          send(res, 403, { ok: false, error: "origin" });
          return;
        }
        if (await deps.store.rateLimited(clientIp(req))) {
          send(res, 429, { ok: false, error: "rate_limit" });
          return;
        }
        let json: unknown;
        try {
          json = JSON.parse(await readBody(req));
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          send(res, status === 413 ? 413 : 400, { ok: false, error: status === 413 ? "too_large" : "json" });
          return;
        }
        const initData =
          typeof json === "object" && json && "tg_init_data" in json
            ? String((json as { tg_init_data?: unknown }).tg_init_data ?? "")
            : "";
        const hp = typeof json === "object" && json && "hp" in json ? String((json as { hp?: unknown }).hp ?? "") : "";
        if (hp.trim()) {
          console.log("spam_honeypot");
          send(res, 200, { ok: true });
          return;
        }
        const parsed = LeadInput.safeParse(json);
        if (!parsed.success) {
          send(res, 422, {
            ok: false,
            error: "validation",
            fields: parsed.error.issues.map((issue) => issue.path.join(".")),
          });
          return;
        }
        const input = parsed.data;
        const unknown = unknownAnswerIds(deps.quiz, input);
        if (unknown.length) {
          send(res, 422, { ok: false, error: "validation", fields: unknown });
          return;
        }
        const audience = deps.quiz.audience[input.audience];
        if (!audience) {
          send(res, 422, { ok: false, error: "validation", fields: ["audience"] });
          return;
        }
        if (audience.branch === "B" && !input.contact.company?.trim()) {
          send(res, 422, { ok: false, error: "validation", fields: ["contact.company"] });
          return;
        }
        const phone = normalizePhone(input.contact.phone);
        if (!phone) {
          send(res, 422, { ok: false, error: "validation", fields: ["contact.phone"] });
          return;
        }
        const flags: string[] = [];
        if ((input.meta.quiz_duration_sec ?? 999) < env.MIN_QUIZ_SECONDS) flags.push("bot");
        if (await deps.store.recentDuplicate(phone)) flags.push("dup");
        const { score, label } = scoreLead(input);
        const id = await deps.store.nextId();
        const hours = workStatus();
        const lead: Lead = {
          id,
          createdAt: new Date().toISOString(),
          input,
          phoneE164: phone,
          score,
          label,
          flags,
          status: "new",
          statusLog: [],
          tgDelivery: "pending",
          clientNotified: false,
          clientChatId: telegramUserId(initData) ?? undefined,
        };
        await deps.store.create(lead);
        // Ждём отправку менеджеру до ответа: на Vercel функция «засыпает» сразу после ответа.
        await deps.onLead(lead).catch((err) => console.error(err));
        const username = deps.botUsername();
        const sig = signLead(id, env.DEEPLINK_SECRET);
        send(res, 200, {
          ok: true,
          lead_id: id,
          working_hours: hours.open,
          next_open: hours.nextOpen,
          deeplink: username ? `https://t.me/${username}?start=lead_${id}_${sig}` : null,
          promo_in_bot: true,
        });
        return;
      }
      if (req.method === "GET") {
        const pathname = url.pathname === "/admin" ? "/admin.html" : url.pathname;
        const requested = (pathname === "/" ? "index.html" : pathname).replace(/^[/\\]+/, "");
        const file = path.resolve(webRoot, requested);
        if (!file.startsWith(webRoot + path.sep) && file !== webRoot) {
          send(res, 403, { ok: false });
          return;
        }
        try {
          const data = await readFile(file);
          send(res, 200, data, MIME[path.extname(file)] ?? "application/octet-stream");
        } catch {
          send(res, 404, "Страница не найдена", "text/plain; charset=utf-8");
        }
        return;
      }
      send(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      console.error(err);
      if (!res.headersSent) send(res, 500, { ok: false, error: "server" });
    }
}

export function startHttp(deps: HttpDeps) {
  const server = createServer((req, res) => {
    void handleRequest(req, res, deps);
  });

  return new Promise<ReturnType<typeof createServer>>((resolve) => {
    server.listen(env.PORT, "127.0.0.1", () => resolve(server));
  });
}
