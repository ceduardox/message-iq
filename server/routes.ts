import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";
import session from "express-session";
import MemoryStore from "memorystore";
import connectPgSimple from "connect-pg-simple";
import axios from "axios";
import { generateAiResponse } from "./ai-service";
import { initFollowUp } from "./follow-up";
import { insertProductSchema, updateOrderStatusSchema, type Message as StoredMessage, type Product as StoredProduct } from "@shared/schema";
import { db, pool } from "./db";
import OpenAI from "openai";
import fs from "fs";
import path from "path";
import os from "os";
import multer from "multer";
import { sql } from "drizzle-orm";
import { spawn } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import { renderIqxReadingReportHtml } from "../CRM_IQX_REPORT_TEMPLATE.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const uploadAudio = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });
const uploadVideo = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 * 1024 } });
const uploadDocument = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const uploadProductImage = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const WHATSAPP_VIDEO_MAX_BYTES = 16 * 1024 * 1024;

const AI_DEBOUNCE_MS = 3000;
const INCOMING_PUSH_COOLDOWN_MS = 60000;
const BLOCKED_LEGACY_BUTTON_SETS = [
  ["diabetes/azucar", "peso/antojos", "estres/calambres"],
  ["azucar y peso", "dolor y estres", "dolor articular"],
  ["solo diabetes", "diabetes peso"],
];
const DEFAULT_ADVISOR_NAME = "Marcela";
const CITA_MINUTES = 60;
// Zona horaria de la app (elegible por env). Por defecto Bolivia.
const APP_TZ = process.env.APP_TIMEZONE || process.env.TZ || "America/La_Paz";
const upsertSubadminSchema = z.object({
  name: z.string().trim().min(1).max(100),
  username: z.string().trim().min(1).max(50),
  password: z.string().min(1).max(100),
  isActive: z.boolean().optional(),
});
const updateSubadminSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  username: z.string().trim().min(1).max(50).optional(),
  password: z.string().min(1).max(100).optional(),
  isActive: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, "At least one field is required");
const PROMPT_PROFILE_PRIMARY_TITLE = "__SYSTEM_PROMPT_PRIMARY__";
const PROMPT_PROFILE_SECONDARY_TITLE = "__SYSTEM_PROMPT_SECONDARY__";
const PROMPT_PROFILE_ACTIVE_TITLE = "__SYSTEM_PROMPT_ACTIVE__";
const HIDDEN_PROMPT_PROFILE_TITLES = new Set([
  PROMPT_PROFILE_PRIMARY_TITLE,
  PROMPT_PROFILE_SECONDARY_TITLE,
  PROMPT_PROFILE_ACTIVE_TITLE,
]);
interface BufferedMessage {
  messageForAi: string;
  imageBase64ForAi?: string;
  wasAudioMessage: boolean;
  conversationId: number;
  from: string;
  name: string;
  isNewConversation?: boolean;
}
const messageBuffers = new Map<string, { messages: BufferedMessage[]; timer: ReturnType<typeof setTimeout> }>();
interface IncomingPushState {
  lastSentAt: number;
  pendingCount: number;
  latestPreview: string;
  senderName: string;
  targetExternalIds?: string[];
  timer: ReturnType<typeof setTimeout> | null;
}
const incomingPushStateByConversation = new Map<number, IncomingPushState>();
interface PushNotificationPreferences {
  notifyNewMessages: boolean;
  notifyPending: boolean;
  reminderLeadMinutes: number[];
}
interface AdLeadRoutingRule {
  id: number;
  adId: string;
  agentIds: number[];
  isActive: boolean;
  updatedAt?: string | Date | null;
}
interface DailyCostSetting {
  date: string;
  unitCostBs: number;
  officialRateBs: number;
  parallelRateBs: number;
  updatedAt?: string | Date | null;
}
interface AnalyticsViewPermission {
  viewerAgentId: number;
  visibleAgentIds: number[];
  updatedAt?: string | Date | null;
}
const DEFAULT_REMINDER_LEAD_MINUTES = [30, 15];
const REMINDER_PUSH_CHECK_INTERVAL_MS = 60 * 1000;
const REMINDER_PUSH_WINDOW_MS = 70 * 1000;
const sentReminderPushKeys = new Map<string, number>();
const adRoutingCursorByAdId = new Map<string, number>();
let pushSettingsCache: { settings: PushNotificationPreferences; loadedAt: number } | null = null;
let agentAiColumnEnsured = false;
let productImageColumnsEnsured = false;
let productImageStorageTableEnsured = false;
let conversationLabelColumnsEnsured = false;
let adLeadRoutingTableEnsured = false;
let dailyCostSettingsTableEnsured = false;
let analyticsViewPermissionsTableEnsured = false;
const PUSH_SETTINGS_CACHE_TTL_MS = 15000;
const DEFAULT_PUBLIC_BASE_URL = "https://iqexcelencia.com";
const IQX_REPORT_CODE_REGEX = /\bIQX-R-[A-Z0-9]{32}\b/;
const IQX_REPORT_API_BASE = "https://iqexponencial.app/api/crm/reading-report";
const IQX_REPORT_QR_URL = "https://iqexponencial.com";

interface IqxReadingReportResponse {
  code: string;
  resultId: string;
  reportType: "reading_iqx";
  reportVersion: number;
  createdAt: string | null;
  student: {
    name: string;
    email: string | null;
    phone: string | null;
    age: string | null;
    country: string | null;
    countryCode: string | null;
    state: string | null;
    city: string | null;
    grade: string | null;
    institution: string | null;
    studentType: string | null;
    semester: string | null;
    isProfessional: boolean | null;
    profession: string | null;
    occupation: string | null;
    workplace: string | null;
    comment: string | null;
  };
  reading: {
    category: string | null;
    title: string | null;
    wordCount: number | null;
    themeNumber: number | null;
    language: string | null;
    content: string | null;
  };
  scores: {
    comprehension: number | null;
    speedWpm: number | null;
    maxSpeedWpm: number | null;
    correctAnswers: number | null;
    totalAnswers: number | null;
    readingTimeSeconds: number | null;
    questionsTimeSeconds: number | null;
    readerCategory: string | null;
  };
  cognitiveProfile: {
    answers: unknown;
    score: number | null;
    profile: string | null;
    mainNeed: string | null;
    interest: string | null;
  };
  source: {
    sessionId: string | null;
    isPwa: boolean | null;
  };
}

function getRuntimePublicDir() {
  if (process.env.NODE_ENV === "production") {
    let distPath = path.resolve(process.cwd(), "dist", "public");
    if (!fs.existsSync(distPath)) {
      try {
        const altPath = path.resolve(__dirname, "public");
        if (fs.existsSync(altPath)) {
          distPath = altPath;
        }
      } catch (_error) {
        // Keep cwd fallback
      }
    }
    return distPath;
  }
  return path.resolve(process.cwd(), "client", "public");
}

function getProductUploadDirectory() {
  return path.join(getRuntimePublicDir(), "uploads", "products");
}

function sanitizeFilePart(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

async function ensureProductImageColumnsExist() {
  if (productImageColumnsEnsured) return;
  await db.execute(sql`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS image_bottle_url TEXT
  `);
  await db.execute(sql`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS image_dose_url TEXT
  `);
  await db.execute(sql`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS image_ingredients_url TEXT
  `);
  productImageColumnsEnsured = true;
}

async function ensureProductImageStorageTableExists() {
  if (productImageStorageTableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS product_uploaded_images (
      id SERIAL PRIMARY KEY,
      file_name TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL,
      data BYTEA NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  productImageStorageTableEnsured = true;
}

async function ensureConversationLabelColumnsExist() {
  if (conversationLabelColumnsEnsured) return;
  await db.execute(sql`
    ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS label_id_2 INTEGER REFERENCES labels(id)
  `);
  conversationLabelColumnsEnsured = true;
}

async function ensureAdLeadRoutingTableExists() {
  if (adLeadRoutingTableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ad_lead_routing_rules (
      id SERIAL PRIMARY KEY,
      ad_id TEXT NOT NULL UNIQUE,
      agent_ids TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT true,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  adLeadRoutingTableEnsured = true;
}

async function ensureDailyCostSettingsTableExists() {
  if (dailyCostSettingsTableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS daily_cost_settings (
      date DATE PRIMARY KEY,
      unit_cost_bs NUMERIC(12, 4) NOT NULL,
      official_rate_bs NUMERIC(12, 4) NOT NULL,
      parallel_rate_bs NUMERIC(12, 4) NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  dailyCostSettingsTableEnsured = true;
}

async function ensureAnalyticsViewPermissionsTableExists() {
  if (analyticsViewPermissionsTableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS analytics_view_permissions (
      viewer_agent_id INTEGER PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      visible_agent_ids TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  analyticsViewPermissionsTableEnsured = true;
}

function mapDailyCostSettingRow(row: any): DailyCostSetting {
  return {
    date: String(row.date),
    unitCostBs: Number(row.unit_cost_bs),
    officialRateBs: Number(row.official_rate_bs),
    parallelRateBs: Number(row.parallel_rate_bs),
    updatedAt: row.updated_at ?? null,
  };
}

function mapAnalyticsViewPermissionRow(row: any): AnalyticsViewPermission {
  return {
    viewerAgentId: Number(row.viewer_agent_id),
    visibleAgentIds: parseAgentIds(row.visible_agent_ids),
    updatedAt: row.updated_at ?? null,
  };
}

function parseAgentIds(raw: unknown): number[] {
  const source = Array.isArray(raw)
    ? raw.map((v) => Number(v))
    : String(raw ?? "")
        .split(",")
        .map((v) => Number(v.trim()));
  return Array.from(
    new Set(source.filter((v) => Number.isInteger(v) && v > 0)),
  );
}

function normalizeAdId(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/\s+/g, "");
}

function mapAdLeadRoutingRow(row: any): AdLeadRoutingRule {
  return {
    id: Number(row.id),
    adId: String(row.ad_id || ""),
    agentIds: parseAgentIds(row.agent_ids),
    isActive: Boolean(row.is_active),
    updatedAt: row.updated_at ?? null,
  };
}

async function getAdLeadRoutingRules(): Promise<AdLeadRoutingRule[]> {
  await ensureAdLeadRoutingTableExists();
  const result: any = await db.execute(sql`
    SELECT id, ad_id, agent_ids, is_active, updated_at
    FROM ad_lead_routing_rules
    ORDER BY updated_at DESC, id DESC
  `);
  return (result?.rows ?? []).map((row: any) => mapAdLeadRoutingRow(row));
}

async function getAdLeadRoutingRuleByAdId(adIdRaw: string): Promise<AdLeadRoutingRule | null> {
  await ensureAdLeadRoutingTableExists();
  const adId = normalizeAdId(adIdRaw);
  if (!adId) return null;
  const result: any = await db.execute(sql`
    SELECT id, ad_id, agent_ids, is_active, updated_at
    FROM ad_lead_routing_rules
    WHERE ad_id = ${adId}
    LIMIT 1
  `);
  const row = result?.rows?.[0];
  return row ? mapAdLeadRoutingRow(row) : null;
}

async function upsertAdLeadRoutingRule(input: { adId: string; agentIds: number[]; isActive?: boolean }): Promise<AdLeadRoutingRule> {
  await ensureAdLeadRoutingTableExists();
  const adId = normalizeAdId(input.adId);
  const agentIds = parseAgentIds(input.agentIds);
  const isActive = typeof input.isActive === "boolean" ? input.isActive : true;
  const result: any = await db.execute(sql`
    INSERT INTO ad_lead_routing_rules (ad_id, agent_ids, is_active)
    VALUES (${adId}, ${agentIds.join(",")}, ${isActive})
    ON CONFLICT (ad_id)
    DO UPDATE SET
      agent_ids = EXCLUDED.agent_ids,
      is_active = EXCLUDED.is_active,
      updated_at = NOW()
    RETURNING id, ad_id, agent_ids, is_active, updated_at
  `);
  return mapAdLeadRoutingRow(result.rows[0]);
}

async function deleteAdLeadRoutingRule(id: number): Promise<void> {
  await ensureAdLeadRoutingTableExists();
  await db.execute(sql`DELETE FROM ad_lead_routing_rules WHERE id = ${id}`);
}

async function getAnalyticsViewPermissions(): Promise<AnalyticsViewPermission[]> {
  await ensureAnalyticsViewPermissionsTableExists();
  const result: any = await db.execute(sql`
    SELECT viewer_agent_id, visible_agent_ids, updated_at
    FROM analytics_view_permissions
    ORDER BY viewer_agent_id ASC
  `);
  return (result?.rows ?? []).map((row: any) => mapAnalyticsViewPermissionRow(row));
}

async function getAnalyticsViewPermissionByViewerAgentId(viewerAgentId: number): Promise<AnalyticsViewPermission | null> {
  await ensureAnalyticsViewPermissionsTableExists();
  const result: any = await db.execute(sql`
    SELECT viewer_agent_id, visible_agent_ids, updated_at
    FROM analytics_view_permissions
    WHERE viewer_agent_id = ${viewerAgentId}
    LIMIT 1
  `);
  const row = result?.rows?.[0];
  return row ? mapAnalyticsViewPermissionRow(row) : null;
}

async function upsertAnalyticsViewPermission(input: { viewerAgentId: number; visibleAgentIds: number[] }): Promise<AnalyticsViewPermission> {
  await ensureAnalyticsViewPermissionsTableExists();
  const viewerAgentId = Number(input.viewerAgentId);
  const visibleAgentIds = parseAgentIds(input.visibleAgentIds).filter((id) => id !== viewerAgentId);
  const result: any = await db.execute(sql`
    INSERT INTO analytics_view_permissions (viewer_agent_id, visible_agent_ids)
    VALUES (${viewerAgentId}, ${visibleAgentIds.join(",")})
    ON CONFLICT (viewer_agent_id)
    DO UPDATE SET
      visible_agent_ids = EXCLUDED.visible_agent_ids,
      updated_at = NOW()
    RETURNING viewer_agent_id, visible_agent_ids, updated_at
  `);
  return mapAnalyticsViewPermissionRow(result.rows[0]);
}

async function getAllowedAnalyticsAgentIdsForViewer(viewerAgentId: number): Promise<Set<number>> {
  const allowed = new Set<number>([viewerAgentId]);
  const permission = await getAnalyticsViewPermissionByViewerAgentId(viewerAgentId);
  for (const id of permission?.visibleAgentIds ?? []) {
    allowed.add(Number(id));
  }
  return allowed;
}

function extractAdIdFromIncomingMessage(msg: any): string | null {
  const directCandidates = [
    msg?.referral?.source_id,
    msg?.referral?.ad_id,
    msg?.context?.referral?.source_id,
    msg?.context?.referral?.ad_id,
    msg?.ad_id,
  ];
  for (const candidate of directCandidates) {
    const normalized = normalizeAdId(candidate);
    if (normalized) return normalized;
  }
  return null;
}

async function getNextAgentForAdIdRouting(adIdRaw: string): Promise<{ agent?: { id: number; name: string; weight?: number | null }; rule?: AdLeadRoutingRule }> {
  const adId = normalizeAdId(adIdRaw);
  if (!adId) return {};
  const rule = (await getAdLeadRoutingRuleByAdId(adId)) || undefined;
  if (!rule || !rule.isActive || rule.agentIds.length === 0) return { rule };

  const activeAgents = await storage.getActiveAgents();
  const targetAgents = activeAgents.filter((agent) => rule.agentIds.includes(agent.id));
  if (targetAgents.length === 0) return { rule };

  const weightedSlots: number[] = [];
  for (const agent of targetAgents) {
    const weight = Math.max(1, Math.floor(Number(agent.weight ?? 1)));
    for (let i = 0; i < weight; i++) {
      weightedSlots.push(agent.id);
    }
  }
  if (weightedSlots.length === 0) return { rule, agent: targetAgents[0] };

  const prevCursor = adRoutingCursorByAdId.get(adId) ?? -1;
  const nextCursor = ((prevCursor + 1) % weightedSlots.length + weightedSlots.length) % weightedSlots.length;
  adRoutingCursorByAdId.set(adId, nextCursor);
  const nextAgentId = weightedSlots[nextCursor];
  const agent = targetAgents.find((item) => item.id === nextAgentId) || targetAgents[0];
  return { rule, agent };
}

function normalizeInboundText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function countMojibakeArtifacts(text: string): number {
  const matches = text.match(/(?:Ã.|Â.|ðŸ|â.|ï¸|�)/g);
  return matches ? matches.length : 0;
}

function repairMojibakeText(text: string): string {
  if (!text) return text;
  let candidate = text;
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = countMojibakeArtifacts(candidate);
    if (before === 0) break;
    const repaired = Buffer.from(candidate, "latin1").toString("utf8");
    const after = countMojibakeArtifacts(repaired);
    if (!repaired || after >= before) break;
    candidate = repaired;
  }
  return candidate;
}

function repairMojibakeDeep<T>(value: T): T {
  if (typeof value === "string") {
    return repairMojibakeText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => repairMojibakeDeep(item)) as T;
  }
  if (value && typeof value === "object") {
    const repairedObject: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      repairedObject[key] = repairMojibakeDeep(nestedValue);
    }
    return repairedObject as T;
  }
  return value;
}

function getAgentPushExternalId(agentId?: number | null) {
  return typeof agentId === "number" ? `agent:${agentId}` : null;
}

function getAdminPushExternalId() {
  return "admin:global";
}

function getPushRecipientExternalIds(assignedAgentId?: number | null) {
  const recipients = [getAdminPushExternalId()];
  const agentExternalId = getAgentPushExternalId(assignedAgentId);
  if (agentExternalId) {
    recipients.push(agentExternalId);
  }
  return Array.from(new Set(recipients));
}

function getConversationPushOptions(conversation?: { assignedAgentId?: number | null } | null) {
  return { targetExternalIds: getPushRecipientExternalIds(conversation?.assignedAgentId) };
}

function getPushTargetUrl(data?: Record<string, string>) {
  const conversationId = data?.conversationId;
  if (conversationId && /^\d+$/.test(conversationId)) {
    return `${DEFAULT_PUBLIC_BASE_URL}/?conversationId=${conversationId}`;
  }
  return `${DEFAULT_PUBLIC_BASE_URL}/`;
}

// Postgres `timestamp` (sin zona) + el query-builder de drizzle serializa los Date como UTC,
// lo que desfasa la hora de Bolivia (-4h). Escribimos la hora local de Bolivia explícitamente.
function toLaPazWallClock(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

// Return date fields to the client as LOCAL wall-clock strings (no timezone),
// so the calendar/cards display the exact stored time regardless of server TZ.
const DATE_STRING_FIELDS = ["reminderAt", "reminderUpdatedAt", "lastMessageTimestamp", "updatedAt"] as const;

async function applyLocalDateTimeStrings(conversations: any[]): Promise<void> {
  const ids = conversations.map((c) => c?.id).filter((x: any) => typeof x === "number");
  if (ids.length === 0) return;
  const cols = DATE_STRING_FIELDS.map((f) => {
    if (f === "lastMessageTimestamp") {
      return `to_char(last_message_timestamp AT TIME ZONE 'UTC' AT TIME ZONE '${APP_TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS "${f}"`;
    }
    if (f === "updatedAt") {
      return `to_char(updated_at AT TIME ZONE 'UTC' AT TIME ZONE '${APP_TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS "${f}"`;
    }
    if (f === "reminderUpdatedAt") {
      return `to_char(reminder_updated_at AT TIME ZONE 'UTC' AT TIME ZONE '${APP_TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS "${f}"`;
    }
    // reminder_at ya está guardado en hora local boliviana vía toLaPazWallClock
    return `to_char(reminder_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "${f}"`;
  }).join(", ");
  const rows: any = await db.execute(sql.raw(`SELECT id, ${cols} FROM conversations WHERE id IN (${ids.join(",")})`));
  const map = new Map<number, any>((rows.rows ?? rows).map((r: any) => [r.id, r]));
  for (const c of conversations) {
    const r = map.get(c?.id);
    if (!r) continue;
    for (const f of DATE_STRING_FIELDS) {
      if (r[f] != null) c[f] = r[f];
    }
  }
  // Normaliza la nota del recordatorio para que no muestre una hora que pueda contradecir reminder_at.
  for (const c of conversations) {
    if (c && typeof c.reminderNote === "string") c.reminderNote = cleanReminderNote(c.reminderNote);
  }
}

// Quita la fecha/hora embebida de notas automáticas de recordatorio, para que la nota
// nunca contradiga al horario real (reminder_at). Ej: "CITA Centro … vie, 18 sept, 10:00 a. m." -> "CITA Centro …".
function cleanReminderNote(note: string | null | undefined): string | null {
  if (note == null) return null;
  const t = String(note).trim();
  if (!t) return null;
  if (!/^(cita|llamada)\b/i.test(t)) return t;
  const cleaned = t
    .replace(/\s+(lun|mar|mi[eé]|jue|vie|s[áa]b|dom)[a-záéñ.]*,?\s+\d{1,2}\s+[a-záéñ]+\.?\s+\d{1,2}:\d{2}(\s*[ap]\.?\s?m\.?)?\s*$/i, "")
    .replace(/\s+\d{1,2}\s+[a-záéñ]+\.?\s+\d{1,2}:\d{2}(\s*[ap]\.?\s?m\.?)?\s*$/i, "")
    .trim();
  return cleaned || t;
}

async function writeReminderRaw(
  id: number,
  reminderAt: Date | null,
  note: string | null,
  color: string | null,
  done: boolean,
): Promise<void> {
  if (reminderAt) {
    const wall = toLaPazWallClock(reminderAt);
    const cleanNote = cleanReminderNote(note);
    await db.execute(sql`
      UPDATE conversations
      SET reminder_at = ${wall}::timestamp,
          reminder_note = ${cleanNote},
          reminder_color = ${color},
          reminder_done = ${done},
          reminder_updated_at = NOW()
      WHERE id = ${id}
    `);
  } else {
    await db.execute(sql`
      UPDATE conversations
      SET reminder_at = NULL,
          reminder_note = NULL,
          reminder_color = NULL,
          reminder_done = false,
          reminder_updated_at = NULL
      WHERE id = ${id}
    `);
  }
}

// Cupo COMPARTIDO por horario (mismo asesor): cuenta todas las citas/llamadas del mismo inicio,
// sin importar canal (centro/norte/virtual) ni tipo. El canal es solo etiqueta.
function sharedCitaCapacity(settings: any): number {
  const n = Number(settings?.citaCapacity);
  if (Number.isFinite(n) && n > 0) return n;
  // Compatibilidad con el modelo anterior (por sede): usa el mayor configurado.
  const c = Number(settings?.citaCapacityCentro);
  const no = Number(settings?.citaCapacityNorte);
  const fallback = Math.max(Number.isFinite(c) && c > 0 ? c : 0, Number.isFinite(no) && no > 0 ? no : 0);
  return fallback > 0 ? fallback : 5;
}
function sedeCapacity(settings: any, _sede: string): number {
  return sharedCitaCapacity(settings);
}
function llamadaCapacity(settings: any): number {
  return sharedCitaCapacity(settings);
}
// Ocupación total (citas + llamadas, cualquier canal) al mismo inicio.
async function countAllSameStart(start: Date): Promise<number> {
  const rows: any = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM citas
    WHERE estado != 'cancelada' AND start_at = ${start}
  `);
  return (rows.rows ?? rows)[0]?.n ?? 0;
}
async function countCitasSameStart(_sede: string, start: Date): Promise<number> {
  return countAllSameStart(start);
}
async function countLlamadasSameStart(start: Date): Promise<number> {
  return countAllSameStart(start);
}

function getConversationAdvisorName(assignedAgentName?: string | null) {
  const normalized = (assignedAgentName || "").trim();
  return normalized || DEFAULT_ADVISOR_NAME;
}

function resolvePublicImageUrl(imageUrl?: string | null) {
  if (!imageUrl) return "";
  if (/^https?:\/\//i.test(imageUrl)) return imageUrl;
  if (!imageUrl.startsWith("/")) return imageUrl;
  const baseUrl = (process.env.APP_BASE_URL || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, "");
  return `${baseUrl}${imageUrl}`;
}

function findCatalogProductByRouteName(products: StoredProduct[], routeProductName: string) {
  const routeName = normalizeInboundText(routeProductName);
  if (!routeName) return null;
  return (
    products.find((product) => {
      const productName = normalizeInboundText(product.name || "");
      if (productName === routeName) return true;
      if (productName.includes(routeName) || routeName.includes(productName)) return true;
      const keywords = normalizeInboundText(product.keywords || "");
      return Boolean(keywords && (keywords.includes(routeName) || routeName.includes(keywords)));
    }) || null
  );
}

function getPreferredCatalogProductImage(product: StoredProduct | null) {
  if (!product) return "";
  return (
    resolvePublicImageUrl(product.imageUrl) ||
    resolvePublicImageUrl(product.imageBottleUrl) ||
    resolvePublicImageUrl(product.imageDoseUrl) ||
    resolvePublicImageUrl(product.imageIngredientsUrl) ||
    ""
  );
}

async function getStoredProductImageByFileName(fileName: string): Promise<{ mimeType: string; data: Buffer } | null> {
  await ensureProductImageStorageTableExists();
  const result: any = await db.execute(sql`
    SELECT mime_type, data
    FROM product_uploaded_images
    WHERE file_name = ${fileName}
    LIMIT 1
  `);
  const row = result?.rows?.[0];
  if (!row?.data) return null;
  const dataBuffer = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
  return {
    mimeType: String(row.mime_type || "application/octet-stream"),
    data: dataBuffer,
  };
}

async function ensurePushSettingsTable() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS push_notification_settings (
      id INTEGER PRIMARY KEY,
      notify_new_messages BOOLEAN NOT NULL DEFAULT true,
      notify_pending BOOLEAN NOT NULL DEFAULT true,
      reminder_lead_minutes TEXT NOT NULL DEFAULT '30,15',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT push_notification_settings_singleton CHECK (id = 1)
    )
  `);
  await db.execute(sql`
    ALTER TABLE push_notification_settings
    ADD COLUMN IF NOT EXISTS reminder_lead_minutes TEXT NOT NULL DEFAULT '30,15'
  `);
  await db.execute(sql`
    INSERT INTO push_notification_settings (id)
    VALUES (1)
    ON CONFLICT (id) DO NOTHING
  `);
}

function normalizeReminderLeadMinutes(raw: unknown): number[] {
  const source = Array.isArray(raw)
    ? raw.map((v) => Number(v))
    : String(raw ?? "")
        .split(",")
        .map((v) => Number(v.trim()));

  const unique = Array.from(
    new Set(
      source.filter((n) => Number.isFinite(n) && Number.isInteger(n) && n >= 1 && n <= 1440),
    ),
  ).sort((a, b) => b - a);

  if (unique.length === 0) return [...DEFAULT_REMINDER_LEAD_MINUTES];
  return unique.slice(0, 8);
}

async function getPushNotificationPreferences(force = false): Promise<PushNotificationPreferences> {
  const now = Date.now();
  if (!force && pushSettingsCache && now - pushSettingsCache.loadedAt < PUSH_SETTINGS_CACHE_TTL_MS) {
    return pushSettingsCache.settings;
  }

  await ensurePushSettingsTable();
  const result: any = await db.execute(sql`
    SELECT notify_new_messages, notify_pending, reminder_lead_minutes
    FROM push_notification_settings
    WHERE id = 1
    LIMIT 1
  `);
  const rows = result?.rows ?? [];
  const row = rows[0];

  const settings: PushNotificationPreferences = {
    notifyNewMessages: row ? Boolean(row.notify_new_messages) : true,
    notifyPending: row ? Boolean(row.notify_pending) : true,
    reminderLeadMinutes: normalizeReminderLeadMinutes(row?.reminder_lead_minutes),
  };
  pushSettingsCache = { settings, loadedAt: now };
  return settings;
}

async function updatePushNotificationPreferences(next: PushNotificationPreferences): Promise<PushNotificationPreferences> {
  await ensurePushSettingsTable();
  const reminderLeadMinutes = normalizeReminderLeadMinutes(next.reminderLeadMinutes);
  await db.execute(sql`
    UPDATE push_notification_settings
    SET
      notify_new_messages = ${next.notifyNewMessages},
      notify_pending = ${next.notifyPending},
      reminder_lead_minutes = ${reminderLeadMinutes.join(",")},
      updated_at = NOW()
    WHERE id = 1
  `);
  const normalized: PushNotificationPreferences = {
    notifyNewMessages: next.notifyNewMessages,
    notifyPending: next.notifyPending,
    reminderLeadMinutes,
  };
  pushSettingsCache = { settings: normalized, loadedAt: Date.now() };
  return normalized;
}

async function ensureAgentAiColumnExists() {
  if (agentAiColumnEnsured) return;
  await db.execute(sql`
    ALTER TABLE agents
    ADD COLUMN IF NOT EXISTS is_ai_auto_reply_enabled BOOLEAN NOT NULL DEFAULT true
  `);
  agentAiColumnEnsured = true;
}

async function getPromptProfiles() {
  const [settings, trainingData] = await Promise.all([
    storage.getAiSettings(),
    storage.getAiTrainingData(),
  ]);

  const byTitle = new Map(trainingData.map(item => [item.title || "", item]));
  const primaryPrompt = byTitle.get(PROMPT_PROFILE_PRIMARY_TITLE)?.content || settings?.systemPrompt || "";
  const secondaryPrompt = byTitle.get(PROMPT_PROFILE_SECONDARY_TITLE)?.content || "";
  const rawActive = byTitle.get(PROMPT_PROFILE_ACTIVE_TITLE)?.content || "primary";
  const activeSlot = rawActive === "secondary" ? "secondary" : "primary";

  return { primaryPrompt, secondaryPrompt, activeSlot };
}

async function upsertPromptProfile(title: string, content: string) {
  const trainingData = await storage.getAiTrainingData();
  const existing = trainingData.find(item => item.title === title);
  if (existing) {
    return storage.updateAiTrainingData(existing.id, { content, title, type: "text" });
  }
  return storage.createAiTrainingData({ type: "text", title, content });
}

function isHiddenPromptProfileTitle(title?: string | null) {
  return HIDDEN_PROMPT_PROFILE_TITLES.has(title || "");
}

function flushMessageBuffer(waId: string) {
  const buffer = messageBuffers.get(waId);
  if (!buffer || buffer.messages.length === 0) return;
  messageBuffers.delete(waId);

  const msgs = buffer.messages;
  const combined: BufferedMessage = {
    messageForAi: msgs.map(m => m.messageForAi).join("\n"),
    imageBase64ForAi: msgs.find(m => m.imageBase64ForAi)?.imageBase64ForAi,
    wasAudioMessage: msgs.some(m => m.wasAudioMessage),
    conversationId: msgs[msgs.length - 1].conversationId,
    from: msgs[0].from,
    name: msgs[0].name,
    isNewConversation: msgs.some(m => m.isNewConversation),
  };

  processAiResponse(combined).catch(err => console.error("Buffered AI error:", err));
}

// Detect if a response talks about prices (rule: never use audio for price responses)
function isPriceRelatedResponse(text: string): boolean {
  const priceKeywords = [
    "precio", "precios", "cuánto cuesta", "cuanto cuesta", "cuanto vale", "cuánto vale",
    "costo", "costos", "cuesta", "cuestan", "valor", "vale ", "pagar", "pago",
    "bs", "boliviano", "bolivianos", "ofertas", "oferta", "promoción", "promocion",
    "promo", "descuento", "tarifa", "usd", "$", "us$", "bs.",
  ];
  const lower = (text || "").toLowerCase();
  return priceKeywords.some((keyword) => lower.includes(keyword));
}

// Decide whether to send an audio response based on the configured mode.
// Modes: "all" (always audio), "first" (audio only for first AI reply), "until_second" (audio for first 2 replies).
// The audioCount is the number of outbound AI audio messages already persisted for this conversation (from DB).
function shouldSendAudioForResponse(
  aiSettings: any,
  wasAudioMessage: boolean,
  responseText: string,
  conversationId: number,
  isNewConversation?: boolean,
  audioReplyCount = 0,
): boolean {
  // Hard rule: never audio when the response mentions prices.
  if (isPriceRelatedResponse(responseText)) {
    logAudioDebug("AUDIO_BLOCKED_PRICE", { conversationId, textPreview: responseText.slice(0, 80) });
    return false;
  }

  if (!aiSettings?.audioResponseEnabled) return false;

  const mode = aiSettings.audioMode || "first";

  // New leads: always start with voice for a human welcome (unless price blocked above).
  if (isNewConversation) return true;

  if (mode === "all") return true;
  if (mode === "first") return audioReplyCount === 0;
  if (mode === "until_second") return audioReplyCount < 2;

  // Legacy default: only when client sent an audio message.
  return wasAudioMessage;
}

async function processAiResponse(data: BufferedMessage) {
  const { conversationId, messageForAi, from, name, imageBase64ForAi, wasAudioMessage } = data;
  const conversation = await storage.getConversation(conversationId);
  if (!conversation || conversation.aiDisabled) return;
  let assignedAgentName: string | null = null;
  if (conversation.assignedAgentId) {
    const assignedAgent = await storage.getAgent(conversation.assignedAgentId);
    assignedAgentName = assignedAgent?.name || null;
    if (assignedAgent && assignedAgent.isAiAutoReplyEnabled === false) return;
  }
  const advisorName = getConversationAdvisorName(assignedAgentName);

  try {
    const aiSettings = await storage.getAiSettings();
    const recentMessages = await storage.getMessages(conversationId);

    // Count AI audio responses already persisted for this conversation (DB-backed, survives restarts).
    const aiAudioReplyCount = recentMessages.filter((m) => m.direction === "out" && m.type === "audio").length;

    const aiResult = await generateAiResponse(conversationId, messageForAi, recentMessages, imageBase64ForAi, advisorName);

    if (aiResult && aiResult.needsHuman) {
      await storage.updateConversation(conversationId, { needsHumanAttention: true });
      console.log("=== AI NEEDS HUMAN - MARKED FOR ATTENTION ===", conversationId);
      sendPushNotification(
        "Atencion Humana Requerida",
        `${name}: El cliente necesita hablar con un humano`,
        { conversationId: conversationId.toString(), waId: from, event: "human_attention" },
        getConversationPushOptions(conversation)
      );
    } else if (aiResult && aiResult.response) {
      await storage.updateConversation(conversationId, { needsHumanAttention: false });

      const shouldSendAudio = shouldSendAudioForResponse(aiSettings, wasAudioMessage, aiResult.response, conversationId, data.isNewConversation, aiAudioReplyCount);
      if (wasAudioMessage || aiSettings?.audioResponseEnabled) {
        logAudioDebug("AUDIO_RESPONSE_DECISION", {
          conversationId,
          audioResponseEnabled: !!aiSettings?.audioResponseEnabled,
          audioMode: aiSettings?.audioMode || "first",
          aiAudioReplyCount,
          isNewConversation: !!data.isNewConversation,
          shouldSendAudio,
          priceBlocked: isPriceRelatedResponse(aiResult.response),
          ttsProvider: aiSettings?.ttsProvider || "openai",
          audioVoice: aiSettings?.audioVoice || "nova",
        });
      }
      if (aiResult.imageUrl) {
        const imgResponse = await sendToWhatsApp(from, 'image', { imageUrl: aiResult.imageUrl });
        await storage.createMessage({
          conversationId,
          waMessageId: imgResponse.messages[0].id,
          direction: "out",
          type: "image",
          // Keep the source URL so the UI can render outbound AI images even without mediaId.
          text: aiResult.imageUrl,
          mediaId: null,
          mimeType: null,
          timestamp: Math.floor(Date.now() / 1000).toString(),
          status: "sent",
          rawJson: imgResponse,
        });
      }

      let waResponse: any;
      let waMessageId: string;
      let outboundMessageType: "text" | "audio" = "text";
      let outboundMediaId: string | null = null;
      let outboundMimeType: string | null = null;

      if (shouldSendAudio) {
        const ttsProvider = aiSettings?.ttsProvider || "openai";
        const selectedVoice = aiSettings?.audioVoice || "nova";
        const elevenlabsVoiceId = aiSettings?.elevenlabsVoiceId || "JBFqnCBsd6RMkjVDRZzb";
        const fishVoiceId = aiSettings?.fishVoiceId || "1a79cb2d99c146c69c19f9225ed5deaf";
        const ttsSpeed = aiSettings?.ttsSpeed ? aiSettings.ttsSpeed / 100 : 1.0;
        const ttsExpression = aiSettings?.ttsExpression ?? 70;
        const ttsInstructions = aiSettings?.ttsInstructions || null;
        console.log("=== SENDING AUDIO ===", ttsProvider, selectedVoice, ttsSpeed);

        const audioMediaId = await sendAudioResponse(from, aiResult.response, selectedVoice, { speed: ttsSpeed, instructions: ttsInstructions, provider: ttsProvider, elevenlabsVoiceId, fishVoiceId, fishApiKey: aiSettings?.fishApiKey || undefined, expression: ttsExpression });
        if (audioMediaId) {
          waMessageId = `audio_${Date.now()}`;
          waResponse = { messages: [{ id: waMessageId }] };
          outboundMessageType = "audio";
          outboundMediaId = audioMediaId;
          outboundMimeType = "audio/ogg";
        } else {
          console.log("=== AUDIO FAILED, TEXT FALLBACK ===");
          logAudioDebug("AUDIO_TEXT_FALLBACK", { conversationId, provider: ttsProvider, voice: selectedVoice });
          const sendResult = await sendAiResponseToWhatsApp(from, aiResult.response);
          waResponse = sendResult.waResponse;
          waMessageId = waResponse.messages[0].id;
          aiResult.response = sendResult.deliveredText;
        }
      } else {
        const sendResult = await sendAiResponseToWhatsApp(from, aiResult.response);
        waResponse = sendResult.waResponse;
        waMessageId = waResponse.messages[0].id;
        aiResult.response = sendResult.deliveredText;
      }

      await storage.createMessage({
        conversationId,
        waMessageId,
        direction: "out",
        type: outboundMessageType,
        text: aiResult.response,
        mediaId: outboundMediaId,
        mimeType: outboundMimeType,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
        rawJson: waResponse,
      });

      const updateData: any = {
        lastMessage: aiResult.response,
        lastMessageTimestamp: new Date(),
      };

      if (aiResult.orderStatus !== undefined) {
        updateData.orderStatus = aiResult.orderStatus;
        if (aiResult.orderStatus === "ready") {
          console.log("=== MARKING ORDER AS READY (status marker) ===", conversationId);
          sendPushNotification(
            "Pedido Listo para Enviar",
            `${name}: Pedido completo, listo para despachar`,
            { conversationId: conversationId.toString(), waId: from, event: "order_ready" },
            getConversationPushOptions(conversation)
          );
        } else if (aiResult.orderStatus) {
          console.log("=== MARKING STATUS FROM AI ===", conversationId, aiResult.orderStatus);
        }
      } else if (aiResult.orderReady) {
        updateData.orderStatus = 'ready';
        console.log("=== MARKING ORDER AS READY ===", conversationId);
        sendPushNotification(
          "Pedido Listo para Enviar",
          `${name}: Pedido completo, listo para despachar`,
          { conversationId: conversationId.toString(), waId: from, event: "order_ready" },
          getConversationPushOptions(conversation)
        );
      }

      if (aiResult.shouldCall) {
        updateData.shouldCall = true;
        console.log("=== MARKING FOR CALL (NEUROVENTA) ===", conversationId);
        if (aiResult.callAt) {
          const callDate = new Date(aiResult.callAt);
          if (!Number.isNaN(callDate.getTime())) {
            await writeReminderRaw(
              conversationId,
              callDate,
              "LLAMADA",
              null,
              false,
            );
            // Registra la llamada en el calendario (cupo GLOBAL por mismo inicio).
            const lcap = llamadaCapacity(await storage.getAiSettings());
            const locup = await countLlamadasSameStart(callDate);
            if (locup < lcap) {
              await db.execute(sql`
                INSERT INTO citas (conversation_id, agent_id, kind, sede, start_at, end_at, estado, note)
                VALUES (${conversationId}, ${conversation.assignedAgentId ?? null}, 'llamada', 'centro', ${callDate}, ${new Date(callDate.getTime() + CITA_MINUTES * 60000)}, 'reservada', ${"Llamada agendada por IA"})
              `);
              console.log("=== CALL REMINDER SET ===", conversationId, callDate.toISOString());
            } else {
              console.warn("=== LLAMADA LLENA (cupo global) ===", { conversationId, callDate: callDate.toISOString(), locup, lcap });
              // No se agendó: avisar al cliente para no dejar una confirmación falsa.
              const correction = "Ese horario se acaba de ocupar 😊 ¿Te sirve otro horario?";
              try {
                await writeReminderRaw(conversationId, null, null, null, false);
                await sendAiResponseToWhatsApp(from, correction);
                await storage.createMessage({
                  conversationId,
                  waMessageId: `call_full_${Date.now()}_${conversationId}`,
                  direction: "out",
                  type: "text",
                  text: correction,
                  timestamp: Math.floor(Date.now() / 1000).toString(),
                  status: "sent",
                });
                updateData.lastMessage = correction;
              } catch (corrErr) {
                console.error("=== ERROR AVISO LLAMADA LLENA ===", corrErr);
              }
            }
          }
        }
        sendPushNotification(
          "Llamar al Cliente",
          aiResult.callAt
            ? `${name}: llamada agendada ${new Date(aiResult.callAt).toLocaleString("es-BO", { timeZone: APP_TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}`
            : `${name}: Alta probabilidad de compra - llamar ahora`,
          { conversationId: conversationId.toString(), waId: from, event: "should_call" },
          getConversationPushOptions(conversation)
        );
      }

      // Cita agendada por la IA: crea/actualiza la cita y el recordatorio.
      if (aiResult.cita) {
        try {
          const start = new Date(aiResult.cita.startAt);
          const end = new Date(start.getTime() + CITA_MINUTES * 60000);
          const sede = aiResult.cita.sede;
          const capSettings = await storage.getAiSettings();
          const cap = sedeCapacity(capSettings, sede);
          const ocupados = await countCitasSameStart(sede, start);
          if (ocupados >= cap) {
            console.warn("=== CITA LLENA - no se agenda ===", { conversationId, sede, startAt: start.toISOString(), ocupados, cap });
          } else {
            // Una cita activa POR CANAL: cancela solo la cita previa del mismo canal.
            await db.execute(sql`
              UPDATE citas SET estado = 'cancelada'
              WHERE conversation_id = ${conversationId} AND estado != 'cancelada' AND kind = 'cita' AND sede = ${sede}
            `);
            await db.execute(sql`
              INSERT INTO citas (conversation_id, agent_id, kind, sede, start_at, end_at, estado, note)
              VALUES (${conversationId}, ${conversation.assignedAgentId ?? null}, 'cita', ${sede}, ${start}, ${end}, 'reservada', ${"Agendada por IA"})
            `);
            const sedeLabel = sede === "virtual" ? "Virtual (videollamada)" : sede === "norte" ? "Norte (Av. Los Cusis #139)" : "Centro (Av. Cochabamba No. 694)";
            await writeReminderRaw(
              conversationId,
              start,
              `CITA ${sedeLabel}`,
              null,
              false,
            );
            console.log("=== CITA CREADA POR IA ===", { conversationId, sede, startAt: start.toISOString() });
            sendPushNotification(
              "Nueva cita agendada",
              `${name}: ${sedeLabel} - ${start.toLocaleString("es-BO", { timeZone: APP_TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}`,
              { conversationId: conversationId.toString(), waId: from, event: "cita_nueva" },
              getConversationPushOptions(conversation)
            );
          }
        } catch (citaErr) {
          console.error("=== ERROR CREANDO CITA IA ===", citaErr);
        }
      }

      // Cancelación de cita/llamada acordada con el cliente.
      if (aiResult.cancelar) {
        try {
          await db.execute(sql`
            UPDATE citas SET estado = 'cancelada'
            WHERE conversation_id = ${conversationId} AND estado != 'cancelada'
          `);
          await writeReminderRaw(conversationId, null, null, null, false);
          updateData.shouldCall = false;
          console.log("=== CITA/LLAMADA CANCELADA POR IA ===", conversationId);
        } catch (cancelErr) {
          console.error("=== ERROR CANCELANDO ===", cancelErr);
        }
      }

      await storage.updateConversation(conversationId, updateData);

      console.log("=== AI RESPONSE SENT (BUFFERED) ===");
      console.log("Response:", aiResult.response);
      console.log("Tokens:", aiResult.tokensUsed);
    }
  } catch (aiError) {
    console.error("AI Response Error (buffered):", aiError);
  }
}

// Debug log storage for production troubleshooting
const audioDebugLogs: Array<{ timestamp: string; step: string; data: any }> = [];
function logAudioDebug(step: string, data: any) {
  const entry = { timestamp: new Date().toISOString(), step, data };
  audioDebugLogs.push(entry);
  if (audioDebugLogs.length > 50) audioDebugLogs.shift(); // Keep last 50 entries
  console.log(`[Audio] ${step}:`, JSON.stringify(data));
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function parseMetaAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:.-]+)\s*=\s*(['"])(.*?)\2/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(tag)) !== null) {
    attrs[match[1].toLowerCase()] = match[3];
  }
  return attrs;
}

function extractOgImageFromHtml(html: string, pageUrl: string): string | null {
  const metaTagRegex = /<meta\s+[^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = metaTagRegex.exec(html)) !== null) {
    const attrs = parseMetaAttributes(tagMatch[0]);
    const property = (attrs.property || attrs.name || "").toLowerCase().trim();
    if (!["og:image", "og:image:url", "twitter:image", "twitter:image:src"].includes(property)) continue;
    const content = decodeHtmlEntities((attrs.content || "").trim());
    if (!content) continue;
    try {
      return new URL(content, pageUrl).toString();
    } catch {
      continue;
    }
  }
  return null;
}

async function fetchOgImageFromProvider(targetUrl: string): Promise<string | null> {
  try {
    const providerResponse = await axios.get("https://api.microlink.io/", {
      timeout: 9000,
      params: {
        url: targetUrl,
        screenshot: false,
        video: false,
        audio: false,
      },
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; RyzappLinkPreview/1.0)",
        Accept: "application/json",
      },
    });
    const candidate =
      providerResponse.data?.data?.image?.url ||
      providerResponse.data?.data?.logo?.url ||
      "";
    if (!candidate) return null;
    return new URL(String(candidate), targetUrl).toString();
  } catch {
    return null;
  }
}

function inferAudioMimeType(rawMimeType: string, filename: string): string {
  const normalized = String(rawMimeType || "").toLowerCase().split(";")[0].trim();
  if (normalized && normalized !== "application/octet-stream") return normalized;

  const ext = path.extname(filename || "").toLowerCase();
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".m4a" || ext === ".mp4") return "audio/mp4";
  if (ext === ".ogg" || ext === ".oga" || ext === ".opus") return "audio/ogg";
  if (ext === ".aac") return "audio/aac";
  if (ext === ".amr") return "audio/amr";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".webm") return "audio/webm";
  if (ext === ".3gp" || ext === ".3gpp") return "audio/3gpp";
  return normalized;
}

function isSupportedVideoInput(file: Express.Multer.File): boolean {
  const normalizedMime = String(file.mimetype || "").toLowerCase().split(";")[0].trim();
  const normalizedExt = path.extname(String(file.originalname || "")).toLowerCase();
  if (normalizedMime.startsWith("video/")) return true;
  if (normalizedMime === "application/octet-stream") {
    return [".mp4", ".mov", ".m4v", ".3gp", ".3gpp"].includes(normalizedExt);
  }
  return false;
}

async function transcodeToWhatsAppVideo(input: Buffer): Promise<Buffer> {
  const ffmpegPath = ffmpegStatic || process.env.FFMPEG_PATH || "ffmpeg";
  const nonce = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inputPath = path.join(os.tmpdir(), `wa_video_in_${nonce}`);
  const outputPath = path.join(os.tmpdir(), `wa_video_out_${nonce}.mp4`);

  const runPass = (options: { crf: string; maxrate: string; bufsize: string; audioBitrate: string; maxEdge: string }) =>
    new Promise<void>((resolve, reject) => {
      const args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        inputPath,
        "-map_metadata",
        "-1",
        "-vf",
        `scale='min(${options.maxEdge},iw)':'min(${options.maxEdge},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
        "-r",
        "30",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-profile:v",
        "main",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        options.crf,
        "-maxrate",
        options.maxrate,
        "-bufsize",
        options.bufsize,
        "-c:a",
        "aac",
        "-b:a",
        options.audioBitrate,
        "-ac",
        "2",
        "-ar",
        "44100",
        "-movflags",
        "+faststart",
        outputPath,
      ];

      const ffmpeg = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
      const errChunks: Buffer[] = [];

      ffmpeg.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      ffmpeg.on("error", (err) => reject(new Error(`FFmpeg spawn error: ${err.message}`)));
      ffmpeg.on("close", (code) => {
        if (code !== 0) {
          const stderr = Buffer.concat(errChunks).toString("utf8").trim();
          return reject(new Error(stderr || `FFmpeg exited with code ${code}`));
        }
        resolve();
      });
    });

  try {
    await fs.promises.writeFile(inputPath, input);

    await runPass({
      crf: "30",
      maxrate: "1200k",
      bufsize: "2400k",
      audioBitrate: "96k",
      maxEdge: "960",
    });
    let output = await fs.promises.readFile(outputPath);
    if (output.length <= WHATSAPP_VIDEO_MAX_BYTES) return output;

    await runPass({
      crf: "34",
      maxrate: "700k",
      bufsize: "1400k",
      audioBitrate: "64k",
      maxEdge: "720",
    });
    output = await fs.promises.readFile(outputPath);
    return output;
  } finally {
    await fs.promises.unlink(inputPath).catch(() => {});
    await fs.promises.unlink(outputPath).catch(() => {});
  }
}

async function transcodeToWhatsAppAudio(input: Buffer): Promise<Buffer> {
  const ffmpegPath = ffmpegStatic || process.env.FFMPEG_PATH || "ffmpeg";

  return await new Promise<Buffer>((resolve, reject) => {
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "libopus",
      "-b:a",
      "32k",
      "-f",
      "ogg",
      "pipe:1",
    ];
    const ffmpeg = spawn(ffmpegPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    ffmpeg.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    ffmpeg.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    ffmpeg.on("error", (err) => reject(new Error(`FFmpeg spawn error: ${err.message}`)));
    ffmpeg.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString("utf8").trim();
        return reject(new Error(stderr || `FFmpeg exited with code ${code}`));
      }
      const output = Buffer.concat(outChunks);
      if (!output.length) return reject(new Error("FFmpeg output is empty"));
      resolve(output);
    });

    ffmpeg.stdin.on("error", () => {
      // ignore EPIPE when ffmpeg exits early on invalid input
    });
    ffmpeg.stdin.end(input);
  });
}

// Download audio from WhatsApp and transcribe with Whisper
async function transcribeWhatsAppAudio(mediaId: string, mimeType?: string): Promise<string | null> {
  const token = process.env.META_ACCESS_TOKEN;
  const openaiKey = process.env.OPENAI_API_KEY;
  
  logAudioDebug("START", { mediaId, mimeType, hasToken: !!token, hasOpenAI: !!openaiKey });
  
  if (!token) {
    logAudioDebug("ERROR", { reason: "Missing META_ACCESS_TOKEN" });
    return null;
  }
  
  if (!openaiKey) {
    logAudioDebug("ERROR", { reason: "Missing OPENAI_API_KEY" });
    return null;
  }
  
  // Create OpenAI client with current API key
  const openai = new OpenAI({ apiKey: openaiKey });

  // Determine file extension from mime type
  // Note: OpenAI Whisper accepts: flac, m4a, mp3, mp4, mpeg, mpga, oga, ogg, wav, webm
  // WhatsApp sends "audio/ogg; codecs=opus" - must use .ogg extension (not .opus)
  let extension = ".ogg";
  if (mimeType) {
    if (mimeType.includes("ogg") || mimeType.includes("opus")) extension = ".ogg";
    else if (mimeType.includes("mp3") || mimeType.includes("mpeg")) extension = ".mp3";
    else if (mimeType.includes("mp4") || mimeType.includes("m4a")) extension = ".m4a";
    else if (mimeType.includes("wav")) extension = ".wav";
    else if (mimeType.includes("webm")) extension = ".webm";
    else if (mimeType.includes("flac")) extension = ".flac";
  }

  let tempPath: string | null = null;

  try {
    // Step 1: Get media URL from WhatsApp
    logAudioDebug("STEP1_GET_URL", { mediaId });
    const mediaResponse = await axios.get(
      `https://graph.facebook.com/v24.0/${mediaId}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    
    const mediaUrl = mediaResponse.data.url;
    const mediaMimeType = mediaResponse.data.mime_type || mimeType;
    logAudioDebug("STEP1_SUCCESS", { hasUrl: !!mediaUrl, mime: mediaMimeType });

    // Step 2: Download the audio file
    logAudioDebug("STEP2_DOWNLOAD", { urlPrefix: mediaUrl?.substring(0, 50) });
    const audioResponse = await axios.get(mediaUrl, {
      headers: { Authorization: `Bearer ${token}` },
      responseType: 'arraybuffer'
    });

    const audioSize = audioResponse.data.byteLength;
    logAudioDebug("STEP2_SUCCESS", { size: audioSize });

    if (audioSize < 100) {
      logAudioDebug("ERROR", { reason: "File too small", size: audioSize });
      return null;
    }

    // Step 3: Save to temp file
    tempPath = path.join(os.tmpdir(), `wa_audio_${mediaId}${extension}`);
    fs.writeFileSync(tempPath, Buffer.from(audioResponse.data));
    logAudioDebug("STEP3_SAVED", { path: tempPath, extension });

    // Step 4: Transcribe with OpenAI Whisper
    logAudioDebug("STEP4_TRANSCRIBE", { model: "whisper-1" });
    const transcription = await openai.audio.transcriptions.create({
      file: fs.createReadStream(tempPath),
      model: "whisper-1",
      language: "es"
    });
    
    logAudioDebug("STEP4_SUCCESS", { text: transcription.text });
    return transcription.text || null;

  } catch (error: any) {
    logAudioDebug("ERROR", { 
      message: error.message, 
      status: error.response?.status,
      data: error.response?.data 
    });
    return null;
  } finally {
    if (tempPath && fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
        logAudioDebug("CLEANUP", { deleted: tempPath });
      } catch (e: any) {
        logAudioDebug("CLEANUP_ERROR", { error: e.message });
      }
    }
  }
}

// TTS options interface
interface TtsOptions {
  speed?: number; // 0.25 - 4.0, default 1.0
  instructions?: string | null; // Only for realistic voices
  provider?: string; // "openai", "elevenlabs" or "fish"
  elevenlabsVoiceId?: string; // ElevenLabs voice ID
  fishVoiceId?: string; // Fish Audio voice/model ID
  fishApiKey?: string; // Fish Audio API key (override from settings)
  expression?: number; // 0-100: expressiveness (Fish temperature: 0=flat, 100=very expressive)
}

// Get ElevenLabs API key via Replit connector
async function getElevenLabsApiKey(): Promise<string> {
  const directApiKey = process.env.ELEVENLABS_API_KEY;
  if (directApiKey && directApiKey.trim().length > 0) {
    return directApiKey.trim();
  }

  const hostname = process.env.REPLIT_CONNECTORS_HOSTNAME;
  const xReplitToken = process.env.REPL_IDENTITY
    ? 'repl ' + process.env.REPL_IDENTITY
    : process.env.WEB_REPL_RENEWAL
    ? 'depl ' + process.env.WEB_REPL_RENEWAL
    : null;

  if (!xReplitToken) {
    throw new Error('ElevenLabs connector token not found');
  }

  const res = await fetch(
    'https://' + hostname + '/api/v2/connection?include_secrets=true&connector_names=elevenlabs',
    { headers: { 'Accept': 'application/json', 'X_REPLIT_TOKEN': xReplitToken } }
  );
  const data = await res.json();
  const conn = data.items?.[0];
  if (!conn || !conn.settings?.api_key) {
    throw new Error('ElevenLabs not connected');
  }
  return conn.settings.api_key;
}

function getElevenLabsErrorMessage(error: any): string {
  const data = error?.response?.data;
  if (!data) return error?.message || "Unknown ElevenLabs error";
  if (Buffer.isBuffer(data)) {
    try {
      return JSON.parse(data.toString("utf8")).detail?.message || data.toString("utf8");
    } catch {
      return data.toString("utf8");
    }
  }
  if (typeof data === "string") return data;
  return data?.detail?.message || data?.detail || data?.message || JSON.stringify(data);
}

// Generate audio buffer using ElevenLabs TTS with model fallback for account compatibility
async function generateElevenLabsAudio(text: string, voiceId: string): Promise<Buffer> {
  const apiKey = await getElevenLabsApiKey();
  const modelsToTry = ["eleven_flash_v2_5", "eleven_turbo_v2_5", "eleven_multilingual_v2"];
  const attemptErrors: string[] = [];

  for (const modelId of modelsToTry) {
    try {
      const response = await axios.post(
        `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128&optimize_streaming_latency=4`,
        {
          text,
          model_id: modelId,
          language_code: "es",
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            use_speaker_boost: false,
          },
        },
        {
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
          },
          responseType: "arraybuffer",
        }
      );
      console.log("[ElevenLabs] TTS success", { voiceId, modelId, size: response.data?.byteLength || 0 });
      return Buffer.from(response.data);
    } catch (error: any) {
      const message = getElevenLabsErrorMessage(error);
      attemptErrors.push(`${modelId}: ${message}`);
      console.error("[ElevenLabs] TTS attempt failed", { voiceId, modelId, message });
    }
  }

  throw new Error(`ElevenLabs TTS failed. ${attemptErrors.join(" | ")}`);
}

// Fish Audio API key (env first, then ai_settings.fishApiKey stored from frontend)
async function getFishApiKey(): Promise<string> {
  const envKey = process.env.FISH_API_KEY;
  if (envKey && envKey.trim().length > 0) {
    return envKey.trim();
  }
  try {
    const settings = await storage.getAiSettings();
    const dbKey = settings?.fishApiKey?.trim();
    if (dbKey) return dbKey;
  } catch (err) {
    console.warn("[Fish] Could not read fishApiKey from settings:", (err as any)?.message || err);
  }
  throw new Error("FISH_API_KEY is not configured");
}

function getFishErrorMessage(error: any): string {
  const data = error?.response?.data;
  if (!data) return error?.message || "Unknown Fish Audio error";
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (typeof data === "string") return data;
  return data?.message || data?.detail?.message || data?.error || JSON.stringify(data);
}

// Generate audio buffer using Fish Audio TTS (S2.1 model family)
async function generateFishAudio(text: string, referenceId: string, apiKeyOverride?: string, options: TtsOptions = {}): Promise<Buffer> {
  const apiKey = apiKeyOverride || (await getFishApiKey());
  const speed = options.speed ? Math.max(0.5, Math.min(2.0, options.speed)) : 1.0;
  const expression = options.expression !== undefined
    ? Math.max(0, Math.min(100, options.expression)) / 100
    : 0.7;
  try {
    const response = await axios.post(
      "https://api.fish.audio/v1/tts",
      {
        text,
        reference_id: referenceId,
        temperature: expression,
        top_p: 0.7,
        prosody: { speed, volume: 0, normalize_loudness: true },
        format: "mp3",
        sample_rate: 44100,
        mp3_bitrate: 128,
        latency: "normal",
      },
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
          model: "s2.1-pro-free",
        },
        responseType: "arraybuffer",
        timeout: 60000,
      }
    );
    console.log("[Fish] TTS success", { referenceId, size: response.data?.byteLength || 0, speed, expression });
    return Buffer.from(response.data);
  } catch (error: any) {
    const message = getFishErrorMessage(error);
    console.error("[Fish] TTS failed", { referenceId, message });
    throw new Error(`Fish Audio TTS failed: ${message}`);
  }
}

async function generateTtsAudioBuffer(
  text: string,
  voice: string = "nova",
  options: TtsOptions = {},
  output: "whatsapp" | "preview" = "whatsapp",
): Promise<{ audioBuffer: Buffer; fileExt: "mp3" | "opus"; contentType: string }> {
  const provider = options.provider || "openai";
  const isElevenLabs = provider === "elevenlabs";
  const isFish = provider === "fish";
  const openaiKey = process.env.OPENAI_API_KEY;

  if (isFish) {
    const fishVoiceId = options.fishVoiceId || "1a79cb2d99c146c69c19f9225ed5deaf";
    const audioBuffer = await generateFishAudio(text, fishVoiceId, options.fishApiKey, options);
    return {
      audioBuffer,
      fileExt: "mp3",
      contentType: "audio/mpeg",
    };
  }

  if (isElevenLabs) {
    const elVoiceId = options.elevenlabsVoiceId || "JBFqnCBsd6RMkjVDRZzb";
    const audioBuffer = await generateElevenLabsAudio(text, elVoiceId);
    return {
      audioBuffer,
      fileExt: "mp3",
      contentType: "audio/mpeg",
    };
  }

  if (!openaiKey) {
    throw new Error("Missing OpenAI API key");
  }

  const openai = new OpenAI({ apiKey: openaiKey });
  const realisticVoices = ["ash", "ballad", "sage", "verse", "marin", "cedar"];
  const isRealisticVoice = realisticVoices.includes(voice.toLowerCase());
  const ttsModel = isRealisticVoice ? "gpt-4o-mini-tts" : "tts-1";
  const speed = options.speed ? Math.max(0.25, Math.min(4.0, options.speed)) : 1.0;
  const responseFormat = output === "preview" ? "mp3" : "opus";

  const ttsRequest: any = {
    model: ttsModel,
    voice: voice as any,
    input: text,
    response_format: responseFormat,
    speed,
  };

  if (isRealisticVoice && options.instructions) {
    ttsRequest.instructions = options.instructions;
  }

  const audioResponse = await openai.audio.speech.create(ttsRequest);
  const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
  if (output === "preview") {
    return {
      audioBuffer,
      fileExt: "mp3",
      contentType: "audio/mpeg",
    };
  }

  return {
    audioBuffer,
    fileExt: "opus",
    contentType: "audio/ogg; codecs=opus",
  };
}

// Generate audio response and send via WhatsApp. Returns the mediaId on success, null on failure.
async function sendAudioResponse(phoneNumber: string, text: string, voice: string = "nova", options: TtsOptions = {}): Promise<string | null> {
  const token = process.env.META_ACCESS_TOKEN;
  const phoneNumberId = process.env.WA_PHONE_NUMBER_ID;
  
  if (!token || !phoneNumberId) {
    console.log("[TTS] Missing WhatsApp credentials");
    logAudioDebug("TTS_ERROR", {
      reason: "Missing WhatsApp credentials",
      hasMetaToken: !!token,
      hasPhoneNumberId: !!phoneNumberId,
    });
    return null;
  }
  
  const provider = options.provider || "openai";
  
  let tempPath: string | null = null;
  
  try {
    logAudioDebug("TTS_START", {
      provider,
      voice,
      textLength: text.length,
      hasOpenAI: !!process.env.OPENAI_API_KEY,
      hasElevenLabs: !!process.env.ELEVENLABS_API_KEY,
      hasFish: !!process.env.FISH_API_KEY,
    });
    const generated = await generateTtsAudioBuffer(text, voice, options, "whatsapp");
    const sourceAudioBuffer = generated.audioBuffer;
    console.log("[TTS] Audio generated:", sourceAudioBuffer.length, "bytes", {
      provider,
      fileExt: generated.fileExt,
      contentType: generated.contentType,
    });
    logAudioDebug("TTS_GENERATED", {
      provider,
      bytes: sourceAudioBuffer.length,
      fileExt: generated.fileExt,
      contentType: generated.contentType,
    });

    const audioBuffer = await transcodeToWhatsAppAudio(sourceAudioBuffer);
    const fileExt = "ogg";
    const contentType = "audio/ogg";
    console.log("[TTS] Audio transcoded for WhatsApp:", audioBuffer.length, "bytes");
    logAudioDebug("TTS_TRANSCODED", { bytes: audioBuffer.length, contentType });
    
    tempPath = path.join(os.tmpdir(), `tts_${Date.now()}.${fileExt}`);
    fs.writeFileSync(tempPath, audioBuffer);
    
    // Step 3: Upload to WhatsApp Media
    const FormData = (await import('form-data')).default;
    const formData = new FormData();
    formData.append('file', fs.createReadStream(tempPath), {
      filename: `audio.${fileExt}`,
      contentType: contentType
    });
    formData.append('messaging_product', 'whatsapp');
    formData.append('type', contentType);
    
    const uploadResponse = await axios.post(
      `https://graph.facebook.com/v24.0/${phoneNumberId}/media`,
      formData,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          ...formData.getHeaders()
        }
      }
    );
    
    const mediaId = uploadResponse.data.id;
    console.log("[TTS] Media uploaded, ID:", mediaId);
    logAudioDebug("TTS_MEDIA_UPLOADED", { mediaId });
    
    // Step 4: Send audio message
    const formattedPhone = phoneNumber.startsWith('+') ? phoneNumber : `+${phoneNumber}`;
    await axios.post(
      `https://graph.facebook.com/v24.0/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        to: formattedPhone,
        type: "audio",
        audio: { id: mediaId }
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        }
      }
    );
    
    console.log("[TTS] Audio message sent successfully");
    logAudioDebug("TTS_SENT", { phoneNumber, mediaId });
    return mediaId;
    
  } catch (error: any) {
    console.error("[TTS] Error:", error.message);
    if (error.response?.data) {
      console.error("[TTS] Details:", JSON.stringify(error.response.data));
    }
    logAudioDebug("TTS_ERROR", {
      provider,
      message: error.message,
      status: error.response?.status,
      data: error.response?.data,
    });
    return null;
  } finally {
    if (tempPath && fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch (e) {}
    }
  }
}

// Push notification logs (in-memory, max 50)
const pushLogs: Array<{timestamp: string, title: string, message: string, event: string, success: boolean, error?: string}> = [];
const waStatusLogs: Array<{
  timestamp: string;
  messageId?: string;
  recipientId?: string;
  status?: string;
  conversationId?: string;
  errors?: any;
}> = [];

// Send push notification via OneSignal
async function sendPushNotification(
  title: string,
  message: string,
  data?: Record<string, string>,
  options?: { targetExternalIds?: string[] },
) {
  const apiKey = process.env.ONESIGNAL_REST_API_KEY;
  const appId = process.env.ONESIGNAL_APP_ID;
  const configuredSegmentsRaw = process.env.ONESIGNAL_SEGMENTS || process.env.ONESIGNAL_SEGMENT || "Subscribed Users";
  const configuredSegments = configuredSegmentsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const timestamp = new Date().toISOString();
  const event = data?.event || "unknown";
  const uniqueTopic = `${event}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const targetExternalIds = options?.targetExternalIds?.filter(Boolean) || [];
  const targetUrl = getPushTargetUrl(data);

  console.log("[OneSignal] Attempting to send notification:", { title, message });
  console.log("[OneSignal] API Key configured:", !!apiKey);

  if (!apiKey) {
    console.log("[OneSignal] ERROR: API key not configured, skipping push notification");
    pushLogs.unshift({ timestamp, title, message, event, success: false, error: "API key not configured" });
    if (pushLogs.length > 50) pushLogs.pop();
    return;
  }

  if (!appId) {
    console.log("[OneSignal] ERROR: App ID not configured, skipping push notification");
    pushLogs.unshift({ timestamp, title, message, event, success: false, error: "App ID not configured" });
    if (pushLogs.length > 50) pushLogs.pop();
    return;
  }

  try {
    const payload: Record<string, any> = {
      app_id: appId,
      headings: { en: title },
      contents: { en: message },
      data: data || {},
      url: targetUrl,
      chrome_web_icon: `${DEFAULT_PUBLIC_BASE_URL}/icon-512.png`,
      web_push_topic: uniqueTopic,
      ttl: 60,
    };

    if (targetExternalIds.length > 0) {
      payload.include_aliases = { external_id: targetExternalIds };
      payload.target_channel = "push";
    } else {
      payload.included_segments = configuredSegments;
    }
    
    console.log("[OneSignal] Sending payload:", JSON.stringify(payload, null, 2));
    
    const response = await axios.post(
      "https://onesignal.com/api/v1/notifications",
      payload,
      {
        headers: {
          Authorization: `Basic ${apiKey}`,
          "Content-Type": "application/json",
        },
      }
    );
    console.log("[OneSignal] SUCCESS - Response:", JSON.stringify(response.data, null, 2));
    pushLogs.unshift({ timestamp, title, message, event, success: true });
    if (pushLogs.length > 50) pushLogs.pop();
  } catch (error: any) {
    console.error("[OneSignal] FAILED - Error:", error.response?.data || error.message);
    const errorMsg = JSON.stringify(error.response?.data) || error.message;
    
    // If configured segment fails, try "All" segment as fallback
    if (
      targetExternalIds.length === 0 &&
      error.response?.data?.errors?.some?.((e: string) => typeof e === "string" && e.includes("Segment") && e.includes("was not found"))
    ) {
      console.log("[OneSignal] Retrying with 'All' segment...");
      try {
        const fallbackResponse = await axios.post(
          "https://onesignal.com/api/v1/notifications",
          {
            app_id: appId,
            included_segments: ["All"],
            headings: { en: title },
            contents: { en: message },
            data: data || {},
            url: targetUrl,
            chrome_web_icon: `${DEFAULT_PUBLIC_BASE_URL}/icon-512.png`,
            web_push_topic: uniqueTopic,
            ttl: 60,
          },
          {
            headers: {
              Authorization: `Basic ${apiKey}`,
              "Content-Type": "application/json",
            },
          }
        );
        console.log("[OneSignal] Fallback SUCCESS:", JSON.stringify(fallbackResponse.data, null, 2));
        pushLogs.unshift({ timestamp, title, message, event, success: true });
        if (pushLogs.length > 50) pushLogs.pop();
      } catch (fallbackError: any) {
        console.error("[OneSignal] Fallback FAILED:", fallbackError.response?.data || fallbackError.message);
        pushLogs.unshift({ timestamp, title, message, event, success: false, error: errorMsg });
        if (pushLogs.length > 50) pushLogs.pop();
      }
    } else {
      pushLogs.unshift({ timestamp, title, message, event, success: false, error: errorMsg });
      if (pushLogs.length > 50) pushLogs.pop();
    }
  }
}

async function flushIncomingPushSummary(conversationId: number) {
  const state = incomingPushStateByConversation.get(conversationId);
  if (!state) return;

  state.timer = null;
  if (state.pendingCount <= 0) return;
  const prefs = await getPushNotificationPreferences();
  if (!prefs.notifyNewMessages) {
    state.pendingCount = 0;
    return;
  }

  const count = state.pendingCount;
  const summaryTitle = count === 1 ? "Nuevo mensaje" : "Nuevos mensajes";
  const summaryMessage =
    count === 1
      ? `${state.senderName}: ${state.latestPreview}`
      : `${state.senderName}: ${count} mensajes nuevos`;

  sendPushNotification(summaryTitle, summaryMessage, {
    conversationId: conversationId.toString(),
    event: "incoming_message_batch",
    count: count.toString(),
  }, {
    targetExternalIds: state.targetExternalIds,
  });

  state.pendingCount = 0;
  state.lastSentAt = Date.now();
}

async function queueIncomingMessagePush(
  conversationId: number,
  senderName: string,
  previewRaw: string | null | undefined,
  waId: string,
  assignedAgentId?: number | null,
) {
  const prefs = await getPushNotificationPreferences();
  if (!prefs.notifyNewMessages) return;
  const preview = (previewRaw || "[Mensaje]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const safeSender = senderName || waId;
  const now = Date.now();
  const targetExternalIds = getPushRecipientExternalIds(assignedAgentId);

  let state = incomingPushStateByConversation.get(conversationId);
  if (!state) {
    sendPushNotification("Nuevo mensaje", `${safeSender}: ${preview}`, {
      conversationId: conversationId.toString(),
      waId,
      event: "incoming_message",
    }, {
      targetExternalIds,
    });
    incomingPushStateByConversation.set(conversationId, {
      lastSentAt: now,
      pendingCount: 0,
      latestPreview: preview,
      senderName: safeSender,
      targetExternalIds,
      timer: null,
    });
    return;
  }

  state.pendingCount += 1;
  state.latestPreview = preview;
  state.senderName = safeSender;
  state.targetExternalIds = targetExternalIds;

  if (!state.timer) {
    const elapsed = now - state.lastSentAt;
    const delay = Math.max(0, INCOMING_PUSH_COOLDOWN_MS - elapsed);
    state.timer = setTimeout(() => {
      void flushIncomingPushSummary(conversationId);
    }, delay);
  }
}

function reminderPushKey(conversationId: number, reminderAt: Date, minutesBefore: number) {
  return `${conversationId}:${reminderAt.toISOString()}:${minutesBefore}`;
}

async function checkAndSendReminderPushes() {
  const now = Date.now();
  const prefs = await getPushNotificationPreferences();
  const reminderLeadMinutes = normalizeReminderLeadMinutes(prefs.reminderLeadMinutes);
  if (reminderLeadMinutes.length === 0) return;
  const maxLeadMinutes = Math.max(...reminderLeadMinutes);
  const remindersResult: any = await db.execute(sql`
    SELECT id, wa_id, contact_name, reminder_at, reminder_note, assigned_agent_id
    FROM conversations
    WHERE reminder_at IS NOT NULL
      AND COALESCE(reminder_done, false) = false
      AND reminder_at > NOW()
      AND reminder_at <= NOW() + ${maxLeadMinutes + 1} * INTERVAL '1 minute'
  `);
  const reminders = remindersResult?.rows ?? [];
  const activeKeys = new Set<string>();

  for (const row of reminders) {
    if (!row?.reminder_at) continue;
    const reminderAt = new Date(row.reminder_at as Date | string);
    if (Number.isNaN(reminderAt.getTime())) continue;

    const diffMs = reminderAt.getTime() - now;
    if (diffMs <= 0) continue;

    for (const minutesBefore of reminderLeadMinutes) {
      const conversationId = Number(row.id);
      if (!Number.isFinite(conversationId)) continue;
      const key = reminderPushKey(conversationId, reminderAt, minutesBefore);
      activeKeys.add(key);
      if (sentReminderPushKeys.has(key)) continue;

      const targetMs = minutesBefore * 60 * 1000;
      const lowerBound = targetMs - REMINDER_PUSH_WINDOW_MS;
      const upperBound = targetMs + REMINDER_PUSH_WINDOW_MS;
      if (diffMs < lowerBound || diffMs > upperBound) continue;

      const note = String(row.reminder_note || "").trim();
      const summary = note ? note.replace(/\s+/g, " ").slice(0, 90) : "Tiene un recordatorio pendiente";
      const contact = String(row.contact_name || row.wa_id || "Cliente");
      const waId = String(row.wa_id || "");
      const assignedAgentId =
        row.assigned_agent_id === null || row.assigned_agent_id === undefined
          ? null
          : Number(row.assigned_agent_id);

      await sendPushNotification(
        `Recordatorio en ${minutesBefore} min`,
        `${contact}: ${summary}`,
        {
          conversationId: conversationId.toString(),
          waId,
          event: `reminder_${minutesBefore}m`,
        },
        getConversationPushOptions({ assignedAgentId }),
      );

      sentReminderPushKeys.set(key, now);
    }
  }

  sentReminderPushKeys.forEach((sentAt, key) => {
    if (!activeKeys.has(key) && now - sentAt > 6 * 60 * 60 * 1000) {
      sentReminderPushKeys.delete(key);
    }
  });
}

// Endpoint to get push logs
export function getPushLogs() {
  return pushLogs;
}

// Parse interactive elements from AI response text
function parseInteractiveElements(text: string): { cleanText: string; buttons?: string[]; list?: { title: string; options: string[] } } {
  // Check for buttons: [BOTONES: opt1, opt2, opt3]
  const buttonMatch = text.match(/\[BOTONES:\s*(.+?)\]/i);
  if (buttonMatch) {
    const buttons = buttonMatch[1].split(',').map(b => b.trim()).filter(Boolean).slice(0, 3);
    const cleanText = text.replace(/\[BOTONES:\s*.+?\]/i, '').trim();
    if (buttons.length > 0) return { cleanText, buttons };
  }

  // Check for list: [LISTA: title | opt1, opt2, ..., opt10]
  const listMatch = text.match(/\[LISTA:\s*(.+?)\s*\|\s*(.+?)\]/i);
  if (listMatch) {
    const title = listMatch[1].trim();
    const options = listMatch[2].split(',').map(o => o.trim()).filter(Boolean).slice(0, 10);
    const cleanText = text.replace(/\[LISTA:\s*.+?\]/i, '').trim();
    if (options.length > 0) return { cleanText, list: { title, options } };
  }

  return { cleanText: text };
}

function matchesBlockedLegacyButtonSet(options: string[]): boolean {
  const normalizedOptions = options.map((option) => normalizeInboundText(option)).filter(Boolean);
  if (normalizedOptions.length === 0) return false;

  return BLOCKED_LEGACY_BUTTON_SETS.some(
    (blockedSet) =>
      blockedSet.length === normalizedOptions.length &&
      blockedSet.every((option) => normalizedOptions.includes(option)),
  );
}

function isBlockedLegacyInteractiveResponse(text: string): boolean {
  const parsed = parseInteractiveElements(text);

  if (parsed.buttons && matchesBlockedLegacyButtonSet(parsed.buttons)) {
    return true;
  }

  if (parsed.list && matchesBlockedLegacyButtonSet(parsed.list.options)) {
    return true;
  }

  return false;
}

// Helper to send messages via Graph API
async function sendToWhatsApp(to: string, type: 'text' | 'image' | 'interactive' | 'template', content: any) {
  const token = process.env.META_ACCESS_TOKEN;
  const phoneId = process.env.WA_PHONE_NUMBER_ID;

  console.log("=== SENDING MESSAGE ===");
  console.log("To:", to);
  console.log("Type:", type);
  console.log("PhoneId:", phoneId);
  console.log("Token exists:", !!token);

  if (!token || !phoneId) {
    throw new Error("Missing Meta configuration (token or phone ID)");
  }

  const url = `https://graph.facebook.com/v24.0/${phoneId}/messages`;
  
  const formattedTo = to.startsWith('+') ? to : `+${to}`;
  
  const payload: any = {
    messaging_product: "whatsapp",
    to: formattedTo,
    type: type,
  };

  if (type === 'text') {
    payload.text = { body: content.text };
  } else if (type === 'image') {
    payload.image = { link: resolvePublicImageUrl(content.imageUrl) };
    if (content.caption) {
      payload.image.caption = content.caption;
    }
  } else if (type === 'interactive') {
    payload.interactive = content.interactive;
  } else if (type === 'template') {
    payload.template = {
      name: content.templateName,
      language: { code: content.language || 'es' },
      ...(content.components && content.components.length
        ? { components: content.components }
        : {}),
    };
  }

  const sanitizedPayload = repairMojibakeDeep(payload);

  console.log("URL:", url);
  console.log("Payload:", JSON.stringify(sanitizedPayload, null, 2));

  try {
    const response = await axios.post(url, sanitizedPayload, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });
    console.log("WhatsApp Response:", JSON.stringify(response.data, null, 2));
    return response.data;
  } catch (error: any) {
    console.error("=== WHATSAPP API ERROR ===");
    console.error("Status:", error.response?.status);
    console.error("Error Data:", JSON.stringify(error.response?.data, null, 2));
    throw error;
  }
}

async function sendDocumentBufferToWhatsApp(to: string, fileBuffer: Buffer, fileName: string, caption?: string) {
  const token = process.env.META_ACCESS_TOKEN;
  const phoneId = process.env.WA_PHONE_NUMBER_ID;
  if (!token || !phoneId) {
    throw new Error("Missing Meta configuration");
  }

  const safeFileName = fileName.trim() || `documento-${Date.now()}.pdf`;
  const FormData = (await import("form-data")).default;
  const formData = new FormData();
  formData.append("file", fileBuffer, { filename: safeFileName, contentType: "application/pdf" });
  formData.append("messaging_product", "whatsapp");
  formData.append("type", "application/pdf");

  const uploadRes = await axios.post(
    `https://graph.facebook.com/v24.0/${phoneId}/media`,
    formData,
    { headers: { Authorization: `Bearer ${token}`, ...formData.getHeaders() } }
  );
  const mediaId = uploadRes.data.id;

  const formattedTo = to.startsWith("+") ? to : `+${to}`;
  const payload: any = {
    messaging_product: "whatsapp",
    to: formattedTo,
    type: "document",
    document: { id: mediaId, filename: safeFileName },
  };
  if (caption) payload.document.caption = caption;

  const waResponse = await axios.post(
    `https://graph.facebook.com/v24.0/${phoneId}/messages`,
    payload,
    { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
  );
  const waMessageId = waResponse.data.messages[0].id;
  const waMessageStatus = waResponse.data.messages[0]?.message_status || null;

  const normalizedTo = to.replace(/^\+/, "");
  let conversation = await storage.getConversationByWaId(normalizedTo);
  const lastMessageText = `[pdf] ${safeFileName}`;
  if (!conversation) {
    conversation = await storage.createConversation({
      waId: normalizedTo, contactName: normalizedTo,
      lastMessage: lastMessageText, lastMessageTimestamp: new Date(),
    });
  } else {
    await storage.updateConversation(conversation.id, {
      lastMessage: lastMessageText, lastMessageTimestamp: new Date(),
    });
  }

  await storage.createMessage({
    conversationId: conversation.id, waMessageId,
    direction: "out", type: "document",
    text: lastMessageText,
    mediaId, mimeType: "application/pdf",
    timestamp: Math.floor(Date.now() / 1000).toString(),
    status: "sent", rawJson: waResponse.data,
  });

  return { mediaId, waMessageId, waMessageStatus, waResponse: waResponse.data };
}

function extractIqxReportCode(text?: string | null) {
  const match = String(text || "").toUpperCase().match(IQX_REPORT_CODE_REGEX);
  return match?.[0] || null;
}

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function valueOrDash(value: unknown) {
  if (value === null || value === undefined || value === "") return "-";
  return escapeHtml(value);
}

function formatPercent(value: number | null | undefined) {
  return typeof value === "number" ? `${Math.round(value)}%` : "-";
}

function formatNumber(value: number | null | undefined, suffix = "") {
  return typeof value === "number" ? `${Math.round(value)}${suffix}` : "-";
}

function formatTime(seconds: number | null | undefined) {
  if (!seconds) return "-";
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatDate(value: string | null | undefined) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("es-BO", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function getEvaluationId(resultId: string, createdAt: string | null) {
  const date = createdAt ? new Date(createdAt) : new Date();
  const yy = String(date.getFullYear()).slice(-2);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const numeric = String(resultId || "").replace(/\D/g, "");
  const suffix = numeric ? numeric.slice(-3).padStart(3, "0") : "001";
  return `IQX-${yy}${mm}${dd}-${suffix}`;
}

function parseAge(value: string | null | undefined) {
  const match = String(value || "").match(/\d+/);
  return match ? Number(match[0]) : null;
}

function getUnescoReferenceByAge(age: number | null) {
  if (!age) return null;
  if (age <= 7) return { min: 90 };
  if (age <= 9) return { min: 110 };
  if (age <= 11) return { min: 150 };
  if (age <= 13) return { min: 200 };
  if (age <= 14) return { min: 250 };
  return { min: 300 };
}

function getIqxLevel(data: IqxReadingReportResponse) {
  const comp = data.scores.comprehension ?? 0;
  const speed = data.scores.speedWpm ?? 0;
  const category = data.scores.readerCategory;
  const unesco = getUnescoReferenceByAge(parseAge(data.student.age));

  if (category === "LECTOR CON DIFICULTAD SEVERA") return 1;
  if (category === "LECTOR CON DIFICULTAD") return 2;
  if (category === "LECTOR REGULAR") return comp >= 70 ? 3 : 2;
  if (category === "LECTOR COMPETENTE" && unesco && speed >= unesco.min) return 5;
  if (category === "LECTOR COMPETENTE") return 4;
  return 3;
}

function getProfileDescription(category: string | null) {
  if (!category) return "Resultado en proceso de interpretacion.";
  if (category === "LECTOR COMPETENTE") return "Buen nivel de comprension y velocidad lectora.";
  if (category === "LECTOR REGULAR") return "Comprension funcional con margen claro para elevar la velocidad y consistencia.";
  if (category === "LECTOR CON DIFICULTAD") return "Necesita reforzar comprension y tecnica lectora para ganar precision.";
  return "Requiere apoyo prioritario en comprension y base lectora.";
}

function getProfileTone(category: string | null) {
  if (category === "LECTOR COMPETENTE") return "competente";
  if (category === "LECTOR REGULAR") return "regular";
  if (category === "LECTOR CON DIFICULTAD") return "dificultad";
  return "severa";
}

function fileToDataUri(filePath: string, mimeType: string) {
  if (!fs.existsSync(filePath)) return "";
  return `data:${mimeType};base64,${fs.readFileSync(filePath).toString("base64")}`;
}

async function buildIqxReportHtml(data: IqxReadingReportResponse) {
  {
    const templateLogoPath = path.join(getRuntimePublicDir(), "logo.png");
    const templateLogoDataUri = fileToDataUri(templateLogoPath, "image/png");
    const QRCode = await import("qrcode");
    const templateQrDataUrl = await QRCode.toDataURL(IQX_REPORT_QR_URL, {
      width: 220,
      margin: 1,
      color: { dark: "#071a3d", light: "#ffffff" },
    });

    return renderIqxReadingReportHtml(data, {
      logoSrc: templateLogoDataUri || "https://iqexponencial.app/logo.png",
      qrSrc: templateQrDataUrl,
      website: "www.iqexponencial.com",
      social: "SIGUENOS EN REDES SOCIALES @iqexponencial",
    });
  }

  const logoPath = path.join(getRuntimePublicDir(), "logo.png");
  const logoDataUri = fileToDataUri(logoPath, "image/png");
  const QRCode = await import("qrcode");
  const qrDataUrl = await QRCode.toDataURL(IQX_REPORT_QR_URL, {
    width: 220,
    margin: 1,
    color: { dark: "#071a3d", light: "#ffffff" },
  });
  const level = getIqxLevel(data);
  const profile = data.scores.readerCategory || "PERFIL EN PROCESO";
  const tone = getProfileTone(data.scores.readerCategory);
  const evaluationId = getEvaluationId(data.resultId, data.createdAt);
  const lowComprehension = (data.scores.comprehension ?? 0) < 80;
  const recommendation =
    data.scores.readerCategory === "LECTOR COMPETENTE"
      ? "Tu perfil muestra un excelente potencial. Con entrenamiento cognitivo personalizado podras mejorar tu comprension, velocidad lectora y rendimiento academico o profesional."
      : "Tu perfil muestra oportunidades claras de crecimiento. Con entrenamiento cognitivo personalizado podras mejorar tu comprension, velocidad lectora y rendimiento academico o profesional.";

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    @page { size: 1240px 1754px; margin: 0; }
    * { box-sizing: border-box; }
    body { margin: 0; background: #fff; color: #0f172a; font-family: Inter, Arial, system-ui, sans-serif; }
    .page { width: 1240px; padding: 32px; background: #fff; }
    .report { border: 1px solid #e2e8f0; border-radius: 28px; overflow: hidden; box-shadow: 0 20px 60px rgba(15,23,42,0.16); }
    .header { display: grid; grid-template-columns: 340px 1fr; background: #fff; }
    .brand { padding: 28px 40px 24px; }
    .brand img { width: 210px; max-height: 96px; object-fit: contain; display: block; }
    .brand-title { margin-top: 16px; font-size: 18px; font-weight: 900; color: #071a3d; }
    .brand-line { width: 220px; height: 3px; background: #06b6d4; margin: 12px 0; }
    .brand-sub { font-size: 11px; font-weight: 800; color: #475569; letter-spacing: .5px; }
    .hero { position: relative; min-height: 110px; padding: 30px 44px; background: #071a3d; color: #fff; overflow: hidden; }
    .hero:before { content: ""; position: absolute; left: -36px; top: 0; width: 86px; height: 140px; transform: skewX(-22deg); background: linear-gradient(180deg,#22d3ee,#0891b2); }
    .hero h1 { position: relative; margin: 0; font-size: 42px; line-height: 1; font-weight: 950; letter-spacing: 0; }
    .hero p { position: relative; margin: 10px 0 0; font-size: 18px; color: #dbeafe; font-weight: 700; }
    .facts { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; padding: 22px 32px 30px; background: #f8fafc; }
    .fact { background: #fff; border: 1px solid #e2e8f0; border-radius: 18px; padding: 16px; min-height: 92px; }
    .fact .label { color: #475569; font-size: 12px; font-weight: 800; text-transform: uppercase; }
    .fact .value { margin-top: 8px; color: #071a3d; font-size: 20px; font-weight: 900; overflow-wrap: anywhere; }
    .section { padding: 30px 32px; }
    .grid-main { display: grid; grid-template-columns: 360px 1fr; gap: 24px; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 28px; padding: 24px; }
    .avatar { width: 128px; height: 128px; border-radius: 64px; margin: 0 auto 18px; background: linear-gradient(135deg,#06b6d4,#071a3d); display:flex; align-items:center; justify-content:center; color:#fff; font-size: 56px; font-weight: 900; }
    .eyebrow { color: #475569; font-size: 12px; font-weight: 900; text-transform: uppercase; text-align: center; }
    .profile { margin-top: 12px; font-size: 28px; line-height: 1.05; font-weight: 950; text-align: center; }
    .profile.competente { color: #22c55e; }
    .profile.regular { color: #eab308; }
    .profile.dificultad { color: #f97316; }
    .profile.severa { color: #ef4444; }
    .desc { margin-top: 16px; color: #475569; font-size: 16px; line-height: 1.45; text-align: center; }
    .pill { display: inline-block; padding: 10px 18px; border-radius: 999px; color: #fff; font-weight: 900; background: linear-gradient(90deg,#06b6d4,#0b3a72); }
    .metrics { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-top: 22px; }
    .metric { min-height: 150px; border-radius: 22px; background: #f8fafc; border: 1px solid #e2e8f0; padding: 18px; }
    .metric .num { font-size: 44px; line-height: 1; color: #071a3d; font-weight: 950; }
    .metric .txt { margin-top: 10px; color: #475569; font-size: 14px; font-weight: 800; }
    .center-title { text-align: center; color: #071a3d; font-size: 26px; font-weight: 950; margin: 0 0 20px; }
    .tables { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
    table { width: 100%; border-collapse: separate; border-spacing: 0; overflow: hidden; border-radius: 18px; border: 1px solid #e2e8f0; font-size: 13px; }
    th { color: #fff; padding: 12px 10px; text-align: left; font-size: 13px; }
    .bolivia th { background: #22c55e; }
    .unesco th { background: #0b3a72; }
    td { padding: 10px; border-top: 1px solid #e2e8f0; color: #334155; vertical-align: top; }
    .notice { margin-top: 16px; border-left: 6px solid #f97316; background: #fff7ed; color: #9a3412; padding: 16px 18px; border-radius: 14px; font-weight: 800; }
    .tri { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; }
    .tri h3 { margin: 0 0 12px; color: #071a3d; font-size: 20px; font-weight: 950; }
    .tri ul { margin: 0; padding-left: 20px; color: #475569; font-size: 15px; line-height: 1.55; }
    .level { width: 150px; height: 150px; border-radius: 75px; margin: 8px auto; background: conic-gradient(#06b6d4 ${level * 20}%, #e2e8f0 0); display:flex; align-items:center; justify-content:center; }
    .level-inner { width: 112px; height: 112px; border-radius: 56px; background:#fff; display:flex; align-items:center; justify-content:center; font-size:48px; font-weight:950; color:#071a3d; }
    .blue-band { margin: 0 32px; border-radius: 28px; background: #0b2e63; color: #fff; padding: 30px; }
    .blue-band .lead { font-size: 28px; line-height: 1.15; font-weight: 950; margin: 0; }
    .blue-band .sub { margin: 8px 0 18px; color: #bae6fd; font-size: 18px; font-weight: 800; }
    .cog { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
    .cog div { background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.18); border-radius: 16px; padding: 14px; }
    .cog span { display:block; color:#bae6fd; font-size:11px; font-weight:900; text-transform:uppercase; }
    .cog strong { display:block; margin-top:6px; font-size:17px; overflow-wrap:anywhere; }
    .rec-grid { display: grid; grid-template-columns: 1fr 270px; gap: 24px; }
    .rec-text { color:#475569; font-size:18px; line-height:1.5; font-weight:700; }
    .mini { display:grid; grid-template-columns: repeat(3,1fr); gap:12px; margin-top:18px; }
    .mini div { background:#f8fafc; border:1px solid #e2e8f0; border-radius:16px; padding:14px; }
    .mini span { color:#64748b; font-size:11px; font-weight:900; text-transform:uppercase; }
    .mini strong { display:block; margin-top:6px; color:#071a3d; font-size:15px; overflow-wrap:anywhere; }
    .qr { text-align:center; border:1px solid #e2e8f0; border-radius:24px; padding:18px; }
    .qr img { width: 190px; height: 190px; }
    .qr div { color:#071a3d; font-weight:900; font-size:13px; overflow-wrap:anywhere; }
    .footer { background:#081735; color:#fff; padding:28px 34px; text-align:center; }
    .footer .big { font-size:25px; line-height:1.15; font-weight:950; }
    .badges { margin:18px 0; display:flex; justify-content:center; gap:12px; flex-wrap:wrap; }
    .badges span { border:1px solid rgba(255,255,255,.22); border-radius:999px; padding:8px 14px; color:#dbeafe; font-size:12px; font-weight:800; }
    .footer .line { border-top:1px solid rgba(255,255,255,.2); padding-top:14px; color:#e0f2fe; font-weight:800; }
  </style>
</head>
<body>
  <div class="page">
    <div class="report">
      <div class="header">
        <div class="brand">
          ${logoDataUri ? `<img src="${logoDataUri}" alt="IQX" />` : ""}
          <div class="brand-title">INTELIGENCIA EXPONENCIAL</div>
          <div class="brand-line"></div>
          <div class="brand-sub">METODO X - NEUROACELERACION COGNITIVA</div>
        </div>
        <div class="hero">
          <h1>REPORTE DE RESULTADOS IQX</h1>
          <p>EVALUACION DE COMPRENSION LECTORA</p>
        </div>
        <div class="facts">
          <div class="fact"><div class="label">Alumno</div><div class="value">${valueOrDash(data.student.name)}</div></div>
          <div class="fact"><div class="label">Edad</div><div class="value">${valueOrDash(data.student.age)}</div></div>
          <div class="fact"><div class="label">Fecha del Test</div><div class="value">${formatDate(data.createdAt)}</div></div>
          <div class="fact"><div class="label">ID Evaluacion</div><div class="value">${evaluationId}</div></div>
        </div>
      </div>

      <div class="section grid-main">
        <div class="card">
          <div class="avatar">${escapeHtml((data.student.name || "I").trim().charAt(0).toUpperCase() || "I")}</div>
          <div class="eyebrow">Perfil obtenido</div>
          <div class="profile ${tone}">${escapeHtml(profile)}</div>
          <div class="desc">${escapeHtml(getProfileDescription(data.scores.readerCategory))}</div>
        </div>
        <div class="card">
          <div class="pill">RESULTADOS GENERALES</div>
          <div class="metrics">
            <div class="metric"><div class="num">${formatPercent(data.scores.comprehension)}</div><div class="txt">Comprension lectora</div></div>
            <div class="metric"><div class="num">${formatNumber(data.scores.speedWpm)}</div><div class="txt">Velocidad lectora PPM</div></div>
            <div class="metric"><div class="num">${formatTime(data.scores.readingTimeSeconds)}</div><div class="txt">Tiempo de lectura</div></div>
            <div class="metric"><div class="num">${formatTime(data.scores.questionsTimeSeconds)}</div><div class="txt">Tiempo de respuesta</div></div>
          </div>
          <div class="desc">Respuestas correctas: ${formatNumber(data.scores.correctAnswers)} / ${formatNumber(data.scores.totalAnswers)}</div>
        </div>
      </div>

      <div class="section">
        <h2 class="center-title">COMPARATIVO CON PARAMETROS DE REFERENCIA</h2>
        <div class="tables">
          <table class="bolivia">
            <tr><th>Rango de edad</th><th>Velocidad lectora PPM</th><th>Nivel de comprension</th></tr>
            <tr><td>7 anos</td><td>60 - 90</td><td>Comprende textos simples y cortos</td></tr>
            <tr><td>8 anos</td><td>70 - 110</td><td>Comprende textos mas complejos con apoyo</td></tr>
            <tr><td>9 anos</td><td>80 - 120</td><td>Extrae informacion detallada</td></tr>
            <tr><td>10 anos</td><td>90 - 140</td><td>Comprende textos narrativos y expositivos</td></tr>
            <tr><td>11 anos</td><td>100 - 150</td><td>Analiza y sintetiza informacion</td></tr>
            <tr><td>12 anos</td><td>110 - 160</td><td>Comprension profunda de textos variados</td></tr>
            <tr><td>13 a 14 anos</td><td>150 - 170</td><td>Analiza y sintetiza informacion</td></tr>
            <tr><td>15 a 17 anos</td><td>150 - 200</td><td>Comprension profunda de textos extensos</td></tr>
            <tr><td>18 anos en adelante</td><td>200+</td><td>Comprension profunda de textos extensos</td></tr>
          </table>
          <table class="unesco">
            <tr><th>Rango de edad</th><th>Velocidad lectora PPM</th><th>Nivel de comprension</th></tr>
            <tr><td>7 anos</td><td>90 - 110</td><td>Comprende textos simples y cortos</td></tr>
            <tr><td>8 y 9 anos</td><td>110 - 150</td><td>Comprende textos mas complejos con apoyo</td></tr>
            <tr><td>10 y 11 anos</td><td>150 - 200</td><td>Extrae informacion detallada</td></tr>
            <tr><td>12 y 13 anos</td><td>200 - 250</td><td>Comprende textos narrativos y expositivos</td></tr>
            <tr><td>13 y 14 anos</td><td>250 - 300</td><td>Analiza y sintetiza informacion</td></tr>
            <tr><td>15 anos en adelante</td><td>300+</td><td>Comprension profunda de textos variados</td></tr>
          </table>
        </div>
        ${lowComprehension ? `<div class="notice">No se puede valorar la velocidad lectora con la escala porque la comprension presentada es menor al 80%. Primero debe priorizarse la comprension lectora.</div>` : ""}
      </div>

      <div class="section tri">
        <div class="card"><h3>ANALISIS IQX</h3><ul><li>${escapeHtml(getProfileDescription(data.scores.readerCategory))}</li><li>Texto leido: ${valueOrDash(data.reading.title)}</li><li>Comprension: ${formatPercent(data.scores.comprehension)}</li></ul></div>
        <div class="card"><h3>NIVEL IQX</h3><div class="level"><div class="level-inner">${level}</div></div><div class="desc">Nivel ${level} de 5</div></div>
        <div class="card"><h3>PROYECCION DE MEJORA</h3><ul><li>Comprension profunda +30%</li><li>Velocidad lectora +40%</li><li>Retencion de informacion +35%</li><li>Analisis y pensamiento critico +35%</li></ul></div>
      </div>

      <div class="blue-band">
        <p class="lead">Entrenar tu cerebro es aprender mas rapido, comprender mejor y alcanzar tu maximo potencial.</p>
        <p class="sub">En IQX te ayudamos a lograrlo.</p>
        <div class="cog">
          <div><span>Perfil</span><strong>${valueOrDash(data.cognitiveProfile.profile)}</strong></div>
          <div><span>Area clave</span><strong>${valueOrDash(data.cognitiveProfile.mainNeed)}</strong></div>
          <div><span>Interes</span><strong>${valueOrDash(data.cognitiveProfile.interest)}</strong></div>
          <div><span>Puntaje</span><strong>${formatNumber(data.cognitiveProfile.score)}</strong></div>
        </div>
      </div>

      <div class="section rec-grid">
        <div class="card">
          <div class="pill">RECOMENDACION IQX</div>
          <p class="rec-text">${escapeHtml(recommendation)}</p>
          <div class="mini">
            <div><span>Texto leido</span><strong>${valueOrDash(data.reading.title)}</strong></div>
            <div><span>Palabras</span><strong>${formatNumber(data.reading.wordCount)}</strong></div>
            <div><span>Institucion</span><strong>${valueOrDash(data.student.institution)}</strong></div>
          </div>
        </div>
        <div class="qr">
          <img src="${qrDataUrl}" alt="QR IQX" />
          <div>${escapeHtml(IQX_REPORT_QR_URL)}</div>
        </div>
      </div>

      <div class="footer">
        <div class="big">TU MENTE TIENE UN POTENCIAL ILIMITADO.<br />ENTRENALA. ACELERALA. TRANSFORMA TU FUTURO.</div>
        <div class="badges"><span>Neurociencia aplicada</span><span>Entrenamiento cognitivo</span><span>Resultados medibles</span><span>Metodo X comprobado</span></div>
        <div class="line">www.iqexponencial.com &nbsp;&nbsp; SIGUENOS EN REDES SOCIALES @iqexponencial</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function generateIqxReportPdf(data: IqxReadingReportResponse) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1240, height: 2600 }, deviceScaleFactor: 1 });
    await page.setContent(await buildIqxReportHtml(data), { waitUntil: "networkidle" });
    const reportBox = await page.locator(".report").boundingBox();
    const width = Math.ceil(reportBox?.width || 1240);
    const height = Math.ceil(reportBox?.height || 2600);
    const pdf = await page.pdf({
      printBackground: true,
      width: `${width}px`,
      height: `${height}px`,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
      pageRanges: "1",
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}

function getIqxReportFileName(data: IqxReadingReportResponse, code: string) {
  const studentName = sanitizeFilePart(data.student?.name || "estudiante");
  return `informe-iqexponencial-${studentName}-${sanitizeFilePart(code)}.pdf`;
}

function parseIqxStudentAge(data: IqxReadingReportResponse) {
  const match = String(data.student?.age || "").match(/\d+/);
  return match ? Number(match[0]) : null;
}

function getIqxMainImprovementArea(data: IqxReadingReportResponse) {
  const comprehension = data.scores?.comprehension;
  const speedWpm = data.scores?.speedWpm;
  const mainNeed = data.cognitiveProfile?.mainNeed;

  if (typeof comprehension === "number" && comprehension < 80) return "comprension lectora";
  if (typeof speedWpm === "number" && speedWpm > 0 && speedWpm < 120) return "velocidad lectora";
  if (mainNeed) return mainNeed.toLowerCase();
  return "concentracion y habitos de lectura";
}

function getIqxAgeBenefit(age: number | null) {
  if (age !== null && age <= 11) {
    return "Para su edad, fortalecer esto puede ayudarle a leer con mas seguridad, comprender mejor las tareas y ganar confianza en clases.";
  }
  if (age !== null && age <= 17) {
    return "Para su edad, mejorar esto puede ayudarle a estudiar con menos esfuerzo, entender mejor lo que lee y responder con mas seguridad en evaluaciones.";
  }
  return "Mejorar esto puede ayudarle a procesar mejor la informacion, estudiar con mas enfoque y rendir mejor en actividades academicas o profesionales.";
}

function buildIqxReportFollowupMessage(data: IqxReadingReportResponse) {
  const area = getIqxMainImprovementArea(data);
  const age = parseIqxStudentAge(data);
  const comprehension = data.scores?.comprehension;
  const speedWpm = data.scores?.speedWpm;
  const readerCategory = data.scores?.readerCategory;
  const metricParts = [
    typeof comprehension === "number" ? `comprension ${Math.round(comprehension)}%` : null,
    typeof speedWpm === "number" && speedWpm > 0 ? `velocidad ${Math.round(speedWpm)} PPM` : null,
    readerCategory ? `perfil ${readerCategory}` : null,
  ].filter(Boolean);
  const metrics = metricParts.length > 0 ? ` (${metricParts.join(", ")}).` : ".";

  return [
    "Ya te enviamos tu informe completo IQX.",
    "",
    "Resumen rapido:",
    `El resultado muestra que el punto principal a fortalecer es ${area}${metrics}`,
    getIqxAgeBenefit(age),
    "",
    "En IQEXPONENCIAL podemos ayudarle con entrenamiento personalizado en lectura, comprension, memoria y concentracion.",
    "",
    "Quiere que le expliquemos que plan de mejora seria mas adecuado?",
    "[BOTONES: Agendar llamada]",
  ].join("\n");
}

async function fetchIqxReadingReport(code: string): Promise<IqxReadingReportResponse> {
  const apiKey = process.env.CRM_API_KEY;
  if (!apiKey) {
    throw new Error("CRM_API_KEY is not configured");
  }

  const response = await axios.get(`${IQX_REPORT_API_BASE}/${encodeURIComponent(code)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: 20000,
  });
  return response.data;
}

async function upsertIqxReportRequest(code: string, from: string, conversationId: number) {
  const result: any = await db.execute(sql`
    INSERT INTO iqx_reading_reports (code, phone, conversation_id, status, updated_at)
    VALUES (${code}, ${from}, ${conversationId}, 'pending', NOW())
    ON CONFLICT (code)
    DO UPDATE SET
      phone = EXCLUDED.phone,
      conversation_id = EXCLUDED.conversation_id,
      updated_at = NOW()
    RETURNING id, status, whatsapp_message_id
  `);
  return result.rows?.[0] as { id: number; status: string; whatsapp_message_id: string | null } | undefined;
}

async function markIqxReportStatus(id: number, status: string, error?: string) {
  await db.execute(sql`
    UPDATE iqx_reading_reports
    SET status = ${status}, error = ${error || null}, updated_at = NOW()
    WHERE id = ${id}
  `);
}

async function claimIqxReportProcessing(id: number) {
  const result: any = await db.execute(sql`
    UPDATE iqx_reading_reports
    SET status = 'processing', error = NULL, updated_at = NOW()
    WHERE id = ${id}
      AND status IN ('pending', 'failed')
    RETURNING id
  `);
  return Boolean(result.rows?.[0]);
}

async function handleIqxReportRequest(params: { code: string; from: string; conversationId: number }) {
  const { code, from, conversationId } = params;
  const reportRow = await upsertIqxReportRequest(code, from, conversationId);
  if (!reportRow) return;

  if (reportRow.status === "sent") {
    await sendToWhatsApp(from, "text", { text: "Tu informe completo IQX ya fue enviado para este codigo. Si necesitas reenviarlo, escribenos y lo revisamos." });
    return;
  }

  const claimed = await claimIqxReportProcessing(reportRow.id);
  if (!claimed) {
    await sendToWhatsApp(from, "text", { text: "Ya estamos generando tu informe completo IQX. Te lo enviaremos en unos segundos." });
    return;
  }

  await sendToWhatsApp(from, "text", { text: "Recibimos tu codigo. Estamos generando tu informe completo IQX." });

  try {
    const reportData = await fetchIqxReadingReport(code);
    const pdfBuffer = await generateIqxReportPdf(reportData);
    const fileName = getIqxReportFileName(reportData, code);
    const sent = await sendDocumentBufferToWhatsApp(
      from,
      pdfBuffer,
      fileName,
      "Tu informe completo IQX de lectura."
    );

    await db.execute(sql`
      UPDATE iqx_reading_reports
      SET
        result_id = ${reportData.resultId},
        student_name = ${reportData.student.name || null},
        report_data = ${JSON.stringify(reportData)}::jsonb,
        pdf_file_name = ${fileName},
        whatsapp_media_id = ${sent.mediaId},
        whatsapp_message_id = ${sent.waMessageId},
        status = 'sent',
        error = NULL,
        generated_at = NOW(),
        sent_at = NOW(),
        updated_at = NOW()
      WHERE id = ${reportRow.id}
    `);

    try {
      const followupText = buildIqxReportFollowupMessage(reportData);
      const followupSent = await sendAiResponseToWhatsApp(from, followupText);
      const followupWaMessageId = followupSent.waResponse.messages?.[0]?.id || `iqx_followup_${Date.now()}`;
      await storage.createMessage({
        conversationId,
        waMessageId: followupWaMessageId,
        direction: "out",
        type: "text",
        text: followupSent.deliveredText,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
        rawJson: followupSent.waResponse,
      });
      await storage.updateConversation(conversationId, {
        lastMessage: followupSent.deliveredText,
        lastMessageTimestamp: new Date(),
      });
    } catch (followupError: any) {
      console.error("[IQX Report] followup failed:", { code, from, error: followupError?.message || followupError });
    }
  } catch (error: any) {
    const status = error?.response?.status;
    const errorMessage = error?.response?.data?.message || error?.response?.data?.error || error?.message || "Error desconocido";
    await markIqxReportStatus(reportRow.id, "failed", String(errorMessage).slice(0, 1000));

    if (status === 404) {
      await sendToWhatsApp(from, "text", { text: "No encontramos un resultado IQX para ese codigo. Verifica que lo hayas copiado completo." });
    } else if (status === 401) {
      await sendToWhatsApp(from, "text", { text: "No pudimos validar el acceso al informe IQX. El equipo revisara la configuracion." });
    } else if (String(errorMessage).includes("CRM_API_KEY")) {
      await sendToWhatsApp(from, "text", { text: "El CRM aun no tiene configurada la clave para generar informes IQX. El equipo debe completar la configuracion." });
    } else {
      await sendToWhatsApp(from, "text", { text: "No pudimos generar tu informe IQX en este momento. Intentalo nuevamente en unos minutos." });
    }
    console.error("[IQX Report] failed:", { code, from, status, error: errorMessage });
  }
}

// Send AI response with interactive elements if detected
async function sendAiResponseToWhatsApp(to: string, responseText: string) {
  const sanitizedResponseText = repairMojibakeText(responseText);

  if (isBlockedLegacyInteractiveResponse(sanitizedResponseText)) {
    const fallbackText = "Hola, cuentame que necesitas y te ayudo.";
    console.warn("[AI Guard] Blocked retired legacy commerce menu:", sanitizedResponseText);
    return {
      waResponse: await sendToWhatsApp(to, 'text', { text: fallbackText }),
      deliveredText: fallbackText,
    };
  }

  const parsed = parseInteractiveElements(sanitizedResponseText);

  if (parsed.buttons && parsed.buttons.length > 0) {
    const interactive = {
      type: "button",
      body: { text: parsed.cleanText || "Elige una opcion:" },
      action: {
        buttons: parsed.buttons.map((btn, i) => ({
          type: "reply",
          reply: { id: `btn_${i}_${Date.now()}`, title: btn.substring(0, 20) },
        })),
      },
    };
    return {
      waResponse: await sendToWhatsApp(to, 'interactive', { interactive }),
      deliveredText: sanitizedResponseText,
    };
  }

  if (parsed.list && parsed.list.options.length > 0) {
    const interactive = {
      type: "list",
      body: { text: parsed.cleanText || "Elige una opcion:" },
      action: {
        button: parsed.list.title.substring(0, 20),
        sections: [{
          title: parsed.list.title.substring(0, 24),
          rows: parsed.list.options.map((opt, i) => ({
            id: `list_${i}_${Date.now()}`,
            title: opt.substring(0, 24),
          })),
        }],
      },
    };
    return {
      waResponse: await sendToWhatsApp(to, 'interactive', { interactive }),
      deliveredText: sanitizedResponseText,
    };
  }

  return {
    waResponse: await sendToWhatsApp(to, 'text', { text: sanitizedResponseText }),
    deliveredText: sanitizedResponseText,
  };
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  await ensureProductImageColumnsExist();
  await ensureConversationLabelColumnsExist();
  await ensureDailyCostSettingsTableExists();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_sessions (
      sid varchar NOT NULL COLLATE "default" PRIMARY KEY,
      sess json NOT NULL,
      expire timestamp(6) NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS user_sessions_expire_idx
    ON user_sessions (expire)
  `);

  // === SESSION SETUP ===
  const SessionStore = MemoryStore(session);
  const PgSessionStore = connectPgSimple(session);
  const sessionStoreMode = String(process.env.SESSION_STORE || "memory").trim().toLowerCase();
  const sessionSecret = process.env.SESSION_SECRET || "default_secret";
  let sessionStore: session.Store = new SessionStore({
    checkPeriod: 86400000,
  });

  if (sessionSecret === "default_secret") {
    console.warn("[Session] SESSION_SECRET not set. Using default secret is not recommended for production.");
  }

  if (sessionStoreMode === "postgres") {
    try {
      await pool.query("SELECT 1");
      sessionStore = new PgSessionStore({
        pool,
        tableName: "user_sessions",
        createTableIfMissing: false,
      });
      console.log("[Session] Using Postgres session store (table: user_sessions)");
    } catch (error) {
      console.error("[Session] Failed to initialize Postgres store. Falling back to MemoryStore.", error);
      sessionStore = new SessionStore({
        checkPeriod: 86400000,
      });
    }
  } else {
    console.log("[Session] Using MemoryStore (SESSION_STORE=memory)");
  }

  app.use(
    session({
      secret: sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: { maxAge: 2592000000 }, // 30 days
      store: sessionStore,
    })
  );

  // === DIAGNOSTIC ENDPOINTS (Public) ===
  app.get("/api/public-config", (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.json({
      oneSignalAppId: process.env.ONESIGNAL_APP_ID || process.env.VITE_ONESIGNAL_APP_ID || null,
    });
  });

  app.get("/api/audio-logs", (req, res) => {
    res.json({ logs: audioDebugLogs, count: audioDebugLogs.length });
  });

  app.get("/api/test-whisper", async (req, res) => {
    try {
      const openaiKey = process.env.OPENAI_API_KEY;
      if (!openaiKey) {
        return res.json({ error: "OPENAI_API_KEY not configured", keyAvailable: false });
      }
      
      const openai = new OpenAI({ apiKey: openaiKey });
      
      // Try to list models to verify the key works
      const models = await openai.models.list();
      const audioModels = models.data.filter(m => 
        m.id.includes('whisper') || m.id.includes('transcribe') || m.id.includes('tts')
      );
      
      return res.json({
        keyAvailable: true,
        keyPrefix: openaiKey.substring(0, 12) + "...",
        audioModelsAvailable: audioModels.map(m => m.id),
        totalModels: models.data.length,
        hasWhisper: audioModels.some(m => m.id.includes('whisper')),
        hasTranscribe: audioModels.some(m => m.id.includes('transcribe'))
      });
    } catch (error: any) {
      return res.json({ error: error.message, keyAvailable: !!process.env.OPENAI_API_KEY });
    }
  });

  // === WEBHOOK DEBUG (Temporary) ===
  const webhookDebugLog: Array<{ timestamp: string; hasBody: boolean; object: string; entryCount: number; raw: string }> = [];
  
  app.get("/webhook-debug", (req, res) => {
    res.json({ count: webhookDebugLog.length, logs: webhookDebugLog });
  });

  // === WEBHOOK (Public) ===
  
  // Verification
  app.get("/webhook", (req, res) => {
    const verifyToken = process.env.WA_VERIFY_TOKEN;
    
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    if (mode && token) {
      if (mode === "subscribe" && token === verifyToken) {
        console.log("WEBHOOK_VERIFIED");
        res.status(200).send(challenge);
      } else {
        res.sendStatus(403);
      }
    } else {
      res.sendStatus(400);
    }
  });

  // Receiving messages
  app.post("/webhook", async (req, res) => {
    console.log("=== WEBHOOK RECEIVED ===");
    console.log("Body:", JSON.stringify(req.body, null, 2));
    
    webhookDebugLog.push({
      timestamp: new Date().toISOString(),
      hasBody: !!req.body,
      object: req.body?.object || "none",
      entryCount: req.body?.entry?.length || 0,
      raw: JSON.stringify(req.body).substring(0, 500),
    });
    if (webhookDebugLog.length > 20) webhookDebugLog.shift();
    
    // Always return 200 OK to Meta immediately
    res.sendStatus(200);

    try {
      const body = req.body;
      
      // Basic validation of the payload structure
      if (!body.object) {
        console.log("No body.object found, skipping");
        return;
      }

      if (body.object === "whatsapp_business_account") {
        for (const entry of body.entry || []) {
          for (const change of entry.changes || []) {
            const value = change.value;
            
            if (!value) continue;

            // Handle Messages (iterate ALL messages in payload)
            if (value.messages && value.messages.length > 0) {
              for (const msg of value.messages) {
              console.log("=== MESSAGE RECEIVED ===");
              console.log("Message ID:", msg.id);
              console.log("From:", msg.from);
              console.log("Type:", msg.type);
              const from = msg.from; // wa_id
              const name = value.contacts?.[0]?.profile?.name || from;
              
              let messageText: string | null = null;
              let messageForAi: string | null = null;
              let wasAudioMessage = false;
              let imageBase64ForAi: string | undefined = undefined;
              
              if (msg.type === 'text') {
                messageText = msg.text.body;
                messageForAi = msg.text.body;
              } else if (msg.type === 'location') {
                // Handle location/GPS/Maps messages
                const loc = msg.location;
                const lat = loc?.latitude;
                const lon = loc?.longitude;
                const locName = loc?.name || '';
                const locAddress = loc?.address || '';
                
                messageText = locName 
                  ? `[Ubicacion: ${locName}${locAddress ? ' - ' + locAddress : ''}]`
                  : `[Ubicacion GPS: ${lat}, ${lon}]`;
                
                // Tell AI they received a location/address
                messageForAi = `[El cliente envio su UBICACION/DIRECCION DE ENTREGA: ${locName || 'Ubicacion GPS'}${locAddress ? ', ' + locAddress : ''}. Coordenadas: ${lat}, ${lon}. Esto significa que esta compartiendo su direccion para un pedido.]`;
                
                console.log("=== LOCATION RECEIVED ===", { lat, lon, locName, locAddress });
              } else if (msg.type === 'image') {
                messageText = '[Imagen]';
                const imageId = msg.image?.id;
                
                if (imageId) {
                  try {
                    // Download image from WhatsApp and convert to base64 for vision
                    const token = process.env.META_ACCESS_TOKEN;
                    const mediaResponse = await axios.get(
                      `https://graph.facebook.com/v24.0/${imageId}`,
                      { headers: { Authorization: `Bearer ${token}` } }
                    );
                    const mediaUrl = mediaResponse.data.url;
                    
                    const imageResponse = await axios.get(mediaUrl, {
                      headers: { Authorization: `Bearer ${token}` },
                      responseType: 'arraybuffer'
                    });
                    
                    imageBase64ForAi = Buffer.from(imageResponse.data).toString('base64');
                    messageForAi = 'El cliente envio esta imagen. Analiza que producto muestra y responde.';
                    console.log("=== IMAGE DOWNLOADED FOR VISION ===", { imageId, size: imageResponse.data.byteLength });
                  } catch (imgError) {
                    console.error("Error downloading image for vision:", imgError);
                    messageForAi = '[El cliente envio una imagen que no se pudo analizar]';
                  }
                } else {
                  messageForAi = '[El cliente envio una imagen]';
                }
              } else if (msg.type === 'sticker') {
                messageText = '[Sticker]';
                messageForAi = '[El cliente envio un sticker]';
              } else if (msg.type === 'audio') {
                // Handle voice notes and audio messages
                wasAudioMessage = true;
                const audioId = msg.audio?.id;
                const audioMimeType = msg.audio?.mime_type;
                console.log("=== AUDIO MESSAGE RECEIVED ===", { audioId, mimeType: audioMimeType });
                
                if (audioId) {
                  // Transcribe the audio with Whisper
                  const transcription = await transcribeWhatsAppAudio(audioId, audioMimeType);
                  
                  if (transcription) {
                    messageText = `[Audio]: "${transcription}"`;
                    messageForAi = transcription; // Pass transcription directly to AI
                    console.log("=== AUDIO TRANSCRIBED ===", transcription);
                  } else {
                    messageText = '[Audio - no se pudo transcribir]';
                    messageForAi = '[El cliente envio un audio que no se pudo transcribir]';
                  }
                } else {
                  messageText = '[Audio]';
                  messageForAi = '[El cliente envio un audio]';
                }
              } else if (msg.type === 'video') {
                const videoCaption = String(msg.video?.caption || "").trim();
                messageText = videoCaption || "[Video]";
                messageForAi = videoCaption || "[El cliente envio un video]";
              } else if (msg.type === 'interactive') {
                // Handle button or list replies
                const interactiveReply = msg.interactive;
                if (interactiveReply?.type === 'button_reply') {
                  messageText = interactiveReply.button_reply.title;
                  messageForAi = interactiveReply.button_reply.title;
                } else if (interactiveReply?.type === 'list_reply') {
                  messageText = interactiveReply.list_reply.title;
                  messageForAi = interactiveReply.list_reply.title;
                } else {
                  messageText = `[Respuesta interactiva]`;
                  messageForAi = `[El cliente selecciono una opcion interactiva]`;
                }
                console.log("=== INTERACTIVE REPLY ===", messageText);
              } else if ((msg as any).text?.body) {
                messageText = (msg as any).text.body;
                messageForAi = (msg as any).text.body;
                console.log("=== FALLBACK TEXT BODY ===", messageText);
              } else if ((msg as any).button?.text) {
                messageText = (msg as any).button.text;
                messageForAi = (msg as any).button.text;
                console.log("=== BUTTON TEXT ===", messageText);
              } else if ((msg as any).contacts) {
                const c = (msg as any).contacts?.[0];
                messageText = c ? `[Contacto: ${c.name?.formatted_name || c.name?.first_name || ''}]` : `[${msg.type}]`;
                messageForAi = messageText;
              } else if ((msg as any).reaction) {
                messageText = `[Reaccion: ${(msg as any).reaction.emoji || ''}]`;
                messageForAi = messageText;
              } else {
                const genericText = (msg as any).text?.body || (msg as any).button?.text || (msg as any).otp?.code || (msg as any).template?.body || null;
                if (genericText) {
                  messageText = genericText;
                  messageForAi = genericText;
                } else {
                  console.log("=== UNSUPPORTED TYPE ===", msg.type, JSON.stringify(msg).slice(0,500));
                  messageText = `[${msg.type}]`;
                  messageForAi = `[El cliente envio un mensaje de tipo: ${msg.type}]`;
                }
              }

              // 2. Ensure Conversation Exists (now using correct messageText)
              let conversation = await storage.getConversationByWaId(from);
              let wasConversationJustCreated = false;
              const incomingAdId = extractAdIdFromIncomingMessage(msg);
              if (!conversation) {
                wasConversationJustCreated = true;
                const adRouting = incomingAdId ? await getNextAgentForAdIdRouting(incomingAdId) : {};
                const nextAgent = adRouting.agent || await storage.getNextAgentForAssignment();
                conversation = await storage.createConversation({
                  waId: from,
                  contactName: name,
                  adId: incomingAdId || undefined,
                  lastMessage: messageText || `[${msg.type}]`,
                  lastMessageTimestamp: new Date(parseInt(msg.timestamp) * 1000),
                  assignedAgentId: nextAgent?.id || null,
                });
                if (nextAgent) {
                  if (incomingAdId && adRouting.agent) {
                    console.log(
                      `[Auto-Assign][AdRule] ad_id=${incomingAdId} -> agent=${nextAgent.name} (id: ${nextAgent.id})`,
                    );
                  } else if (incomingAdId && adRouting.rule && !adRouting.agent) {
                    console.log(
                      `[Auto-Assign][AdRule-Fallback] ad_id=${incomingAdId} no active mapped agents, fallback -> ${nextAgent.name} (id: ${nextAgent.id})`,
                    );
                  } else {
                    console.log(`[Auto-Assign] New conversation assigned to agent: ${nextAgent.name} (id: ${nextAgent.id})`);
                  }
                }
              } else {
                await storage.updateConversation(conversation.id, {
                  contactName: name,
                  lastMessage: messageText || `[${msg.type}]`,
                  lastMessageTimestamp: new Date(parseInt(msg.timestamp) * 1000),
                  lastFollowUpAt: null,
                });
              }

              // 3. Prevent Duplicate Messages
              const existing = await storage.getMessageByWaId(msg.id);
              if (existing) continue;

              // 4. Save Message (include mediaId for media types)
              const mediaId = msg.image?.id || msg.sticker?.id || msg.audio?.id || msg.video?.id || null;
              const mimeType = msg.image?.mime_type || msg.sticker?.mime_type || msg.audio?.mime_type || msg.video?.mime_type || null;
              
              await storage.createMessage({
                conversationId: conversation.id,
                waMessageId: msg.id,
                direction: "in",
                type: msg.type,
                text: messageText,
                mediaId: mediaId,
                mimeType: mimeType,
                timestamp: msg.timestamp,
                status: "received",
                rawJson: msg,
              });

              await queueIncomingMessagePush(
                conversation.id,
                conversation.contactName || name || from,
                messageText,
                from,
                conversation.assignedAgentId,
              );

              const iqxReportCode = extractIqxReportCode(messageText);
              if (iqxReportCode) {
                void handleIqxReportRequest({
                  code: iqxReportCode,
                  from,
                  conversationId: conversation.id,
                }).catch((error) => {
                  console.error("[IQX Report] unhandled processing error:", error);
                });
                continue;
              }

              // 5. AI Auto-Response with debounce buffer (groups rapid messages)
              let agentAllowsAi = true;
              if (conversation.assignedAgentId) {
                const assignedAgent = await storage.getAgent(conversation.assignedAgentId);
                if (assignedAgent && assignedAgent.isAiAutoReplyEnabled === false) {
                  agentAllowsAi = false;
                }
              }
              if (messageForAi && !conversation.aiDisabled && agentAllowsAi) {
                // Inject ad banner context (what the ad says) so the AI connects with the problem.
                let messageForAiWithContext = messageForAi;
                if (incomingAdId) {
                  try {
                    const banner = await storage.getActiveAdBannerByAdId(incomingAdId);
                    if (banner?.problemText) {
                      const segmentHint = banner.segment
                        ? ` (segmento: ${banner.segment})`
                        : "";
                      messageForAiWithContext = `[CONTEXTO DEL ANUNCIO POR EL QUE LLEGO EL PROSPECTO: "${banner.problemText}"${segmentHint}. Si el prospecto menciona el problema o pide info, conéctalo con como IQx puede ayudarlo.] ${messageForAi}`;
                    }
                  } catch (bannerError) {
                    console.error("Error loading ad banner context:", bannerError);
                  }
                }
                const bufferedMsg: BufferedMessage = {
                  messageForAi: messageForAiWithContext,
                  imageBase64ForAi,
                  wasAudioMessage,
                  conversationId: conversation.id,
                  from,
                  name,
                  isNewConversation: wasConversationJustCreated,
                };

                const existing = messageBuffers.get(from);
                if (existing) {
                  clearTimeout(existing.timer);
                  existing.messages.push(bufferedMsg);
                  if (existing.messages.length >= 10) {
                    flushMessageBuffer(from);
                    console.log(`=== BUFFER FULL, FLUSHING for ${from} ===`);
                  } else {
                    existing.timer = setTimeout(() => flushMessageBuffer(from), AI_DEBOUNCE_MS);
                    console.log(`=== BUFFERED MESSAGE ${existing.messages.length} for ${from} ===`);
                  }
                } else {
                  const timer = setTimeout(() => flushMessageBuffer(from), AI_DEBOUNCE_MS);
                  messageBuffers.set(from, { messages: [bufferedMsg], timer });
                  console.log(`=== BUFFER STARTED for ${from} (${AI_DEBOUNCE_MS}ms) ===`);
                }
              }
              } // end for (const msg of value.messages)
            }

            // Handle Statuses (delivered, read)
            if (value.statuses && value.statuses.length > 0) {
              for (const status of value.statuses) {
                await storage.updateMessageStatus(status.id, status.status);
                const statusEntry = {
                  timestamp: new Date().toISOString(),
                  messageId: status.id,
                  recipientId: status.recipient_id,
                  status: status.status,
                  conversationId: status.conversation?.id,
                  errors: status.errors || null,
                };
                waStatusLogs.unshift(statusEntry);
                if (waStatusLogs.length > 100) waStatusLogs.pop();
                if (status.status === "failed") {
                  console.error("[WA STATUS FAILED]", JSON.stringify(statusEntry, null, 2));
                } else {
                  console.log("[WA STATUS]", status.id, status.status, status.recipient_id || "");
                }
              }
            }
          }
        }
      }
    } catch (error) {
      console.error("Error processing webhook:", error);
    }
  });


  // === AUTH MIDDLEWARE ===
  const requireAuth = (req: any, res: any, next: any) => {
    if (req.session && req.session.authenticated) {
      next();
    } else {
      res.status(401).json({ message: "Unauthorized" });
    }
  };

  // === API ROUTES ===

  // Auth
  app.post(api.auth.login.path, async (req, res) => {
    const { username, password } = api.auth.login.input.parse(req.body);
    if (await storage.validateAdmin(username, password)) {
      (req.session as any).authenticated = true;
      (req.session as any).username = username;
      (req.session as any).role = "admin";
      (req.session as any).isPrimaryAdmin = true;
      (req.session as any).agentId = undefined;
      (req.session as any).subadminId = undefined;
      res.json({ success: true });
    } else {
      const subadmin = await storage.getSubadminByUsername(username);
      if (subadmin && subadmin.password === password && subadmin.isActive) {
        (req.session as any).authenticated = true;
        (req.session as any).username = subadmin.name;
        (req.session as any).role = "admin";
        (req.session as any).isPrimaryAdmin = false;
        (req.session as any).agentId = undefined;
        (req.session as any).subadminId = subadmin.id;
        res.json({ success: true });
      } else {
        const agent = await storage.getAgentByUsername(username);
        if (agent && agent.password === password) {
          (req.session as any).authenticated = true;
          (req.session as any).username = agent.name;
          (req.session as any).role = "agent";
          (req.session as any).isPrimaryAdmin = false;
          (req.session as any).agentId = agent.id;
          (req.session as any).subadminId = undefined;
          res.json({ success: true });
        } else {
          res.status(401).json({ message: "Invalid credentials" });
        }
      }
    }
  });

  app.post(api.auth.logout.path, (req, res) => {
    req.session.destroy(() => {
      res.json({ success: true });
    });
  });

  app.get(api.auth.me.path, (req, res) => {
    if ((req.session as any).authenticated) {
      res.json({ 
        authenticated: true, 
        username: (req.session as any).username,
        role: (req.session as any).role || "admin",
        agentId: (req.session as any).agentId,
        isPrimaryAdmin: (req.session as any).isPrimaryAdmin === true,
      });
    } else {
      res.json({ authenticated: false });
    }
  });

  const requireAdmin = (req: any, res: any, next: any) => {
    if (req.session && req.session.authenticated && req.session.role === "admin") {
      next();
    } else {
      res.status(403).json({ message: "Admin access required" });
    }
  };

  const requirePrimaryAdmin = (req: any, res: any, next: any) => {
    if (
      req.session &&
      req.session.authenticated &&
      req.session.role === "admin" &&
      req.session.isPrimaryAdmin === true
    ) {
      next();
    } else {
      res.status(403).json({ message: "Primary admin access required" });
    }
  };

  // Conversations
  app.get(api.conversations.list.path, requireAuth, async (req, res) => {
    const limitRaw = typeof req.query.limit === "string" ? req.query.limit : undefined;
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const limit = typeof parsedLimit === "number" && Number.isFinite(parsedLimit)
      ? parsedLimit
      : undefined;

    const beforeRaw = typeof req.query.before === "string" ? req.query.before : undefined;
    const parsedBefore = beforeRaw ? new Date(beforeRaw) : undefined;
    const before = parsedBefore && !Number.isNaN(parsedBefore.getTime()) ? parsedBefore : undefined;

    const assignedAgentId = (req.session as any).role === "agent"
      ? Number((req.session as any).agentId)
      : undefined;

    const page = await storage.getConversationsPage({
      limit,
      before,
      assignedAgentId,
    });
    await applyLocalDateTimeStrings(page);
    res.json(page);
  });

  // Buscador global (nombre, teléfono o último mensaje), sin límite de fecha.
  // Devuelve conversaciones completas para que el Inbox pueda mostrarlas tal cual.
  app.get("/api/conversations/search", requireAuth, async (req, res) => {
    const q = String(req.query.q || "").trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
    if (q.length < 2) return res.json([]);
    const assignedAgentId = (req.session as any).role === "agent" ? Number((req.session as any).agentId) : undefined;
    const term = `%${q.toLowerCase()}%`;
    const digits = q.replace(/\D+/g, "");
    const digitsTerm = `%${digits}%`;

    const rows: any = await db.execute(sql`
      SELECT
        c.id,
        c.wa_id AS "waId",
        c.contact_name AS "contactName",
        c.ad_id AS "adId",
        c.label_id AS "labelId",
        c.label_id_2 AS "labelId2",
        c.is_pinned AS "isPinned",
        c.order_status AS "orderStatus",
        c.kanban_column AS "kanbanColumn",
        c.ai_disabled AS "aiDisabled",
        c.needs_human_attention AS "needsHumanAttention",
        c.should_call AS "shouldCall",
        c.reminder_at AS "reminderAt",
        c.reminder_note AS "reminderNote",
        c.reminder_color AS "reminderColor",
        c.reminder_done AS "reminderDone",
        c.reminder_updated_at AS "reminderUpdatedAt",
        c.last_follow_up_at AS "lastFollowUpAt",
        c.assigned_agent_id AS "assignedAgentId",
        c.last_message AS "lastMessage",
        c.last_message_timestamp AS "lastMessageTimestamp",
        c.updated_at AS "updatedAt"
      FROM conversations c
      WHERE (
        lower(coalesce(c.contact_name, '')) LIKE ${term}
        OR lower(coalesce(c.last_message, '')) LIKE ${term}
        ${digits ? sql`OR c.wa_id LIKE ${digitsTerm}` : sql``}
      )
        ${assignedAgentId ? sql`AND c.assigned_agent_id = ${assignedAgentId}` : sql``}
      ORDER BY c.last_message_timestamp DESC NULLS LAST
      LIMIT ${limit}
    `);
    const list = rows.rows ?? rows;
    await applyLocalDateTimeStrings(list);
    res.json(list);
  });

  // Reporte de prospectos: lista con filtros. Fecha de ingreso = primer mensaje / creación.
  app.get("/api/reports/prospects", requireAuth, async (req, res) => {
    const session = req.session as any;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const fromRaw = String(req.query.from || "").trim();
    const toRaw = String(req.query.to || "").trim();
    const from = dateRe.test(fromRaw) ? fromRaw : "";
    const to = dateRe.test(toRaw) ? toRaw : "";
    const status = String(req.query.status || "").trim();
    const q = String(req.query.q || "").trim();
    const agentIdRaw = Number(req.query.agentId);
    const agentId = Number.isFinite(agentIdRaw) && agentIdRaw > 0 ? agentIdRaw : undefined;
    const limit = Math.min(Math.max(Number(req.query.limit) || 1000, 1), 5000);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const entryExpr = sql`COALESCE(c.first_message_at, c.last_message_timestamp, c.updated_at)`;
    const entryTs = sql`(${entryExpr} AT TIME ZONE 'UTC')`;
    const conditions: any[] = [sql`TRUE`];

    if (from) conditions.push(sql`${entryTs} >= (${from}::date)`);
    if (to) conditions.push(sql`${entryTs} < (${to}::date + INTERVAL '1 day')`);

    if (session.role === "agent") {
      conditions.push(sql`c.assigned_agent_id = ${Number(session.agentId)}`);
    } else if (agentId) {
      conditions.push(sql`c.assigned_agent_id = ${agentId}`);
    }

    if (q) {
      const term = `%${q.toLowerCase()}%`;
      conditions.push(sql`(lower(coalesce(c.contact_name, '')) LIKE ${term} OR c.wa_id LIKE ${term})`);
    }

    switch (status) {
      case "nuevo":
        conditions.push(sql`c.order_status IS NULL`);
        break;
      case "pending":
      case "ready":
      case "delivered":
        conditions.push(sql`c.order_status = ${status}`);
        break;
      case "humano":
        conditions.push(sql`c.needs_human_attention = TRUE`);
        break;
      case "llamar":
        conditions.push(sql`c.should_call = TRUE`);
        break;
      case "sin_agente":
        conditions.push(sql`c.assigned_agent_id IS NULL`);
        break;
      default:
        break;
    }

    const whereSql = sql.join(conditions, sql` AND `);
    try {
      const countRes: any = await db.execute(sql`
        SELECT COUNT(*)::int AS total FROM conversations c WHERE ${whereSql}
      `);
      const total = Number((countRes.rows ?? countRes)[0]?.total || 0);
      const rows: any = await db.execute(sql`
        SELECT
          c.id,
          c.wa_id AS "waId",
          c.contact_name AS "contactName",
          c.assigned_agent_id AS "assignedAgentId",
          a.name AS "agentName",
          c.order_status AS "orderStatus",
          c.kanban_column AS "kanbanColumn",
          c.ad_id AS "adId",
          c.last_message AS "lastMessage",
          c.needs_human_attention AS "needsHumanAttention",
          c.should_call AS "shouldCall",
          l.name AS "labelName",
          l.color AS "labelColor",
          lc.text AS "lastComment",
          lc.author AS "lastCommentAuthor",
          to_char(lc.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "lastCommentAt",
          to_char(${entryTs} AT TIME ZONE ${APP_TZ}, 'YYYY-MM-DD"T"HH24:MI:SS') AS "entryAt",
          to_char(c.last_message_timestamp AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}, 'YYYY-MM-DD"T"HH24:MI:SS') AS "lastMessageAt"
        FROM conversations c
        LEFT JOIN agents a ON a.id = c.assigned_agent_id
        LEFT JOIN labels l ON l.id = c.label_id
        LEFT JOIN LATERAL (
          SELECT cc.author, cc.text, cc.created_at
          FROM conversation_comments cc
          WHERE cc.conversation_id = c.id
          ORDER BY cc.created_at DESC, cc.id DESC
          LIMIT 1
        ) lc ON TRUE
        WHERE ${whereSql}
        ORDER BY ${entryTs} DESC
        LIMIT ${limit} OFFSET ${offset}
      `);
      res.json({ rows: rows.rows ?? rows, total });
    } catch (error) {
      console.error("[Reports] prospects query failed:", error);
      res.status(500).json({ message: "No se pudo generar el reporte" });
    }
  });

  app.get(api.conversations.get.path, requireAuth, async (req, res) => {
    const id = parseInt(req.params.id as string);
    const conversation = await storage.getConversation(id);
    if (!conversation) return res.status(404).json({ message: "Conversation not found" });
    if ((req.session as any).role === "agent" && conversation.assignedAgentId !== (req.session as any).agentId) {
      return res.status(403).json({ message: "Access denied" });
    }
    const messages = await storage.getMessages(id);
    await applyLocalDateTimeStrings([conversation]);
    res.json({ conversation, messages });
  });

  app.delete("/api/conversations/:id", requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id as string);
      await storage.deleteConversation(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting conversation:", error);
      res.status(500).json({ message: "Error deleting conversation" });
    }
  });

  // Sending
  app.post(api.messages.send.path, requireAuth, async (req, res) => {
    try {
      const { to, type, text, imageUrl, caption } = api.messages.send.input.parse(req.body);
      const normalizedText = typeof text === "string" ? text.trim() : "";
      const normalizedImageUrl = typeof imageUrl === "string" ? imageUrl.trim() : "";
      const normalizedCaption = typeof caption === "string" ? caption.trim() : "";
      const effectiveImageCaption = type === "image" ? (normalizedCaption || normalizedText || undefined) : undefined;

      if (type === "text" && !normalizedText) {
        return res.status(400).json({ message: "Text is required for text messages" });
      }
      if (type === "image" && !normalizedImageUrl) {
        return res.status(400).json({ message: "imageUrl is required for image messages" });
      }
      
      // 1. Send to WhatsApp
      const waResponse = await sendToWhatsApp(
        to,
        type,
        type === "image"
          ? { imageUrl: normalizedImageUrl, caption: effectiveImageCaption }
          : { text: normalizedText }
      );
      const waMessageId = waResponse.messages[0].id;

      // 2. Find conversation
      let conversation = await storage.getConversationByWaId(to);
      if (!conversation) {
        // Should ideally exist if we are replying, but create if new outbound
          conversation = await storage.createConversation({
          waId: to,
          contactName: to, // No name known yet
          lastMessage: type === 'text' ? normalizedText : '[image]',
          lastMessageTimestamp: new Date(),
        });
      } else {
         await storage.updateConversation(conversation.id, {
            lastMessage: type === 'text' ? normalizedText : '[image]',
            lastMessageTimestamp: new Date(),
         });
      }

      // 3. Save Message
      const outboundRawJson = type === "image"
        ? {
            ...waResponse,
            _outboundImageUrl: normalizedImageUrl,
            _outboundImageCaption: effectiveImageCaption || null,
          }
        : waResponse;

      await storage.createMessage({
        conversationId: conversation.id,
        waMessageId: waMessageId,
        direction: "out",
        type: type,
        text: type === "image" ? (effectiveImageCaption || null) : normalizedText,
        mediaId: null, // We sent a URL, no media ID usually unless uploaded
        mimeType: null,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
        rawJson: outboundRawJson,
      });

      res.json({ success: true, messageId: waMessageId });

    } catch (error: any) {
      console.error("Send error:", error.response?.data || error.message);
      const errorData = error.response?.data?.error || {};
      res.status(500).json({ 
        message: "Failed to send message",
        error: {
          code: errorData.code || error.response?.status || "unknown",
          type: errorData.type || "api_error",
          details: errorData.message || error.message || "Unknown error"
        }
      });
    }
  });

  // List approved Meta WhatsApp templates (for the bulk-send dropdown)
  app.get("/api/templates", requireAuth, async (req, res) => {
    try {
      const token = process.env.META_TEMPLATES_TOKEN || process.env.META_ACCESS_TOKEN;
      const wabaId = process.env.WABA_ID;
      if (!token || !wabaId) {
        return res.status(400).json({ message: "Meta templates config missing (META_TEMPLATES_TOKEN / WABA_ID)" });
      }
      const url = `https://graph.facebook.com/v24.0/${wabaId}/message_templates?limit=100&fields=name,status,language,category`;
      const response = await axios.get(url, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 15000,
      });
      const data = response.data?.data ?? [];
      const templates = data
        .filter((t: any) => t?.name && t?.status === "APPROVED")
        .map((t: any) => ({
          name: t.name,
          language: t.language,
          category: t.category || "",
        }));
      res.json({ templates });
    } catch (error: any) {
      console.error("List templates error:", error.response?.data || error.message);
      res.status(500).json({ message: "Error listing templates" });
    }
  });

  // Send an approved Meta WhatsApp template (can reach users who have not opted in to chat)
  app.post("/api/send-template", requireAuth, async (req, res) => {
    try {
      const { to, templateName, language, components } = req.body ?? {};
      if (typeof to !== "string" || !to.trim()) {
        return res.status(400).json({ message: "to is required" });
      }
      if (typeof templateName !== "string" || !templateName.trim()) {
        return res.status(400).json({ message: "templateName is required" });
      }

      const waResponse = await sendToWhatsApp(to.trim(), "template", {
        templateName: templateName.trim(),
        language: typeof language === "string" && language.trim() ? language.trim() : "es",
        components: Array.isArray(components) ? components : [],
      });
      const waMessageId = waResponse.messages?.[0]?.id;

      let conversation = await storage.getConversationByWaId(to.trim());
      if (!conversation) {
        conversation = await storage.createConversation({
          waId: to.trim(),
          contactName: to.trim(),
          lastMessage: `[plantilla] ${templateName.trim()}`,
          lastMessageTimestamp: new Date(),
        });
      } else {
        await storage.updateConversation(conversation.id, {
          lastMessage: `[plantilla] ${templateName.trim()}`,
          lastMessageTimestamp: new Date(),
        });
      }

      await storage.createMessage({
        conversationId: conversation.id,
        waMessageId: waMessageId || `template_${Date.now()}`,
        direction: "out",
        type: "template",
        text: `[plantilla] ${templateName.trim()}`,
        mediaId: null,
        mimeType: null,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
        rawJson: waResponse,
      });

      res.json({ success: true, messageId: waMessageId });
    } catch (error: any) {
      console.error("Send template error:", error.response?.data || error.message);
      const errorData = error.response?.data?.error || {};
      res.status(500).json({
        message: "Failed to send template",
        error: {
          code: errorData.code || error.response?.status || "unknown",
          type: errorData.type || "api_error",
          details: errorData.message || error.message || "Unknown error",
        },
      });
    }
  });

  app.get("/api/messages/status/:id", requireAuth, async (req, res) => {
    try {
      const messageId = String(req.params.id || "").trim();
      if (!messageId) {
        return res.status(400).json({ message: "Missing message id" });
      }

      const message = await storage.getMessageByWaId(messageId);
      if (!message) {
        return res.status(404).json({ message: "Message not found" });
      }

      const session = req.session as any;
      if (session?.role === "agent" && session.agentId) {
        const conversation = await storage.getConversation(message.conversationId);
        if (!conversation || conversation.assignedAgentId !== session.agentId) {
          return res.status(403).json({ message: "Forbidden" });
        }
      }

      return res.json({
        messageId,
        status: message.status || "sent",
        conversationId: message.conversationId,
        createdAt: message.createdAt || null,
      });
    } catch (error) {
      console.error("Message status error:", error);
      return res.status(500).json({ message: "Error fetching status" });
    }
  });

  app.post("/api/send-image", requireAuth, upload.single("image"), async (req, res) => {
    try {
      const file = req.file;
      const to = req.body.to;
      const caption = req.body.caption || undefined;
      
      if (!file || !to) {
        return res.status(400).json({ message: "Missing image or recipient" });
      }

      const allowedTypes = ["image/jpeg", "image/png", "image/webp"];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Formato no soportado. Usa JPG, PNG o WebP." });
      }

      const token = process.env.META_ACCESS_TOKEN;
      const phoneId = process.env.WA_PHONE_NUMBER_ID;
      if (!token || !phoneId) {
        return res.status(500).json({ message: "Missing Meta configuration" });
      }

      const FormData = (await import("form-data")).default;
      const formData = new FormData();
      formData.append("file", file.buffer, { filename: file.originalname, contentType: file.mimetype });
      formData.append("messaging_product", "whatsapp");
      formData.append("type", file.mimetype);

      const uploadRes = await axios.post(
        `https://graph.facebook.com/v24.0/${phoneId}/media`,
        formData,
        { headers: { Authorization: `Bearer ${token}`, ...formData.getHeaders() } }
      );
      const mediaId = uploadRes.data.id;

      const formattedTo = to.startsWith('+') ? to : `+${to}`;
      const payload: any = {
        messaging_product: "whatsapp",
        to: formattedTo,
        type: "image",
        image: { id: mediaId },
      };
      if (caption) payload.image.caption = caption;

      const waResponse = await axios.post(
        `https://graph.facebook.com/v24.0/${phoneId}/messages`,
        payload,
        { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
      );
      const waMessageId = waResponse.data.messages[0].id;

      const normalizedTo = to.replace(/^\+/, "");
      let conversation = await storage.getConversationByWaId(normalizedTo);
      if (!conversation) {
        conversation = await storage.createConversation({
          waId: normalizedTo, contactName: normalizedTo,
          lastMessage: "[imagen]", lastMessageTimestamp: new Date(),
        });
      } else {
        await storage.updateConversation(conversation.id, {
          lastMessage: "[imagen]", lastMessageTimestamp: new Date(),
        });
      }

      await storage.createMessage({
        conversationId: conversation.id, waMessageId,
        direction: "out", type: "image",
        text: caption || "[imagen]",
        mediaId, mimeType: file.mimetype,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent", rawJson: waResponse.data,
      });

      res.json({ success: true, messageId: waMessageId });
    } catch (error: any) {
      console.error("Image upload error:", error.response?.data || error.message);
      res.status(500).json({ message: "Failed to send image", error: error.message });
    }
  });

  app.post("/api/send-video", requireAuth, uploadVideo.single("video"), async (req, res) => {
    try {
      const file = req.file;
      const to = req.body.to;
      const caption = typeof req.body.caption === "string" ? req.body.caption.trim() : "";

      if (!file || !to) {
        return res.status(400).json({ message: "Missing video or recipient" });
      }

      if (!isSupportedVideoInput(file)) {
        return res.status(400).json({ message: "Formato no soportado. Usa MP4, MOV o 3GP." });
      }

      const token = process.env.META_ACCESS_TOKEN;
      const phoneId = process.env.WA_PHONE_NUMBER_ID;
      if (!token || !phoneId) {
        return res.status(500).json({ message: "Missing Meta configuration" });
      }

      const transcodedVideo = await transcodeToWhatsAppVideo(file.buffer);
      if (transcodedVideo.length > WHATSAPP_VIDEO_MAX_BYTES) {
        return res.status(400).json({
          message: "El video sigue siendo muy pesado tras comprimir. Recortalo o envialo mas corto.",
        });
      }

      const FormData = (await import("form-data")).default;
      const formData = new FormData();
      const uploadFilename = `video-${Date.now()}.mp4`;
      formData.append("file", transcodedVideo, { filename: uploadFilename, contentType: "video/mp4" });
      formData.append("messaging_product", "whatsapp");
      formData.append("type", "video/mp4");

      const uploadRes = await axios.post(
        `https://graph.facebook.com/v24.0/${phoneId}/media`,
        formData,
        { headers: { Authorization: `Bearer ${token}`, ...formData.getHeaders() } }
      );
      const mediaId = uploadRes.data.id;

      const formattedTo = to.startsWith('+') ? to : `+${to}`;
      const payload: any = {
        messaging_product: "whatsapp",
        to: formattedTo,
        type: "video",
        video: { id: mediaId },
      };
      if (caption) payload.video.caption = caption;

      const waResponse = await axios.post(
        `https://graph.facebook.com/v24.0/${phoneId}/messages`,
        payload,
        { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
      );
      const waMessageId = waResponse.data.messages[0].id;
      const waMessageStatus = waResponse.data.messages[0]?.message_status || null;

      const normalizedTo = to.replace(/^\+/, "");
      let conversation = await storage.getConversationByWaId(normalizedTo);
      if (!conversation) {
        conversation = await storage.createConversation({
          waId: normalizedTo,
          contactName: normalizedTo,
          lastMessage: caption || "[video]",
          lastMessageTimestamp: new Date(),
        });
      } else {
        await storage.updateConversation(conversation.id, {
          lastMessage: caption || "[video]",
          lastMessageTimestamp: new Date(),
        });
      }

      await storage.createMessage({
        conversationId: conversation.id,
        waMessageId,
        direction: "out",
        type: "video",
        text: caption || null,
        mediaId,
        mimeType: "video/mp4",
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
        rawJson: {
          ...waResponse.data,
          _transcodedToMp4: true,
          _originalMimeType: file.mimetype,
          _originalSizeBytes: file.size,
          _transcodedSizeBytes: transcodedVideo.length,
        },
      });

      res.json({
        success: true,
        messageId: waMessageId,
        messageStatus: waMessageStatus,
        transcoded: true,
        finalSizeBytes: transcodedVideo.length,
      });
    } catch (error: any) {
      const details = error.response?.data?.error?.message || error.response?.data?.message || error.message;
      console.error("Video upload error:", error.response?.data || error.message);
      res.status(500).json({ message: "Failed to send video", error: details });
    }
  });

  // Labels
  app.get("/api/labels", requireAuth, async (req, res) => {
    const allLabels = await storage.getLabels();
    const session = req.session as any;
    if (session.role === "agent" && session.agentId) {
      // Return own + shared/admin labels so existing conversation labels always render.
      return res.json(allLabels.filter((l) => l.agentId === session.agentId || !l.agentId));
    }
    // Admin receives all labels so assigned labels from agents render in kanban/chat.
    return res.json(allLabels);
  });

  app.post("/api/labels", requireAuth, async (req, res) => {
    try {
      const parsed = api.labels.create.input.parse(req.body);
      const session = req.session as any;
      const agentId = session.role === "agent" ? (session.agentId || null) : null;
      const label = await storage.createLabel({ ...parsed, agentId });
      res.json(label);
    } catch (error) {
      res.status(400).json({ message: "Invalid label data" });
    }
  });

  app.patch("/api/labels/:id", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ message: "Invalid label id" });
    }

    const parsed = z.object({
      name: z.string().min(1).max(50).optional(),
      color: z.string().min(1).max(20).optional(),
    }).safeParse(req.body);

    if (!parsed.success || (!parsed.data.name && !parsed.data.color)) {
      return res.status(400).json({ message: "Invalid label payload" });
    }

    const session = req.session as any;
    const label = await storage.getLabel(id);
    if (!label) {
      return res.status(404).json({ message: "Label not found" });
    }

    const isOwner = session.role === "agent"
      ? label.agentId === session.agentId
      : !label.agentId;
    if (!isOwner) {
      return res.status(403).json({ message: "Forbidden label access" });
    }

    const updates: { name?: string; color?: string } = {};
    if (parsed.data.name) {
      const trimmedName = parsed.data.name.trim();
      if (!trimmedName) {
        return res.status(400).json({ message: "Label name is required" });
      }
      updates.name = trimmedName;
    }
    if (parsed.data.color) updates.color = parsed.data.color;

    const updated = await storage.updateLabel(id, updates);
    return res.json(updated);
  });

  app.delete("/api/labels/:id", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ message: "Invalid label id" });
    }

    const session = req.session as any;
    const label = await storage.getLabel(id);
    if (!label) {
      return res.status(404).json({ message: "Label not found" });
    }

    const isOwner = session.role === "agent"
      ? label.agentId === session.agentId
      : !label.agentId;
    if (!isOwner) {
      return res.status(403).json({ message: "Forbidden label access" });
    }

    await storage.clearLabelFromConversations(id);
    await storage.deleteLabel(id);
    return res.json({ success: true });
  });

  // Quick Messages
  app.get("/api/quick-messages", requireAuth, async (req, res) => {
    const qms = await storage.getQuickMessages();
    res.json(qms);
  });

  app.post("/api/quick-messages", requireAuth, async (req, res) => {
    try {
      const parsed = api.quickMessages.create.input.parse(req.body);
      const qm = await storage.createQuickMessage(parsed);
      res.json(qm);
    } catch (error) {
      res.status(400).json({ message: "Invalid quick message data" });
    }
  });

  app.delete("/api/quick-messages/:id", requireAuth, async (req, res) => {
    await storage.deleteQuickMessage(parseInt(req.params.id));
    res.json({ success: true });
  });

  const dailyCostSettingsUpdateSchema = z.object({
    unitCostBs: z.coerce.number().positive(),
    officialRateBs: z.coerce.number().positive(),
    parallelRateBs: z.coerce.number().positive(),
  });

  app.get("/api/daily-cost-settings", requireAuth, async (req, res) => {
    try {
      await ensureDailyCostSettingsTableExists();
      const dateFrom = typeof req.query.dateFrom === "string" ? req.query.dateFrom.trim() : "";
      const dateTo = typeof req.query.dateTo === "string" ? req.query.dateTo.trim() : "";
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
      if (dateFrom && !dateRegex.test(dateFrom)) {
        return res.status(400).json({ message: "Invalid dateFrom format. Use YYYY-MM-DD" });
      }
      if (dateTo && !dateRegex.test(dateTo)) {
        return res.status(400).json({ message: "Invalid dateTo format. Use YYYY-MM-DD" });
      }
      if (dateFrom && dateTo && dateFrom > dateTo) {
        return res.status(400).json({ message: "dateFrom must be before or equal to dateTo" });
      }

      const rows: any = await db.execute(sql`
        SELECT date::text AS date, unit_cost_bs, official_rate_bs, parallel_rate_bs, updated_at
        FROM daily_cost_settings
        WHERE 1 = 1
          ${!dateFrom && !dateTo ? sql`AND date >= ((NOW() AT TIME ZONE ${APP_TZ})::date - INTERVAL '29 days')::date` : sql``}
          ${dateFrom ? sql`AND date >= ${dateFrom}::date` : sql``}
          ${dateTo ? sql`AND date <= ${dateTo}::date` : sql``}
        ORDER BY date DESC
      `);

      const result = (rows?.rows ?? []).map((row: any) => mapDailyCostSettingRow(row));
      res.json(result);
    } catch (error) {
      console.error("Error fetching daily cost settings:", error);
      res.status(500).json({ message: "Error fetching daily cost settings" });
    }
  });

  app.put("/api/daily-cost-settings/:date", requireAdmin, async (req, res) => {
    try {
      await ensureDailyCostSettingsTableExists();
      const date = String(req.params.date || "").trim();
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
      if (!dateRegex.test(date)) {
        return res.status(400).json({ message: "Invalid date format. Use YYYY-MM-DD" });
      }

      const parsed = dailyCostSettingsUpdateSchema.parse(req.body);
      const updated: any = await db.execute(sql`
        INSERT INTO daily_cost_settings (date, unit_cost_bs, official_rate_bs, parallel_rate_bs)
        VALUES (${date}::date, ${parsed.unitCostBs}, ${parsed.officialRateBs}, ${parsed.parallelRateBs})
        ON CONFLICT (date)
        DO UPDATE SET
          unit_cost_bs = EXCLUDED.unit_cost_bs,
          official_rate_bs = EXCLUDED.official_rate_bs,
          parallel_rate_bs = EXCLUDED.parallel_rate_bs,
          updated_at = NOW()
        RETURNING date::text AS date, unit_cost_bs, official_rate_bs, parallel_rate_bs, updated_at
      `);
      res.json(mapDailyCostSettingRow(updated.rows[0]));
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid daily cost settings data", errors: error.errors });
      }
      console.error("Error updating daily cost settings:", error);
      res.status(500).json({ message: "Error updating daily cost settings" });
    }
  });

  // Agent message stats + inbound chats + estimated cost by daily settings
  app.get("/api/agent-stats", requireAuth, async (req, res) => {
    try {
      await ensureDailyCostSettingsTableExists();

      const dateFrom = typeof req.query.dateFrom === "string" ? req.query.dateFrom.trim() : "";
      const dateTo = typeof req.query.dateTo === "string" ? req.query.dateTo.trim() : "";
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
      if (dateFrom && !dateRegex.test(dateFrom)) {
        return res.status(400).json({ message: "Invalid dateFrom format. Use YYYY-MM-DD" });
      }
      if (dateTo && !dateRegex.test(dateTo)) {
        return res.status(400).json({ message: "Invalid dateTo format. Use YYYY-MM-DD" });
      }
      if (dateFrom && dateTo && dateFrom > dateTo) {
        return res.status(400).json({ message: "dateFrom must be before or equal to dateTo" });
      }

      const dayExpression = sql`
        DATE(
          COALESCE(
            CASE
              WHEN m.timestamp ~ '^[0-9]+$' THEN to_timestamp(m.timestamp::double precision)
              ELSE NULL
            END,
            m.created_at
          ) AT TIME ZONE ${APP_TZ}
        )
      `;

      const rows: any = await db.execute(sql`
        WITH stats AS (
          SELECT
            a.id AS agent_id,
            a.name AS agent_name,
            ${dayExpression} AS date,
            COUNT(*) FILTER (WHERE m.direction IN ('in', 'incoming')) AS incoming,
            COUNT(*) FILTER (WHERE m.direction IN ('out', 'outgoing')) AS outgoing,
            COUNT(DISTINCT m.conversation_id) FILTER (WHERE m.direction IN ('in', 'incoming')) AS inbound_chats
          FROM messages m
          JOIN conversations c ON m.conversation_id = c.id
          JOIN agents a ON c.assigned_agent_id = a.id
          WHERE 1 = 1
            ${!dateFrom && !dateTo ? sql`AND ${dayExpression} >= ((NOW() AT TIME ZONE ${APP_TZ})::date - INTERVAL '29 days')::date` : sql``}
            ${dateFrom ? sql`AND ${dayExpression} >= ${dateFrom}::date` : sql``}
            ${dateTo ? sql`AND ${dayExpression} <= ${dateTo}::date` : sql``}
          GROUP BY a.id, a.name, ${dayExpression}
        )
        SELECT
          s.agent_id,
          s.agent_name,
          s.date::text AS date,
          s.incoming,
          s.outgoing,
          s.inbound_chats,
          dcs.unit_cost_bs,
          dcs.official_rate_bs,
          dcs.parallel_rate_bs,
          CASE
            WHEN dcs.unit_cost_bs IS NULL THEN NULL
            ELSE s.inbound_chats * dcs.unit_cost_bs
          END AS base_cost_bs,
          CASE
            WHEN dcs.unit_cost_bs IS NULL OR dcs.official_rate_bs <= 0 THEN NULL
            ELSE (s.inbound_chats * dcs.unit_cost_bs) / dcs.official_rate_bs
          END AS usd_cost,
          CASE
            WHEN dcs.unit_cost_bs IS NULL OR dcs.official_rate_bs <= 0 OR dcs.parallel_rate_bs <= 0 THEN NULL
            ELSE ((s.inbound_chats * dcs.unit_cost_bs) / dcs.official_rate_bs) * dcs.parallel_rate_bs
          END AS parallel_cost_bs
        FROM stats s
        LEFT JOIN daily_cost_settings dcs ON dcs.date = s.date
        ORDER BY s.date DESC, s.agent_name
      `);

      const mapped = (rows?.rows ?? []).map((row: any) => ({
        agent_id: Number(row.agent_id),
        agent_name: String(row.agent_name || ""),
        date: String(row.date),
        incoming: Number(row.incoming || 0),
        outgoing: Number(row.outgoing || 0),
        inbound_chats: Number(row.inbound_chats || 0),
        unit_cost_bs: row.unit_cost_bs == null ? null : Number(row.unit_cost_bs),
        official_rate_bs: row.official_rate_bs == null ? null : Number(row.official_rate_bs),
        parallel_rate_bs: row.parallel_rate_bs == null ? null : Number(row.parallel_rate_bs),
        base_cost_bs: row.base_cost_bs == null ? null : Number(row.base_cost_bs),
        usd_cost: row.usd_cost == null ? null : Number(row.usd_cost),
        parallel_cost_bs: row.parallel_cost_bs == null ? null : Number(row.parallel_cost_bs),
      }));

      const session = req.session as any;
      if (session?.role === "agent") {
        const viewerAgentId = Number(session.agentId);
        if (Number.isInteger(viewerAgentId) && viewerAgentId > 0) {
          const allowedAgentIds = await getAllowedAnalyticsAgentIdsForViewer(viewerAgentId);
          return res.json(mapped.filter((r: any) => allowedAgentIds.has(Number(r.agent_id))));
        }
      }
      res.json(mapped);
    } catch (error) {
      console.error("Agent stats error:", error);
      // Safe fallback: avoid breaking user UI due analytics errors
      res.json([]);
    }
  });

  app.post("/api/send-audio", requireAuth, uploadAudio.single("audio"), async (req, res) => {
    try {
      const file = req.file;
      const to = req.body.to;

      if (!file || !to) {
        return res.status(400).json({ message: "Missing audio or recipient" });
      }

      const normalizedMimeType = String(file.mimetype || "").toLowerCase();
      const inferredMimeType = inferAudioMimeType(normalizedMimeType, file.originalname);
      const allowedInputAudioPrefixes = [
        "audio/aac",
        "audio/amr",
        "audio/ogg",
        "audio/mpeg",
        "audio/mp3",
        "audio/mp4",
        "audio/x-m4a",
        "audio/wav",
        "audio/x-wav",
        "audio/webm",
        "audio/3gpp",
      ];
      const hasSupportedMime = allowedInputAudioPrefixes.some((prefix) => inferredMimeType.startsWith(prefix));
      if (!hasSupportedMime) {
        return res.status(400).json({
          message: "Formato no soportado. Usa MP3, M4A, OGG, AAC, AMR o WEBM.",
          error: `MIME detectado: ${inferredMimeType || normalizedMimeType || "desconocido"}`,
        });
      }

      const token = process.env.META_ACCESS_TOKEN;
      const phoneId = process.env.WA_PHONE_NUMBER_ID;
      if (!token || !phoneId) {
        return res.status(500).json({ message: "Missing Meta configuration" });
      }

      let transcodedBuffer: Buffer;
      try {
        transcodedBuffer = await transcodeToWhatsAppAudio(file.buffer);
      } catch (transcodeError: any) {
        console.error("Audio transcode error:", transcodeError?.message || transcodeError);
        return res.status(400).json({
          message: "No se pudo procesar el audio",
          error: transcodeError?.message || "Transcode failed",
        });
      }
      const mimeTypeForMeta = "audio/ogg";
      const uploadFilename = `audio-${Date.now()}.ogg`;

      const FormData = (await import("form-data")).default;
      const formData = new FormData();
      formData.append("file", transcodedBuffer, { filename: uploadFilename, contentType: mimeTypeForMeta });
      formData.append("messaging_product", "whatsapp");
      formData.append("type", mimeTypeForMeta);

      const uploadRes = await axios.post(
        `https://graph.facebook.com/v24.0/${phoneId}/media`,
        formData,
        { headers: { Authorization: `Bearer ${token}`, ...formData.getHeaders() } }
      );
      const mediaId = uploadRes.data.id;

      const formattedTo = to.startsWith('+') ? to : `+${to}`;
      const payload: any = {
        messaging_product: "whatsapp",
        to: formattedTo,
        type: "audio",
        audio: { id: mediaId },
      };

      const waResponse = await axios.post(
        `https://graph.facebook.com/v24.0/${phoneId}/messages`,
        payload,
        { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
      );
      const waMessageId = waResponse.data.messages[0].id;
      const waMessageStatus = waResponse.data.messages[0]?.message_status || null;

      const normalizedTo = to.replace(/^\+/, "");
      let conversation = await storage.getConversationByWaId(normalizedTo);
      if (!conversation) {
        conversation = await storage.createConversation({
          waId: normalizedTo, contactName: normalizedTo,
          lastMessage: "[audio]", lastMessageTimestamp: new Date(),
        });
      } else {
        await storage.updateConversation(conversation.id, {
          lastMessage: "[audio]", lastMessageTimestamp: new Date(),
        });
      }

      await storage.createMessage({
        conversationId: conversation.id, waMessageId,
        direction: "out", type: "audio",
        text: "[audio]",
        mediaId, mimeType: mimeTypeForMeta,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent", rawJson: waResponse.data,
      });

      res.json({ success: true, messageId: waMessageId, messageStatus: waMessageStatus });
    } catch (error: any) {
      const details = error.response?.data?.error?.message || error.response?.data?.message || error.message;
      console.error("Audio upload error:", error.response?.data || error.message);
      res.status(500).json({ message: "Failed to send audio", error: details });
    }
  });

  app.post("/api/send-document", requireAuth, uploadDocument.single("document"), async (req, res) => {
    try {
      const file = req.file;
      const to = req.body.to;
      const caption = req.body.caption || undefined;

      if (!file || !to) {
        return res.status(400).json({ message: "Missing document or recipient" });
      }

      const normalizedMimeType = String(file.mimetype || "").toLowerCase();
      const normalizedFileName = String(file.originalname || "").toLowerCase();
      const isPdf = normalizedMimeType === "application/pdf" || normalizedFileName.endsWith(".pdf");
      if (!isPdf) {
        return res.status(400).json({ message: "Formato no soportado. Solo PDF." });
      }

      const token = process.env.META_ACCESS_TOKEN;
      const phoneId = process.env.WA_PHONE_NUMBER_ID;
      if (!token || !phoneId) {
        return res.status(500).json({ message: "Missing Meta configuration" });
      }

      const safeFileName = file.originalname?.trim() || `documento-${Date.now()}.pdf`;
      const sent = await sendDocumentBufferToWhatsApp(to, file.buffer, safeFileName, caption);
      res.json({ success: true, messageId: sent.waMessageId, messageStatus: sent.waMessageStatus });
    } catch (error: any) {
      const details = error.response?.data?.error?.message || error.response?.data?.message || error.message;
      console.error("Document upload error:", error.response?.data || error.message);
      res.status(500).json({ message: "Failed to send document", error: details });
    }
  });

  // Agent self settings (global AI auto-reply toggle)
  app.get("/api/agents/me/settings", requireAuth, async (req, res) => {
    const session = req.session as any;
    if (session.role !== "agent" || !session.agentId) {
      return res.status(403).json({ message: "Agent access required" });
    }
    const agent = await storage.getAgent(session.agentId);
    if (!agent) return res.status(404).json({ message: "Agent not found" });
    res.json({ isAiAutoReplyEnabled: agent.isAiAutoReplyEnabled !== false });
  });

  app.patch("/api/agents/me/settings", requireAuth, async (req, res) => {
    const session = req.session as any;
    if (session.role !== "agent" || !session.agentId) {
      return res.status(403).json({ message: "Agent access required" });
    }
    const parsed = z.object({ isAiAutoReplyEnabled: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid settings payload" });
    }
    const updated = await storage.updateAgent(session.agentId, {
      isAiAutoReplyEnabled: parsed.data.isAiAutoReplyEnabled,
    });
    res.json({ isAiAutoReplyEnabled: updated.isAiAutoReplyEnabled !== false });
  });

  // Reassign conversation to agent
  app.patch("/api/conversations/:id/assign", requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    const { agentId } = req.body;
    if (agentId) {
      await storage.assignConversationToAgent(id, agentId);
    } else {
      const updated = await storage.updateConversation(id, { assignedAgentId: null });
      res.json(updated);
      return;
    }
    const updated = await storage.getConversation(id);
    res.json(updated);
  });

  // Set conversation label
  app.patch("/api/conversations/:id/label", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const session = req.session as any;
    const rawLabelIds: any[] = Array.isArray(req.body?.labelIds)
      ? req.body.labelIds
      : req.body?.labelId
        ? [req.body.labelId]
        : [];

    const parsedLabelIds: number[] = Array.from(
      new Set(
        rawLabelIds
          .map((labelId: any) => Number(labelId))
          .filter((labelId: number) => Number.isInteger(labelId) && labelId > 0),
      ),
    );

    if (rawLabelIds.length > 0 && parsedLabelIds.length === 0) {
      return res.status(400).json({ message: "Invalid label id" });
    }

    if (parsedLabelIds.length > 2) {
      return res.status(400).json({ message: "Solo se permiten 2 etiquetas por conversacion" });
    }

    for (const labelId of parsedLabelIds) {
      const label = await storage.getLabel(labelId);
      if (!label) {
        return res.status(404).json({ message: "Label not found" });
      }
      const isOwner = session.role === "agent"
        ? label.agentId === session.agentId
        : !label.agentId;
      if (!isOwner) {
        return res.status(403).json({ message: "Forbidden label access" });
      }
    }

    const [firstLabelId, secondLabelId] = parsedLabelIds;
    const updated = await storage.updateConversation(id, {
      labelId: firstLabelId ?? null,
      labelId2: secondLabelId ?? null,
    });
    res.json(updated);
  });

  // Create or update reminder on conversation
  app.patch("/api/conversations/:id/reminder", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const parsed = z.object({
      reminderAt: z.string().datetime().nullable().optional(),
      reminderNote: z.string().max(300).optional().nullable(),
      reminderColor: z.string().regex(/^#([0-9a-fA-F]{6})$/).optional().nullable(),
      reminderDone: z.boolean().optional(),
    }).safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid reminder payload", details: parsed.error.errors });
    }

    const current = await storage.getConversation(id);
    if (!current) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    let reminderAt = current.reminderAt ?? null;
    if (parsed.data.reminderAt !== undefined) {
      reminderAt = parsed.data.reminderAt ? new Date(parsed.data.reminderAt) : null;
    }
    const reminderNote = parsed.data.reminderNote === undefined ? (current.reminderNote ?? null) : (parsed.data.reminderNote?.trim() || null);
    const reminderColor = parsed.data.reminderColor === undefined ? (current.reminderColor ?? null) : (parsed.data.reminderColor || null);
    const reminderDone = parsed.data.reminderDone === undefined ? Boolean(current.reminderDone) : parsed.data.reminderDone;

    if (reminderAt && Number.isNaN(reminderAt.getTime())) {
      return res.status(400).json({ message: "Invalid reminder date" });
    }

    await writeReminderRaw(id, reminderAt, reminderNote, reminderColor, reminderDone);
    const updated = await storage.getConversation(id);
    if (updated) await applyLocalDateTimeStrings([updated]);
    res.json(updated);
  });

  // Delete reminder from conversation
  app.delete("/api/conversations/:id/reminder", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    await writeReminderRaw(id, null, null, null, false);
    const updated = await storage.getConversation(id);
    if (updated) await applyLocalDateTimeStrings([updated]);
    res.json(updated);
  });

  // Toggle pin
  app.patch("/api/conversations/:id/pin", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const { isPinned } = req.body;
    const updated = await storage.updateConversation(id, { isPinned });
    res.json(updated);
  });

  // Update order status with Zod validation
  app.patch("/api/conversations/:id/order-status", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    
    // Validate with Zod schema
    const parsed = updateOrderStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid order status. Must be null, 'pending', 'ready', or 'delivered'", details: parsed.error.errors });
    }
    
    const updated = await storage.updateConversation(id, { orderStatus: parsed.data.orderStatus });
    if (parsed.data.orderStatus === "pending") {
      const prefs = await getPushNotificationPreferences();
      if (prefs.notifyPending) {
        sendPushNotification(
          "Pedido en Proceso",
          `${updated.contactName || updated.waId}: Pedido marcado en proceso`,
          { conversationId: id.toString(), waId: updated.waId, event: "order_pending" },
          getConversationPushOptions(updated),
        );
      }
    } else if (parsed.data.orderStatus === "ready") {
      sendPushNotification(
        "Pedido Listo para Enviar",
        `${updated.contactName || updated.waId}: Pedido listo para despacho`,
        { conversationId: id.toString(), waId: updated.waId, event: "order_ready" },
        getConversationPushOptions(updated),
      );
    } else if (parsed.data.orderStatus === "delivered") {
      sendPushNotification(
        "Pedido Entregado",
        `${updated.contactName || updated.waId}: Pedido marcado como entregado`,
        { conversationId: id.toString(), waId: updated.waId, event: "order_delivered" },
        getConversationPushOptions(updated),
      );
    }
    res.json(updated);
  });

  // Toggle AI for a specific conversation
  app.patch("/api/conversations/:id/ai-toggle", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const { aiDisabled } = req.body;
    
    if (typeof aiDisabled !== 'boolean') {
      return res.status(400).json({ error: "aiDisabled must be a boolean" });
    }
    
    const updated = await storage.updateConversation(id, { aiDisabled });
    res.json(updated);
  });

  // Clear human attention flag
  app.patch("/api/conversations/:id/clear-attention", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const updated = await storage.updateConversation(id, { needsHumanAttention: false });
    res.json(updated);
  });

  // Set kanban column status in one operation (used by drag & drop)
  app.patch("/api/conversations/:id/kanban-status", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const parsed = z.object({ column: z.string().trim().min(1).max(40) }).safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid column" });
    }

    const { column } = parsed.data;
    const SYSTEM_COLUMNS = ["humano", "nuevo", "llamar", "proceso", "listo", "entregado"];
    const isSystem = SYSTEM_COLUMNS.includes(column);
    if (!isSystem) {
      const cols = await storage.getKanbanColumns();
      if (!cols.some((c) => c.key === column)) return res.status(400).json({ error: "Column not found" });
    }
    let updates: Record<string, any>;

    if (column === "humano") {
      updates = { needsHumanAttention: true, shouldCall: false, orderStatus: null, kanbanColumn: null };
    } else if (column === "nuevo") {
      updates = { needsHumanAttention: false, shouldCall: false, orderStatus: null, kanbanColumn: null };
    } else if (column === "llamar") {
      updates = { needsHumanAttention: false, shouldCall: true, orderStatus: null, kanbanColumn: null };
    } else if (column === "proceso") {
      updates = { needsHumanAttention: false, shouldCall: false, orderStatus: "pending", kanbanColumn: null };
    } else if (column === "listo") {
      updates = { needsHumanAttention: false, shouldCall: false, orderStatus: "ready", kanbanColumn: null };
    } else if (column === "entregado") {
      updates = { needsHumanAttention: false, shouldCall: false, orderStatus: "delivered", kanbanColumn: null };
    } else {
      // Columna personalizada
      updates = { needsHumanAttention: false, shouldCall: false, orderStatus: null, kanbanColumn: column };
    }

    const updated = await storage.updateConversation(id, updates);
    if (column === "humano") {
      sendPushNotification(
        "Atencion Humana Requerida",
        `${updated.contactName || updated.waId}: El cliente necesita hablar con un humano`,
        { conversationId: id.toString(), waId: updated.waId, event: "human_attention" },
        getConversationPushOptions(updated),
      );
    } else if (column === "llamar") {
      sendPushNotification(
        "Llamar al Cliente",
        `${updated.contactName || updated.waId}: Marcado para llamada`,
        { conversationId: id.toString(), waId: updated.waId, event: "should_call" },
        getConversationPushOptions(updated),
      );
    } else if (column === "proceso") {
      const prefs = await getPushNotificationPreferences();
      if (prefs.notifyPending) {
        sendPushNotification(
          "Pedido en Proceso",
          `${updated.contactName || updated.waId}: Pedido marcado en proceso`,
          { conversationId: id.toString(), waId: updated.waId, event: "order_pending" },
          getConversationPushOptions(updated),
        );
      }
    } else if (column === "listo") {
      sendPushNotification(
        "Pedido Listo para Enviar",
        `${updated.contactName || updated.waId}: Pedido listo para despacho`,
        { conversationId: id.toString(), waId: updated.waId, event: "order_ready" },
        getConversationPushOptions(updated),
      );
    } else if (column === "entregado") {
      sendPushNotification(
        "Pedido Entregado",
        `${updated.contactName || updated.waId}: Pedido marcado como entregado`,
        { conversationId: id.toString(), waId: updated.waId, event: "order_delivered" },
        getConversationPushOptions(updated),
      );
    }
    res.json(updated);
  });

  // Toggle should call (purchase probability indicator)
  app.patch("/api/conversations/:id/should-call", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const { shouldCall } = req.body;
    const updated = await storage.updateConversation(id, { shouldCall: !!shouldCall });
    res.json(updated);
  });

  app.post("/api/conversations/:id/reengage", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const stage = Number(req.body?.stage) === 1 ? 1 : 2;
    const conv = await storage.getConversation(id);
    if (!conv) return res.status(404).json({ message: "Conversación no encontrada" });
    const settings = await storage.getAiSettings();
    let msg = "";
    let waPrefix = "";
    if (stage === 1) {
      const fixedMsg = (settings as any)?.followUpFixedMessage?.trim() || "";
      const mode = (settings as any)?.followUpMessageMode === "fixed" ? "fixed" : "ai";
      if (mode === "fixed" && fixedMsg) {
        msg = fixedMsg;
      } else {
        const msgs = await storage.getMessages(conv.id);
        const recent = msgs.slice(-10);
        const waitMin = (settings as any)?.followUpMinutes || 20;
        const result = await generateAiResponse(conv.id, `[SISTEMA: Seguimiento manual Stage1 inmediato. Genera UN mensaje corto de reenganche, natural y no invasivo. No saludes de nuevo.]`, recent);
        msg = result?.response?.trim() || fixedMsg || "Hola, quedo atento por si desea que le confirme informacion.";
      }
      waPrefix = `manual_reengage_stage1_${Date.now()}_${conv.id}`;
    } else {
      msg = (settings as any)?.followUpStage2Message?.trim() || "Conoce más de IQeXponencial: www.iqexponencial.com, testimonios en TikTok y testimonios en Facebook";
      waPrefix = `manual_reengage_stage2_${Date.now()}_${conv.id}`;
    }
    if (!msg) return res.status(400).json({ message: "Mensaje de reenganche vacío" });
    try {
      await sendAiResponseToWhatsApp(conv.waId, msg);
      await storage.createMessage({
        conversationId: conv.id,
        waMessageId: waPrefix,
        direction: "out",
        type: "text",
        text: msg,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
      });
      await storage.updateConversation(conv.id, {
        lastMessage: msg,
        lastMessageTimestamp: new Date(),
        lastFollowUpAt: new Date(),
      });
      res.json({ success: true, message: msg, stage });
    } catch (err: any) {
      console.error("[Reengage] manual failed:", err?.message);
      res.status(500).json({ message: err?.message || "Error al enviar reenganche" });
    }
  });

  app.get("/api/admin/otp-preview", requireAdmin, async (_req, res) => {
    const countRes: any = await db.execute(sql`SELECT COUNT(*)::int AS total FROM messages WHERE text LIKE '[%]' AND raw_json IS NOT NULL AND type NOT IN ('image','audio','video','sticker','location','document','interactive','contacts','reaction')`);
    const total = countRes.rows?.[0]?.total ?? countRes[0]?.total ?? 0;
    const sample: any = await db.execute(sql`
      SELECT id, type, text, 
             COALESCE(raw_json->'text'->>'body', raw_json->'button'->>'text', raw_json->'otp'->>'code', left(raw_json::text, 400)) AS decoded
      FROM messages
      WHERE text LIKE '[%]' AND raw_json IS NOT NULL AND type NOT IN ('image','audio','video','sticker','location','document','interactive','contacts','reaction')
      ORDER BY id DESC LIMIT 5
    `);
    res.json({ total, sample: sample.rows ?? sample });
  });

  app.post("/api/admin/otp-recover", requireAdmin, async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || Number(req.body?.limit) || 20));
    const result: any = await db.execute(sql`
      UPDATE messages
      SET text = COALESCE(raw_json->'text'->>'body', raw_json->'button'->>'text', raw_json->'otp'->>'code')
      WHERE id IN (
        SELECT id FROM messages
        WHERE text LIKE '[%]' AND raw_json IS NOT NULL
          AND COALESCE(raw_json->'text'->>'body', raw_json->'button'->>'text', raw_json->'otp'->>'code') IS NOT NULL
          AND type NOT IN ('image','audio','video','sticker','location','document','interactive','contacts','reaction')
        ORDER BY id DESC LIMIT ${limit}
      )
      RETURNING id, text
    `);
    const updated = result.rowCount ?? result.rows?.length ?? 0;
    res.json({ updated, limit });
  });

  // === CITAS: disponibilidad + slots + reserva (KISS, separado de recordatorios) ===
  const VALID_SEDES = ["centro", "norte", "virtual"];
  const normalizeSede = (v: any) => {
    const s = String(v || "centro").toLowerCase();
    return VALID_SEDES.includes(s) ? s : "centro";
  };

  app.get("/api/availabilities", requireAuth, async (_req, res) => {
    const rows: any = await db.execute(sql`SELECT id, agent_id AS "agentId", weekday, start_time AS "startTime", end_time AS "endTime", sede, is_active AS "isActive" FROM agent_availability ORDER BY weekday, start_time`);
    res.json(rows.rows ?? rows);
  });

  app.post("/api/availabilities", requireAdmin, async (req, res) => {
    const parsed = z.object({
      agentId: z.number().nullable().optional(),
      weekday: z.number().min(0).max(6),
      startTime: z.string().regex(/^\d{2}:\d{2}$/),
      endTime: z.string().regex(/^\d{2}:\d{2}$/),
      sede: z.enum(["centro", "norte", "virtual"]).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Datos inválidos", details: parsed.error.errors });
    const { agentId, weekday, startTime, endTime, sede } = parsed.data;
    if (startTime >= endTime) return res.status(400).json({ message: "Hora inicio debe ser menor a fin" });
    const rows: any = await db.execute(sql`
      INSERT INTO agent_availability (agent_id, weekday, start_time, end_time, sede)
      VALUES (${agentId ?? null}, ${weekday}, ${startTime}, ${endTime}, ${sede || "centro"})
      RETURNING id
    `);
    res.json({ success: true, id: rows.rows?.[0]?.id ?? rows[0]?.id });
  });

  app.delete("/api/availabilities/:id", requireAdmin, async (req, res) => {
    await db.execute(sql`DELETE FROM agent_availability WHERE id = ${parseInt(req.params.id)}`);
    res.json({ success: true });
  });

  app.get("/api/slots", requireAuth, async (req, res) => {
    const dateStr = String(req.query.date || "").slice(0, 10);
    const sede = normalizeSede(req.query.sede);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return res.status(400).json({ message: "date YYYY-MM-DD requerida" });
    const day = new Date(dateStr + "T12:00:00");
    if (Number.isNaN(day.getTime())) return res.status(400).json({ message: "Fecha inválida" });
    const weekday = day.getDay();
    const settings = await storage.getAiSettings();
    const capacity = sedeCapacity(settings, sede);
    const avail: any = await db.execute(sql`SELECT start_time AS "startTime", end_time AS "endTime" FROM agent_availability WHERE weekday = ${weekday} AND sede = ${sede} AND is_active IS DISTINCT FROM false`);
    const list = avail.rows ?? avail;
    const dayStart = new Date(dateStr + "T00:00:00");
    const dayEnd = new Date(dateStr + "T23:59:59");
    // Conteo por MISMO inicio, TODOS los canales (cupo compartido), en hora local del server.
    const busy: any = await db.execute(sql`
      SELECT start_at AS "startAt"
      FROM citas
      WHERE estado != 'cancelada'
        AND start_at >= ${dayStart} AND start_at <= ${dayEnd}
    `);
    const keyOf = (dt: Date) =>
      `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}T${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:00`;
    const counts: Record<string, number> = {};
    for (const b of (busy.rows ?? busy)) {
      const k = keyOf(new Date(b.startAt));
      counts[k] = (counts[k] || 0) + 1;
    }
    const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
    const slots: Array<{ startAt: string; endAt: string; sede: string; ocupados: number; capacidad: number; disponible: boolean }> = [];
    for (const a of list) {
      const s = toMin(a.startTime);
      const e = toMin(a.endTime);
      for (let m = s; m + CITA_MINUTES <= e; m += CITA_MINUTES) {
        const st = new Date(day); st.setHours(Math.floor(m / 60), m % 60, 0, 0);
        const en = new Date(st.getTime() + CITA_MINUTES * 60000);
        const ocupados = counts[keyOf(st)] || 0;
        slots.push({ startAt: st.toISOString(), endAt: en.toISOString(), sede, ocupados, capacidad: capacity, disponible: ocupados < capacity });
      }
    }
    res.json({ date: dateStr, sede, slots, capacidad: capacity, tieneDisponibilidad: list.length > 0 });
  });

  // Próximos cupos disponibles (para reservar en 1 tap desde el chat).
  app.get("/api/slots/upcoming", requireAuth, async (req, res) => {
    const sede = normalizeSede(req.query.sede);
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 21);
    const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 40);
    const settings = await storage.getAiSettings();
    const capacity = sedeCapacity(settings, sede);
    const keyOf = (dt: Date) =>
      `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}T${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:00`;
    const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
    const now = Date.now();
    const slots: Array<{ startAt: string; endAt: string; sede: string; ocupados: number; capacidad: number; disponible: boolean }> = [];
    const base = new Date();
    for (let i = 0; i < days && slots.length < limit; i++) {
      const day = new Date(base);
      day.setDate(day.getDate() + i);
      const weekday = day.getDay();
      const avail: any = await db.execute(sql`SELECT start_time AS "startTime", end_time AS "endTime" FROM agent_availability WHERE weekday = ${weekday} AND sede = ${sede} AND is_active IS DISTINCT FROM false`);
      const list = avail.rows ?? avail;
      if (list.length === 0) continue;
      const dayStart = new Date(day); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(day); dayEnd.setHours(23, 59, 59, 999);
      const busy: any = await db.execute(sql`
        SELECT start_at AS "startAt" FROM citas
        WHERE estado != 'cancelada'
          AND start_at >= ${dayStart} AND start_at <= ${dayEnd}
      `);
      const counts: Record<string, number> = {};
      for (const b of (busy.rows ?? busy)) {
        const k = keyOf(new Date(b.startAt));
        counts[k] = (counts[k] || 0) + 1;
      }
      for (const a of list) {
        const s = toMin(a.startTime);
        const e = toMin(a.endTime);
        for (let m = s; m + CITA_MINUTES <= e; m += CITA_MINUTES) {
          const st = new Date(day); st.setHours(Math.floor(m / 60), m % 60, 0, 0);
          if (st.getTime() < now) continue;
          const ocupados = counts[keyOf(st)] || 0;
          if (ocupados >= capacity) continue;
          const en = new Date(st.getTime() + CITA_MINUTES * 60000);
          slots.push({ startAt: st.toISOString(), endAt: en.toISOString(), sede, ocupados, capacidad: capacity, disponible: true });
          if (slots.length >= limit) break;
        }
        if (slots.length >= limit) break;
      }
    }
    res.json({ sede, capacidad: capacity, slots });
  });

  app.get("/api/conversations/:id/cita", requireAuth, async (req, res) => {
    const rows: any = await db.execute(sql`
      SELECT id, sede,
             to_char(start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
             to_char(end_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "endAt",
             estado
      FROM citas
      WHERE conversation_id = ${parseInt(req.params.id)} AND estado != 'cancelada'
      ORDER BY start_at DESC LIMIT 1
    `);
    res.json({ cita: (rows.rows ?? rows)[0] || null });
  });

  app.get("/api/citas", requireAuth, async (req, res) => {
    const dateStr = String(req.query.date || "").slice(0, 10);
    let rows: any;
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      rows = await db.execute(sql`
        SELECT c.id, c.conversation_id AS "conversationId", c.agent_id AS "agentId", c.sede,
               to_char(c.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
               to_char(c.end_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "endAt",
               c.estado, c.note, c.kind,
               conv.contact_name AS "contactName", conv.wa_id AS "waId"
        FROM citas c LEFT JOIN conversations conv ON conv.id = c.conversation_id
        WHERE c.start_at >= ${new Date(dateStr + "T00:00:00")} AND c.start_at <= ${new Date(dateStr + "T23:59:59")}
        ORDER BY c.start_at
      `);
    } else {
      rows = await db.execute(sql`
        SELECT c.id, c.conversation_id AS "conversationId", c.agent_id AS "agentId", c.sede,
               to_char(c.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
               to_char(c.end_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "endAt",
               c.estado, c.note, c.kind,
               conv.contact_name AS "contactName", conv.wa_id AS "waId"
        FROM citas c LEFT JOIN conversations conv ON conv.id = c.conversation_id
        WHERE c.start_at >= NOW() - INTERVAL '1 day'
        ORDER BY c.start_at LIMIT 100
      `);
    }
    res.json(rows.rows ?? rows);
  });

  app.post("/api/citas", requireAuth, async (req, res) => {
    const parsed = z.object({
      conversationId: z.number(),
      sede: z.enum(["centro", "norte", "virtual"]).optional(),
      kind: z.enum(["cita", "llamada"]).optional(),
      startAt: z.string().datetime(),
      agentId: z.number().nullable().optional(),
      note: z.string().max(300).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Datos inválidos", details: parsed.error.errors });
    const kind = parsed.data.kind || "cita";
    const sede = parsed.data.sede || "centro";
    const start = new Date(parsed.data.startAt);
    if (Number.isNaN(start.getTime())) return res.status(400).json({ message: "Fecha inválida" });
    const end = new Date(start.getTime() + CITA_MINUTES * 60000);
    const settings = await storage.getAiSettings();
    // Cupo COMPARTIDO por horario (todos los canales y tipos).
    const cap = sharedCitaCapacity(settings);
    const capRows: any = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM citas
      WHERE estado != 'cancelada' AND start_at = ${start}
        AND conversation_id != ${parsed.data.conversationId}
    `);
    const ocupados = (capRows.rows ?? capRows)[0]?.n ?? 0;
    if (ocupados >= cap) return res.status(409).json({ message: `Horario lleno (${ocupados}/${cap})` });
    const conv = await storage.getConversation(parsed.data.conversationId);
    if (!conv) return res.status(404).json({ message: "Conversación no encontrada" });
    // Una cita activa POR CANAL: al reprogramar se cancela solo el mismo canal (permite presencial + virtual).
    if (kind === "llamada") {
      await db.execute(sql`
        UPDATE citas SET estado = 'cancelada'
        WHERE conversation_id = ${parsed.data.conversationId} AND estado != 'cancelada' AND kind = 'llamada'
      `);
    } else {
      await db.execute(sql`
        UPDATE citas SET estado = 'cancelada'
        WHERE conversation_id = ${parsed.data.conversationId} AND estado != 'cancelada' AND kind = 'cita' AND sede = ${sede}
      `);
    }
    const ins: any = await db.execute(sql`
      INSERT INTO citas (conversation_id, agent_id, kind, sede, start_at, end_at, estado, note)
      VALUES (${parsed.data.conversationId}, ${parsed.data.agentId ?? conv.assignedAgentId ?? null}, ${kind}, ${sede}, ${start}, ${end}, 'reservada', ${parsed.data.note?.trim() || null})
      RETURNING id
    `);
    const citaId = ins.rows?.[0]?.id ?? ins[0]?.id;
    const sedeLabel = sede === "virtual" ? "Virtual (videollamada)" : sede === "norte" ? "Norte (Av. Los Cusis #139)" : "Centro (Av. Cochabamba No. 694)";
    await writeReminderRaw(
      conv.id,
      start,
      kind === "llamada"
        ? "LLAMADA"
        : `CITA ${sedeLabel}`,
      null,
      false,
    );
    res.json({ success: true, id: citaId, startAt: start, endAt: end, sede, kind });
  });

  app.patch("/api/citas/:id", requireAuth, async (req, res) => {
    const parsed = z.object({ estado: z.enum(["reservada", "confirmada", "asistio", "cancelada"]) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Estado inválido" });
    await db.execute(sql`UPDATE citas SET estado = ${parsed.data.estado} WHERE id = ${parseInt(req.params.id)}`);
    res.json({ success: true });
  });

  app.delete("/api/citas/:id", requireAuth, async (req, res) => {
    const rows: any = await db.execute(sql`SELECT conversation_id AS "conversationId", start_at AS "startAt" FROM citas WHERE id = ${parseInt(req.params.id)}`);
    const row = (rows.rows ?? rows)[0];
    await db.execute(sql`DELETE FROM citas WHERE id = ${parseInt(req.params.id)}`);
    if (row) {
      const conv = await storage.getConversation(row.conversationId);
      if (conv && conv.reminderAt && new Date(conv.reminderAt).getTime() === new Date(row.startAt).getTime()) {
        await storage.updateConversation(conv.id, { reminderAt: null, reminderNote: null, reminderDone: false, reminderUpdatedAt: null } as any);
      }
    }
    res.json({ success: true });
  });

  // DEV-ONLY: simulate an incoming WhatsApp message so you can see Lexi reply + book in the browser.
  // Disabled unless ENABLE_DEV_SIMULATOR=true (never set in production).
  app.post("/api/dev/simulate-message", requireAuth, async (req, res) => {
    if (process.env.ENABLE_DEV_SIMULATOR !== "true") {
      return res.status(404).json({ message: "Not found" });
    }
    const parsed = z.object({ conversationId: z.number(), message: z.string().min(1).max(1000) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Datos inválidos" });
    const conv = await storage.getConversation(parsed.data.conversationId);
    if (!conv) return res.status(404).json({ message: "Conversación no encontrada" });
    try {
      await storage.createMessage({
        conversationId: conv.id,
        waMessageId: `dev_in_${Date.now()}_${conv.id}`,
        direction: "in",
        type: "text",
        text: parsed.data.message,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "received",
      });
      const recent = await storage.getMessages(conv.id);
      const aiResult = await generateAiResponse(conv.id, parsed.data.message, recent);
      if (!aiResult) return res.json({ response: "(sin respuesta: IA desactivada o proveedor caído)" });
      if (!aiResult.response) return res.json({ response: "(el cliente queda para atención humana)" });
      await storage.createMessage({
        conversationId: conv.id,
        waMessageId: `dev_out_${Date.now()}_${conv.id}`,
        direction: "out",
        type: "text",
        text: aiResult.response,
        timestamp: Math.floor(Date.now() / 1000).toString(),
        status: "sent",
      });
      let citaInfo: any = null;
      if (aiResult.cita) {
        const start = new Date(aiResult.cita.startAt);
        const end = new Date(start.getTime() + CITA_MINUTES * 60000);
        const sede = aiResult.cita.sede;
        const cap = sedeCapacity(await storage.getAiSettings(), sede);
        const ocupados = await countCitasSameStart(sede, start);
        if (ocupados < cap) {
          // Una cita activa POR CANAL: cancela solo la cita previa del mismo canal.
          await db.execute(sql`
            UPDATE citas SET estado = 'cancelada'
            WHERE conversation_id = ${conv.id} AND estado != 'cancelada' AND kind = 'cita' AND sede = ${sede}
          `);
          await db.execute(sql`
            INSERT INTO citas (conversation_id, agent_id, kind, sede, start_at, end_at, estado, note)
            VALUES (${conv.id}, ${conv.assignedAgentId ?? null}, 'cita', ${sede}, ${start}, ${end}, 'reservada', 'Agendada por IA (sim)')
          `);
          const sedeLabel = sede === "virtual" ? "Virtual (videollamada)" : sede === "norte" ? "Norte (Av. Los Cusis #139)" : "Centro (Av. Cochabamba No. 694)";
          await writeReminderRaw(
            conv.id,
            start,
            `CITA ${sedeLabel}`,
            null,
            false,
          );
          citaInfo = { sede, startAt: start.toISOString(), endAt: end.toISOString(), sedeLabel };
        } else {
          citaInfo = { clash: true, sede, startAt: start.toISOString() };
        }
      }
      const simUpdate: any = { lastMessage: aiResult.response, lastMessageTimestamp: new Date(), needsHumanAttention: false, shouldCall: !!aiResult.shouldCall };
      await storage.updateConversation(conv.id, simUpdate);
      if (aiResult.shouldCall && !aiResult.cita && aiResult.callAt) {
        const callDate = new Date(aiResult.callAt);
        if (!Number.isNaN(callDate.getTime())) {
          await writeReminderRaw(
            conv.id,
            callDate,
            "LLAMADA",
            null,
            false,
          );
          const lcap = llamadaCapacity(await storage.getAiSettings());
          const locup = await countLlamadasSameStart(callDate);
          if (locup < lcap) {
            await db.execute(sql`
              INSERT INTO citas (conversation_id, agent_id, kind, sede, start_at, end_at, estado, note)
              VALUES (${conv.id}, ${conv.assignedAgentId ?? null}, 'llamada', 'centro', ${callDate}, ${new Date(callDate.getTime() + CITA_MINUTES * 60000)}, 'reservada', ${"Llamada agendada por IA (sim)"})
            `);
          }
        }
      }
      if (aiResult.cancelar) {
        await db.execute(sql`
          UPDATE citas SET estado = 'cancelada'
          WHERE conversation_id = ${conv.id} AND estado != 'cancelada'
        `);
        await writeReminderRaw(conv.id, null, null, null, false);
        await storage.updateConversation(conv.id, { shouldCall: false } as any);
      }
      res.json({ response: aiResult.response, cita: citaInfo, shouldCall: !!aiResult.shouldCall, callAt: aiResult.callAt ?? null, orderStatus: aiResult.orderStatus ?? null, cancelar: !!aiResult.cancelar });
    } catch (err: any) {
      console.error("[DevSim] error:", err?.message);
      res.status(500).json({ message: err?.message || "Error simulando mensaje" });
    }
  });

  // Get follow-up conversations (those where we sent last message and customer didn't respond)
  app.get("/api/follow-up", requireAuth, async (req, res) => {
    const { timeFilter } = req.query; // 'today', 'yesterday', 'before_yesterday'
    
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const beforeYesterday = new Date(today.getTime() - 48 * 60 * 60 * 1000);

    const normalizedFilter = typeof timeFilter === "string" ? timeFilter : "";
    let rangeStart: Date | null = null;
    let rangeEnd: Date | null = null;

    if (normalizedFilter === "today") {
      rangeStart = today;
    } else if (normalizedFilter === "yesterday") {
      rangeStart = yesterday;
      rangeEnd = today;
    } else if (normalizedFilter === "before_yesterday") {
      rangeStart = beforeYesterday;
      rangeEnd = yesterday;
    }

    const startClause = rangeStart ? sql`AND rm.created_at >= ${rangeStart}` : sql``;
    const endClause = rangeEnd ? sql`AND rm.created_at < ${rangeEnd}` : sql``;

    const result = await db.execute(sql`
      WITH ranked_messages AS (
        SELECT
          m.id,
          m.conversation_id,
          m.body,
          m.created_at,
          m.direction,
          COUNT(*) OVER (PARTITION BY m.conversation_id) AS message_count,
          ROW_NUMBER() OVER (
            PARTITION BY m.conversation_id
            ORDER BY m.created_at DESC, m.id DESC
          ) AS rn
        FROM messages m
      )
      SELECT
        c.id,
        c.wa_id AS "waId",
        c.contact_name AS "contactName",
        c.label_id AS "labelId",
        c.label_id_2 AS "labelId2",
        c.is_pinned AS "isPinned",
        c.order_status AS "orderStatus",
        c.ai_disabled AS "aiDisabled",
        c.needs_human_attention AS "needsHumanAttention",
        c.should_call AS "shouldCall",
        c.last_follow_up_at AS "lastFollowUpAt",
        c.assigned_agent_id AS "assignedAgentId",
        c.last_message AS "lastMessage",
        c.last_message_timestamp AS "lastMessageTimestamp",
        c.updated_at AS "updatedAt",
        rm.message_count AS "messageCount",
        json_build_object(
          'text', rm.body,
          'createdAt', rm.created_at
        ) AS "lastOutboundMessage"
      FROM conversations c
      JOIN ranked_messages rm ON rm.conversation_id = c.id
      WHERE rm.rn = 1
        AND rm.direction = 'out'
        ${startClause}
        ${endClause}
      ORDER BY rm.created_at DESC
    `);

    res.json(result.rows);
  });

  // Analyze purchase probability for a conversation
  app.post("/api/conversations/:id/analyze-purchase", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const conversation = await storage.getConversation(id);
    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    
    const messages = await storage.getMessages(id);
    const settings = await storage.getAiSettings();
    
    if (!settings?.enabled || !process.env.OPENAI_API_KEY) {
      return res.json({ probability: 'unknown', reason: 'AI not configured' });
    }
    
    // Build conversation context for analysis
    const recentMessages = messages.slice(-10).map(m => 
      `${m.direction === 'in' ? 'Cliente' : 'Tu'}: ${m.text || '[media]'}`
    ).join('\n');
    
    try {
      const { OpenAI } = await import('openai');
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        max_tokens: 100,
        messages: [
          {
            role: 'system',
            content: `Analiza esta conversacion y responde SOLO con uno de estos: ALTA, MEDIA, BAJA.
ALTA = cliente mostro interes claro en comprar, pidio precios, pregunto por disponibilidad
MEDIA = cliente tiene interes pero no ha decidido, hizo preguntas generales
BAJA = solo preguntas informativas, sin intencion clara de compra
Responde en formato: PROBABILIDAD|razon breve (max 20 palabras)`
          },
          {
            role: 'user',
            content: recentMessages
          }
        ]
      });
      
      const result = response.choices[0]?.message?.content || 'BAJA|Sin informacion suficiente';
      const [probability, reason] = result.split('|');
      
      const prob = probability?.trim() || 'BAJA';
      const reasoning = reason?.trim() || 'Sin informacion';
      
      // If high probability, mark for calling
      if (prob === 'ALTA') {
        await storage.updateConversation(id, { shouldCall: true });
      }
      
      // Save analysis to history
      await storage.createPurchaseAnalysis({
        conversationId: id,
        probability: prob,
        reasoning: reasoning,
      });
      
      res.json({ 
        probability: prob, 
        reason: reasoning,
        shouldCall: prob === 'ALTA'
      });
    } catch (error: any) {
      console.error('Error analyzing purchase probability:', error);
      res.json({ probability: 'unknown', reason: error.message });
    }
  });

  // Get purchase analysis history for a conversation
  app.get("/api/conversations/:id/purchase-history", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const history = await storage.getPurchaseAnalyses(id);
    res.json(history);
  });

  // Generate follow-up message for a conversation
  app.post("/api/conversations/:id/generate-followup", requireAuth, async (req, res) => {
    const id = parseInt(req.params.id);
    const conversation = await storage.getConversation(id);
    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    
    const messages = await storage.getMessages(id);
    const settings = await storage.getAiSettings();
    
    if (!settings?.enabled || !process.env.OPENAI_API_KEY) {
      return res.json({ message: 'Hola! Como estas? Me gustaria saber si tienes alguna pregunta.' });
    }
    
    const recentMessages = messages.slice(-6).map(m => 
      `${m.direction === 'in' ? 'Cliente' : 'Tu'}: ${m.text || '[media]'}`
    ).join('\n');
    
    try {
      const { OpenAI } = await import('openai');
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        max_tokens: 80,
        messages: [
          {
            role: 'system',
            content: `Genera un mensaje de seguimiento amigable y corto (maximo 2 lineas) para retomar contacto con este cliente.
El mensaje debe ser natural, no invasivo, y relacionado con la conversacion anterior.
NO uses saludos formales. Se directo y amigable.`
          },
          {
            role: 'user',
            content: `Conversacion:\n${recentMessages}\n\nGenera un mensaje de seguimiento:`
          }
        ]
      });
      
      const message = response.choices[0]?.message?.content || 'Hola! Tienes alguna pregunta?';
      res.json({ message: message.trim() });
    } catch (error: any) {
      console.error('Error generating follow-up:', error);
      res.json({ message: 'Hola! Como estas? Me gustaria saber si tienes alguna pregunta.' });
    }
  });

  // Debug endpoint - check configuration
  app.get("/api/debug", requireAuth, async (req, res) => {
    const config = {
      hasMetaToken: !!process.env.META_ACCESS_TOKEN,
      hasPhoneId: !!process.env.WA_PHONE_NUMBER_ID,
      phoneId: process.env.WA_PHONE_NUMBER_ID || "NOT SET",
      hasVerifyToken: !!process.env.WA_VERIFY_TOKEN,
      hasAdminUser: !!process.env.ADMIN_USER,
      hasAdminPass: !!process.env.ADMIN_PASS,
      conversationCount: (await storage.getConversations()).length,
      timestamp: new Date().toISOString(),
    };
    res.json(config);
  });

  app.get("/api/link-preview", requireAuth, async (req, res) => {
    try {
      const rawUrl = String(req.query.url || "").trim();
      if (!rawUrl) {
        return res.status(400).json({ message: "Missing url" });
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(rawUrl);
      } catch {
        return res.status(400).json({ message: "Invalid url" });
      }

      if (!["http:", "https:"].includes(targetUrl.protocol)) {
        return res.status(400).json({ message: "Invalid protocol" });
      }

      const hostname = (targetUrl.hostname || "").toLowerCase();
      if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".local")) {
        return res.status(400).json({ message: "Blocked hostname" });
      }

      try {
        const htmlResponse = await axios.get(targetUrl.toString(), {
          responseType: "text",
          timeout: 8000,
          maxRedirects: 5,
          maxContentLength: 1024 * 1024,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; RyzappLinkPreview/1.0)",
            Accept: "text/html,application/xhtml+xml",
          },
        });

        const html = String(htmlResponse.data || "");
        const imageFromPage = extractOgImageFromHtml(html, targetUrl.toString());
        if (imageFromPage) {
          return res.json({ imageUrl: imageFromPage, source: "page-og" });
        }
      } catch {
        // ignore and try provider fallback
      }

      const imageFromProvider = await fetchOgImageFromProvider(targetUrl.toString());
      if (imageFromProvider) {
        return res.json({ imageUrl: imageFromProvider, source: "provider-og" });
      }

      res.json({ imageUrl: null });
    } catch (error: any) {
      console.error("Link preview error:", error?.message || error);
      res.json({ imageUrl: null });
    }
  });

  // Media Proxy
  app.get("/api/media/:mediaId", requireAuth, async (req, res) => {
    try {
      const mediaId = req.params.mediaId;
      const token = process.env.META_ACCESS_TOKEN;
      
      if (!token) return res.status(500).send("Meta Token missing");

      // 1. Get Media URL
      const urlResponse = await axios.get(`https://graph.facebook.com/v24.0/${mediaId}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      
      const mediaUrl = urlResponse.data.url;

      // 2. Stream the media
      const mediaStream = await axios({
        url: mediaUrl,
        method: 'GET',
        responseType: 'stream',
        headers: { Authorization: `Bearer ${token}` }
      });

      // Forward content type
      res.setHeader('Content-Type', mediaStream.headers['content-type']);
      mediaStream.data.pipe(res);

    } catch (error) {
      console.error("Media fetch error:", error);
      res.status(404).send("Media not found");
    }
  });

  // === AI AGENT ROUTES ===

  // Validation schemas for AI routes
  const aiSettingsUpdateSchema = z.object({
    enabled: z.boolean().optional(),
    systemPrompt: z.string().nullable().optional(),
    catalog: z.string().nullable().optional(),
    maxTokens: z.number().min(50).max(500).optional(),
    temperature: z.number().min(0).max(100).optional(),
    aiProvider: z.enum(["openai", "gemini", "deepseek"]).optional(),
    model: z.string().optional(),
    maxPromptChars: z.number().min(500).max(60000).optional(),
    conversationHistory: z.number().min(1).max(20).optional(),
    audioResponseEnabled: z.boolean().optional(),
    audioMode: z.enum(["all", "first", "until_second"]).optional(),
    audioVoice: z.string().optional(),
    ttsProvider: z.enum(["openai", "elevenlabs", "fish"]).optional(),
    elevenlabsVoiceId: z.string().optional(),
    fishVoiceId: z.string().optional(),
    fishApiKey: z.string().nullable().optional(),
    ttsSpeed: z.number().min(25).max(400).optional(),
    ttsExpression: z.number().min(0).max(100).optional(),
    ttsInstructions: z.string().nullable().optional(),
    learningMode: z.boolean().optional(),
    followUpEnabled: z.boolean().optional(),
    followUpMinutes: z.number().min(5).max(60).optional(),
    followUpCheckIntervalMinutes: z.number().min(1).max(60).optional(),
    followUpBatchSize: z.number().min(1).max(100).optional(),
    followUpMessageMode: z.enum(["ai", "fixed"]).optional(),
    followUpFixedMessage: z.string().nullable().optional(),
    followUpStage2Enabled: z.boolean().optional(),
    followUpStage2Message: z.string().nullable().optional(),
    followUpStage2Hours: z.number().min(1).max(6).optional(),
    citaCapacityCentro: z.number().min(1).max(50).optional(),
    citaCapacityNorte: z.number().min(1).max(50).optional(),
    llamadaCapacity: z.number().min(1).max(50).optional(),
    citaCapacity: z.number().min(1).max(200).optional(),
  });

  const promptProfilesUpdateSchema = z.object({
    primaryPrompt: z.string().max(60000),
    secondaryPrompt: z.string().max(60000),
    activeSlot: z.enum(["primary", "secondary"]),
  });

  const aiTrainingCreateSchema = z.object({
    type: z.enum(["text", "url", "image_url"]),
    title: z.string().max(200).nullable().optional(),
    content: z.string().min(1),
  });
  const ttsPreviewSchema = z.object({
    provider: z.enum(["openai", "elevenlabs", "fish"]),
    voice: z.string().optional(),
    elevenlabsVoiceId: z.string().optional(),
    fishVoiceId: z.string().optional(),
    speed: z.number().min(25).max(400).optional(),
    expression: z.number().min(0).max(100).optional(),
    instructions: z.string().nullable().optional(),
    text: z.string().min(1).max(300).optional(),
  });

  // Get ElevenLabs available voices (user's own + shared Latin American female voices)
  app.get("/api/elevenlabs/voices", requireAuth, async (req, res) => {
    try {
      const apiKey = await getElevenLabsApiKey();
      
      const [userVoicesRes, sharedPopular, sharedTrending, sharedConversational, sharedAndrea] = await Promise.all([
        axios.get("https://api.elevenlabs.io/v1/voices", {
          headers: { "xi-api-key": apiKey }
        }),
        axios.get("https://api.elevenlabs.io/v1/shared-voices", {
          headers: { "xi-api-key": apiKey },
          params: { gender: "female", language: "es", page_size: 100, sort: "usage_character_count_7d" }
        }).catch(() => ({ data: { voices: [] } })),
        axios.get("https://api.elevenlabs.io/v1/shared-voices", {
          headers: { "xi-api-key": apiKey },
          params: { gender: "female", language: "es", page_size: 100, sort: "trending" }
        }).catch(() => ({ data: { voices: [] } })),
        axios.get("https://api.elevenlabs.io/v1/shared-voices", {
          headers: { "xi-api-key": apiKey },
          params: { gender: "female", language: "es", use_cases: "conversational", page_size: 100, sort: "usage_character_count_7d" }
        }).catch(() => ({ data: { voices: [] } })),
        axios.get("https://api.elevenlabs.io/v1/shared-voices", {
          headers: { "xi-api-key": apiKey },
          params: { language: "es", search: "andrea", page_size: 50 }
        }).catch(() => ({ data: { voices: [] } }))
      ]);

      const allSharedRaw = [
        ...(sharedPopular.data.voices || []),
        ...(sharedTrending.data.voices || []),
        ...(sharedConversational.data.voices || []),
        ...(sharedAndrea.data.voices || []),
      ];
      const sharedDeduped = Array.from(new Map(allSharedRaw.map((v: any) => [v.voice_id, v])).values());

      const userVoices = userVoicesRes.data.voices.map((v: any) => ({
        voice_id: v.voice_id,
        name: v.name,
        category: v.category || "user",
        labels: v.labels || {},
        preview_url: v.preview_url,
        source: "library" as const,
      }));

      const seenIds = new Set(userVoices.map((v: any) => v.voice_id));

      const sharedVoices = sharedDeduped
        .filter((v: any) => !seenIds.has(v.voice_id || v.public_owner_id))
        .map((v: any) => ({
          voice_id: v.voice_id,
          name: v.name,
          category: v.category || "shared",
          labels: { accent: v.accent || "latin american", gender: v.gender || "female", use_case: v.use_case || "", description: v.description || "", ...(v.labels || {}) },
          preview_url: v.preview_url,
          source: "shared" as const,
        }));

      res.json([...userVoices, ...sharedVoices]);
    } catch (error: any) {
      console.error("Error fetching ElevenLabs voices:", error.message);
      res.status(500).json({ message: "Error fetching ElevenLabs voices" });
    }
  });

  // Get Fish Audio voices (public Spanish models + user's own models)
  app.get("/api/fish/voices", requireAuth, async (_req, res) => {
    try {
      const apiKey = await getFishApiKey();
      const pageSize = 100;

      const [ownRes, esRes] = await Promise.all([
        axios.get("https://api.fish.audio/model", {
          headers: { Authorization: `Bearer ${apiKey}` },
          params: { page_size: pageSize, page_number: 1, self: true },
          timeout: 20000,
        }).catch((e: any) => ({ data: { items: [] }, error: getFishErrorMessage(e) })),
        axios.get("https://api.fish.audio/model", {
          headers: { Authorization: `Bearer ${apiKey}` },
          params: { page_size: pageSize, page_number: 1, language: "es", sort_by: "task_count" },
          timeout: 20000,
        }).catch((e: any) => ({ data: { items: [] }, error: getFishErrorMessage(e) })),
      ]);

      const mapVoice = (item: any) => {
        const tags: string[] = Array.isArray(item?.tags) ? item.tags : [];
        const description = String(item?.description || "");
        const combined = (tags.join(" ") + " " + description).toLowerCase();

        // Detect gender from tags/description
        let gender = "unknown";
        if (/\bmale\b|\bman\b|\bmasculino\b|\bhombre\b|\bmiddle-aged\b|\bold\b/.test(combined)) gender = "male";
        if (/\bfemale\b|\bwoman\b|\bfemenino\b|\bmujer\b|\byoung\b|\bgirl\b/.test(combined)) gender = "female";

        // Detect nationality/accent from description + tags
        const accentMatches = (description + " " + tags.join(" ")).match(
          /\b(latinoameric\w*|latin american|mexican|colombian|argentine?\b|chilean|peruvian|venezuelan|ecuadorian|bolivian|uruguayan|paraguayan|spanish|espanol|spain|andaluz|castilian|caribbean|cuban|dominican|puerto rican)\b/gi
        ) || [];
        const accent = accentMatches.length > 0 ? accentMatches[0] : ((item?.languages || []).join(", ") || "es");

        const languages: string[] = Array.isArray(item?.languages) ? item.languages : [];
        const nationality = accent !== (languages.join(", ") || "es") ? accent : (languages[0] || "es");

        return {
          voice_id: item?._id || "",
          name: item?.title || "Sin nombre",
          source: item?.visibility === "private" ? "library" : "shared" as "library" | "shared",
          labels: {
            description: description || tags.join(", "),
            gender,
            accent,
            nationality,
            languages: languages.join(", "),
            use_case: item?.type || "tts",
          },
          preview_url: item?.samples?.[0]?.audio || null,
        };
      };

      const ownVoices = ((ownRes.data?.items) || []).filter((i: any) => i?.type === "tts" || !i?.type).map(mapVoice);
      const seenIds = new Set(ownVoices.map((v: any) => v.voice_id));
      const sharedVoices = ((esRes.data?.items) || []).filter((i: any) => i?.type === "tts" || !i?.type).filter((i: any) => !seenIds.has(i?._id)).map(mapVoice);

      const totalVoices = ownVoices.length + sharedVoices.length;
      if (totalVoices === 0) {
        const errMsg = (ownRes as any).error || (esRes as any).error || "";
        console.warn("[Fish] No voices returned", errMsg ? { errMsg } : undefined);
      }

      res.json([...ownVoices, ...sharedVoices]);
    } catch (error: any) {
      console.error("Error fetching Fish voices:", error.message);
      res.status(500).json({ message: "Error fetching Fish Audio voices" });
    }
  });

  // Get AI Settings
  app.get("/api/ai/settings", requireAuth, async (req, res) => {
    try {
      const settings = await storage.getAiSettings();
      res.json(settings || { enabled: false, systemPrompt: null, catalog: null });
    } catch (error) {
      console.error("Error fetching AI settings:", error);
      res.status(500).json({ message: "Error fetching AI settings" });
    }
  });

  // Update AI Settings
  app.patch("/api/ai/settings", requirePrimaryAdmin, async (req, res) => {
    try {
      const parsed = aiSettingsUpdateSchema.parse(req.body);
      const updated = await storage.updateAiSettings(parsed);
      res.json(updated);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid settings data", errors: error.errors });
      }
      console.error("Error updating AI settings:", error);
      res.status(500).json({ message: "Error updating AI settings" });
    }
  });

  app.get("/api/ai/prompt-profiles", requireAuth, async (_req, res) => {
    try {
      const profiles = await getPromptProfiles();
      res.json(profiles);
    } catch (error) {
      console.error("Error fetching prompt profiles:", error);
      res.status(500).json({ message: "Error fetching prompt profiles" });
    }
  });

  app.patch("/api/ai/prompt-profiles", requirePrimaryAdmin, async (req, res) => {
    try {
      const parsed = promptProfilesUpdateSchema.parse(req.body);
      await Promise.all([
        upsertPromptProfile(PROMPT_PROFILE_PRIMARY_TITLE, parsed.primaryPrompt),
        upsertPromptProfile(PROMPT_PROFILE_SECONDARY_TITLE, parsed.secondaryPrompt),
        upsertPromptProfile(PROMPT_PROFILE_ACTIVE_TITLE, parsed.activeSlot),
      ]);

      const activePrompt = parsed.activeSlot === "secondary" ? parsed.secondaryPrompt : parsed.primaryPrompt;
      await storage.updateAiSettings({ systemPrompt: activePrompt });

      res.json({
        primaryPrompt: parsed.primaryPrompt,
        secondaryPrompt: parsed.secondaryPrompt,
        activeSlot: parsed.activeSlot,
      });
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid prompt profile data", errors: error.errors });
      }
      console.error("Error updating prompt profiles:", error);
      res.status(500).json({ message: "Error updating prompt profiles" });
    }
  });

  // Get Training Data
  app.get("/api/ai/training", requireAuth, async (req, res) => {
    try {
      const data = await storage.getAiTrainingData();
      res.json(data.filter(item => !isHiddenPromptProfileTitle(item.title)));
    } catch (error) {
      console.error("Error fetching training data:", error);
      res.status(500).json({ message: "Error fetching training data" });
    }
  });

  // Add Training Data
  app.post("/api/ai/training", requirePrimaryAdmin, async (req, res) => {
    try {
      const parsed = aiTrainingCreateSchema.parse(req.body);
      if (isHiddenPromptProfileTitle(parsed.title)) {
        return res.status(400).json({ message: "Reserved training data title" });
      }
      const created = await storage.createAiTrainingData(parsed);
      res.json(created);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid training data", errors: error.errors });
      }
      console.error("Error creating training data:", error);
      res.status(500).json({ message: "Error creating training data" });
    }
  });

  // Update Training Data
  app.patch("/api/ai/training/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const parsed = aiTrainingCreateSchema.partial().parse(req.body);
      if (isHiddenPromptProfileTitle(parsed.title)) {
        return res.status(400).json({ message: "Reserved training data title" });
      }
      const updated = await storage.updateAiTrainingData(parseInt(req.params.id), parsed);
      res.json(updated);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid training data", errors: error.errors });
      }
      console.error("Error updating training data:", error);
      res.status(500).json({ message: "Error updating training data" });
    }
  });

  // Delete Training Data
  app.delete("/api/ai/training/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      await storage.deleteAiTrainingData(parseInt(req.params.id));
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting training data:", error);
      res.status(500).json({ message: "Error deleting training data" });
    }
  });

  // Get AI Logs
  app.get("/api/ai/logs", requireAuth, async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const logs = await storage.getAiLogs(limit);
      res.json(logs);
    } catch (error) {
      console.error("Error fetching AI logs:", error);
      res.status(500).json({ message: "Error fetching AI logs" });
    }
  });

  // Get push notification logs
  app.get("/api/push-logs", requireAuth, async (req, res) => {
    res.json(pushLogs);
  });

  // Get WhatsApp delivery status logs (includes failed reasons when provided by Meta)
  app.get("/api/wa-status-logs", requireAuth, async (_req, res) => {
    res.json(waStatusLogs);
  });

  app.post("/api/tts/preview", requireAuth, async (req, res) => {
    try {
      const parsed = ttsPreviewSchema.parse(req.body);
      const previewText =
        parsed.text?.trim() ||
        "Hola, esta es una prueba de voz para tu CRM de WhatsApp.";
      const voice = parsed.voice || "nova";
      const settings = await storage.getAiSettings();
      const options: TtsOptions = {
        provider: parsed.provider,
        elevenlabsVoiceId: parsed.elevenlabsVoiceId,
        fishVoiceId: parsed.fishVoiceId,
        fishApiKey: parsed.fishVoiceId ? settings?.fishApiKey || undefined : undefined,
        speed: parsed.speed ? parsed.speed / 100 : 1.0,
        expression: parsed.expression,
        instructions: parsed.instructions ?? null,
      };
      const generated = await generateTtsAudioBuffer(previewText, voice, options, "preview");
      res.setHeader("Content-Type", generated.contentType);
      res.setHeader("Cache-Control", "no-store");
      res.send(generated.audioBuffer);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid preview payload", errors: error.errors });
      }
      const details = error?.message || getElevenLabsErrorMessage(error);
      console.error("Error generating TTS preview:", details);
      res.status(500).json({ message: "Error generating TTS preview", details });
    }
  });

  const pushSettingsUpdateSchema = z.object({
    notifyNewMessages: z.boolean().optional(),
    notifyPending: z.boolean().optional(),
    reminderLeadMinutes: z.array(z.number().int().min(1).max(1440)).max(8).optional(),
  });

  app.get("/api/push-settings", requireAuth, async (_req, res) => {
    try {
      const settings = await getPushNotificationPreferences();
      res.json(settings);
    } catch (error) {
      console.error("Error fetching push settings:", error);
      res.status(500).json({ message: "Error fetching push settings" });
    }
  });

  app.patch("/api/push-settings", requireAuth, async (req, res) => {
    try {
      const parsed = pushSettingsUpdateSchema.parse(req.body);
      const current = await getPushNotificationPreferences();
      const next: PushNotificationPreferences = {
        notifyNewMessages: parsed.notifyNewMessages ?? current.notifyNewMessages,
        notifyPending: parsed.notifyPending ?? current.notifyPending,
        reminderLeadMinutes: parsed.reminderLeadMinutes ?? current.reminderLeadMinutes,
      };
      const updated = await updatePushNotificationPreferences(next);
      res.json(updated);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid push settings data", errors: error.errors });
      }
      console.error("Error updating push settings:", error);
      res.status(500).json({ message: "Error updating push settings" });
    }
  });

  // === LEARNED RULES ROUTES ===

  // Get all learned rules
  app.get("/api/ai/rules", requireAuth, async (req, res) => {
    try {
      const rules = await storage.getLearnedRules();
      res.json(rules);
    } catch (error) {
      console.error("Error fetching learned rules:", error);
      res.status(500).json({ message: "Error fetching learned rules" });
    }
  });

  // Create learned rule
  app.post("/api/ai/rules", requirePrimaryAdmin, async (req, res) => {
    try {
      const { rule, learnedFrom, conversationId } = req.body;
      if (!rule) {
        return res.status(400).json({ message: "La regla es requerida" });
      }
      const created = await storage.createLearnedRule({
        rule,
        learnedFrom: learnedFrom || null,
        conversationId: conversationId || null,
        isActive: true,
      });
      res.json(created);
    } catch (error) {
      console.error("Error creating learned rule:", error);
      res.status(500).json({ message: "Error creating learned rule" });
    }
  });

  // Update learned rule
  app.patch("/api/ai/rules/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { rule, isActive } = req.body;
      const updated = await storage.updateLearnedRule(id, { rule, isActive });
      res.json(updated);
    } catch (error) {
      console.error("Error updating learned rule:", error);
      res.status(500).json({ message: "Error updating learned rule" });
    }
  });

  // Delete learned rule
  app.delete("/api/ai/rules/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      await storage.deleteLearnedRule(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting learned rule:", error);
      res.status(500).json({ message: "Error deleting learned rule" });
    }
  });

  // Learn from conversation - AI analyzes and suggests a rule
  app.post("/api/ai/learn", requireAuth, async (req, res) => {
    try {
      const { conversationId, focus, messageCount } = req.body;
      
      if (!conversationId) {
        return res.status(400).json({ message: "conversationId es requerido" });
      }

      const conversation = await storage.getConversation(conversationId);
      if (!conversation) {
        return res.status(404).json({ message: "Conversacion no encontrada" });
      }

      const messages = await storage.getMessages(conversationId);
      const recentMessages = messages.slice(-(messageCount || 10));

      if (recentMessages.length === 0) {
        return res.status(400).json({ message: "No hay mensajes para analizar" });
      }

      const conversationText = recentMessages.map(m => 
        `${m.direction === 'in' ? 'Cliente' : 'Agente'}: ${m.text || `[${m.type}]`}`
      ).join('\n');

      const focusPrompt = focus 
        ? `Enfocate especificamente en: ${focus}`
        : 'Identifica la leccion o estrategia mas importante';

      const prompt = `Analiza esta conversacion de ventas por WhatsApp y extrae UNA regla o estrategia que se pueda aplicar en futuras conversaciones.

${focusPrompt}

CONVERSACION:
${conversationText}

Responde SOLO con la regla/estrategia en formato: "Cuando [situacion], entonces [accion/respuesta]"
Maximo 2 lineas. Se especifico y practico.`;

      const openai = new (await import('openai')).default({
        apiKey: process.env.OPENAI_API_KEY,
      });

      const completion = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 150,
        temperature: 0.3,
      });

      const suggestedRule = completion.choices[0]?.message?.content?.trim() || "";

      res.json({
        suggestedRule,
        tokensUsed: completion.usage?.total_tokens || 0,
        conversationId,
      });
    } catch (error: any) {
      console.error("Error learning from conversation:", error);
      res.status(500).json({ message: error.message || "Error al analizar conversacion" });
    }
  });

  // === PRODUCTS ROUTES ===

  app.get("/uploads/products/:fileName", async (req, res) => {
    try {
      const requested = String(req.params.fileName || "");
      const safeFileName = path.basename(requested);
      if (!safeFileName || safeFileName !== requested) {
        return res.status(400).send("Nombre de archivo invalido");
      }

      const stored = await getStoredProductImageByFileName(safeFileName);
      if (stored) {
        res.setHeader("Content-Type", stored.mimeType);
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.send(stored.data);
      }

      // Backward compatibility: try old filesystem location if it still exists.
      const legacyPath = path.join(getProductUploadDirectory(), safeFileName);
      if (fs.existsSync(legacyPath)) {
        return res.sendFile(legacyPath);
      }

      return res.status(404).send("Imagen no encontrada");
    } catch (error) {
      console.error("Error serving product image:", error);
      return res.status(500).send("Error interno");
    }
  });

  app.post("/api/products/upload-image", requirePrimaryAdmin, uploadProductImage.single("image"), async (req, res) => {
    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({ message: "No se recibio imagen" });
      }
      if (!file.mimetype?.startsWith("image/")) {
        return res.status(400).json({ message: "El archivo debe ser una imagen" });
      }

      const extension = path.extname(file.originalname || "").toLowerCase() || ".jpg";
      const baseName = sanitizeFilePart(path.basename(file.originalname || "producto", extension)) || "producto";
      const fileName = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}-${baseName}${extension}`;
      await ensureProductImageStorageTableExists();
      await db.execute(sql`
        INSERT INTO product_uploaded_images (file_name, mime_type, data)
        VALUES (${fileName}, ${file.mimetype || "application/octet-stream"}, ${file.buffer})
        ON CONFLICT (file_name) DO UPDATE
        SET mime_type = EXCLUDED.mime_type,
            data = EXCLUDED.data
      `);

      res.json({
        url: `/uploads/products/${fileName}`,
        fileName,
        size: file.size,
        mimeType: file.mimetype,
      });
    } catch (error) {
      console.error("Error uploading product image:", error);
      res.status(500).json({ message: "Error subiendo imagen" });
    }
  });

  // Get all products
  app.get("/api/products", requireAuth, async (req, res) => {
    try {
      await ensureProductImageColumnsExist();
      const products = await storage.getProducts();
      res.json(products);
    } catch (error) {
      console.error("Error fetching products:", error);
      res.status(500).json({ message: "Error fetching products" });
    }
  });

  // Create product
  app.post("/api/products", requirePrimaryAdmin, async (req, res) => {
    try {
      await ensureProductImageColumnsExist();
      const parsed = insertProductSchema.parse(req.body);
      const product = await storage.createProduct(parsed);
      res.json(product);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid product data", errors: error.errors });
      }
      console.error("Error creating product:", error);
      res.status(500).json({ message: "Error creating product" });
    }
  });

  // Update product - require name if provided
  app.patch("/api/products/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      await ensureProductImageColumnsExist();
      const id = parseInt(req.params.id);
      const updateSchema = insertProductSchema.partial().refine(
        (data) => data.name === undefined || (data.name && data.name.length > 0),
        { message: "El nombre no puede estar vacio" }
      );
      const parsed = updateSchema.parse(req.body);
      const product = await storage.updateProduct(id, parsed);
      res.json(product);
    } catch (error: any) {
      if (error.name === "ZodError") {
        return res.status(400).json({ message: "Invalid product data", errors: error.errors });
      }
      console.error("Error updating product:", error);
      res.status(500).json({ message: "Error updating product" });
    }
  });

  // Delete product
  app.delete("/api/products/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      await ensureProductImageColumnsExist();
      const id = parseInt(req.params.id);
      await storage.deleteProduct(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting product:", error);
      res.status(500).json({ message: "Error deleting product" });
    }
  });

  // === AGENT MANAGEMENT (Admin only) ===
  app.get("/api/ad-routing-rules", requireAdmin, async (_req, res) => {
    try {
      const rules = await getAdLeadRoutingRules();
      res.json(rules);
    } catch (error) {
      console.error("Error fetching ad routing rules:", error);
      res.status(500).json({ message: "Error fetching ad routing rules" });
    }
  });

  app.put("/api/ad-routing-rules", requireAdmin, async (req, res) => {
    try {
      const parsed = z.object({
        adId: z.string().min(1).max(120),
        agentIds: z.array(z.number().int().positive()).min(1).max(50),
        isActive: z.boolean().optional(),
      }).parse(req.body);

      const activeAgents = await storage.getActiveAgents();
      const activeAgentIds = new Set(activeAgents.map((a) => a.id));
      const validAgentIds = parsed.agentIds.filter((id) => activeAgentIds.has(id));
      if (validAgentIds.length === 0) {
        return res.status(400).json({ message: "Debe seleccionar al menos un agente activo" });
      }

      const saved = await upsertAdLeadRoutingRule({
        adId: parsed.adId,
        agentIds: validAgentIds,
        isActive: parsed.isActive,
      });
      res.json(saved);
    } catch (error: any) {
      if (error?.name === "ZodError") {
        return res.status(400).json({ message: "Invalid ad routing rule data", errors: error.errors });
      }
      console.error("Error upserting ad routing rule:", error);
      res.status(500).json({ message: "Error saving ad routing rule" });
    }
  });

  app.delete("/api/ad-routing-rules/:id", requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid rule id" });
      }
      await deleteAdLeadRoutingRule(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting ad routing rule:", error);
      res.status(500).json({ message: "Error deleting ad routing rule" });
    }
  });

  // === AD BANNERS (ad_id → what the ad says, injected to AI context) ===
  app.get("/api/ad-banners", requireAdmin, async (_req, res) => {
    try {
      const banners = await storage.getAdBanners();
      res.json(banners);
    } catch (error) {
      console.error("Error fetching ad banners:", error);
      res.status(500).json({ message: "Error fetching ad banners" });
    }
  });

  app.post("/api/ad-banners", requirePrimaryAdmin, async (req, res) => {
    try {
      const parsed = z.object({
        adId: z.string().min(1).max(120),
        problemText: z.string().min(1).max(500),
        imageUrl: z.string().max(1000).nullable().optional(),
        segment: z.string().max(40).nullable().optional(),
        isActive: z.boolean().optional(),
      }).parse(req.body);
      const banner = await storage.createAdBanner({
        adId: parsed.adId,
        problemText: parsed.problemText,
        imageUrl: parsed.imageUrl ?? null,
        segment: parsed.segment ?? null,
        isActive: parsed.isActive ?? true,
      });
      res.json(banner);
    } catch (error: any) {
      if (error?.name === "ZodError") {
        return res.status(400).json({ message: "Invalid ad banner data", errors: error.errors });
      }
      console.error("Error creating ad banner:", error);
      res.status(500).json({ message: "Error creating ad banner" });
    }
  });

  app.patch("/api/ad-banners/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid banner id" });
      }
      const parsed = z.object({
        adId: z.string().min(1).max(120).optional(),
        problemText: z.string().min(1).max(500).optional(),
        imageUrl: z.string().max(1000).nullable().optional(),
        segment: z.string().max(40).nullable().optional(),
        isActive: z.boolean().optional(),
      }).parse(req.body);
      const banner = await storage.updateAdBanner(id, {
        adId: parsed.adId,
        problemText: parsed.problemText,
        imageUrl: parsed.imageUrl,
        segment: parsed.segment,
        isActive: parsed.isActive,
      });
      res.json(banner);
    } catch (error: any) {
      if (error?.name === "ZodError") {
        return res.status(400).json({ message: "Invalid ad banner data", errors: error.errors });
      }
      console.error("Error updating ad banner:", error);
      res.status(500).json({ message: "Error updating ad banner" });
    }
  });

  app.delete("/api/ad-banners/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid banner id" });
      }
      await storage.deleteAdBanner(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting ad banner:", error);
      res.status(500).json({ message: "Error deleting ad banner" });
    }
  });

  app.get("/api/analytics-view-permissions", requireAdmin, async (_req, res) => {
    try {
      const permissions = await getAnalyticsViewPermissions();
      res.json(permissions);
    } catch (error) {
      console.error("Error fetching analytics view permissions:", error);
      res.status(500).json({ message: "Error fetching analytics view permissions" });
    }
  });

  app.put("/api/analytics-view-permissions/:viewerAgentId", requireAdmin, async (req, res) => {
    try {
      const viewerAgentId = Number(req.params.viewerAgentId);
      if (!Number.isInteger(viewerAgentId) || viewerAgentId <= 0) {
        return res.status(400).json({ message: "Invalid viewerAgentId" });
      }

      const parsed = z.object({
        visibleAgentIds: z.array(z.number().int().positive()).max(200).default([]),
      }).parse(req.body ?? {});

      const allAgents = await storage.getAgents();
      const allAgentIds = new Set(allAgents.map((a) => Number(a.id)));
      if (!allAgentIds.has(viewerAgentId)) {
        return res.status(404).json({ message: "Viewer agent not found" });
      }

      const validVisibleIds = parseAgentIds(parsed.visibleAgentIds)
        .filter((id) => allAgentIds.has(id) && id !== viewerAgentId);

      const saved = await upsertAnalyticsViewPermission({
        viewerAgentId,
        visibleAgentIds: validVisibleIds,
      });
      res.json(saved);
    } catch (error: any) {
      if (error?.name === "ZodError") {
        return res.status(400).json({ message: "Invalid analytics permissions data", errors: error.errors });
      }
      console.error("Error saving analytics view permissions:", error);
      res.status(500).json({ message: "Error saving analytics view permissions" });
    }
  });

  app.get("/api/agents/ai-column-status", requireAdmin, async (_req, res) => {
    try {
      await ensureAgentAiColumnExists();
      const result = await db.execute(sql`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_name = 'agents'
            AND column_name = 'is_ai_auto_reply_enabled'
        ) AS exists
      `);
      const exists = Boolean((result.rows as any[])[0]?.exists);
      res.json({ exists });
    } catch (error) {
      console.error("Error checking agent AI column status:", error);
      res.status(500).json({ message: "Error checking agent AI column status" });
    }
  });

  const agentsStatsCache = new Map<string, { at: number; data: any[] }>();
  const AGENTS_STATS_TTL_MS = 45 * 1000;

  app.get("/api/agents", requireAdmin, async (req, res) => {
    try {
      await ensureAgentAiColumnExists();
      const dateFrom = typeof req.query.dateFrom === "string" ? req.query.dateFrom.trim() : "";
      const dateTo = typeof req.query.dateTo === "string" ? req.query.dateTo.trim() : "";
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

      if (dateFrom && !dateRegex.test(dateFrom)) {
        return res.status(400).json({ message: "Invalid dateFrom format. Use YYYY-MM-DD" });
      }
      if (dateTo && !dateRegex.test(dateTo)) {
        return res.status(400).json({ message: "Invalid dateTo format. Use YYYY-MM-DD" });
      }
      if (dateFrom && dateTo && dateFrom > dateTo) {
        return res.status(400).json({ message: "dateFrom must be before or equal to dateTo" });
      }

      const cacheKey = `${dateFrom || "all"}|${dateTo || "all"}`;
      const cachedStats = agentsStatsCache.get(cacheKey);
      if (cachedStats && Date.now() - cachedStats.at < AGENTS_STATS_TTL_MS) {
        return res.json(cachedStats.data);
      }

      const dateFilterSql = sql`
        ${dateFrom ? sql`AND DATE(m.created_at AT TIME ZONE ${APP_TZ}) >= ${dateFrom}` : sql``}
        ${dateTo ? sql`AND DATE(m.created_at AT TIME ZONE ${APP_TZ}) <= ${dateTo}` : sql``}
      `;
      const leadDateFilterSql = sql`
        ${dateFrom ? sql`AND DATE(fi.first_inbound_at AT TIME ZONE ${APP_TZ}) >= ${dateFrom}` : sql``}
        ${dateTo ? sql`AND DATE(fi.first_inbound_at AT TIME ZONE ${APP_TZ}) <= ${dateTo}` : sql``}
      `;
      const inboundChatDateFilterSql = sql`
        ${dateFrom
          ? sql`AND DATE(
              COALESCE(
                CASE
                  WHEN m_in.timestamp ~ '^[0-9]+$' THEN to_timestamp(m_in.timestamp::double precision)
                  ELSE NULL
                END,
                m_in.created_at
              ) AT TIME ZONE ${APP_TZ}
            ) >= ${dateFrom}`
          : sql``}
        ${dateTo
          ? sql`AND DATE(
              COALESCE(
                CASE
                  WHEN m_in.timestamp ~ '^[0-9]+$' THEN to_timestamp(m_in.timestamp::double precision)
                  ELSE NULL
                END,
                m_in.created_at
              ) AT TIME ZONE ${APP_TZ}
            ) <= ${dateTo}`
          : sql``}
      `;

      let statsResult;
      try {
        statsResult = await db.execute(sql`
        WITH first_inbound AS (
          SELECT conversation_id, MIN(created_at) AS first_inbound_at
          FROM messages
          WHERE direction = 'in'
          GROUP BY conversation_id
        )
        SELECT
          a.id,
          a.name,
          a.username,
          a.password,
          a.is_active AS "isActive",
          a.is_ai_auto_reply_enabled AS "isAiAutoReplyEnabled",
          a.weight,
          a.created_at AS "createdAt",
          COALESCE(s.assigned_conversations, 0) AS "assignedConversations",
          COALESCE(s.inbound_messages, 0) AS "inboundMessages",
          COALESCE(ic.inbound_chats, 0) AS "inboundChats",
          COALESCE(s.new_leads, 0) AS "newLeads",
          COALESCE(s.should_call_count, 0) AS "shouldCallCount",
          s.last_activity_at AS "lastActivityAt"
        FROM agents a
        LEFT JOIN (
          SELECT
            c.assigned_agent_id AS agent_id,
            COUNT(DISTINCT c.id) AS assigned_conversations,
            COUNT(m.id) FILTER (WHERE m.direction = 'in') AS inbound_messages,
            COUNT(DISTINCT c.id) FILTER (
              WHERE fi.first_inbound_at IS NOT NULL
              ${leadDateFilterSql}
            ) AS new_leads,
            COUNT(DISTINCT c.id) FILTER (WHERE c.should_call = true) AS should_call_count,
            MAX(m.created_at) AS last_activity_at
          FROM conversations c
          LEFT JOIN messages m ON m.conversation_id = c.id
          LEFT JOIN first_inbound fi ON fi.conversation_id = c.id
          WHERE c.assigned_agent_id IS NOT NULL
            ${dateFilterSql}
          GROUP BY c.assigned_agent_id
        ) s ON s.agent_id = a.id
        LEFT JOIN (
          SELECT
            c.assigned_agent_id AS agent_id,
            COUNT(DISTINCT c.id) AS inbound_chats
          FROM conversations c
          WHERE c.assigned_agent_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM messages m_in
              WHERE m_in.conversation_id = c.id
                AND m_in.direction = 'in'
                ${inboundChatDateFilterSql}
            )
          GROUP BY c.assigned_agent_id
        ) ic ON ic.agent_id = a.id
        ORDER BY a.name ASC
      `);
      } catch (error: any) {
        // Backward-compatible fallback if production DB still lacks is_ai_auto_reply_enabled
        if (String(error?.message || "").includes("is_ai_auto_reply_enabled")) {
          statsResult = await db.execute(sql`
            SELECT
              a.id,
              a.name,
              a.username,
              a.password,
              a.is_active AS "isActive",
              true AS "isAiAutoReplyEnabled",
              a.weight,
              a.created_at AS "createdAt",
              COALESCE(s.assigned_conversations, 0) AS "assignedConversations",
              COALESCE(s.inbound_messages, 0) AS "inboundMessages",
              COALESCE(ic.inbound_chats, 0) AS "inboundChats",
              COALESCE(s.new_leads, 0) AS "newLeads",
              COALESCE(s.should_call_count, 0) AS "shouldCallCount",
              s.last_activity_at AS "lastActivityAt"
            FROM agents a
            LEFT JOIN (
              SELECT
                c.assigned_agent_id AS agent_id,
                COUNT(DISTINCT c.id) AS assigned_conversations,
                COUNT(m.id) FILTER (WHERE m.direction = 'in') AS inbound_messages,
                COUNT(DISTINCT c.id) FILTER (
                  WHERE fi.first_inbound_at IS NOT NULL
                  ${leadDateFilterSql}
                ) AS new_leads,
                COUNT(DISTINCT c.id) FILTER (WHERE c.should_call = true) AS should_call_count,
                MAX(m.created_at) AS last_activity_at
              FROM conversations c
              LEFT JOIN messages m ON m.conversation_id = c.id
              LEFT JOIN LATERAL (
                SELECT MIN(m2.created_at) AS first_inbound_at
                FROM messages m2
                WHERE m2.conversation_id = c.id
                  AND m2.direction = 'in'
              ) fi ON true
              WHERE c.assigned_agent_id IS NOT NULL
                ${dateFilterSql}
              GROUP BY c.assigned_agent_id
            ) s ON s.agent_id = a.id
            LEFT JOIN (
              SELECT
                c.assigned_agent_id AS agent_id,
                COUNT(DISTINCT c.id) AS inbound_chats
              FROM conversations c
              WHERE c.assigned_agent_id IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM messages m_in
                  WHERE m_in.conversation_id = c.id
                    AND m_in.direction = 'in'
                    ${inboundChatDateFilterSql}
                )
              GROUP BY c.assigned_agent_id
            ) ic ON ic.agent_id = a.id
            ORDER BY a.name ASC
          `);
        } else {
          throw error;
        }
      }

      const agentsList = statsResult.rows.map((row: any) => ({
        ...row,
        assignedConversations: Number(row.assignedConversations || 0),
        inboundMessages: Number(row.inboundMessages || 0),
        inboundChats: Number(row.inboundChats || 0),
        newLeads: Number(row.newLeads || 0),
        shouldCallCount: Number(row.shouldCallCount || 0),
      }));

      agentsStatsCache.set(cacheKey, { at: Date.now(), data: agentsList });
      res.json(agentsList);
    } catch (error) {
      console.error("Error fetching agents:", error);
      res.status(500).json({ message: "Error fetching agents" });
    }
  });

  app.post("/api/agents", requireAdmin, async (req, res) => {
    try {
      const { name, username, password, weight, isAiAutoReplyEnabled } = req.body;
      if (!name || !username || !password) {
        return res.status(400).json({ message: "Name, username and password are required" });
      }
      const existing = await storage.getAgentByUsername(username);
      const existingSubadmin = await storage.getSubadminByUsername(username);
      if (existing || existingSubadmin) {
        return res.status(400).json({ message: "Username already exists" });
      }
      const agent = await storage.createAgent({
        name,
        username,
        password,
        isActive: true,
        isAiAutoReplyEnabled: typeof isAiAutoReplyEnabled === "boolean" ? isAiAutoReplyEnabled : true,
        weight: weight || 1,
      });
      agentsStatsCache.clear();
      res.json(agent);
    } catch (error) {
      console.error("Error creating agent:", error);
      res.status(500).json({ message: "Error creating agent" });
    }
  });

  app.patch("/api/agents/:id", requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const updates = req.body;
      if (updates.username) {
        const existing = await storage.getAgentByUsername(updates.username);
        const existingSubadmin = await storage.getSubadminByUsername(updates.username);
        if ((existing && existing.id !== id) || existingSubadmin) {
          return res.status(400).json({ message: "Username already exists" });
        }
      }
      const agent = await storage.updateAgent(id, updates);
      agentsStatsCache.clear();
      res.json(agent);
    } catch (error) {
      console.error("Error updating agent:", error);
      res.status(500).json({ message: "Error updating agent" });
    }
  });

  app.delete("/api/agents/:id", requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      await storage.deleteAgent(id);
      agentsStatsCache.clear();
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ message: "Error deleting agent" });
    }
  });

  app.get("/api/subadmins", requirePrimaryAdmin, async (_req, res) => {
    try {
      const subadmins = await storage.getSubadmins();
      res.json(subadmins);
    } catch (error) {
      console.error("Error fetching subadmins:", error);
      res.status(500).json({ message: "Error fetching subadmins" });
    }
  });

  app.post("/api/subadmins", requirePrimaryAdmin, async (req, res) => {
    try {
      const parsed = upsertSubadminSchema.parse(req.body);
      const existing = await storage.getSubadminByUsername(parsed.username);
      const existingAgent = await storage.getAgentByUsername(parsed.username);
      if (existing || existingAgent) {
        return res.status(400).json({ message: "Username already exists" });
      }

      const created = await storage.createSubadmin({
        name: parsed.name,
        username: parsed.username,
        password: parsed.password,
        isActive: parsed.isActive ?? true,
      });
      res.json(created);
    } catch (error) {
      console.error("Error creating subadmin:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message || "Invalid subadmin payload" });
      }
      res.status(500).json({ message: "Error creating subadmin" });
    }
  });

  app.patch("/api/subadmins/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) {
        return res.status(400).json({ message: "Invalid subadmin id" });
      }

      const parsed = updateSubadminSchema.parse(req.body);
      if (parsed.username) {
        const existing = await storage.getSubadminByUsername(parsed.username);
        const existingAgent = await storage.getAgentByUsername(parsed.username);
        if ((existing && existing.id !== id) || existingAgent) {
          return res.status(400).json({ message: "Username already exists" });
        }
      }

      const updated = await storage.updateSubadmin(id, parsed);
      res.json(updated);
    } catch (error) {
      console.error("Error updating subadmin:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message || "Invalid subadmin payload" });
      }
      res.status(500).json({ message: "Error updating subadmin" });
    }
  });

  app.delete("/api/subadmins/:id", requirePrimaryAdmin, async (req, res) => {
    try {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) {
        return res.status(400).json({ message: "Invalid subadmin id" });
      }
      await storage.deleteSubadmin(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting subadmin:", error);
      res.status(500).json({ message: "Error deleting subadmin" });
    }
  });

  // Kanban: nombres personalizados de columnas
  app.get("/api/kanban-labels", requireAuth, async (_req, res) => {
    const labels = await storage.getKanbanLabels();
    res.json(labels);
  });

  app.put("/api/kanban-labels/:key", requireAdmin, async (req, res) => {
    const key = String(req.params.key || "").trim().slice(0, 20);
    const label = String(req.body?.label ?? "").trim().slice(0, 60);
    if (!key || !label) return res.status(400).json({ message: "Datos inválidos" });
    await storage.upsertKanbanLabel(key, label);
    res.json({ success: true, key, label });
  });

  // Columnas del Kanban (sistema + personalizadas)
  const slugifyKey = (text: string) =>
    text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20) || "col";

  app.get("/api/kanban-columns", requireAuth, async (_req, res) => {
    res.json(await storage.getKanbanColumns());
  });

  app.post("/api/kanban-columns", requireAdmin, async (req, res) => {
    const label = String(req.body?.label ?? "").trim().slice(0, 60);
    if (!label) return res.status(400).json({ message: "Nombre requerido" });
    const existing = await storage.getKanbanColumns();
    let key = slugifyKey(label);
    let i = 2;
    while (existing.some((c) => c.key === key)) key = `${slugifyKey(label).slice(0, 17)}_${i++}`;
    const maxSort = existing.reduce((m, c) => Math.max(m, Number(c.sortOrder) || 0), 0);
    await storage.createKanbanColumn(key, label, maxSort + 1);
    res.json({ success: true, key, label });
  });

  app.patch("/api/kanban-columns/:key", requireAdmin, async (req, res) => {
    const key = String(req.params.key || "").trim().slice(0, 20);
    const data: { label?: string; isActive?: boolean; sortOrder?: number } = {};
    if (req.body?.label !== undefined) data.label = String(req.body.label).trim().slice(0, 60);
    if (req.body?.isActive !== undefined) data.isActive = !!req.body.isActive;
    if (req.body?.sortOrder !== undefined) data.sortOrder = Number(req.body.sortOrder) || 0;
    await storage.updateKanbanColumn(key, data);
    res.json({ success: true });
  });

  app.delete("/api/kanban-columns/:key", requireAdmin, async (req, res) => {
    const key = String(req.params.key || "").trim().slice(0, 20);
    await storage.deleteKanbanColumn(key);
    res.json({ success: true });
  });

  // Comentarios internos por conversación
  app.get("/api/conversations/:id/comments", requireAuth, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ message: "Id inválido" });
    const comments = await storage.getComments(id);
    res.json(comments);
  });

  app.post("/api/conversations/:id/comments", requireAuth, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ message: "Id inválido" });
    const text = String(req.body?.text ?? "").trim().slice(0, 2000);
    if (!text) return res.status(400).json({ message: "Comentario vacío" });
    const author = (req.session as any)?.username || "Admin";
    await storage.addComment(id, text, String(author));
    const comments = await storage.getComments(id);
    res.json(comments);
  });

  app.delete("/api/comments/:id", requireAuth, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ message: "Id inválido" });
    await storage.deleteComment(id);
    res.json({ success: true });
  });

  // Data deletion requests - public endpoint (no auth required)
  const deletionRequests: Array<{ id: number; phone: string; reason: string; createdAt: string; status: string }> = [];
  let deletionIdCounter = 1;

  app.post("/api/data-deletion-request", async (req, res) => {
    try {
      const { phone, reason } = req.body;
      if (!phone) return res.status(400).json({ message: "Phone is required" });
      deletionRequests.unshift({
        id: deletionIdCounter++,
        phone,
        reason: reason || "",
        createdAt: new Date().toISOString(),
        status: "pending",
      });
      if (deletionRequests.length > 100) deletionRequests.pop();
      console.log(`[Data Deletion] New request from ${phone}: ${reason || "No reason provided"}`);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ message: "Error processing request" });
    }
  });

  app.get("/api/data-deletion-requests", requireAuth, async (_req, res) => {
    res.json(deletionRequests);
  });

  initFollowUp(sendToWhatsApp, sendAiResponseToWhatsApp);
  setInterval(async () => {
    try {
      await checkAndSendReminderPushes();
    } catch (error) {
      console.error("[ReminderPush] Error:", error);
    }
  }, REMINDER_PUSH_CHECK_INTERVAL_MS);
  console.log("[ReminderPush] Scheduler started (every 1 min)");

  return httpServer;
}
