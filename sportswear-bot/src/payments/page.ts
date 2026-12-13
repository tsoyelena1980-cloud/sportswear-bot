import { escapeHtml, formatTashkent } from "../domain/lead.js";
import { formatSum, PROVIDER_TITLE, type Payment, type Provider } from "../domain/payment.js";
import { stripeAmount } from "./stripe.js";
import { isDemo, type DemoProvider } from "./demo.js";
import { paidVia } from "./service.js";

export type PageNotice = { kind: "error" | "info"; text: string };

const STYLE = `
.pay { max-width: 560px; margin: 0 auto; padding: var(--s-6) var(--s-4) var(--s-8); }
.pay h1 { font-family: var(--font-display); font-size: var(--fs-h1); line-height: var(--lh-h1); margin: 0 0 var(--s-4); text-transform: uppercase; overflow-wrap: anywhere; }
.pay .test { display: inline-block; margin: 0 0 var(--s-5); padding: 4px 10px; background: var(--ink); color: var(--white); font-family: var(--font-mono); font-size: 13px; }
.pay dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; margin: 0 0 var(--s-5); padding: var(--s-4); background: var(--white); border: 2px solid var(--ink); }
.pay dt { color: var(--graphite); }
.pay dd { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.pay .sum { font-family: var(--font-display); font-size: var(--fs-h2); line-height: var(--lh-h2); }
.pay .ways { display: grid; gap: 12px; margin: 0 0 var(--s-5); padding: 0; list-style: none; }
.pay .ways .btn { width: 100%; box-sizing: border-box; flex-direction: column; gap: 2px; padding: 10px 18px; text-align: center; }
.pay .ways small { font-family: var(--font-text); font-size: 14px; font-weight: 400; text-transform: none; letter-spacing: 0; opacity: .9; }
.pay .notice { margin: 0 0 var(--s-5); padding: 12px var(--s-4); border-left: 6px solid var(--field); background: var(--paper-2); }
.pay .notice.error { border-color: var(--accent); }
.pay .status { margin: 0 0 var(--s-5); padding: var(--s-4); background: var(--field); color: var(--white); font-size: 20px; font-weight: 700; }
.pay .status.off { background: var(--graphite); }
.pay .hint { color: var(--graphite); font-size: 15px; }
.pay .hint code { font-family: var(--font-mono); white-space: nowrap; }
.pay .demo-actions { display: grid; gap: 12px; margin: 0 0 var(--s-5); }
.pay .demo-actions .btn { width: 100%; box-sizing: border-box; text-transform: none; letter-spacing: 0; }
.pay .back { display: inline-block; margin-top: var(--s-2); }
`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <meta name="theme-color" content="#F1EEE6">
  <title>${escapeHtml(title)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Fira+Sans+Extra+Condensed:wght@700;800&family=Golos+Text:wght@400;600&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/styles.css">
  <style>${STYLE}</style>
</head>
<body>
  <main class="pay">
${body}
  </main>
</body>
</html>`;
}

export function notFoundPage(): string {
  return layout(
    "Счёт не найден",
    `<h1>Счёт не найден</h1>
    <p>Ссылка устарела или скопирована не полностью. Откройте счёт из сообщения в Telegram или напишите менеджеру.</p>
    <p><a class="btn secondary" href="/">На сайт</a></p>`,
  );
}

function noticeHtml(notice?: PageNotice): string {
  if (!notice) return "";
  const role = notice.kind === "error" ? "alert" : "status";
  return `<p class="notice ${notice.kind}" role="${role}">${escapeHtml(notice.text)}</p>`;
}

function providerButton(provider: Provider, payment: Payment, path: string): string {
  let extra = "";
  if (provider === "stripe") {
    const { label } = stripeAmount(payment.amount);
    extra = label ? `<small>Visa, Mastercard · спишется ${label} по тестовому курсу</small>` : "<small>Visa, Mastercard</small>";
  }
  if (provider === "payme") extra = "<small>Uzcard, Humo</small>";
  if (provider === "click") extra = "<small>Uzcard, Humo, кошелёк Click</small>";
  if (isDemo(provider)) extra = `<small>Имитация: ${PROVIDER_TITLE[provider]} не открывается, деньги не списываются</small>`;
  return `<li><a class="btn" href="${path}/${provider}">Оплатить через ${PROVIDER_TITLE[provider]}${extra}</a></li>`;
}

/** Страница имитации Payme или Click: вместо оплаты картой выбираем результат, который пришлёт платёжная система. */
export function demoPage(payment: Payment, provider: DemoProvider, pagePath: string, notice?: PageNotice): string {
  const title = PROVIDER_TITLE[provider];
  return layout(
    `Имитация оплаты ${title} · счёт #${payment.id}`,
    `<h1>Имитация оплаты ${escapeHtml(title)}</h1>
    <p class="test">ДЕМО · ${escapeHtml(title)} не открывается, деньги не списываются</p>
    ${noticeHtml(notice)}
    <dl>
      <dt>Счёт</dt><dd>#${payment.id}</dd>
      <dt>Сумма</dt><dd class="sum">${formatSum(payment.amount)}</dd>
    </dl>
    <p>На этом шаге клиент платит в приложении ${escapeHtml(title)}. Здесь вместо этого можно выбрать, что ответит банк: сайт получит такие же запросы, какие прислал бы настоящий ${escapeHtml(title)}.</p>
    <form class="demo-actions" method="post" action="${pagePath}/demo/${provider}">
      <button class="btn" type="submit" name="outcome" value="pay">Оплата прошла</button>
      <button class="btn secondary" type="submit" name="outcome" value="decline">Банк отклонил платёж</button>
    </form>
    <a class="back" href="${pagePath}">← Выбрать другой способ</a>`,
  );
}

export function payPage(payment: Payment, path: string, providers: Provider[], notice?: PageNotice): string {
  const summary = `<dl>
      <dt>Счёт</dt><dd>#${payment.id}</dd>
      <dt>Заявка</dt><dd>#${payment.leadId}</dd>
      ${payment.description ? `<dt>За что</dt><dd>${escapeHtml(payment.description)}</dd>` : ""}
      <dt>Сумма</dt><dd class="sum">${formatSum(payment.amount)}</dd>
    </dl>`;

  let main: string;
  if (payment.status === "paid") {
    const when = payment.paidAt ? formatTashkent(new Date(payment.paidAt)) : "";
    const via = paidVia(payment);
    const how = via ? ` через ${via}` : "";
    main = `<p class="status" role="status">✓ Оплачено${escapeHtml(how)}${when ? `, ${when}` : ""}</p>
    <p>Спасибо! Менеджер свяжется с вами в Telegram, чтобы договориться о доставке.</p>`;
  } else if (payment.status === "cancelled") {
    main = `<p class="status off" role="status">Счёт отменён</p>
    <p>Если вы всё ещё хотите оплатить заказ, напишите менеджеру в Telegram — он выставит новый счёт.</p>`;
  } else if (!providers.length) {
    main = `<p class="notice">Онлайн-оплата пока не подключена. Напишите менеджеру в Telegram — он подскажет, как оплатить.</p>`;
  } else {
    const stripeHint = providers.includes("stripe")
      ? `<p class="hint">Тестовая карта Stripe: <code>4242 4242 4242 4242</code>, любой будущий срок, любой CVC.</p>`
      : "";
    main = `<ul class="ways" aria-label="Способ оплаты">
      ${providers.map((p) => providerButton(p, payment, path)).join("\n      ")}
    </ul>
    ${stripeHint}
    ${providers.some((p) => (p === "payme" || p === "click") && !isDemo(p)) ? `<p class="hint">Payme и Click в тестовом режиме принимают только тестовые карты из их песочниц.</p>` : ""}`;
  }

  return layout(
    `Счёт #${payment.id}`,
    `<h1>Оплата заказа</h1>
    <p class="test">ТЕСТОВЫЙ РЕЖИМ · деньги не списываются</p>
    ${noticeHtml(notice)}
    ${summary}
    ${main}`,
  );
}
