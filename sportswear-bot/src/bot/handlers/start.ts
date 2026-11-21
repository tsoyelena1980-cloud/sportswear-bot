import { InlineKeyboard, type Context } from "grammy";
import { env } from "../../env.js";

// SPEC 11.5: ответ на /start без payload.
// Обработку deep link (lead_<id>_<sig>) добавим на этапе 5.
export async function handleStart(ctx: Context): Promise<void> {
  const text =
    "Здравствуйте! Подберём спортивную экипировку за 1 минуту и дадим скидку 5%";

  if (env.LANDING_URL) {
    const url = new URL(env.LANDING_URL);
    url.searchParams.set("utm_source", "telegram");
    url.searchParams.set("utm_medium", "bot");
    const keyboard = new InlineKeyboard().url("🎯 Подобрать экипировку", url.toString());
    await ctx.reply(text, { reply_markup: keyboard });
  } else {
    await ctx.reply(text);
  }
}
