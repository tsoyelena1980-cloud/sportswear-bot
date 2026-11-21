const PRODUCTS = [
  { id: "tee-gym", name: "Футболка для зала", price: "180 000", item: "tshirt", image: "/images/tee-gym.jpg" },
  { id: "leggings", name: "Леггинсы", price: "220 000", item: "bottoms", image: "/images/leggings.jpg" },
  { id: "suit", name: "Спортивный костюм", price: "650 000", item: "suit", image: "/images/tracksuit.jpg" },
  { id: "hoodie", name: "Худи", price: "320 000", item: "hoodie", image: "/images/hoodie.jpg" },
  { id: "jacket", name: "Ветровка", price: "480 000", item: "jacket", image: "/images/windbreaker.jpg" },
  { id: "run-kit", name: "Комплект для бега", price: "890 000", item: "full_kit", image: "/images/run-kit.jpg" },
];

const KEY = "sport_quiz_v1";
const DISMISS = "sport_quiz_dismiss";
const DONE = "sport_lead_done";

const quizEl = document.getElementById("quiz");
const bodyEl = document.getElementById("quiz-body");
const navEl = document.getElementById("quiz-nav");
const kickerEl = document.getElementById("quiz-kicker");
const ticketEl = document.getElementById("ticket");
const dockEl = document.getElementById("dock");
const dockBtn = document.getElementById("dock-btn");

let config = null;
let botUrl = null;
let state = loadState();

function loadState() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return blank();
    return { ...blank(), ...JSON.parse(raw) };
  } catch {
    return blank();
  }
}

function blank() {
  return {
    open: false,
    audience: null,
    answers: {},
    step: 0,
    contact: { name: "", phone: "+998 ", method: "telegram", tg: "", company: "", comment: "", consent: false },
    startedAt: null,
    productRef: null,
    result: null,
  };
}

function save() {
  const copy = { ...state, open: false, result: null };
  localStorage.setItem(KEY, JSON.stringify(copy));
}

function params() {
  return new URLSearchParams(location.search);
}

function captureUtm() {
  const q = params();
  const utm = {};
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    if (q.get(key)) utm[key] = q.get(key);
  }
  sessionStorage.setItem("sport_utm", JSON.stringify(utm));
  if (document.referrer) sessionStorage.setItem("sport_ref", document.referrer);
}

function readUtm() {
  try {
    return JSON.parse(sessionStorage.getItem("sport_utm") || "{}");
  } catch {
    return {};
  }
}

function device() {
  const w = window.innerWidth;
  if (w < 768) return "mobile";
  if (w < 1024) return "tablet";
  return "desktop";
}

function steps() {
  if (state.audience === "team" || state.audience === "corp") {
    return ["audience", "b_items", "b_sport", "quantity", "sizes_known", "deadline", "contact"];
  }
  return ["audience", "sport", "items", "size", "timing", "budget", "priority", "contact"];
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function renderCatalog() {
  const root = document.getElementById("catalog");
  root.innerHTML = PRODUCTS.map(
    (item, index) => `
      <article class="product">
        <div class="plate"><img src="${item.image}" alt="${item.name}"></div>
        <div class="body">
          <h3>${item.name}</h3>
          <p class="price">${item.price}<small>сум</small></p>
          <button class="btn" type="button" data-product="${item.id}">Хочу такой</button>
        </div>
      </article>`,
  ).join("");
}

function options(field) {
  return Object.entries(config.fields[field].options);
}

function openQuiz(preset = {}) {
  if (!config) return;
  ticketEl.classList.remove("show");
  ticketEl.hidden = true;
  if (!state.startedAt) state.startedAt = Date.now();
  if (preset.reset) state = { ...blank(), startedAt: Date.now(), open: true };
  if (preset.audience) {
    state.audience = preset.audience;
    state.step = 1;
  }
  if (preset.sport) {
    state.audience = state.audience || "self";
    state.answers.sport = [preset.sport];
    state.step = 1;
  }
  if (preset.product) {
    const product = PRODUCTS.find((item) => item.id === preset.product);
    state.audience = "self";
    state.productRef = product ? product.name : preset.product;
    if (product) state.answers.items = [product.item];
    state.step = 2;
  }
  state.open = true;
  state.result = null;
  quizEl.hidden = false;
  quizEl.classList.add("open");
  document.body.style.overflow = "hidden";
  render();
  save();
}

function closeQuiz() {
  state.open = false;
  quizEl.classList.remove("open");
  quizEl.hidden = true;
  document.body.style.overflow = "";
  updateDock();
  save();
}

function dismissTicket() {
  ticketEl.classList.remove("show");
  ticketEl.hidden = true;
  localStorage.setItem(DISMISS, String(Date.now() + 24 * 60 * 60 * 1000));
}

function updateDock() {
  const list = steps();
  const onQuiz = state.audience && state.step > 0 && state.step < list.length && !state.result;
  dockBtn.textContent = onQuiz
    ? `Продолжить подбор · шаг ${state.step + 1} из ${list.length} →`
    : "Подобрать за 1 минуту →";
  const finish = document.getElementById("finish");
  const hero = document.getElementById("start");
  const pastHero = hero.getBoundingClientRect().bottom < 0;
  const finishSeen = finish.getBoundingClientRect().top < window.innerHeight * 0.8;
  dockEl.classList.toggle("show", pastHero && !finishSeen && quizEl.hidden);
}

function eta() {
  const list = steps();
  const left = Math.max(list.length - state.step - 1, 0);
  const spent = state.startedAt ? (Date.now() - state.startedAt) / 1000 : 12;
  const done = Math.max(state.step, 1);
  const per = Math.min(Math.max(spent / done, 8), 25);
  return Math.round(left * per);
}

function render() {
  const list = steps();
  const branchB = state.audience === "team" || state.audience === "corp";
  quizEl.classList.toggle("branch-b", branchB);
  kickerEl.textContent = branchB ? "Оптовый заказ" : "Подбор";
  if (state.result) {
    renderThanks();
    return;
  }
  const name = list[state.step] || "audience";
  const total = list.length;
  const secs = eta();
  const head = `
    <p class="meta">Шаг ${pad(state.step + 1)} / ${pad(total)} · ≈ ${secs} сек</p>
    <div class="track">${list.map((_, i) => `<i class="${i < state.step ? "done" : i === state.step ? "now" : ""}"></i>`).join("")}</div>
    ${branchB && name !== "audience" ? '<p class="note">Наносим номера, фамилии и логотипы</p>' : ""}`;
  bodyEl.innerHTML = head + stepHtml(name);
  navEl.innerHTML = navHtml(name);
  bindStep(name);
}

function stepHtml(name) {
  if (name === "audience") {
    return `<h2 class="q-title" id="quiz-title">Для кого подбираем экипировку?</h2>${tiles("audience", [
      ["self", "Для себя"],
      ["gift", "В подарок"],
      ["team", "Для команды / секции"],
      ["corp", "Для компании"],
    ], state.audience)}`;
  }
  if (name === "sport" || name === "items" || name === "b_items") {
    const titles = {
      sport: state.audience === "gift" ? "Каким спортом занимается получатель?" : "Каким спортом занимаетесь?",
      items: "Что нужно?",
      b_items: "Что нужно команде?",
    };
    const selected = new Set(state.answers[name] || []);
    return `<h2 class="q-title" id="quiz-title">${titles[name]}</h2><p class="hint">Можно несколько.</p>${tiles(name, options(name), selected, true)}`;
  }
  if (name === "size") {
    const who = state.audience === "gift" ? "Знаете размер получателя?" : "Для кого и какой размер?";
    return `<h2 class="q-title" id="quiz-title">${who}</h2>
      ${tiles("gender", options("gender"), state.answers.gender)}
      <p class="hint">Размер</p>
      <div class="size-grid">${tiles("size", options("size"), state.answers.size, false, true)}</div>
      <div class="pair">
        <label class="field">Рост, см<input inputmode="numeric" id="height" value="${state.answers.height_cm || ""}"></label>
        <label class="field">Вес, кг<input inputmode="numeric" id="weight" value="${state.answers.weight_kg || ""}"></label>
      </div>
      <p class="hint">Необязательно. Поможет точнее подобрать размер.</p>`;
  }
  if (name === "timing" || name === "budget" || name === "priority" || name === "quantity" || name === "sizes_known" || name === "b_sport") {
    const titles = {
      timing: "Когда планируете тренироваться в обновке?",
      budget: "Ориентировочный бюджет на покупку?",
      priority: "Что для вас важнее всего?",
      quantity: "Сколько комплектов нужно?",
      sizes_known: "Известны ли размеры?",
      b_sport: "Вид спорта или назначение",
    };
    const key = name === "b_sport" ? "b_sport" : name;
    let extra = "";
    if (name === "b_sport") {
      extra = `<label class="field">Если «Другое»<input id="sport-other" maxlength="100" value="${state.answers.b_sport_other || ""}"></label>`;
    }
    if (name === "sizes_known") {
      extra = `<p class="hint">Список размеров можно прислать боту после заявки.</p>`;
    }
    return `<h2 class="q-title" id="quiz-title">${titles[name]}</h2>${tiles(name, options(key), state.answers[name])}${extra}`;
  }
  if (name === "deadline") {
    return `<h2 class="q-title" id="quiz-title">К какой дате нужна форма?</h2>
      ${tiles("deadline", options("deadline"), state.answers.deadline)}
      <label class="field">Или точная дата<input type="date" id="exact-date" value="${/^\\d{4}-\\d{2}-\\d{2}$/.test(state.answers.deadline || "") ? state.answers.deadline : ""}"></label>`;
  }
  return contactHtml();
}

function tiles(field, list, selected, multi = false, raw = false) {
  const chosen = selected instanceof Set ? selected : new Set(selected ? [selected] : []);
  const html = list
    .map(([id, label], index) => {
      const on = chosen.has(id) ? " on" : "";
      return `<button class="tile${on}" type="button" data-field="${field}" data-id="${id}" data-multi="${multi ? "1" : "0"}" aria-pressed="${on ? "true" : "false"}"><b>${pad(index + 1)}</b><span>${label}</span></button>`;
    })
    .join("");
  return raw ? html : `<div class="tiles">${html}</div>`;
}

function contactHtml() {
  const c = state.contact;
  const branchB = state.audience === "team" || state.audience === "corp";
  const sub = branchB
    ? "Менеджер пришлёт предварительный расчёт."
    : "Менеджер пришлёт 3 варианта под ваши параметры и промокод на скидку 5%.";
  return `<h2 class="q-title" id="quiz-title">Куда отправить подборку?</h2>
    <p>${sub}</p>
    <article class="bib">
      <i class="pin tl" aria-hidden="true"></i><i class="pin tr" aria-hidden="true"></i>
      <i class="pin bl" aria-hidden="true"></i><i class="pin br" aria-hidden="true"></i>
      <p class="meta">Участник № ____</p>
      <p class="display" id="live-name">${c.name ? escapeText(c.name) : "Ваше имя"}</p>
      <div class="fields">
        <label class="field">Имя<input id="c-name" maxlength="50" autocomplete="name" value="${escapeAttr(c.name)}"></label>
        <label class="field">Телефон<input id="c-phone" inputmode="tel" autocomplete="tel" value="${escapeAttr(c.phone)}"></label>
        <div>
          <span class="field">Связь</span>
          <div class="segments" id="methods">
            ${["telegram", "whatsapp", "call"].map((id) => `<button type="button" data-method="${id}" class="${c.method === id ? "on" : ""}">${id === "telegram" ? "Telegram" : id === "whatsapp" ? "WhatsApp" : "Звонок"}</button>`).join("")}
          </div>
        </div>
        <label class="field" id="tg-wrap" ${c.method === "telegram" ? "" : "hidden"}>Telegram, если есть<input id="c-tg" placeholder="@username" value="${escapeAttr(c.tg)}"></label>
        ${branchB ? `<label class="field">Команда или компания<input id="c-company" maxlength="100" value="${escapeAttr(c.company)}"></label>` : ""}
        <label class="field">Комментарий<input id="c-comment" maxlength="500" value="${escapeAttr(c.comment)}"></label>
        <label class="check"><input type="checkbox" id="c-consent" ${c.consent ? "checked" : ""}> <span>Согласен на обработку персональных данных. <a href="/privacy.html" target="_blank" rel="noopener">Политика</a></span></label>
        <p class="error" id="form-error" hidden></p>
      </div>
    </article>
    <label class="hp">Сайт<input id="c-hp" tabindex="-1" autocomplete="off"></label>`;
}

function navHtml(name) {
  const multi = name === "sport" || name === "items" || name === "b_items" || name === "size" || name === "contact" || name === "deadline";
  const back = state.step > 0 ? `<button class="text-btn" type="button" id="go-back">← Назад</button>` : "<span></span>";
  const skip = name !== "audience" && name !== "contact" ? `<button class="text-btn" type="button" id="go-skip">Не знаю, пропустить</button>` : "";
  const nextLabel = name === "contact" ? "Получить номер и подборку →" : "Далее →";
  const next = multi || name === "b_sport" ? `<button class="btn" type="button" id="go-next">${nextLabel}</button>` : "";
  return `${back}<span>${skip}</span>${next}`;
}

function bindStep(name) {
  bodyEl.querySelectorAll(".tile").forEach((btn) => {
    btn.addEventListener("click", () => choose(btn.dataset.field, btn.dataset.id, btn.dataset.multi === "1"));
  });
  document.getElementById("go-back")?.addEventListener("click", () => {
    state.step = Math.max(0, state.step - 1);
    save();
    render();
  });
  document.getElementById("go-skip")?.addEventListener("click", () => {
    clearStep(name);
    advance();
  });
  document.getElementById("go-next")?.addEventListener("click", () => {
    if (name === "contact") submit();
    else if (name === "size") readSize();
    else if (name === "deadline") readDate();
    else if (name === "b_sport") {
      const other = document.getElementById("sport-other");
      if (other) state.answers.b_sport_other = other.value.trim();
      advance();
    } else advance();
  });
  if (name === "contact") bindContact();
  const date = document.getElementById("exact-date");
  date?.addEventListener("change", () => {
    if (date.value) {
      state.answers.deadline = date.value;
      save();
    }
  });
}

function choose(field, id, multi) {
  if (field === "audience") {
    state.audience = id;
    save();
    window.setTimeout(() => advance(), 280);
    render();
    return;
  }
  if (multi) {
    const set = new Set(state.answers[field] || []);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    state.answers[field] = [...set];
    save();
    render();
    return;
  }
  state.answers[field] = id;
  save();
  render();
  if (field !== "gender" && field !== "size") {
    window.setTimeout(() => {
      if (state.answers[field] === id) advance();
    }, 280);
  }
}

function readSize() {
  const h = Number(document.getElementById("height")?.value);
  const w = Number(document.getElementById("weight")?.value);
  if (h) state.answers.height_cm = h;
  else delete state.answers.height_cm;
  if (w) state.answers.weight_kg = w;
  else delete state.answers.weight_kg;
  advance();
}

function readDate() {
  const date = document.getElementById("exact-date")?.value;
  if (date) state.answers.deadline = date;
  advance();
}

function clearStep(name) {
  if (name === "size") {
    delete state.answers.gender;
    delete state.answers.size;
    delete state.answers.height_cm;
    delete state.answers.weight_kg;
  } else if (name === "deadline") delete state.answers.deadline;
  else delete state.answers[name];
}

function advance() {
  const list = steps();
  if (state.step < list.length - 1) state.step += 1;
  save();
  render();
}

function bindContact() {
  const name = document.getElementById("c-name");
  const phone = document.getElementById("c-phone");
  const live = document.getElementById("live-name");
  name.addEventListener("input", () => {
    state.contact.name = name.value;
    live.textContent = name.value.trim() || "Ваше имя";
    save();
  });
  phone.addEventListener("input", () => {
    phone.value = maskPhone(phone.value);
    state.contact.phone = phone.value;
    save();
  });
  phone.addEventListener("blur", () => {
    phone.classList.toggle("bad", digits(phone.value).length < 12);
  });
  document.getElementById("methods").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-method]");
    if (!btn) return;
    state.contact.method = btn.dataset.method;
    save();
    render();
  });
  document.getElementById("c-tg")?.addEventListener("input", (event) => {
    state.contact.tg = event.target.value.trim();
    save();
  });
  document.getElementById("c-company")?.addEventListener("input", (event) => {
    state.contact.company = event.target.value;
    save();
  });
  document.getElementById("c-comment")?.addEventListener("input", (event) => {
    state.contact.comment = event.target.value;
    save();
  });
  document.getElementById("c-consent").addEventListener("change", (event) => {
    state.contact.consent = event.target.checked;
    save();
  });
}

function digits(value) {
  return value.replace(/\D/g, "");
}

function maskPhone(value) {
  let d = digits(value);
  if (d.startsWith("998")) d = d.slice(3);
  d = d.slice(0, 9);
  let out = "+998";
  if (d.length) out += " (" + d.slice(0, 2);
  if (d.length >= 2) out += ")";
  if (d.length > 2) out += " " + d.slice(2, 5);
  if (d.length > 5) out += "-" + d.slice(5, 7);
  if (d.length > 7) out += "-" + d.slice(7, 9);
  return out;
}

function showError(text) {
  const el = document.getElementById("form-error");
  if (!el) return;
  el.hidden = false;
  el.textContent = text;
}

async function submit() {
  const c = state.contact;
  c.name = document.getElementById("c-name").value.trim();
  c.phone = document.getElementById("c-phone").value;
  c.consent = document.getElementById("c-consent").checked;
  const company = document.getElementById("c-company");
  if (company) c.company = company.value.trim();
  const comment = document.getElementById("c-comment");
  if (comment) c.comment = comment.value.trim();
  const tg = document.getElementById("c-tg");
  if (tg) c.tg = tg.value.trim();
  if (c.name.length < 2) return showError("Введите имя — хотя бы 2 буквы.");
  if (digits(c.phone).length !== 12) return showError("Телефон нужен полностью: +998 и 9 цифр.");
  if ((state.audience === "team" || state.audience === "corp") && !c.company) {
    return showError("Напишите название команды или компании.");
  }
  if (!c.consent) return showError("Нужно согласие на обработку данных.");
  const button = document.getElementById("go-next");
  button.disabled = true;
  button.textContent = "Печатаем номер…";
  const branchB = state.audience === "team" || state.audience === "corp";
  const answers = {};
  const copy = (key) => {
    if (state.answers[key] !== undefined) answers[key] = state.answers[key];
  };
  if (!branchB) ["sport", "items", "gender", "size", "height_cm", "weight_kg", "timing", "budget", "priority"].forEach(copy);
  else ["b_items", "b_sport", "b_sport_other", "quantity", "sizes_known", "deadline"].forEach(copy);
  const payload = {
    audience: state.audience,
    answers,
    contact: {
      name: c.name,
      phone: c.phone,
      method: c.method,
      tg_username: c.method === "telegram" ? c.tg : "",
      company: c.company || undefined,
      comment: c.comment || undefined,
    },
    consent: true,
    hp: document.getElementById("c-hp")?.value || "",
    meta: {
      ...readUtm(),
      referrer: sessionStorage.getItem("sport_ref") || undefined,
      page_url: location.href.slice(0, 500),
      device: device(),
      quiz_duration_sec: Math.round((Date.now() - (state.startedAt || Date.now())) / 1000),
      product_ref: state.productRef || undefined,
    },
    tg_init_data: (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) || "",
  };
  try {
    const res = await fetch("/api/lead", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.lead_id) {
      button.disabled = false;
      button.textContent = "Получить номер и подборку →";
      showError(res.status === 429 ? "Слишком много заявок с этого телефона. Подождите 10 минут." : "Нет связи. Ответы сохранены — отправьте ещё раз.");
      return;
    }
    state.result = data;
    localStorage.setItem(DONE, String(Date.now() + 30 * 24 * 60 * 60 * 1000));
    localStorage.removeItem(KEY);
    renderThanks();
  } catch {
    button.disabled = false;
    button.textContent = "Получить номер и подборку →";
    showError("Нет связи. Ответы сохранены — отправьте ещё раз.");
  }
}

function summaryLine() {
  if (!config) return "";
  if (state.audience === "team" || state.audience === "corp") {
    const items = (state.answers.b_items || []).map((id) => config.fields.b_items.options[id]).filter(Boolean);
    return items.slice(0, 2).join(", ");
  }
  const sports = (state.answers.sport || []).map((id) => config.fields.sport.options[id]).filter(Boolean);
  const size = state.answers.size ? config.fields.size.options[state.answers.size] : "";
  return [sports.slice(0, 2).join(", "), size].filter(Boolean).join(" · ");
}

function renderThanks() {
  const data = state.result;
  const id = String(data.lead_id);
  const name = state.contact.name;
  const when = data.working_hours
    ? "Менеджер напишет в течение 15 минут."
    : "Менеджер работает с 9:00 до 18:00 и напишет утром. Промокод заберите уже сейчас.";
  const link = data.deeplink
    ? `<a class="btn" href="${data.deeplink}" target="_blank" rel="noopener">Забрать корешок в Telegram →</a>`
    : `<p>Бот сейчас недоступен. Менеджер пришлёт промокод по телефону.</p>`;
  const sizes = state.answers.sizes_known === "list" ? "<p>Пришлите список размеров боту — так посчитаем быстрее.</p>" : "";
  navEl.innerHTML = "";
  bodyEl.innerHTML = `
    <p class="meta">Финиш</p>
    <article class="bib">
      <i class="pin tl" aria-hidden="true"></i><i class="pin tr" aria-hidden="true"></i>
      <i class="pin bl" aria-hidden="true"></i><i class="pin br" aria-hidden="true"></i>
      <p class="meta">Участник</p>
      <p class="thanks-num" id="printed"></p>
      <p class="display">${escapeText(name)}</p>
      <p>${escapeText(summaryLine() || "Подбор")}</p>
      <div class="stub">Корешок: −5% · промокод в Telegram</div>
    </article>
    <div class="fields">
      ${link}
      <p>${when}</p>
      ${sizes}
      <p class="hint">Нет Telegram? Менеджер пришлёт промокод в WhatsApp или SMS.</p>
    </div>
    <h3>Пока ждёте</h3>
    <div class="wait">${PRODUCTS.slice(0, 3).map((item) => `<article class="product"><div class="plate"><img src="${item.image}" alt=""></div><div class="body"><h3>${item.name}</h3><p class="price">${item.price}<small>сум</small></p></div></article>`).join("")}</div>`;
  printNumber(id);
}

function printNumber(id) {
  const el = document.getElementById("printed");
  let i = 0;
  const tick = () => {
    i += 1;
    el.textContent = id.slice(0, i);
    if (i < id.length) window.setTimeout(tick, 60);
  };
  tick();
}

function escapeText(value) {
  return value.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}
function escapeAttr(value) {
  return escapeText(value || "");
}

function maybeTicket() {
  if (params().get("noquiz") === "1") return;
  const done = Number(localStorage.getItem(DONE) || 0);
  if (done > Date.now()) return;
  const dismiss = Number(localStorage.getItem(DISMISS) || 0);
  if (dismiss > Date.now()) return;
  const show = () => {
    if (!quizEl.hidden) return;
    ticketEl.hidden = false;
    ticketEl.classList.add("show");
  };
  const timer = window.setTimeout(show, 3000);
  const onScroll = () => {
    const scrolled = window.scrollY / Math.max(document.body.scrollHeight - window.innerHeight, 1);
    if (scrolled > 0.3) {
      window.clearTimeout(timer);
      show();
      window.removeEventListener("scroll", onScroll);
    }
  };
  window.addEventListener("scroll", onScroll, { passive: true });
}

document.addEventListener("click", (event) => {
  const open = event.target.closest("[data-open-quiz]");
  if (open) openQuiz();
  const sport = event.target.closest("[data-sport]");
  if (sport) openQuiz({ sport: sport.dataset.sport });
  const audience = event.target.closest("[data-audience]");
  if (audience) openQuiz({ audience: audience.dataset.audience });
  const product = event.target.closest("[data-product]");
  if (product) openQuiz({ product: product.dataset.product });
  if (event.target.closest("[data-close-ticket]")) dismissTicket();
  if (event.target.closest("[data-close-quiz]")) closeQuiz();
});

document.getElementById("ticket-start").addEventListener("click", () => openQuiz());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!quizEl.hidden) closeQuiz();
    else if (!ticketEl.hidden) dismissTicket();
  }
});
window.addEventListener("scroll", updateDock, { passive: true });

function enableMiniApp() {
  const mini = new URLSearchParams(location.search).get("mini") === "1";
  if (!mini) return;
  document.body.classList.add("is-mini");
  const script = document.createElement("script");
  script.src = "https://telegram.org/js/telegram-web-app.js";
  script.onload = () => {
    const app = window.Telegram && window.Telegram.WebApp;
    if (!app) return;
    app.ready();
    app.expand();
    app.setHeaderColor("#F1EEE6");
    app.setBackgroundColor("#F1EEE6");
  };
  document.head.appendChild(script);
}

async function boot() {
  enableMiniApp();
  captureUtm();
  renderCatalog();
  const [quizRes, publicRes] = await Promise.all([fetch("/api/quiz-config"), fetch("/api/public-config")]);
  config = await quizRes.json();
  const pub = await publicRes.json();
  botUrl = pub.botUrl;
  const link = document.getElementById("bot-link");
  if (botUrl) link.href = botUrl;
  else link.removeAttribute("href");
  updateDock();
  maybeTicket();
}

boot();
