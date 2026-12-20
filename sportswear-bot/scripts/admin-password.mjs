/**
 * Сброс и создание заново пароля админки (ADMIN_PASSWORD) в файле .env.
 * Запуск из папки sportswear-bot:  npm.cmd run admin:password   (на Mac/Linux: npm run admin:password)
 *
 * Пароль вводится скрыто и никуда, кроме вашего файла .env, не отправляется.
 * После смены пароля все, кто был вошёл в админку, выйдут из неё автоматически.
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env");
const exampleFile = path.join(root, ".env.example");

/** Читает строку, не показывая вводимые символы (вместо них — звёздочки). */
function askHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    if (!stdin.isTTY) {
      // Ввод не с клавиатуры (например, из другой программы) — читаем строку как есть.
      let data = "";
      stdin.setEncoding("utf8");
      const onLine = (chunk) => {
        data += chunk;
        const end = data.indexOf("\n");
        if (end >= 0) {
          stdin.off("data", onLine);
          stdin.pause();
          resolve(data.slice(0, end).replace(/\r$/, ""));
        }
      };
      stdin.on("data", onLine);
      stdin.resume();
      return;
    }
    let value = "";
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          // Ctrl+C
          stdin.setRawMode(false);
          process.stdout.write("\nОтменено, пароль не изменён.\n");
          process.exit(1);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          value += ch;
          process.stdout.write("*");
        }
      }
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

if (!existsSync(envFile)) {
  if (!existsSync(exampleFile)) {
    console.error("❌ Не нашла ни .env, ни .env.example. Запустите команду из папки sportswear-bot.");
    process.exit(1);
  }
  copyFileSync(exampleFile, envFile);
  console.log("Файла .env не было — создала его из .env.example. Не забудьте вписать туда TELEGRAM_BOT_TOKEN.");
}

console.log("\nСброс пароля администратора.");
console.log("Старый пароль перестанет работать. Новый — минимум 10 символов, без кавычки ' и без пробелов по краям.\n");

let password = "";
for (;;) {
  password = await askHidden("Новый пароль: ");
  if (password.length < 10) {
    console.log("Слишком коротко: нужно минимум 10 символов. Попробуйте ещё раз.\n");
    continue;
  }
  if (password.includes("'") || password.trim() !== password) {
    console.log("Уберите кавычку ' и пробелы в начале и конце. Попробуйте ещё раз.\n");
    continue;
  }
  const again = await askHidden("Повторите пароль: ");
  if (again !== password) {
    console.log("Пароли не совпали. Попробуйте ещё раз.\n");
    continue;
  }
  break;
}

const text = readFileSync(envFile, "utf8");
const eol = text.includes("\r\n") ? "\r\n" : "\n";
const line = `ADMIN_PASSWORD='${password}'`;
const lines = text.split(/\r?\n/);
let found = false;
const updated = lines.map((row) => {
  if (/^\s*ADMIN_PASSWORD\s*=/.test(row)) {
    if (found) return "# (повтор удалён) ADMIN_PASSWORD=";
    found = true;
    return line;
  }
  return row;
});
if (!found) {
  if (updated.length && updated[updated.length - 1] !== "") updated.push("");
  updated.push("# Пароль входа в админку на сайте (/admin), минимум 10 символов.", line, "");
}
writeFileSync(envFile, updated.join(eol), "utf8");

console.log("\n✅ Готово: новый пароль записан в файл .env.");
console.log("   • Перезапустите бота (Ctrl+C, затем npm.cmd run dev) и войдите в /admin с новым паролем.");
console.log("   • Для сайта на Vercel пароль меняется отдельно: Vercel → проект → Settings → Environment Variables →");
console.log("     ADMIN_PASSWORD → Edit → впишите тот же пароль → Save, затем Deployments → Redeploy.\n");
