"use strict";

const STATUS = [
  ["new", "Новая"],
  ["work", "В работе"],
  ["sale", "Продажа"],
  ["refused", "Отказ"],
  ["spam", "Спам"],
];
const STATUS_TEXT = Object.fromEntries(STATUS);
const LABEL_TEXT = { hot: "🔥 Горячий", warm: "🌤 Тёплый", cold: "❄️ Холодный" };
const PAY_TEXT = { pending: "Ждёт оплаты", paid: "Оплачен", cancelled: "Отменён" };

const views = ["loading", "off", "login", "list", "lead"].reduce((acc, name) => {
  acc[name] = document.getElementById(`view-${name}`);
  return acc;
}, {});
const $ = (id) => document.getElementById(id);

let overview = null;
let filter = "all";
let query = "";
let toastTimer = 0;

// ---------- помощники ----------

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sum(amount) {
  return `${new Intl.NumberFormat("ru-RU").format(amount)} сум`;
}

function when(iso) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Asia/Tashkent",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

function show(name) {
  for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
  $("logout").hidden = !(name === "list" || name === "lead");
}

function toast(text, isError = false) {
  const el = $("toast");
  el.classList.toggle("is-error", isError);
  el.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.textContent = ""), 4000);
}

class AuthError extends Error {}

async function api(path, body) {
  const res = await fetch(`/api/admin/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // ответ без JSON — сообщение ниже
  }
  if (res.status === 401 && path !== "login") throw new AuthError("auth");
  if (!res.ok || data.ok === false) throw new Error(data.error || `Сервер ответил ${res.status}. Попробуйте ещё раз.`);
  return data;
}

function handleError(err, fallback) {
  if (err instanceof AuthError) {
    showLogin();
    return;
  }
  toast(err instanceof TypeError ? "Нет связи с сервером. Проверьте интернет." : err.message || fallback, true);
}

function badge(kind, value, text) {
  return `<span class="adm-badge ${kind}-${esc(value)}">${esc(text)}</span>`;
}

// ---------- вход ----------

function showLogin() {
  show("login");
  $("password").value = "";
  $("login-error").textContent = "";
  $("password").focus();
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("password");
  const button = event.currentTarget.querySelector("button");
  const error = $("login-error");
  if (!input.value) {
    error.textContent = "Введите пароль.";
    input.setAttribute("aria-invalid", "true");
    input.focus();
    return;
  }
  button.disabled = true;
  button.textContent = "Вхожу…";
  error.textContent = "";
  try {
    await api("login", { password: input.value });
    input.removeAttribute("aria-invalid");
    await route();
  } catch (err) {
    error.textContent = err instanceof TypeError ? "Нет связи с сервером." : err.message;
    input.setAttribute("aria-invalid", "true");
    input.select();
  } finally {
    button.disabled = false;
    button.textContent = "Войти";
  }
});

$("logout").addEventListener("click", async () => {
  try {
    await api("logout", {});
  } catch {
    // выходим в любом случае
  }
  overview = null;
  location.hash = "";
  showLogin();
});

// ---------- список заказов ----------

async function loadOverview() {
  overview = await api("overview");
}

function renderStats() {
  const s = overview.stats;
  $("stats").innerHTML = [
    [s.today, "заказов сегодня"],
    [s.fresh, "новых, без ответа"],
    [s.awaitingPayment, "счетов ждут оплаты"],
  ]
    .map(([n, text]) => `<li><b>${n}</b><span>${text}</span></li>`)
    .join("");
}

function renderTelegram() {
  const tg = overview.telegram;
  const card = $("tg-card");
  const pays = overview.providers.length
    ? `Оплата (тест): ${esc(overview.providers.join(", "))}.`
    : "Оплата не настроена: счета выставить нельзя, пока не добавлены ключи Stripe, Payme или Click.";
  if (tg.connected) {
    card.innerHTML = `<p><b>Уведомления в Telegram подключены.</b> Новые заказы и оплаты приходят в чат с ботом${
      tg.botUsername ? ` @${esc(tg.botUsername)}` : ""
    }. ${pays}</p>
      <div class="adm-actions">
        ${tg.fixed ? '<span class="adm-muted">Чат задан в настройках сайта</span>' : '<button class="text-btn" type="button" id="tg-off">Отключить</button>'}
        <button class="text-btn" type="button" id="tg-on">Подключить другой чат</button>
      </div>`;
  } else {
    card.innerHTML = `<p><b>Уведомления в Telegram не подключены.</b> Нажмите кнопку и в открывшемся боте — «Старт»: новые заказы будут приходить туда. ${pays}</p>
      <div class="adm-actions"><button class="btn adm-small" type="button" id="tg-on">Подключить Telegram</button></div>`;
  }
  $("tg-on")?.addEventListener("click", connectTelegram);
  $("tg-off")?.addEventListener("click", disconnectTelegram);
}

async function connectTelegram(event) {
  const button = event.currentTarget;
  button.disabled = true;
  // Окно открываем сразу (по клику), иначе браузер заблокирует его как всплывающее.
  const win = window.open("about:blank", "_blank");
  try {
    const { url } = await api("telegram/link", {});
    if (win) win.location.href = url;
    else location.href = url;
    toast("Нажмите «Старт» в боте, затем обновите эту страницу.");
  } catch (err) {
    win?.close();
    handleError(err, "Не удалось получить ссылку.");
  } finally {
    button.disabled = false;
  }
}

async function disconnectTelegram(event) {
  if (!confirm("Отключить уведомления о заказах в Telegram? Заказы останутся в админке.")) return;
  event.currentTarget.disabled = true;
  try {
    await api("telegram/disconnect", {});
    await loadOverview();
    renderTelegram();
    toast("Уведомления отключены.");
  } catch (err) {
    handleError(err, "Не удалось отключить.");
  }
}

function renderFilter() {
  const counts = { all: overview.leads.length };
  for (const lead of overview.leads) counts[lead.status] = (counts[lead.status] ?? 0) + 1;
  $("filter").innerHTML = [["all", "Все"], ...STATUS]
    .map(
      ([value, text]) =>
        `<button class="adm-chip" type="button" data-filter="${value}" aria-pressed="${filter === value}">${text} · ${counts[value] ?? 0}</button>`,
    )
    .join("");
}

function matches(lead) {
  if (filter !== "all" && lead.status !== filter) return false;
  if (!query) return true;
  const q = query.toLowerCase().replace(/^#/, "");
  const digits = q.replace(/\D/g, "");
  return (
    String(lead.id).includes(q) ||
    lead.name.toLowerCase().includes(q) ||
    (lead.company ?? "").toLowerCase().includes(q) ||
    (digits.length >= 3 && (lead.phone ?? "").replace(/\D/g, "").includes(digits))
  );
}

function paymentCell(lead) {
  if (!lead.payments.length) return '<span class="adm-muted">—</span>';
  const last = lead.payments[lead.payments.length - 1];
  return `${badge("p", last.status, PAY_TEXT[last.status])}<br><span class="adm-muted">${sum(last.amount)}</span>`;
}

function renderList() {
  const rows = overview.leads.filter(matches);
  const body = $("list-body");
  if (!overview.leads.length) {
    body.innerHTML = `<div class="adm-empty"><p><b>Заказов пока нет.</b></p><p>Они появятся, когда клиент пройдёт подбор на сайте или в боте.</p></div>`;
    return;
  }
  if (!rows.length) {
    body.innerHTML = `<div class="adm-empty"><p>Ничего не нашлось${query ? ` по запросу «${esc(query)}»` : ""}.</p>
      <button class="btn secondary adm-small" type="button" id="reset-filter">Показать все заказы</button></div>`;
    $("reset-filter").addEventListener("click", () => {
      filter = "all";
      query = "";
      $("search").value = "";
      renderFilter();
      renderList();
    });
    return;
  }
  body.innerHTML = `<table class="adm-table">
    <thead><tr><th scope="col">Заказ</th><th scope="col">Клиент</th><th scope="col">Телефон</th><th scope="col">Для кого</th><th scope="col">Статус</th><th scope="col">Оплата</th></tr></thead>
    <tbody>${rows
      .map(
        (lead) => `<tr>
        <td data-label="Заказ"><div><a class="adm-row-link" href="#lead-${lead.id}">#${lead.id}</a><br><span class="adm-muted">${when(lead.createdAt)} · ${
          lead.source === "bot" ? "бот" : "сайт"
        }</span></div></td>
        <td data-label="Клиент"><div>${esc(lead.name)}${lead.company ? `<br><span class="adm-muted">${esc(lead.company)}</span>` : ""}</div></td>
        <td data-label="Телефон"><div>${lead.phone ? `<span class="adm-phone">${esc(lead.phone)}</span>` : '<span class="adm-muted">не указан</span>'}</div></td>
        <td data-label="Для кого"><div>${esc(lead.audience)}<br><span class="adm-muted">${LABEL_TEXT[lead.label] ?? ""}${
          lead.flags.includes("dup") ? " · повтор" : ""
        }${lead.flags.includes("bot") ? " · похоже на бота" : ""}</span></div></td>
        <td data-label="Статус"><div>${badge("s", lead.status, lead.statusText)}</div></td>
        <td data-label="Оплата"><div>${paymentCell(lead)}</div></td>
      </tr>`,
      )
      .join("")}</tbody></table>`;
}

function renderOverview() {
  renderStats();
  renderTelegram();
  renderFilter();
  renderList();
}

$("filter").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  filter = button.dataset.filter;
  renderFilter();
  renderList();
});

$("search").addEventListener("input", (event) => {
  query = event.target.value.trim();
  renderList();
});

$("refresh").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Обновляю…";
  try {
    await loadOverview();
    renderOverview();
    toast("Список обновлён.");
  } catch (err) {
    handleError(err, "Не удалось обновить.");
  } finally {
    button.disabled = false;
    button.textContent = "Обновить";
  }
});

// ---------- карточка заказа ----------

function paymentsHtml(lead) {
  if (!lead.paymentsFull.length) return '<p class="adm-muted">Счетов ещё не было.</p>';
  return `<ul class="adm-pay-list">${lead.paymentsFull
    .map(
      (p) => `<li class="adm-pay">
      <div class="adm-pay-top"><b>Счёт #${p.id} · ${sum(p.amount)}</b>${badge("p", p.status, PAY_TEXT[p.status])}</div>
      ${p.description ? `<span>${esc(p.description)}</span>` : ""}
      <span class="adm-muted">Создан ${when(p.createdAt)}${p.paidAt ? ` · оплачен ${when(p.paidAt)}` : ""}${p.provider ? ` через ${esc(p.provider)}` : ""}</span>
      ${
        p.status === "pending"
          ? `<div class="adm-pay-actions">
            <a href="${esc(p.url)}" target="_blank" rel="noopener">Страница оплаты</a>
            <button class="text-btn" type="button" data-copy="${esc(p.url)}" aria-label="Скопировать ссылку на оплату счёта ${p.id}">Скопировать ссылку</button>
            <button class="text-btn" type="button" data-cancel="${p.id}" data-amount="${p.amount}" aria-label="Отменить счёт ${p.id}">Отменить счёт</button>
          </div>`
          : ""
      }
    </li>`,
    )
    .join("")}</ul>`;
}

function renderLead(lead) {
  const contact = [
    ["Имя", esc(lead.name)],
    ["Телефон", lead.phoneRaw ? `<a href="tel:${esc(lead.phoneRaw)}">${esc(lead.phone)}</a>` : '<span class="adm-muted">не указан</span>'],
    ["Связь", esc(lead.method)],
    ...(lead.telegram ? [["Telegram", `<a href="https://t.me/${esc(lead.telegram)}" target="_blank" rel="noopener">@${esc(lead.telegram)}</a>`]] : []),
    ["В боте", lead.inBot ? "да — уведомления придут клиенту в бот" : "нет — счёт и статусы отправьте клиенту сами"],
  ];
  const canInvoice = overview?.providers.length ?? true;
  $("lead-body").innerHTML = `
    <div class="adm-lead-head">
      <h1 id="lead-title" tabindex="-1">Заказ #${lead.id}</h1>
      ${badge("s", lead.status, lead.statusText)}
    </div>
    <p class="adm-muted">${when(lead.createdAt)} · ${lead.source === "bot" ? "из бота" : "с сайта"} · ${esc(lead.audience)} · ${LABEL_TEXT[lead.label] ?? ""}</p>

    <div class="adm-grid">
      <section class="adm-card adm-wide" aria-labelledby="st-title">
        <h2 id="st-title">Статус</h2>
        <div class="adm-filter" role="group" aria-labelledby="st-title" id="status-group">
          ${STATUS.map(
            ([value, text]) =>
              `<button class="adm-chip" type="button" data-status="${value}" aria-pressed="${lead.status === value}">${text}</button>`,
          ).join("")}
        </div>
        <p class="adm-note">${lead.inBot ? "Клиент получит уведомление о смене статуса в боте (кроме «Спам»)." : "Клиент не подключён к боту — уведомление не придёт."}</p>
      </section>

      <section class="adm-card" aria-labelledby="c-title">
        <h2 id="c-title">Клиент</h2>
        <dl class="adm-dl">${contact.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
      </section>

      <section class="adm-card" aria-labelledby="a-title">
        <h2 id="a-title">Что нужно</h2>
        ${
          lead.fields.length
            ? `<dl class="adm-dl">${lead.fields.map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(f.value)}</dd>`).join("")}</dl>`
            : '<p class="adm-muted">Клиент не ответил на вопросы.</p>'
        }
      </section>

      <section class="adm-card" aria-labelledby="p-title">
        <h2 id="p-title">Счета</h2>
        ${paymentsHtml(lead)}
        <form class="adm-invoice" id="invoice-form" novalidate>
          <h3 class="adm-sub">Выставить счёт</h3>
          <label for="inv-amount">Сумма, сум</label>
          <input id="inv-amount" name="amount" inputmode="numeric" autocomplete="off" placeholder="450 000" required>
          <label for="inv-desc">За что <span class="adm-muted">(необязательно)</span></label>
          <input id="inv-desc" name="description" maxlength="200" autocomplete="off" placeholder="Худи и спортивный костюм">
          <p class="adm-error" id="inv-error" role="alert"></p>
          <button class="btn adm-small" type="submit" ${canInvoice ? "" : "disabled"}>Выставить счёт</button>
          <p class="adm-note">${
            canInvoice
              ? lead.inBot
                ? "Счёт со ссылкой на оплату уйдёт клиенту в бот."
                : "Клиент не подключён к боту: после создания скопируйте ссылку и отправьте её сами."
              : "Оплата не настроена: добавьте ключи Stripe, Payme или Click."
          }</p>
        </form>
      </section>

      <section class="adm-card" aria-labelledby="h-title">
        <h2 id="h-title">История</h2>
        ${
          lead.history.length
            ? `<ol class="adm-history">${lead.history
                .map((h) => `<li>${esc(h.statusText)} · ${esc(h.by)} · ${when(h.at)}</li>`)
                .join("")}</ol>`
            : '<p class="adm-muted">Статус ещё не менялся.</p>'
        }
      </section>
    </div>`;

  $("status-group").addEventListener("click", (event) => changeStatus(event, lead));
  $("invoice-form").addEventListener("submit", (event) => issueInvoice(event, lead));
}

async function openLead(id, { focus = true } = {}) {
  show("lead");
  $("lead-body").innerHTML = '<p role="status">Загружаю заказ…</p>';
  try {
    if (!overview) await loadOverview();
    const lead = await api(`leads/${id}`);
    renderLead(lead);
    if (focus) $("lead-title").focus();
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    $("lead-body").innerHTML = `<div class="adm-empty" role="alert"><p>${esc(err.message || "Не удалось загрузить заказ.")}</p>
      <button class="btn secondary adm-small" type="button" id="lead-retry">Попробовать ещё раз</button></div>`;
    $("lead-retry").addEventListener("click", () => openLead(id));
  }
}

async function changeStatus(event, lead) {
  const button = event.target.closest("[data-status]");
  if (!button || button.getAttribute("aria-pressed") === "true") return;
  const status = button.dataset.status;
  const all = [...$("status-group").querySelectorAll("button")];
  all.forEach((b) => (b.disabled = true));
  try {
    await api(`leads/${lead.id}/status`, { status });
    overview = null;
    await openLead(lead.id, { focus: false });
    $("status-group")?.querySelector(`[data-status="${status}"]`)?.focus();
    toast(`Статус заказа #${lead.id}: ${STATUS_TEXT[status]}.`);
  } catch (err) {
    all.forEach((b) => (b.disabled = false));
    handleError(err, "Не удалось сменить статус.");
  }
}

async function issueInvoice(event, lead) {
  event.preventDefault();
  const form = event.currentTarget;
  const amount = form.amount.value.replace(/[\s.,_]/g, "");
  const error = $("inv-error");
  if (!/^\d+$/.test(amount) || Number(amount) < 1000 || Number(amount) > 100000000) {
    error.textContent = "Сумма — целое число от 1 000 до 100 000 000 сум.";
    form.amount.setAttribute("aria-invalid", "true");
    form.amount.focus();
    return;
  }
  form.amount.removeAttribute("aria-invalid");
  error.textContent = "";
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  button.textContent = "Создаю счёт…";
  try {
    const result = await api(`leads/${lead.id}/invoice`, { amount, description: form.description.value });
    overview = null;
    await openLead(lead.id, { focus: false });
    $("p-title")?.scrollIntoView({ block: "start" });
    toast(
      result.sentToClient
        ? `Счёт #${result.payment.id} создан и отправлен клиенту в бот.`
        : `Счёт #${result.payment.id} создан. Скопируйте ссылку и отправьте клиенту.`,
    );
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    error.textContent = err instanceof TypeError ? "Нет связи с сервером." : err.message;
    button.disabled = false;
    button.textContent = "Выставить счёт";
  }
}

async function onPaymentAction(event) {
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    try {
      await navigator.clipboard.writeText(copy.dataset.copy);
      toast("Ссылка на оплату скопирована.");
    } catch {
      prompt("Скопируйте ссылку:", copy.dataset.copy);
    }
    return;
  }
  const cancel = event.target.closest("[data-cancel]");
  if (!cancel) return;
  const id = cancel.dataset.cancel;
  if (!confirm(`Отменить счёт #${id} на ${sum(Number(cancel.dataset.amount))}? Клиент не сможет его оплатить.`)) return;
  cancel.disabled = true;
  try {
    const { payment } = await api(`payments/${id}/cancel`, {});
    overview = null;
    const leadId = /lead-(\d+)/.exec(location.hash)?.[1];
    if (leadId) await openLead(leadId, { focus: false });
    $("p-title")?.focus?.();
    toast(`Счёт #${payment.id} отменён.`);
  } catch (err) {
    cancel.disabled = false;
    handleError(err, "Не удалось отменить счёт.");
  }
}

// ---------- навигация ----------

async function route() {
  try {
    const session = await api("session");
    if (!session.enabled) return show("off");
    if (!session.authed) return showLogin();
    const leadId = /^#lead-(\d+)$/.exec(location.hash)?.[1];
    if (leadId) return openLead(leadId);
    show("loading");
    await loadOverview();
    renderOverview();
    show("list");
  } catch (err) {
    if (err instanceof AuthError) return showLogin();
    show("list");
    $("stats").innerHTML = "";
    $("tg-card").innerHTML = "";
    $("filter").innerHTML = "";
    $("list-body").innerHTML = `<div class="adm-empty" role="alert"><p>${esc(
      err instanceof TypeError ? "Нет связи с сервером." : err.message,
    )}</p><button class="btn secondary adm-small" type="button" id="list-retry">Попробовать ещё раз</button></div>`;
    $("list-retry").addEventListener("click", route);
  }
}

$("lead-body").addEventListener("click", onPaymentAction);
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", async () => {
  // Вернулись на вкладку (например, из Telegram) — обновляем список.
  if (document.visibilityState !== "visible" || views.list.hidden) return;
  try {
    await loadOverview();
    renderOverview();
  } catch (err) {
    if (err instanceof AuthError) showLogin();
  }
});

route();
