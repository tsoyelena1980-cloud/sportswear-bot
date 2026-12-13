import { createHash, createHmac } from "node:crypto";
import { env } from "../env.js";
import { safeEqual } from "../domain/lead.js";

/**
 * Вход в админку — по паролю ADMIN_PASSWORD. После входа браузер получает cookie
 * с подписью; подпись зависит от пароля, поэтому смена пароля выкидывает всех из админки.
 */

export const SESSION_COOKIE = "adm";
const SESSION_DAYS = 7;

export function adminEnabled(): boolean {
  return Boolean(env.ADMIN_PASSWORD);
}

function key(): Buffer {
  return createHash("sha256").update(`admin:${env.ADMIN_PASSWORD ?? ""}:${env.DEEPLINK_SECRET}`).digest();
}

function sign(value: string, length = 43): string {
  return createHmac("sha256", key()).update(value).digest("base64url").slice(0, length);
}

export function checkPassword(password: string): boolean {
  if (!env.ADMIN_PASSWORD) return false;
  // Сравниваем хэши: так время сравнения не зависит от длины пароля.
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  return safeEqual(hash(password), hash(env.ADMIN_PASSWORD));
}

export function issueSession(now = Date.now()): { token: string; maxAge: number } {
  const maxAge = SESSION_DAYS * 24 * 60 * 60;
  const expires = Math.floor(now / 1000) + maxAge;
  return { token: `${expires}.${sign(`session:${expires}`)}`, maxAge };
}

export function verifySession(token: string | undefined, now = Date.now()): boolean {
  if (!adminEnabled() || !token) return false;
  const [expires, sig] = token.split(".");
  if (!expires || !sig || !/^\d+$/.test(expires)) return false;
  if (Number(expires) * 1000 < now) return false;
  return safeEqual(sig, sign(`session:${expires}`));
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

export function sessionCookie(token: string, maxAge: number, secure: boolean): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/api/admin",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Strict",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * Одноразовая (на 15 минут) ссылка t.me/<бот>?start=mgr_..., по которой админ подключает
 * уведомления о заявках к своему чату в Telegram.
 */
export function managerStartPayload(now = Date.now()): string {
  const expires = (Math.floor(now / 1000) + 15 * 60).toString(36);
  return `mgr_${expires}_${sign(`manager:${expires}`, 16)}`;
}

export function verifyManagerPayload(payload: string, now = Date.now()): boolean {
  if (!adminEnabled()) return false;
  const match = /^mgr_([0-9a-z]+)_([A-Za-z0-9_-]{16})$/.exec(payload);
  if (!match) return false;
  const expires = parseInt(match[1] ?? "", 36);
  if (!Number.isFinite(expires) || expires * 1000 < now) return false;
  return safeEqual(match[2] ?? "", sign(`manager:${match[1]}`, 16));
}
