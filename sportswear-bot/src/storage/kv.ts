import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Маленький набор команд Redis, которого хватает боту.
 * На Vercel данные лежат в Upstash Redis (переживают перезапуски функций),
 * на своём компьютере — в файле data/kv.json.
 */
export interface KV {
  get(key: string): Promise<string | null>;
  /** Несколько ключей одним запросом. */
  mget(keys: string[]): Promise<(string | null)[]>;
  /** Возвращает false, если nx=true и ключ уже есть. ex — срок жизни в секундах. */
  set(key: string, value: string, opts?: { nx?: boolean; ex?: number }): Promise<boolean>;
  del(key: string): Promise<void>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<void>;
  rpush(key: string, value: string): Promise<void>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  readonly kind: "redis" | "file";
}

type Entry = { v: string | string[]; exp?: number };

class FileKV implements KV {
  readonly kind = "file" as const;
  private data: Record<string, Entry>;

  constructor(private readonly file: string) {
    this.data = {};
    try {
      if (existsSync(file)) this.data = JSON.parse(readFileSync(file, "utf8")) as Record<string, Entry>;
    } catch (err) {
      console.error(`Не удалось прочитать ${file}, начинаю с пустого хранилища:`, err);
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), "utf8");
    renameSync(tmp, this.file);
  }

  private live(key: string): Entry | undefined {
    const entry = this.data[key];
    if (!entry) return undefined;
    if (entry.exp && entry.exp <= Date.now()) {
      delete this.data[key];
      return undefined;
    }
    return entry;
  }

  async get(key: string): Promise<string | null> {
    const entry = this.live(key);
    return typeof entry?.v === "string" ? entry.v : null;
  }

  async mget(keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map((key) => this.get(key)));
  }

  async set(key: string, value: string, opts: { nx?: boolean; ex?: number } = {}): Promise<boolean> {
    if (opts.nx && this.live(key)) return false;
    this.data[key] = { v: value, exp: opts.ex ? Date.now() + opts.ex * 1000 : undefined };
    this.save();
    return true;
  }

  async del(key: string): Promise<void> {
    delete this.data[key];
    this.save();
  }

  async incr(key: string): Promise<number> {
    const entry = this.live(key);
    const next = Number(typeof entry?.v === "string" ? entry.v : 0) + 1;
    this.data[key] = { v: String(next), exp: entry?.exp };
    this.save();
    return next;
  }

  async expire(key: string, seconds: number): Promise<void> {
    const entry = this.live(key);
    if (!entry) return;
    entry.exp = Date.now() + seconds * 1000;
    this.save();
  }

  async rpush(key: string, value: string): Promise<void> {
    const entry = this.live(key);
    const list = Array.isArray(entry?.v) ? entry.v : [];
    list.push(value);
    this.data[key] = { v: list, exp: entry?.exp };
    this.save();
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    const entry = this.live(key);
    const list = Array.isArray(entry?.v) ? entry.v : [];
    const len = list.length;
    const from = start < 0 ? Math.max(len + start, 0) : start;
    const to = stop < 0 ? len + stop : Math.min(stop, len - 1);
    return to < from ? [] : list.slice(from, to + 1);
  }
}

class UpstashKV implements KV {
  readonly kind = "redis" as const;

  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  private async call<T>(...command: (string | number)[]): Promise<T> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(command.map(String)),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: T; error?: string };
    if (!res.ok || body.error) throw new Error(`Redis ${command[0]}: ${body.error ?? res.status}`);
    return body.result as T;
  }

  async get(key: string): Promise<string | null> {
    return this.call<string | null>("GET", key);
  }

  async mget(keys: string[]): Promise<(string | null)[]> {
    if (!keys.length) return [];
    return this.call<(string | null)[]>("MGET", ...keys);
  }

  async set(key: string, value: string, opts: { nx?: boolean; ex?: number } = {}): Promise<boolean> {
    const args: (string | number)[] = ["SET", key, value];
    if (opts.ex) args.push("EX", opts.ex);
    if (opts.nx) args.push("NX");
    return (await this.call<string | null>(...args)) === "OK";
  }

  async del(key: string): Promise<void> {
    await this.call("DEL", key);
  }

  async incr(key: string): Promise<number> {
    return this.call<number>("INCR", key);
  }

  async expire(key: string, seconds: number): Promise<void> {
    await this.call("EXPIRE", key, seconds);
  }

  async rpush(key: string, value: string): Promise<void> {
    await this.call("RPUSH", key, value);
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.call<string[]>("LRANGE", key, start, stop);
  }
}

export function createKV(localDir: string): KV {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) return new UpstashKV(url.replace(/\/$/, ""), token);
  if (process.env.VERCEL) {
    console.warn(
      "⚠️ Redis не подключён: заявки и оплаты хранятся во временной папке и пропадут при перезапуске функции. " +
        "Подключите Upstash Redis в Vercel (Storage → Upstash → Redis).",
    );
    return new FileKV(path.join("/tmp", "sportswear-bot", "kv.json"));
  }
  return new FileKV(path.join(localDir, "kv.json"));
}
