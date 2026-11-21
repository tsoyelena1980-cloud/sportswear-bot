# SPEC: Backend и Telegram-бот для лендинга «Спортивная одежда»

| Поле | Значение |
|---|---|
| Версия | 1.0 |
| Дата | 21.11.2026 |
| Основание | PRD «Лендинг "Спортивная одежда" с квизом и заявками в Telegram-бот», v1.1 |
| Платформа | Node.js (LTS, версия 22+; рекомендуется 24 LTS) |
| Язык | TypeScript (компилируется в JS, запускается на Node.js) |
| Статус | Готов к разработке |

---

## 1. Назначение и границы

Документ описывает техническую реализацию серверной части и Telegram-бота:

1. **HTTP API** приёма заявок из квиза лендинга.
2. **Telegram-бот:** уведомления менеджеру, кнопки статусов, приём клиентов по deep link, переписка клиент ↔ менеджер через бота, служебные команды.
3. **Интеграция с Google Sheets:** резервная копия и учёт заявок.
4. **Планировщик:** утренняя сводка, напоминания о необработанных заявках, повторная отправка из очереди.

**Вне рамок документа:** вёрстка и дизайн лендинга. Для фронтенда здесь задан только контракт API (раздел 6) и общий конфиг квиза (раздел 8).

### 1.1 Отличия от PRD

| PRD v1.1 | SPEC | Причина |
|---|---|---|
| Cloudflare Worker | Node.js-сервер (Fastify + grammY) | Требование: бот на Node.js. Один процесс обслуживает API, webhook и планировщик |
| Google Apps Script как прослойка к таблице | Прямой доступ через Google Sheets API (сервисный аккаунт) | Меньше движущихся частей, полный контроль ошибок в одном коде |
| Письмо на email при недоставке | Локальная очередь `outbox` + повтор каждую минуту; email через SMTP опционально | Заявка гарантированно доставляется, даже если временно недоступны и Telegram, и Google |

Функциональные требования PRD (FR-1…FR-16), шаблоны сообщений, скоринг и тексты сохраняются без изменений.

---

## 2. Технологический стек

| Слой | Выбор | Назначение |
|---|---|---|
| Runtime | Node.js 22+ LTS | — |
| Язык | TypeScript 5, `strict: true` | Типобезопасность контрактов |
| HTTP-сервер | Fastify 5 | API заявок, webhook, health-check |
| Telegram | grammY | Bot API, webhook-адаптер для Fastify, inline-клавиатуры |
| Валидация | zod | Схемы входных данных API и конфигов |
| Google Sheets | `googleapis` (Sheets API v4), сервисный аккаунт | Запись и чтение заявок |
| Планировщик | `node-cron` с `timezone: "Asia/Tashkent"` | Сводка, напоминания, повтор очереди |
| Защита API | `@fastify/cors`, `@fastify/rate-limit`, `@fastify/helmet` | CORS, лимиты, заголовки безопасности |
| Логи | pino (встроен в Fastify) | Структурные JSON-логи |
| Конфиг окружения | `dotenv` + zod-валидация при старте | Падение при старте, если переменной нет |
| Email (опционально) | nodemailer | Алерт, если очередь не разгружается > 30 мин |
| Тесты | vitest, `undici` MockAgent | Unit и интеграционные тесты |
| Линт/формат | ESLint + Prettier | — |
| Деплой | Docker + docker compose, Caddy (HTTPS) | VPS; альтернатива — Render/Railway |
| Процесс | Один инстанс (см. 13.3) | — |

---

## 3. Архитектура

```
                    ┌──────────────────────────────────────────────┐
 [Лендинг: квиз] ──▶│ POST /api/lead                               │
                    │   validate → antispam → score → nextLeadId   │
                    │   → LeadService.create()                     │
                    │        ├─ SheetsRepo.append()  ──────────────┼──▶ Google Sheets
                    │        └─ Notifier.sendLead()  ──────────────┼──▶ Telegram Bot API
                    │             (ошибки → Outbox)                │        │
                    │                                              │        ▼
 Telegram ─────────▶│ POST /api/tg-webhook  (grammY)               │   Менеджер (личный чат)
                    │   callback st:<id>:<status> → статус         │
                    │   /start lead_<id>_<sig> → клиент            │
                    │   сообщения клиента ↔ менеджера              │
                    │   /new /today /stats /lead                   │
                    │                                              │
                    │ Scheduler (node-cron, Asia/Tashkent)         │
                    │   09:00 Пн–Сб  утренняя сводка               │
                    │   */15 9–17    напоминания о горячих         │
                    │   * * * * *    повтор Outbox                 │
                    │                                              │
                    │ GET /health                                  │
                    └──────────────────────────────────────────────┘
                          ▲ data/ (volume): counter.json, outbox.jsonl
```

Все компоненты работают в **одном процессе Node.js**.

---

## 4. Структура проекта

```
sportswear-bot/
├─ src/
│  ├─ index.ts                 # точка входа: env → сервисы → Fastify → bot → cron
│  ├─ env.ts                   # загрузка и zod-валидация переменных окружения
│  ├─ server/
│  │  ├─ app.ts                # создание Fastify, плагины (cors, helmet, rate-limit)
│  │  ├─ routes/lead.ts        # POST /api/lead
│  │  ├─ routes/webhook.ts     # POST /api/tg-webhook
│  │  └─ routes/health.ts      # GET /health
│  ├─ bot/
│  │  ├─ bot.ts                # инстанс grammY, регистрация обработчиков
│  │  ├─ guards.ts             # isManager
│  │  ├─ handlers/start.ts     # /start, /start lead_...
│  │  ├─ handlers/status.ts    # callback_query st:<id>:<status>
│  │  ├─ handlers/relay.ts     # переписка клиент ↔ менеджер
│  │  ├─ handlers/admin.ts     # /new /today /stats /lead
│  │  └─ keyboards.ts          # inline-клавиатуры
│  ├─ domain/
│  │  ├─ lead.schema.ts        # zod-схема заявки (контракт API)
│  │  ├─ scoring.ts            # скоринг лида
│  │  ├─ format.ts             # сборка текстов сообщений, HTML-экранирование
│  │  ├─ labels.ts             # перевод id ответов в подписи (из quiz.config.json)
│  │  ├─ workHours.ts          # рабочее время, часовой пояс
│  │  ├─ deeplink.ts           # подпись и проверка payload lead_<id>_<sig>
│  │  └─ leadId.ts             # последовательный номер заявки
│  ├─ services/
│  │  ├─ LeadService.ts        # создание заявки, смена статуса
│  │  ├─ Notifier.ts           # отправка в Telegram с повторами
│  │  └─ Outbox.ts             # локальная очередь недоставленных операций
│  ├─ repo/
│  │  └─ SheetsRepo.ts         # Google Sheets API
│  ├─ jobs/
│  │  ├─ morningDigest.ts
│  │  ├─ hotReminders.ts
│  │  └─ outboxRetry.ts
│  └─ utils/
│     ├─ retry.ts
│     ├─ mutex.ts
│     └─ phone.ts             # нормализация и маскирование телефона в логах
├─ config/
│  └─ quiz.config.json        # общий конфиг квиза (фронтенд + бэкенд)
├─ scripts/
│  ├─ set-webhook.ts          # регистрация webhook
│  ├─ get-chat-id.ts          # помощник: получить chat_id менеджера
│  └─ init-sheet.ts           # создать лист и заголовки столбцов
├─ test/
├─ data/                      # volume: counter.json, outbox.jsonl (в .gitignore)
├─ Dockerfile
├─ docker-compose.yml
├─ Caddyfile
├─ .env.example
├─ package.json
└─ tsconfig.json
```

---

## 5. Конфигурация окружения

Все переменные проверяются zod-схемой в `src/env.ts`. Если переменной нет или формат неверный, процесс завершается с понятной ошибкой.

| Переменная | Обяз. | Пример | Описание |
|---|---|---|---|
| `NODE_ENV` | да | `production` | |
| `PORT` | да | `3000` | Порт Fastify внутри контейнера |
| `PUBLIC_BASE_URL` | да | `https://api.example.uz` | Публичный HTTPS-адрес сервера (для webhook) |
| `ALLOWED_ORIGINS` | да | `https://example.uz,https://www.example.uz` | Домены лендинга для CORS, через запятую |
| `TELEGRAM_BOT_TOKEN` | да | `123456:ABC...` | Токен от @BotFather |
| `TELEGRAM_BOT_USERNAME` | да | `sportwear_shop_bot` | Без `@` |
| `TELEGRAM_MANAGER_CHAT_ID` | да | `123456789` | Личный чат менеджера с ботом |
| `TELEGRAM_WEBHOOK_SECRET` | да | 32+ случайных символа | `secret_token` для webhook |
| `DEEPLINK_SECRET` | да | 32+ случайных символа | Подпись payload deep link |
| `GOOGLE_SHEET_ID` | да | `1AbC...` | ID таблицы из URL |
| `GOOGLE_SHEET_NAME` | нет | `Заявки` | Имя листа, по умолчанию `Заявки` |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | да | base64 от JSON-ключа | Ключ сервисного аккаунта |
| `PROMO_CODE` | да | `SPORT5` | Промокод на 5% |
| `LANDING_URL` | да | `https://example.uz` | Ссылка в кнопке бота «Подобрать экипировку» |
| `TZ_NAME` | нет | `Asia/Tashkent` | Часовой пояс расписания |
| `WORK_DAYS` | нет | `1-6` | Рабочие дни в формате cron (1 = Пн). По умолчанию Пн–Сб |
| `WORK_HOURS` | нет | `09:00-18:00` | Рабочие часы менеджера |
| `MIN_QUIZ_SECONDS` | нет | `8` | Порог «подозрение на бота» |
| `HOT_REMINDER_MINUTES` | нет | `30` | Через сколько минут напомнить о горячей заявке |
| `DATA_DIR` | нет | `/app/data` | Каталог для counter и outbox |
| `SMTP_URL` | нет | `smtps://user:pass@smtp.example.com` | Включает email-алерты |
| `ALERT_EMAIL` | нет | `owner@example.uz` | Адрес для алертов |

> Открытые вопросы PRD (рабочие дни, email для алертов, минимальная партия) закрываются значениями `WORK_DAYS`, `ALERT_EMAIL` и полем `minQuantity` в `quiz.config.json`. Код при этом менять не нужно.

---

## 6. HTTP API

### 6.1 `POST /api/lead` — приём заявки

**Заголовки:** `Content-Type: application/json`. `Origin` должен входить в `ALLOWED_ORIGINS`.
**Лимит тела:** 16 КБ.
**Rate limit:** 3 запроса / 10 мин / IP (ответ `429`).

#### Тело запроса (zod-схема `LeadInput`)

```ts
const AnswerId = z.string().regex(/^[a-z0-9_]{1,32}$/);

export const LeadInput = z.object({
  quiz_branch: z.enum(["A", "B"]),
  is_gift: z.boolean().default(false),
  answers: z.object({
    // Ветка A
    sport: z.array(AnswerId).max(10).optional(),
    items: z.array(AnswerId).max(10).optional(),
    gender: AnswerId.optional(),
    size: AnswerId.optional(),
    height_cm: z.number().int().min(50).max(250).optional(),
    weight_kg: z.number().int().min(10).max(250).optional(),
    timing: AnswerId.optional(),
    budget: AnswerId.optional(),
    priority: AnswerId.optional(),
    // Ветка B
    b_items: z.array(AnswerId).max(10).optional(),
    b_sport: AnswerId.optional(),
    b_sport_other: z.string().max(100).optional(),
    quantity: AnswerId.optional(),
    sizes_known: AnswerId.optional(),
    deadline: z.union([AnswerId, z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional(),
  }),
  contact: z.object({
    name: z.string().trim().min(2).max(50),
    phone: z.string().trim().min(9).max(20),
    method: z.enum(["telegram", "whatsapp", "call"]),
    tg_username: z.string().trim().regex(/^@?[A-Za-z0-9_]{5,32}$/).optional().or(z.literal("")),
    company: z.string().trim().max(100).optional(),
    comment: z.string().trim().max(500).optional(),
  }),
  consent: z.literal(true),
  hp: z.string().max(200).default(""), // honeypot: проверяется до валидации, см. шаг 2
  meta: z.object({
    utm_source: z.string().max(100).optional(),
    utm_medium: z.string().max(100).optional(),
    utm_campaign: z.string().max(100).optional(),
    utm_content: z.string().max(100).optional(),
    utm_term: z.string().max(100).optional(),
    referrer: z.string().max(500).optional(),
    page_url: z.string().max(500).optional(),
    device: z.enum(["mobile", "tablet", "desktop"]).optional(),
    quiz_duration_sec: z.number().int().min(0).max(36000).optional(),
    product_ref: z.string().max(100).optional(), // запуск квиза с карточки товара (FR-13)
  }).default({}),
});
```

Дополнительные правила:
- Значения `answers` должны существовать в `quiz.config.json`. Неизвестный id → `422`.
- Ветка `B` требует `contact.company` (непустое) и `quantity`.
- Телефон нормализуется в E.164 (`+998XXXXXXXXX`). Если номер начинается не с `+`, по умолчанию добавляется `+998`. Длина после нормализации от 11 до 15 цифр.

#### Обработка (порядок)

1. CORS / rate limit (плагины Fastify).
2. Если `hp` не пустой → ответ `200 { ok: true }`, заявка **не** сохраняется, в лог пишется `spam_honeypot`.
3. zod-валидация → при ошибке `422 { ok:false, error:"validation", fields:[...] }`.
4. Флаги:
   - `suspect_bot = quiz_duration_sec < MIN_QUIZ_SECONDS`;
   - `duplicate = тот же телефон в течение последних 5 минут` (in-memory LRU с TTL; заявка не отбрасывается, а помечается «🔁 Повторная заявка»).
5. `score = calcScore(input)`, `label = hot | warm | cold` (раздел 9).
6. `id = await nextLeadId()` (раздел 10.3).
7. `LeadService.create()`:
   - `SheetsRepo.append(row)`; ошибка → операция `append` уходит в Outbox;
   - `Notifier.sendLead(lead)` **в фоне** (без ожидания ответа клиенту); ошибка после 3 повторов → операция `notify` в Outbox.
8. Ответ `200`:

```json
{
  "ok": true,
  "lead_id": 1042,
  "working_hours": true,
  "next_open": null,
  "deeplink": "https://t.me/sportwear_shop_bot?start=lead_1042_k3J9xQ"
}
```

`next_open` — ISO-время начала следующего рабочего окна, если сейчас нерабочее время (для текста «свяжемся утром»).

#### Коды ответа

| Код | Когда |
|---|---|
| 200 | Заявка принята (включая молча отброшенный honeypot) |
| 400 | Невалидный JSON |
| 403 | `Origin` не в списке |
| 413 | Тело > 16 КБ |
| 422 | Ошибка валидации |
| 429 | Превышен rate limit |
| 500 | Не удалось ни записать в Sheets, ни положить в Outbox (диск недоступен) |

> Даже если Google Sheets и Telegram одновременно недоступны, клиент получает `200`: заявка лежит в `outbox.jsonl` и будет доставлена повтором.

### 6.2 `POST /api/tg-webhook` — webhook Telegram

- Проверка заголовка `X-Telegram-Bot-Api-Secret-Token === TELEGRAM_WEBHOOK_SECRET`; иначе `401`.
- Обработка через `webhookCallback(bot, "fastify")` из grammY.
- Ответ Telegram отдаётся быстро (обработчики не делают долгих операций синхронно; тяжёлое — через `queueMicrotask`/фон).

### 6.3 `GET /health`

```json
{ "ok": true, "uptime_sec": 12345, "outbox_size": 0, "sheets": "ok", "version": "1.0.0" }
```

`sheets` — результат последней операции с таблицей (`ok` / `error`). Используется мониторингом (например, UptimeRobot).

---

## 7. Модель данных: Google Sheets

### 7.1 Лист `Заявки`

Первая строка — заголовки (создаются скриптом `scripts/init-sheet.ts`). Строка 2+ — заявки.

| Кол. | Заголовок | Тип / формат | Кто пишет |
|---|---|---|---|
| A | Дата/время | `YYYY-MM-DD HH:mm:ss` (Ташкент) | create |
| B | ID | целое число | create |
| C | Ветка | `Для себя` / `Подарок` / `Команда (опт)` / `Компания (опт)` | create |
| D | Скоринг | число | create |
| E | Метка | `🔥 Горячий` / `🌤 Тёплый` / `❄️ Холодный` | create |
| F | Имя | текст | create |
| G | Телефон | `+998901234567` | create |
| H | Способ связи | `Telegram` / `WhatsApp` / `Звонок` | create |
| I | Telegram | `@username` | create |
| J | Компания / команда | текст | create |
| K | Ответы | человекочитаемый текст, `; `-разделитель | create |
| L | Комментарий | текст | create |
| M | UTM | `source / medium / campaign / content` | create |
| N | Устройство · время квиза | `mobile · 74 сек` | create |
| O | Флаги | `bot?`, `dup`, через запятую | create |
| P | Доставка в TG | `pending` / `ok` / `failed` | notify |
| Q | Статус | `new` / `work` / `sale` / `refused` / `spam` | status |
| R | Обновлено | дата/время | любой update |
| S | TG message_id | число (сообщение у менеджера) | notify |
| T | Client chat_id | число (после `/start lead_...`) | start |
| U | Напоминание | `yes`, если напоминание отправлено | hotReminders |

**Защита от формул:** любое значение от пользователя, которое начинается с `=`, `+`, `-` или `@`, записывается с префиксом `'`. Так таблица не выполнит его как формулу (CSV/formula injection). Исключение — столбец G: телефон пишется через `valueInputOption: "RAW"`.

### 7.2 Доступ к таблице

1. Создать сервисный аккаунт в Google Cloud, включить Google Sheets API, скачать JSON-ключ.
2. Открыть таблицу → «Поделиться» → email сервисного аккаунта с правами **Редактор**.
3. Ключ положить в `GOOGLE_SERVICE_ACCOUNT_JSON` в base64.

### 7.3 `SheetsRepo` — интерфейс

```ts
interface SheetsRepo {
  append(row: LeadRow): Promise<void>;                     // values.append, RAW
  findRowById(id: number): Promise<number | null>;         // поиск по столбцу B (кэш id→row)
  update(id: number, patch: Partial<LeadRow>): Promise<void>; // values.batchUpdate по найденной строке
  listByStatus(status: LeadStatus): Promise<LeadRow[]>;    // чтение A:U, фильтр в памяти
  listSince(date: Date): Promise<LeadRow[]>;
  maxId(): Promise<number>;                                // для инициализации счётчика
}
```

- Кэш `id → номер строки` в памяти; при промахе — перечитать столбец B.
- Квота Sheets API (порядка 60 запросов в минуту на пользователя) при объёме лендинга с большим запасом. Ошибки `429/5xx` повторяются через `utils/retry.ts` (экспонента 1 → 3 → 9 с).

---

## 8. Общий конфиг квиза `config/quiz.config.json`

Единый источник id ответов и подписей для фронтенда и бэкенда: фронт рисует квиз, бэкенд валидирует id и переводит их в подписи для Telegram и таблицы.

```json
{
  "version": 1,
  "bonus": { "percent": 5, "text": "скидка 5% на первый заказ" },
  "currency": "сум",
  "phoneMask": "+998 (__) ___-__-__",
  "minQuantity": 5,
  "fields": {
    "sport":    { "label": "🏷 Спорт", "options": { "fitness": "Фитнес / зал", "running": "Бег", "yoga": "Йога / пилатес", "football": "Футбол / командные", "combat": "Единоборства", "casual": "Повседневный спорт-стиль", "unknown": "Пока не определился" } },
    "items":    { "label": "👕 Нужно", "options": { "tshirt": "Футболки / топы", "bottoms": "Леггинсы / шорты / брюки", "suit": "Спортивный костюм", "hoodie": "Худи / олимпийка", "jacket": "Куртка / ветровка", "thermal": "Термобельё", "full_kit": "Полный комплект под ключ" } },
    "gender":   { "label": "⚧ Пол", "options": { "male": "Мужской", "female": "Женский", "kids": "Детский" } },
    "size":     { "label": "📏 Размер", "options": { "xs": "XS", "s": "S", "m": "M", "l": "L", "xl": "XL", "xxl": "XXL", "xxxl": "3XL", "unknown": "⚠️ Нужна помощь с размером" } },
    "timing":   { "label": "⏱ Сроки", "options": { "urgent": "Срочно, в ближайшие дни", "2w": "В течение 2 недель", "month": "В течение месяца", "browsing": "Просто присматриваюсь" } },
    "budget":   { "label": "💰 Бюджет", "options": { "lt_300": "До 300 000 сум", "300_700": "300 000 – 700 000 сум", "700_1500": "700 000 – 1 500 000 сум", "gt_1500": "Более 1 500 000 сум", "consult": "Нужна консультация" } },
    "priority": { "label": "⭐ Важно", "options": { "price": "Цена", "quality": "Качество и долговечность", "style": "Внешний вид", "comfort": "Удобство и технологичность" } },
    "b_items":  { "label": "📦 Нужно", "options": { "game_kit": "Игровая форма", "training_suit": "Тренировочные костюмы", "tshirt_hoodie": "Футболки / худи", "jacket": "Куртки / ветровки", "accessories": "Сумки, аксессуары" } },
    "b_sport":  { "label": "🏷 Спорт", "options": { "football": "Футбол / мини-футбол", "basket_volley": "Баскетбол / волейбол", "running": "Бег / марафон", "combat": "Единоборства", "corporate": "Корпоративное мероприятие", "other": "Другое" } },
    "quantity": { "label": "🔢 Количество", "options": { "5_10": "5–10 комплектов", "11_25": "11–25 комплектов", "26_50": "26–50 комплектов", "51_100": "51–100 комплектов", "gt_100": "Более 100 комплектов" } },
    "sizes_known": { "label": "📏 Размеры", "options": { "list": "Есть список размеров", "help": "Нужна помощь с размерной сеткой", "unknown": "Пока не знаю" } },
    "deadline": { "label": "📅 Дедлайн", "options": { "lt_2w": "До 2 недель", "2_4w": "2–4 недели", "1_2m": "1–2 месяца", "no_rush": "Не срочно" } }
  },
  "branchTitles": { "self": "🏃 Для себя", "gift": "🎁 В подарок", "team": "⚽ Для команды (опт, без нанесения)", "corp": "🏢 Для компании (опт, без нанесения)" }
}
```

При старте сервер валидирует конфиг zod-схемой. Фронтенд получает тот же файл при сборке (или по `GET /api/quiz-config`, если сборки нет).

> Шаг 1 квиза передаётся так: `quiz_branch` (`A`/`B`) + `is_gift` для ветки A; для ветки B — `answers.b_sport === "corporate"` или отдельное поле `audience: "team" | "corp"` (добавить в схему при реализации фронтенда).

---

## 9. Скоринг

`src/domain/scoring.ts` — чистая функция, покрывается unit-тестами.

| Условие | Баллы |
|---|---|
| `timing = urgent` или `deadline = lt_2w` или дата дедлайна ≤ 14 дней | +3 |
| `timing = 2w` или `deadline = 2_4w` или дата 15–30 дней | +2 |
| `budget ∈ {700_1500, gt_1500}` | +2 |
| `items` содержит `full_kit` | +2 |
| `quantity ∈ {26_50, 51_100, gt_100}` | +3 |
| `quantity = 11_25` | +2 |
| Указан `tg_username` | +1 |
| Есть `comment` | +1 |

`label`: `≥ 7 → hot`, `4–6 → warm`, `0–3 → cold`. Флаги `suspect_bot` и `duplicate` на балл не влияют, только отображаются.

---

## 10. Сервисы

### 10.1 `LeadService`

```ts
class LeadService {
  create(input: LeadInput, flags: Flags): Promise<Lead>;          // раздел 6.1, шаги 5–7
  setStatus(id: number, status: LeadStatus, by: TgUser): Promise<void>;
  attachClient(id: number, clientChatId: number): Promise<Lead | null>;
  get(id: number): Promise<Lead | null>;
}
```

### 10.2 `Notifier`

- `sendLead(lead)` — собирает текст `format.leadMessage(lead)` и клавиатуру `keyboards.leadKeyboard(lead)`, вызывает `bot.api.sendMessage(MANAGER_CHAT_ID, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, disable_notification: !isWorkingTime(now) })`.
- Повторы: 3 попытки, паузы 1 → 3 → 9 с; при `429` ждать `parameters.retry_after`.
- Успех → `SheetsRepo.update(id, { tgDelivery: "ok", tgMessageId })`.
- Неудача → `Outbox.push({ type: "notify", leadId })`, `tgDelivery: "failed"`.
- Если строка в Sheets не записалась, в конец сообщения добавляется `⚠️ Не записано в таблицу (в очереди)`.

### 10.3 Номер заявки `leadId.ts`

- Последовательный целый номер (`#1042`), удобный для общения с клиентом.
- Хранится в `DATA_DIR/counter.json`. При старте берётся `max(counter.json, SheetsRepo.maxId())`; если таблица недоступна, только файл.
- Инкремент под in-process mutex и атомарная запись файла: запись во временный файл и `rename`.
- Требует **одного инстанса** приложения (раздел 13.3).

### 10.4 `Outbox`

- Файл `DATA_DIR/outbox.jsonl`, одна операция на строку:
  `{ "op": "append" | "notify" | "update", "leadId": 1042, "payload": {...}, "attempts": 2, "nextAt": "..." }`.
- Добавление — `appendFile`. Обработка — job `outboxRetry` раз в минуту: читает файл, выполняет готовые операции и переписывает файл атомарно с оставшимися.
- Порядок для одной заявки: `append` перед `notify` перед `update`.
- Если операция висит больше 30 минут → алерт: email при наличии `SMTP_URL`, плюс сообщение менеджеру, если Telegram доступен («⚠️ Таблица недоступна, N заявок в очереди»).
- Размер очереди виден в `/health`.

---

## 11. Telegram-бот

### 11.1 Режим работы
- **Webhook** на `PUBLIC_BASE_URL/api/tg-webhook` с `secret_token`. В development допустим long polling (`bot.start()`), он выбирается по `NODE_ENV`.
- `allowed_updates: ["message", "callback_query"]`.
- Регистрация: `npm run set-webhook` (скрипт вызывает `setWebhook` с `url`, `secret_token`, `allowed_updates`, `drop_pending_updates: false`).
- Команды задаются через `setMyCommands` в двух областях:
  - по умолчанию (клиенты): `/start`;
  - `scope: { type: "chat", chat_id: MANAGER_CHAT_ID }`: `/new`, `/today`, `/stats`, `/lead`.

### 11.2 Роли

| Роль | Определение | Доступ |
|---|---|---|
| Менеджер | `ctx.chat.id === TELEGRAM_MANAGER_CHAT_ID` | Кнопки статусов, админ-команды, ответы клиентам |
| Клиент | Любой другой приватный чат | `/start`, переписка с менеджером |

Нажатие кнопок статуса не менеджером → `answerCallbackQuery("Недоступно")`, без изменений.

### 11.3 Сообщение о заявке (менеджеру)

Формат — шаблоны 8.4 и 8.5 PRD. Реализация `format.leadMessage(lead)`:
- Все пользовательские строки проходят через `escapeHtml` (`&`, `<`, `>`, `"`).
- id ответов переводятся в подписи через `labels.ts`. Пустые поля не выводятся.
- Шапка: `<b>{метка} · Заявка #{id}</b>` + заголовок ветки + флаги (`🤖 Подозрение на бота`, `🔁 Повторная заявка`, `🎁 Подарок`).
- Телефон форматируется для чтения: `+998 90 123-45-67`.
- Для дедлайна-даты добавляется «(через N дн.)».
- Длина ≤ 4096 символов. Если текст длиннее, комментарий обрезается с «…».

**Клавиатура** (`keyboards.leadKeyboard`):

```
[💬 Написать в TG]  [📞 Позвонить]          ← url-кнопки; TG только при наличии username
[✅ В работу] [🏁 Продажа] [❌ Отказ] [🚫 Спам] ← callback st:<id>:<status>
```

- «Позвонить»: `url: "tel:+998901234567"`. Если клиент Telegram отклоняет `tel:`-ссылку, кнопка заменяется строкой с номером в тексте (номер в HTML-сообщении кликабелен на мобильных).
- После статусов `sale`, `refused`, `spam` клавиатура убирается, остаются только url-кнопки.

### 11.4 Обработка `callback_query`

Формат `callback_data`: `st:<id>:<status>`, где `status ∈ {work, sale, refused, spam}` (≤ 64 байт).

1. Проверить роль менеджера.
2. `LeadService.setStatus(id, status)` → `SheetsRepo.update` (при ошибке → Outbox `update`, но сообщение всё равно обновляется).
3. `editMessageText`: исходный текст + строка `\n\n{иконка} {Статус} · {HH:mm}`. История смен статуса дописывается построчно.
4. `answerCallbackQuery({ text: "Статус: В работе" })`.
5. Повторное нажатие того же статуса — no-op с ответом «Уже установлен».

### 11.5 `/start` и deep link

- Payload: `lead_<id>_<sig>`, где `sig = base64url(HMAC-SHA256(DEEPLINK_SECRET, String(id))).slice(0, 8)`. Длина и символы соответствуют ограничениям Telegram (≤ 64, `A-Za-z0-9_-`). Подпись не даёт перебрать чужие заявки.
- **Валидный payload:**
  1. `LeadService.attachClient(id, ctx.chat.id)` → столбец T.
  2. Клиенту: «Здравствуйте, {Имя}! Ваша заявка #{id} принята. Ваш промокод на 5%: `{PROMO_CODE}`. {Менеджер свяжется в течение 15 минут | Менеджер работает с 9:00 до 18:00 и ответит утром}. Можете написать вопрос прямо сюда».
  3. Менеджеру (reply на сообщение заявки по `TG message_id`): «🤝 Клиент по заявке #{id} подключился к боту. Ответьте на это сообщение — ответ уйдёт клиенту».
  4. Повторный `/start` с тем же payload: только приветствие, без дублей уведомлений.
- **Невалидный payload или без payload:** «Здравствуйте! Подберём спортивную экипировку за 1 минуту и дадим скидку 5%» + кнопка `[🎯 Подобрать экипировку]` → `LANDING_URL?utm_source=telegram&utm_medium=bot`.

### 11.6 Переписка клиент ↔ менеджер (relay)

- **Клиент → менеджер:** любое сообщение клиента (текст, фото, документ) копируется менеджеру через `copyMessage` с подписью-шапкой «💬 #{id} · {Имя}». Если клиент не привязан к заявке: «💬 Новый клиент · @username / {first_name}». Связь `manager_message_id → client_chat_id` хранится в in-memory LRU (10 000 записей) и в Outbox-независимом файле `DATA_DIR/relay.json` (переживает рестарт).
- **Менеджер → клиент:** ответ менеджера **reply'ем** на пересланное сообщение или на уведомление «Клиент подключился» копируется клиенту через `copyMessage`.
- Сообщение менеджера без reply → подсказка «Чтобы ответить клиенту, используйте "Ответить" на его сообщение».
- Клиент заблокировал бота (`403`) → менеджеру: «Клиент #{id} заблокировал бота, свяжитесь по телефону».
- Покрывает FR-15 PRD: список размеров для оптовых заказов клиент присылает боту файлом или фото, и он попадает менеджеру.

### 11.7 Команды менеджера

| Команда | Ответ |
|---|---|
| `/new` | Заявки со статусом `new`, от новых к старым, до 20 шт.: `🔥 #1042 Алина +998… 11:42` |
| `/today` | Заявки за сегодня: количество по меткам и статусам + список |
| `/stats` | За 7 и 30 дней: всего заявок, доля B2B, конверсия в `sale`, разбивка по `utm_source` |
| `/lead 1042` | Повторно присылает карточку заявки с актуальной клавиатурой |

Данные берутся из `SheetsRepo` (кэш на 60 секунд).

---

## 12. Планировщик (`node-cron`, `timezone: TZ_NAME`)

| Job | Cron | Действие |
|---|---|---|
| `morningDigest` | `0 9 * * ${WORK_DAYS}` | Заявки со статусом `new`, созданные с конца прошлого рабочего окна. Если есть: «☀️ Доброе утро! За нерабочее время пришло N заявок: 🔥 X · 🌤 Y · ❄️ Z» + список `#id имя телефон`. Если нет — ничего не отправлять |
| `hotReminders` | `*/15 9-17 * * ${WORK_DAYS}` | Заявки `hot`, `status = new`, `Напоминание ≠ yes`, старше `HOT_REMINDER_MINUTES` с начала рабочего времени → reply на исходное сообщение: «⏰ Заявка #{id} ждёт ответа {N} мин». Ставит `Напоминание = yes` |
| `outboxRetry` | `* * * * *` | Раздел 10.4 |

`workHours.ts`:
- `isWorkingTime(date)` — день недели входит в `WORK_DAYS` и время внутри `WORK_HOURS` по `TZ_NAME`.
- `nextOpen(date)` — ближайшее начало рабочего окна.
- Для расчёта времени в часовом поясе использовать `Intl.DateTimeFormat` с `timeZone` (без сторонних библиотек) или `date-fns-tz`.

---

## 13. Безопасность и надёжность

### 13.1 Безопасность
- Токен бота, ключ Google и секреты хранятся только в переменных окружения, никогда в коде, логах или ответах API.
- CORS: только `ALLOWED_ORIGINS`; `OPTIONS` обрабатывается плагином.
- `@fastify/helmet` с настройками по умолчанию.
- Webhook проверяет `secret_token`. Callback-кнопки и админ-команды принимаются только из чата менеджера.
- HTML-экранирование во всех сообщениях Telegram; защита от формул в Sheets (7.1).
- Rate limits: `/api/lead` — 3 / 10 мин / IP. Глобально — 100 / мин / IP. IP берётся из `X-Forwarded-For` (Fastify `trustProxy: true` за Caddy).
- Логи: телефон маскируется (`+998*****4567`), имя и комментарий не логируются. Логируются `lead_id`, ветка, метка, время, результат операций.
- Персональные данные хранятся только в Google Sheets и временно в `outbox.jsonl`. Записи outbox удаляются сразу после выполнения.

### 13.2 Обработка ошибок

| Сбой | Поведение |
|---|---|
| Telegram недоступен / 5xx | 3 повтора → Outbox `notify` → повтор каждую минуту |
| Telegram `429` | Пауза на `retry_after` |
| Google Sheets недоступен | Outbox `append`, заявка всё равно уходит в Telegram с пометкой |
| Оба недоступны | Обе операции в Outbox, клиент получает `200` |
| Невалидный конфиг / env при старте | Процесс не стартует, понятная ошибка в лог |
| Необработанное исключение | Лог `fatal`, выход с кодом 1, Docker `restart: unless-stopped` перезапускает |

### 13.3 Ограничение: один инстанс
Счётчик номеров, Outbox, relay-карта и rate-limit хранятся локально, поэтому приложение запускается **в одном экземпляре** (`replicas: 1`). Этого с запасом хватает для лендинга. Масштабирование потребует вынести состояние в Redis/БД; на текущем этапе не нужно.

---

## 14. Деплой

### 14.1 Вариант по умолчанию: VPS + Docker

`Dockerfile` (multi-stage):

```dockerfile
FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY config ./config
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
```

`docker-compose.yml`:

```yaml
services:
  app:
    build: .
    env_file: .env
    volumes:
      - ./data:/app/data
    restart: unless-stopped
  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile
      - caddy_data:/data
    restart: unless-stopped
volumes:
  caddy_data:
```

`Caddyfile` (HTTPS-сертификат выпускается автоматически):

```
api.example.uz {
  reverse_proxy app:3000
}
```

### 14.2 Альтернатива: Render / Railway
Подходит, если нет VPS. Нужен **постоянный диск** для `DATA_DIR` и тариф **без засыпания** сервиса: иначе webhook и cron перестают работать.

### 14.3 Порядок первого запуска
1. Создать таблицу, расшарить на сервисный аккаунт, выполнить `npm run init-sheet`.
2. Менеджер пишет боту `/start`; выполнить `npm run get-chat-id` (long polling, до установки webhook) → `TELEGRAM_MANAGER_CHAT_ID`.
3. Заполнить `.env`, запустить `docker compose up -d`.
4. `npm run set-webhook`; проверить `getWebhookInfo` (нет `last_error_message`).
5. Отправить тестовые заявки обеих веток (раздел 16).

### 14.4 npm-скрипты

| Скрипт | Действие |
|---|---|
| `dev` | `tsx watch src/index.ts` (long polling) |
| `build` | `tsc -p .` |
| `start` | `node dist/index.js` |
| `test` | `vitest run` |
| `lint` | `eslint . && prettier --check .` |
| `set-webhook` | `tsx scripts/set-webhook.ts` |
| `get-chat-id` | `tsx scripts/get-chat-id.ts` |
| `init-sheet` | `tsx scripts/init-sheet.ts` |

---

## 15. Тестирование

### 15.1 Unit (vitest)
- `scoring`: все строки таблицы раздела 9, пограничные значения 3/4 и 6/7.
- `format`: экранирование `<script>`, `&`, кавычек; пропуск пустых полей; обрезка до 4096; формат телефона; «через N дн.».
- `workHours`: 08:59 / 09:00 / 17:59 / 18:00, воскресенье, переход через полночь, `nextOpen` в субботу вечером.
- `deeplink`: подпись/проверка, подделанная подпись, чужой id.
- `phone`: нормализация `90 123 45 67`, `+998901234567`, `998901234567`.
- `LeadInput`: валидные заявки обеих веток, неизвестный id ответа, ветка B без компании.
- Защита от формул: `=HYPERLINK(...)` → `'=HYPERLINK(...)`.

### 15.2 Интеграционные
- `POST /api/lead` с замоканными Telegram API и Sheets API (`undici` MockAgent):
  - успех → `append` и `sendMessage` вызваны, ответ `200`;
  - honeypot → ничего не вызвано, `200`;
  - Sheets `500` → запись в outbox, `sendMessage` с пометкой;
  - Telegram `429 retry_after=2` → повтор через 2 с;
  - чужой `Origin` → `403`; 4-й запрос с IP за 10 минут → `429`.
- Webhook: неверный `secret_token` → `401`; callback от не-менеджера игнорируется; смена статуса вызывает `editMessageText` и `update`.
- `outboxRetry`: после «восстановления» моков очередь пустеет.

### 15.3 Ручной чек-лист перед запуском
Соответствует критериям приёмки PRD (раздел 15), плюс:
- переписка клиент ↔ менеджер в обе стороны, включая фото и документ;
- утренняя сводка (временно перевести cron на ближайшую минуту);
- ночная заявка приходит без звука;
- рестарт контейнера не сбрасывает номер заявки и очередь.

---

## 16. Критерии приёмки SPEC

| # | Критерий | Связь с PRD |
|---|---|---|
| 1 | Заявка из каждой ветки приходит менеджеру ≤ 5 с, строка появляется в Sheets, все ответы в виде подписей | FR-7, FR-8, FR-12 |
| 2 | При недоступности Sheets и/или Telegram заявка не теряется и доставляется после восстановления | FR-8, FR-9 |
| 3 | Кнопки статуса меняют сообщение и столбец «Статус»; от не-менеджера игнорируются | FR-10 |
| 4 | Deep link привязывает клиента, выдаёт промокод 5%, уведомляет менеджера; поддельная подпись не принимается | FR-11 |
| 5 | Ночью уведомления без звука; в 9:00 рабочего дня приходит сводка; горячие заявки напоминаются через 30 мин | FR-14 |
| 6 | Клиент может прислать список размеров боту, менеджер получает его и отвечает reply | FR-15 |
| 7 | Honeypot, rate limit, CORS, `secret_token` работают по 6.1–6.2 | Раздел 8.9 PRD |
| 8 | Токен и ключи отсутствуют в коде, логах и ответах API; телефоны в логах маскированы | Раздел 12 PRD |
| 9 | Unit- и интеграционные тесты проходят, покрытие `domain/` ≥ 90% | — |
| 10 | Рестарт контейнера сохраняет счётчик, outbox и relay-карту | — |

---

## 17. План реализации

| Этап | Результат | Оценка |
|---|---|---|
| 1. Каркас | Проект, env-валидация, Fastify, health, Docker, CI (lint + test) | 0,5 дня |
| 2. Домен | Схемы, конфиг квиза, скоринг, форматирование, рабочее время, deeplink, unit-тесты | 1 день |
| 3. Sheets | `SheetsRepo`, `init-sheet`, защита от формул | 0,5 дня |
| 4. Приём заявок | `POST /api/lead`, `LeadService`, `Notifier`, счётчик, Outbox | 1 день |
| 5. Бот | Webhook, статусы, `/start` + deep link, relay, админ-команды | 1,5 дня |
| 6. Планировщик | Сводка, напоминания, повтор outbox, email-алерт | 0,5 дня |
| 7. Интеграция с фронтендом | Подключение квиза к API, сквозные тесты | 0,5 дня |
| 8. Деплой и приёмка | VPS, Caddy, webhook, чек-лист раздела 15.3 | 0,5 дня |
| **Итого** | | **≈ 6 рабочих дней** |

---

## 18. Значения по умолчанию для открытых вопросов PRD

| Вопрос | Значение по умолчанию | Где поменять |
|---|---|---|
| Рабочие дни менеджера | Пн–Сб (`WORK_DAYS=1-6`) | `.env` |
| Email для алертов | Не задан: алерты только в Telegram | `SMTP_URL`, `ALERT_EMAIL` в `.env` |
| Минимальная оптовая партия | 5 комплектов | `minQuantity` и варианты `quantity` в `quiz.config.json` |
