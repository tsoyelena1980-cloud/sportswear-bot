import type { IncomingMessage, ServerResponse } from "node:http";
import { env } from "../env.js";
import { verifyPaymentSig } from "../domain/lead.js";
import type { Store } from "../domain/store.js";
import type { Provider } from "../domain/payment.js";
import { enabledProviders, markPaid, payPageUrl, type PaymentEvent } from "./service.js";
import { isDemo, runDemo, type DemoOutcome, type DemoProvider } from "./demo.js";
import { createCheckout, getCheckout, verifyStripeSignature } from "./stripe.js";
import { handlePayme, paymeCheckoutUrl } from "./payme.js";
import { clickCheckoutUrl, clickSign, handleClick } from "./click.js";
import { demoPage, notFoundPage, payPage, type PageNotice } from "./page.js";

export type PaymentDeps = {
  store: Store;
  publicUrl: () => string;
  onPaymentEvent: PaymentEvent;
  readBody: (req: IncomingMessage) => Promise<string>;
};

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

const PROVIDER_ERROR: PageNotice = {
  kind: "error",
  text: "Не удалось открыть страницу оплаты. Попробуйте ещё раз или выберите другой способ.",
};

/** Обрабатывает всё под /api/pay/. Возвращает false, если адрес не относится к оплате. */
export async function handlePaymentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PaymentDeps,
): Promise<boolean> {
  const { store } = deps;
  const path = url.pathname.replace(/\/$/, "");
  if (!path.startsWith("/api/pay/")) return false;

  // --- уведомления от платёжных систем ---
  if (req.method === "POST" && path === "/api/pay/payme") {
    const body = await deps.readBody(req);
    json(res, 200, await handlePayme(body, req.headers.authorization, store, deps.onPaymentEvent));
    return true;
  }

  const click = /^\/api\/pay\/click\/(prepare|complete)$/.exec(path);
  if (req.method === "POST" && click) {
    const body = await deps.readBody(req);
    const type = req.headers["content-type"] ?? "";
    let params: Record<string, string>;
    try {
      params = type.includes("json")
        ? Object.fromEntries(Object.entries(JSON.parse(body) as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : Object.fromEntries(new URLSearchParams(body));
    } catch {
      params = {};
    }
    json(res, 200, await handleClick(click[1] as "prepare" | "complete", params, store, deps.onPaymentEvent));
    return true;
  }

  if (req.method === "POST" && path === "/api/pay/stripe/webhook") {
    const body = await deps.readBody(req);
    if (!env.STRIPE_WEBHOOK_SECRET || !verifyStripeSignature(body, req.headers["stripe-signature"] as string | undefined, env.STRIPE_WEBHOOK_SECRET)) {
      json(res, 400, { ok: false, error: "signature" });
      return true;
    }
    const event = JSON.parse(body) as {
      type: string;
      data: { object: { id: string; payment_status?: string; metadata?: Record<string, string> } };
    };
    const session = event.data.object;
    const paidEvent = event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded";
    const paymentId = Number(session.metadata?.payment_id);
    if (paidEvent && session.payment_status === "paid" && Number.isSafeInteger(paymentId)) {
      const { payment, changed } = await markPaid(store, paymentId, "stripe", session.id);
      if (payment && changed) await deps.onPaymentEvent(payment, "paid").catch((err) => console.error(err));
    }
    json(res, 200, { received: true });
    return true;
  }

  // --- имитация Payme и Click: /api/pay/<номер>/<подпись>/demo/<payme|click> ---
  const demo = /^\/api\/pay\/(\d{1,12})\/([A-Za-z0-9_-]{12})\/demo\/(payme|click)$/.exec(path);
  if (demo) {
    const demoId = Number(demo[1]);
    const provider = demo[3] as DemoProvider;
    const demoPayment = verifyPaymentSig(demoId, demo[2] ?? "", env.DEEPLINK_SECRET) ? await store.getPayment(demoId) : undefined;
    if (!demoPayment || !isDemo(provider) || (req.method !== "GET" && req.method !== "POST")) {
      html(res, 404, notFoundPage());
      return true;
    }
    const base = path.replace(/\/demo\/(payme|click)$/, "");
    if (demoPayment.status !== "pending") {
      redirect(res, base);
      return true;
    }
    if (req.method === "GET") {
      html(res, 200, demoPage(demoPayment, provider, base));
      return true;
    }
    // Форму можно отправить только со страницы самого сайта.
    const origin = req.headers.origin;
    if (origin && origin !== "null" && new URL(origin).host !== req.headers.host) {
      html(res, 403, demoPage(demoPayment, provider, base, { kind: "error", text: "Запрос пришёл с чужого сайта." }));
      return true;
    }
    const outcome = new URLSearchParams(await deps.readBody(req)).get("outcome");
    if (outcome !== "pay" && outcome !== "decline") {
      html(res, 400, demoPage(demoPayment, provider, base, { kind: "error", text: "Выберите результат оплаты." }));
      return true;
    }
    const result = await runDemo(provider, outcome as DemoOutcome, demoPayment, store, deps.onPaymentEvent, {
      payme: handlePayme,
      click: handleClick,
      clickSign,
    });
    if (!result.ok) {
      html(res, 409, demoPage(demoPayment, provider, base, { kind: "error", text: `Платёжная система ответила ошибкой: ${result.error}` }));
      return true;
    }
    redirect(res, outcome === "pay" ? `${base}/done` : `${base}?result=declined`);
    return true;
  }

  // --- страницы для клиента: /api/pay/<номер>/<подпись>[/stripe|payme|click|done] ---
  const page = /^\/api\/pay\/(\d{1,12})\/([A-Za-z0-9_-]{12})(?:\/(stripe|payme|click|done))?$/.exec(path);
  if (req.method !== "GET" || !page) {
    html(res, 404, notFoundPage());
    return true;
  }
  const id = Number(page[1]);
  const action = page[3];
  const payment = verifyPaymentSig(id, page[2] ?? "", env.DEEPLINK_SECRET) ? await store.getPayment(id) : undefined;
  if (!payment) {
    html(res, 404, notFoundPage());
    return true;
  }
  const pagePath = path.replace(/\/(stripe|payme|click|done)$/, "");
  const pageUrl = payPageUrl(deps.publicUrl(), payment);
  const providers = enabledProviders();

  if (action === "done") {
    let current = payment;
    const sessionId = url.searchParams.get("session_id");
    if (sessionId && current.status !== "paid" && providers.includes("stripe")) {
      // Проверяем оплату напрямую в Stripe: так всё работает и без webhook (например, на своём компьютере).
      try {
        const session = await getCheckout(sessionId);
        if (session.payment_status === "paid" && Number(session.metadata?.payment_id) === payment.id) {
          const result = await markPaid(store, payment.id, "stripe", session.id);
          if (result.payment) current = result.payment;
          if (result.payment && result.changed) await deps.onPaymentEvent(result.payment, "paid").catch((err) => console.error(err));
        }
      } catch (err) {
        console.error("Stripe: не удалось проверить оплату:", err);
      }
    }
    const notice: PageNotice | undefined =
      current.status === "paid"
        ? undefined
        : { kind: "info", text: "Ждём подтверждения от платёжной системы. Обновите страницу через минуту." };
    html(res, 200, payPage(current, pagePath, providers, notice));
    return true;
  }

  if (action) {
    const provider = action as Provider;
    if (payment.status !== "pending" || !providers.includes(provider)) {
      redirect(res, pagePath);
      return true;
    }
    try {
      const doneUrl = `${pageUrl}/done`;
      if (provider === "stripe") {
        const session = await createCheckout(payment, pageUrl);
        await store.updatePayment(payment.id, (row) => {
          row.stripeSessionId = session.id;
        });
        if (!session.url) throw new Error("Stripe не вернул ссылку");
        redirect(res, session.url);
      } else if (isDemo(provider)) {
        redirect(res, `${pagePath}/demo/${provider}`);
      } else if (provider === "payme") {
        redirect(res, paymeCheckoutUrl(payment, doneUrl));
      } else {
        redirect(res, clickCheckoutUrl(payment, doneUrl));
      }
    } catch (err) {
      console.error(`Оплата ${provider}, счёт #${payment.id}:`, err);
      html(res, 502, payPage(payment, pagePath, providers, PROVIDER_ERROR));
    }
    return true;
  }

  const declined: PageNotice | undefined =
    url.searchParams.get("result") === "declined" && payment.status === "pending"
      ? { kind: "error", text: "Банк отклонил платёж (имитация). Деньги не списаны — попробуйте ещё раз или выберите другой способ." }
      : undefined;
  html(res, 200, payPage(payment, pagePath, providers, declined));
  return true;
}
