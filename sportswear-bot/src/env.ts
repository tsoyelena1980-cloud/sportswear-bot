import "dotenv/config";
import { createHash } from "node:crypto";
import { z } from "zod";

const emptyToUndefined = (v: unknown) => (v === "" || v === undefined ? undefined : v);

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TELEGRAM_BOT_TOKEN: z
    .string({ required_error: "не задан" })
    .regex(/^\d+:[A-Za-z0-9_-]{30,}$/, "похоже, токен вписан неверно (нужен вид 123456789:AAE...)"),
  LANDING_URL: z.preprocess(
    emptyToUndefined,
    z.string().url("нужна ссылка http:// или https://").optional(),
  ),
  PROMO_CODE: z.string().min(2).max(32).default("SPORT5"),
  DEEPLINK_SECRET: z.string().min(16).default("local-dev-secret-change-me"),
  TELEGRAM_MANAGER_CHAT_ID: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().optional(),
  ),
  MIN_QUIZ_SECONDS: z.coerce.number().int().min(0).default(8),
  WEBAPP_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  /** Секрет, который Telegram присылает с каждым webhook. Если пусто — выводится из токена. */
  TELEGRAM_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().regex(/^[A-Za-z0-9_-]{16,256}$/).optional()),

  /** Пароль входа в админку на сайте (/admin). Пусто — админка выключена. */
  ADMIN_PASSWORD: z.preprocess(emptyToUndefined, z.string().min(10, "пароль админки — минимум 10 символов").optional()),

  // --- Оплата (только тестовый режим) ---
  STRIPE_SECRET_KEY: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^(sk|rk)_test_/, "нужен тестовый ключ sk_test_... (боевые ключи бот не принимает)")
      .optional(),
  ),
  STRIPE_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().startsWith("whsec_").optional()),
  /** Stripe не принимает суммы в сумах больше ~1 млн, поэтому по умолчанию пересчитываем в доллары. */
  STRIPE_CURRENCY: z.preprocess(emptyToUndefined, z.enum(["usd", "eur", "uzs"]).default("usd")),
  /** Сколько сумов в одной единице STRIPE_CURRENCY (для usd/eur). */
  STRIPE_RATE: z.coerce.number().positive().default(12500),

  PAYME_MERCHANT_ID: z.preprocess(emptyToUndefined, z.string().regex(/^[a-f0-9]{24}$/i, "ID кассы Payme — 24 символа").optional()),
  PAYME_KEY: z.preprocess(emptyToUndefined, z.string().min(8).optional()),
  PAYME_CHECKOUT_URL: z.preprocess(emptyToUndefined, z.string().url().default("https://test.paycom.uz")),

  CLICK_SERVICE_ID: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
  CLICK_MERCHANT_ID: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
  CLICK_SECRET_KEY: z.preprocess(emptyToUndefined, z.string().min(4).optional()),

  /**
   * Имитация Payme и Click: 1 — для систем без ключей вместо их страниц открывается демо-страница,
   * а платёж проходит через те же обработчики, что и с настоящей кассой. Деньги не списываются.
   */
  DEMO_PAYMENTS: z.preprocess(emptyToUndefined, z.enum(["0", "1"]).default("0")).transform((v) => v === "1"),
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("\n❌ Ошибка в файле .env:");
  for (const issue of parsed.error.issues) {
    console.error(`   • ${issue.path.join(".")}: ${issue.message}`);
  }
  console.error("\nПроверьте файл .env (образец — .env.example) и запустите снова.\n");
  process.exit(1);
}

const data = parsed.data;

const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;

export const env = {
  ...data,
  LANDING_URL:
    process.env.VERCEL && vercelHost
      ? `https://${vercelHost}`
      : (data.LANDING_URL ?? `http://127.0.0.1:${data.PORT}`),
  TELEGRAM_WEBHOOK_SECRET:
    data.TELEGRAM_WEBHOOK_SECRET ??
    createHash("sha256").update(`webhook:${data.TELEGRAM_BOT_TOKEN}`).digest("hex").slice(0, 48),
};

if (data.PAYME_CHECKOUT_URL.includes("checkout.paycom.uz")) {
  console.warn("⚠️ PAYME_CHECKOUT_URL указывает на боевую кассу Payme. Для теста нужен https://test.paycom.uz");
}
