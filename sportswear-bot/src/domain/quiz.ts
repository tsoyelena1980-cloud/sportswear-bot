import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const optionMap = z.record(z.string().regex(/^[a-z0-9_]{1,32}$/), z.string().min(1).max(120));

const QuizSchema = z.object({
  version: z.number(),
  bonus: z.object({ percent: z.number(), text: z.string() }),
  currency: z.string(),
  phoneMask: z.string(),
  minQuantity: z.number(),
  promoCode: z.string(),
  audience: z.record(
    z.string(),
    z.object({
      branch: z.enum(["A", "B"]),
      gift: z.boolean(),
      label: z.string(),
    }),
  ),
  fields: z.record(
    z.string(),
    z.object({
      label: z.string(),
      options: optionMap,
    }),
  ),
});

export type QuizConfig = z.infer<typeof QuizSchema>;

const root = process.env.VERCEL
  ? process.cwd()
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const projectRoot = root;

export function loadQuiz(): QuizConfig {
  const raw = readFileSync(path.join(root, "config", "quiz.config.json"), "utf8");
  return QuizSchema.parse(JSON.parse(raw));
}

export function labelOf(quiz: QuizConfig, field: string, id: string | undefined): string | undefined {
  if (!id) return undefined;
  return quiz.fields[field]?.options[id];
}

export function labelsOf(quiz: QuizConfig, field: string, ids: string[] | undefined): string | undefined {
  if (!ids?.length) return undefined;
  const parts = ids.map((id) => quiz.fields[field]?.options[id]).filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

const answerId = z.string().regex(/^[a-z0-9_]{1,32}$/);

export const LeadInput = z.object({
  audience: z.enum(["self", "gift", "team", "corp"]),
  answers: z.object({
    sport: z.array(answerId).max(10).optional(),
    items: z.array(answerId).max(10).optional(),
    gender: answerId.optional(),
    size: answerId.optional(),
    height_cm: z.number().int().min(50).max(250).optional(),
    weight_kg: z.number().int().min(10).max(250).optional(),
    timing: answerId.optional(),
    budget: answerId.optional(),
    priority: answerId.optional(),
    b_items: z.array(answerId).max(10).optional(),
    b_sport: answerId.optional(),
    b_sport_other: z.string().trim().max(100).optional(),
    quantity: answerId.optional(),
    sizes_known: answerId.optional(),
    deadline: z.union([answerId, z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional(),
  }),
  contact: z.object({
    name: z.string().trim().min(2).max(50),
    phone: z.string().trim().min(9).max(20),
    method: z.enum(["telegram", "whatsapp", "call"]),
    tg_username: z
      .string()
      .trim()
      .regex(/^@?[A-Za-z0-9_]{5,32}$/)
      .optional()
      .or(z.literal("")),
    company: z.string().trim().max(100).optional(),
    comment: z.string().trim().max(500).optional(),
  }),
  consent: z.literal(true),
  hp: z.string().max(200).default(""),
  meta: z
    .object({
      utm_source: z.string().max(100).optional(),
      utm_medium: z.string().max(100).optional(),
      utm_campaign: z.string().max(100).optional(),
      utm_content: z.string().max(100).optional(),
      utm_term: z.string().max(100).optional(),
      referrer: z.string().max(500).optional(),
      page_url: z.string().max(500).optional(),
      device: z.enum(["mobile", "tablet", "desktop"]).optional(),
      quiz_duration_sec: z.number().int().min(0).max(36000).optional(),
      product_ref: z.string().max(100).optional(),
    })
    .default({}),
});

export type LeadInput = z.infer<typeof LeadInput>;

export function unknownAnswerIds(quiz: QuizConfig, input: LeadInput): string[] {
  const bad: string[] = [];
  const answers = input.answers;
  const check = (field: string, id: string | undefined) => {
    if (!id) return;
    if (/^\d{4}-\d{2}-\d{2}$/.test(id) && field === "deadline") return;
    if (!quiz.fields[field]?.options[id]) bad.push(`${field}.${id}`);
  };
  const checkMany = (field: string, ids: string[] | undefined) => {
    for (const id of ids ?? []) check(field, id);
  };
  checkMany("sport", answers.sport);
  checkMany("items", answers.items);
  check("gender", answers.gender);
  check("size", answers.size);
  check("timing", answers.timing);
  check("budget", answers.budget);
  check("priority", answers.priority);
  checkMany("b_items", answers.b_items);
  check("b_sport", answers.b_sport);
  check("quantity", answers.quantity);
  check("sizes_known", answers.sizes_known);
  check("deadline", answers.deadline);
  return bad;
}
