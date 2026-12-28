export type EnergyLevel = "high" | "neutral" | "low";

export interface ColorBlock {
  id: string;
  name: string;
  color: string;
  group: string;
  archived: boolean;
  order: number;
  updatedAt: number;
}

export interface TriggerType {
  id: string;
  name: string;
  icon: string;
  color: string;
  isInterruption: boolean;
  archived: boolean;
  order: number;
  updatedAt: number;
}

export interface SlotMeta {
  energy?: EnergyLevel;
  note?: string;
  updatedAt: number;
}

export interface DayRecord {
  /** 96 slots per day (15 minutes each, index 0 = 00:00-00:15, 95 = 23:45-24:00) */
  slots: (string | null)[];
  /** Optional per-slot energy/note metadata keyed by slot index string */
  slotMeta: Record<string, SlotMeta>;
  /** Per-slot last updated timestamp for conflict-free cross-device merging */
  slotUpdatedAt: number[];
  updatedAt: number;
}

export interface TriggerEvent {
  id: string;
  typeId: string;
  timestamp: number;
  dateKey: string;
  slotIndex: number;
  /** True when stamped fuzzily onto a painted color block without needing an exact clock time */
  fuzzy?: boolean;
  note?: string;
  deleted?: boolean;
  updatedAt: number;
}

export interface AppSettings {
  paintMode: "select" | "drag" | "range";
  sleepStartSlot: number; // default 92 (23:00)
  sleepEndSlot: number;   // default 28 (07:00)
  /** Saved paint note per color block ID */
  brushNotes?: Record<string, string>;
}

export interface AppData {
  schemaVersion: number;
  blocks: ColorBlock[];
  triggerTypes: TriggerType[];
  days: Record<string, DayRecord>;
  triggers: TriggerEvent[];
  settings: AppSettings;
}

export interface SyncConfig {
  endpoint: string;
  syncKey: string;
  lastSyncedVersion: number;
  lastSyncedAt: number;
}

export type SyncStatus = "idle" | "syncing" | "synced" | "offline" | "error";
