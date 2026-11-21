import "dotenv/config";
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
};
