import type { AppData, ColorBlock, DayRecord, TriggerType } from "./types";

export const DEFAULT_SYNC_ENDPOINT = "https://timeblock-sync.alienyvonne96.workers.dev";

/** Curated low-saturation stationery palette (14 distinct, calm colors) */
export const COLOR_PALETTE = [
  "#5B8DEF", // 晴空蓝
  "#6BBF8A", // 鼠尾草绿
  "#E69D63", // 暖杏橙
  "#9B82E3", // 薰衣草紫
  "#E57A7A", // 珊瑚红
  "#5AB5B5", // 浅青绿
  "#D9B45B", // 姜黄
  "#C785B8", // 藕粉紫
  "#7C90A6", // 雾霾蓝灰
  "#8FAF6E", // 抹茶绿
  "#D18B72", // 陶土橘
  "#7986CB", // 靛青
  "#A39382", // 燕麦棕
  "#9AA5B1"  // 岩石灰
];

export const TRIGGER_ICON_PRESETS = [
  "📱", "💬", "💧", "☕", "💡", "😮‍💨",
  "🎧", "🚶", "💊", "⚡", "📝", "🔔",
  "🎯", "🍵", "🧠", "✨"
];

export function createDefaultBlocks(now = Date.now()): ColorBlock[] {
  return [
    { id: "blk_sleep", name: "睡眠", color: "#7C90A6", group: "休息恢复", archived: false, order: 0, updatedAt: now },
    { id: "blk_work", name: "深度工作", color: "#5B8DEF", group: "核心产出", archived: false, order: 1, updatedAt: now },
    { id: "blk_learn", name: "学习输入", color: "#9B82E3", group: "自我成长", archived: false, order: 2, updatedAt: now },
    { id: "blk_life", name: "生活琐事", color: "#D9B45B", group: "日常维持", archived: false, order: 3, updatedAt: now },
    { id: "blk_sport", name: "运动健康", color: "#6BBF8A", group: "休息恢复", archived: false, order: 4, updatedAt: now },
    { id: "blk_rest", name: "娱乐放松", color: "#E69D63", group: "休闲消费", archived: false, order: 5, updatedAt: now }
  ];
}

export function createDefaultTriggerTypes(now = Date.now()): TriggerType[] {
  return [
    { id: "trg_phone", name: "刷手机", icon: "📱", color: "#E57A7A", isInterruption: true, archived: false, order: 0, updatedAt: now },
    { id: "trg_interrupt", name: "被打断", icon: "💬", color: "#D18B72", isInterruption: true, archived: false, order: 1, updatedAt: now },
    { id: "trg_drift", name: "走神", icon: "😮‍💨", color: "#C785B8", isInterruption: true, archived: false, order: 2, updatedAt: now },
    { id: "trg_water", name: "喝水", icon: "💧", color: "#5AB5B5", isInterruption: false, archived: false, order: 3, updatedAt: now },
    { id: "trg_coffee", name: "咖啡", icon: "☕", color: "#A39382", isInterruption: false, archived: false, order: 4, updatedAt: now },
    { id: "trg_idea", name: "灵感", icon: "💡", color: "#D9B45B", isInterruption: false, archived: false, order: 5, updatedAt: now }
  ];
}

export function createEmptyDay(): DayRecord {
  return {
    slots: new Array<string | null>(96).fill(null),
    slotMeta: {},
    slotUpdatedAt: new Array<number>(96).fill(0),
    updatedAt: 0
  };
}

export function createDefaultAppData(): AppData {
  const now = Date.now();
  return {
    schemaVersion: 1,
    blocks: createDefaultBlocks(now),
    triggerTypes: createDefaultTriggerTypes(now),
    days: {},
    triggers: [],
    settings: {
      paintMode: "select",
      sleepStartSlot: 92,
      sleepEndSlot: 28,
      brushNotes: {}
    }
  };
}

export function formatDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseDateKey(key: string): Date {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function addDays(dateKey: string, delta: number): string {
  const dt = parseDateKey(dateKey);
  dt.setDate(dt.getDate() + delta);
  return formatDateKey(dt);
}

export function getSlotIndexFromDate(date: Date): number {
  return Math.min(95, Math.max(0, date.getHours() * 4 + Math.floor(date.getMinutes() / 15)));
}

export function formatSlotTime(slotIndex: number): string {
  const totalMinutes = slotIndex * 15;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatClockTime(timestamp: number): string {
  const dt = new Date(timestamp);
  return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
}

export function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  const arr = new Uint8Array(8);
  crypto.getRandomValues(arr);
  const hex = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex}`;
}

export function generateSyncKey(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  return `tb-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}
