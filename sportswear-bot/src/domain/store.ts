import { existsSync, readFileSync, renameSync } from "node:fs";
import type { KV } from "../storage/kv.js";
import type { Lead } from "./lead.js";
import type { ClickTx, Payment, PaymeTx } from "./payment.js";

const DAY = 24 * 60 * 60;

/** Ключи в хранилище. Все в одном месте, чтобы их было легко найти в Redis. */
const K = {
  leadCounter: "counter:lead",
  paymentCounter: "counter:payment",
  manager: "manager",
  leads: "leads",
  lead: (id: number) => `lead:${id}`,
  byClient: (chatId: number) => `client:${chatId}`,
  byTg: (handle: string) => `tg:${handle}`,
  phone: (phone: string) => `phone:${phone}`,
  relay: (messageId: number) => `relay:${messageId}`,
  session: (chatId: number) => `quiz:${chatId}`,
  rate: (ip: string) => `rate:${ip}`,
  payment: (id: number) => `payment:${id}`,
  paymentsOfLead: (leadId: number) => `lead-payments:${leadId}`,
  payments: "payments",
  paymeTx: (id: string) => `payme:${id}`,
  paymeTxList: "payme:list",
  clickTx: (id: string) => `click:${id}`,
  once: (name: string) => `once:${name}`,
};

function tgHandle(raw: string | undefined): string | undefined {
  const handle = raw?.replace(/^@/, "").trim().toLowerCase();
  return handle || undefined;
}

export function createStore(kv: KV, opts: { managerOverride?: number; legacyFile?: string } = {}) {
  // Внутри одного процесса изменения идут по очереди, чтобы два обработчика не затёрли друг друга.
  let chain: Promise<unknown> = Promise.resolve();
  function lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function getJson<T>(key: string): Promise<T | undefined> {
    const raw = await kv.get(key);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  async function setJson(key: string, value: unknown, ex?: number): Promise<void> {
    await kv.set(key, JSON.stringify(value), ex ? { ex } : undefined);
  }

  async function indexLead(lead: Lead): Promise<void> {
    if (lead.clientChatId) await kv.set(K.byClient(lead.clientChatId), String(lead.id));
    const handle = tgHandle(lead.input.contact.tg_username);
    if (handle) await kv.set(K.byTg(handle), String(lead.id));
  }

  async function getLead(id: number): Promise<Lead | undefined> {
    return getJson<Lead>(K.lead(id));
  }

  async function getMany<T>(keys: string[]): Promise<T[]> {
    const raws = await kv.mget(keys);
    const rows: T[] = [];
    for (const raw of raws) {
      if (!raw) continue;
      try {
        rows.push(JSON.parse(raw) as T);
      } catch {
        // повреждённую запись пропускаем
      }
    }
    return rows;
  }

  async function recentLeads(limit: number): Promise<Lead[]> {
    const ids = await kv.lrange(K.leads, -limit, -1);
    return getMany<Lead>(ids.map((id) => K.lead(Number(id))));
  }

  async function updateLead(id: number, patch: (lead: Lead) => void): Promise<Lead | undefined> {
    return lock(async () => {
      const lead = await getLead(id);
      if (!lead) return undefined;
      patch(lead);
      await setJson(K.lead(id), lead);
      await indexLead(lead);
      return lead;
    });
  }

  /** Перенос заявок из старого файла data/state.json (до перехода на новое хранилище). */
  async function migrateLegacy(): Promise<void> {
    const file = opts.legacyFile;
    if (!file || kv.kind !== "file" || !existsSync(file)) return;
    if (await kv.get(K.leadCounter)) return;
    try {
      const legacy = JSON.parse(readFileSync(file, "utf8")) as {
        counter?: number;
        managerChatId?: number | null;
        leads?: Lead[];
        relay?: Record<string, number>;
      };
      await kv.set(K.leadCounter, String(legacy.counter ?? 1000));
      if (legacy.managerChatId) await kv.set(K.manager, String(legacy.managerChatId));
      for (const lead of legacy.leads ?? []) {
        await setJson(K.lead(lead.id), lead);
        await kv.rpush(K.leads, String(lead.id));
        await indexLead(lead);
      }
      for (const [messageId, chatId] of Object.entries(legacy.relay ?? {})) {
        await kv.set(K.relay(Number(messageId)), String(chatId), { ex: 60 * DAY });
      }
      renameSync(file, `${file}.migrated`);
      console.log(`Перенесла ${legacy.leads?.length ?? 0} заявок из ${file} в новое хранилище.`);
    } catch (err) {
      console.error("Не удалось перенести старые заявки:", err);
    }
  }

  const ready = migrateLegacy();

  return {
    ready,
    kind: kv.kind,

    // --- менеджер ---
    async getManager(): Promise<number | null> {
      if (opts.managerOverride) return opts.managerOverride;
      const raw = await kv.get(K.manager);
      return raw ? Number(raw) : null;
    },
    /** Менеджер задан переменной TELEGRAM_MANAGER_CHAT_ID и из админки не меняется. */
    managerFixed: Boolean(opts.managerOverride),
    /** Назначает чат для уведомлений о заявках (вызывается по ссылке из админки). */
    async setManager(chatId: number): Promise<"ok" | "fixed"> {
      if (opts.managerOverride) return opts.managerOverride === chatId ? "ok" : "fixed";
      await kv.set(K.manager, String(chatId));
      return "ok";
    },
    async clearManager(): Promise<void> {
      await kv.del(K.manager);
    },

    // --- заявки ---
    async nextId(): Promise<number> {
      await kv.set(K.leadCounter, "1000", { nx: true });
      return kv.incr(K.leadCounter);
    },
    async create(lead: Lead): Promise<void> {
      await lock(async () => {
        await setJson(K.lead(lead.id), lead);
        await kv.rpush(K.leads, String(lead.id));
        await indexLead(lead);
        if (lead.phoneE164) await kv.set(K.phone(lead.phoneE164), String(lead.id), { ex: 5 * 60 });
      });
    },
    async recentDuplicate(phone: string): Promise<boolean> {
      return Boolean(await kv.get(K.phone(phone)));
    },
    async markPhone(phone: string, leadId: number): Promise<void> {
      await kv.set(K.phone(phone), String(leadId), { ex: 5 * 60 });
    },
    get: getLead,
    update: updateLead,
    async findByClient(chatId: number): Promise<Lead | undefined> {
      const id = await kv.get(K.byClient(chatId));
      return id ? getLead(Number(id)) : undefined;
    },
    /** Находит заявку клиента по чату или по @username, указанному на сайте, и связывает с чатом. */
    async bindClient(chatId: number, username?: string): Promise<Lead | undefined> {
      const own = await this.findByClient(chatId);
      if (own) return own;
      const handle = tgHandle(username);
      if (!handle) return undefined;
      const id = await kv.get(K.byTg(handle));
      if (!id) return undefined;
      return updateLead(Number(id), (row) => {
        row.clientChatId = chatId;
      });
    },
    recent: recentLeads,
    async listSince(startMs: number): Promise<Lead[]> {
      const rows = await recentLeads(500);
      return rows.filter((lead) => new Date(lead.createdAt).getTime() >= startMs);
    },
    async pendingNotify(): Promise<Lead[]> {
      const rows = await recentLeads(200);
      return rows.filter((lead) => lead.tgDelivery === "no_manager" || lead.tgDelivery === "pending");
    },

    // --- переписка менеджер ↔ клиент ---
    async rememberRelay(messageId: number, clientChatId: number): Promise<void> {
      await kv.set(K.relay(messageId), String(clientChatId), { ex: 60 * DAY });
    },
    async relayClient(messageId: number): Promise<number | undefined> {
      const raw = await kv.get(K.relay(messageId));
      return raw ? Number(raw) : undefined;
    },

    // --- квиз в боте (сессии живут час) ---
    getSession<T>(chatId: number): Promise<T | undefined> {
      return getJson<T>(K.session(chatId));
    },
    async setSession(chatId: number, session: unknown): Promise<void> {
      await setJson(K.session(chatId), session, 60 * 60);
    },
    async clearSession(chatId: number): Promise<void> {
      await kv.del(K.session(chatId));
    },

    /** Не больше `max` заявок с одного IP за 10 минут. */
    async rateLimited(ip: string, max = 3): Promise<boolean> {
      const count = await kv.incr(K.rate(ip));
      if (count === 1) await kv.expire(K.rate(ip), 10 * 60);
      return count > max;
    },

    /** true только при первом вызове с этим именем (для разовых настроек бота). */
    async firstTime(name: string): Promise<boolean> {
      return kv.set(K.once(name), "1", { nx: true });
    },

    // --- оплаты ---
    async nextPaymentId(): Promise<number> {
      await kv.set(K.paymentCounter, "5000", { nx: true });
      return kv.incr(K.paymentCounter);
    },
    async createPayment(payment: Payment): Promise<void> {
      await setJson(K.payment(payment.id), payment);
      await kv.rpush(K.paymentsOfLead(payment.leadId), String(payment.id));
      await kv.rpush(K.payments, String(payment.id));
    },
    /** Последние счета (для списка заказов в админке). */
    async recentPayments(limit: number): Promise<Payment[]> {
      const ids = await kv.lrange(K.payments, -limit, -1);
      return getMany<Payment>(ids.map((id) => K.payment(Number(id))));
    },
    getPayment(id: number): Promise<Payment | undefined> {
      return getJson<Payment>(K.payment(id));
    },
    async updatePayment(id: number, patch: (payment: Payment) => void): Promise<Payment | undefined> {
      return lock(async () => {
        const payment = await getJson<Payment>(K.payment(id));
        if (!payment) return undefined;
        patch(payment);
        await setJson(K.payment(id), payment);
        return payment;
      });
    },
    async paymentsOfLead(leadId: number): Promise<Payment[]> {
      const ids = await kv.lrange(K.paymentsOfLead(leadId), 0, -1);
      return getMany<Payment>(ids.map((id) => K.payment(Number(id))));
    },

    getPaymeTx(id: string): Promise<PaymeTx | undefined> {
      return getJson<PaymeTx>(K.paymeTx(id));
    },
    async savePaymeTx(tx: PaymeTx, isNew = false): Promise<void> {
      await setJson(K.paymeTx(tx.id), tx);
      if (isNew) await kv.rpush(K.paymeTxList, tx.id);
    },
    async paymeTxBetween(from: number, to: number): Promise<PaymeTx[]> {
      const ids = await kv.lrange(K.paymeTxList, -2000, -1);
      const rows = await getMany<PaymeTx>(ids.map((id) => K.paymeTx(id)));
      return rows.filter((tx) => tx.createTime >= from && tx.createTime <= to);
    },

    getClickTx(id: string): Promise<ClickTx | undefined> {
      return getJson<ClickTx>(K.clickTx(id));
    },
    async saveClickTx(tx: ClickTx): Promise<void> {
      await setJson(K.clickTx(tx.transId), tx);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
