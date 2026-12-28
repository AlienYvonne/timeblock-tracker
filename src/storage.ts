import { createDefaultAppData, createEmptyDay, DEFAULT_SYNC_ENDPOINT } from "./defaults";
import type { AppData, ColorBlock, DayRecord, SyncConfig, TriggerEvent, TriggerType } from "./types";

const DATA_STORAGE_KEY = "timeblock_app_data_v1";
const SYNC_CONFIG_KEY = "timeblock_sync_config_v1";

export function loadLocalData(): AppData {
  try {
    const raw = localStorage.getItem(DATA_STORAGE_KEY);
    if (!raw) return createDefaultAppData();
    const parsed = JSON.parse(raw) as Partial<AppData>;
    const base = createDefaultAppData();
    return {
      schemaVersion: 1,
      blocks: Array.isArray(parsed.blocks) && parsed.blocks.length > 0 ? parsed.blocks : base.blocks,
      triggerTypes:
        Array.isArray(parsed.triggerTypes) && parsed.triggerTypes.length > 0
          ? parsed.triggerTypes
          : base.triggerTypes,
      days: parsed.days && typeof parsed.days === "object" ? parsed.days : {},
      triggers: Array.isArray(parsed.triggers) ? parsed.triggers : [],
      settings: { ...base.settings, ...(parsed.settings || {}) }
    };
  } catch {
    return createDefaultAppData();
  }
}

export function saveLocalData(data: AppData): void {
  localStorage.setItem(DATA_STORAGE_KEY, JSON.stringify(data));
}

export function loadSyncConfig(): SyncConfig {
  try {
    const raw = localStorage.getItem(SYNC_CONFIG_KEY);
    if (!raw) {
      return {
        endpoint: DEFAULT_SYNC_ENDPOINT,
        syncKey: "",
        lastSyncedVersion: 0,
        lastSyncedAt: 0
      };
    }
    const parsed = JSON.parse(raw) as Partial<SyncConfig>;
    return {
      endpoint: parsed.endpoint || DEFAULT_SYNC_ENDPOINT,
      syncKey: parsed.syncKey || "",
      lastSyncedVersion: parsed.lastSyncedVersion || 0,
      lastSyncedAt: parsed.lastSyncedAt || 0
    };
  } catch {
    return {
      endpoint: DEFAULT_SYNC_ENDPOINT,
      syncKey: "",
      lastSyncedVersion: 0,
      lastSyncedAt: 0
    };
  }
}

export function saveSyncConfig(config: SyncConfig): void {
  localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(config));
}

function mergeById<T extends { id: string; updatedAt: number }>(local: T[], remote: T[]): T[] {
  const map = new Map<string, T>();
  for (const item of local) {
    map.set(item.id, item);
  }
  for (const item of remote) {
    const existing = map.get(item.id);
    if (!existing || (item.updatedAt || 0) >= (existing.updatedAt || 0)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

function mergeDay(local?: DayRecord, remote?: DayRecord): DayRecord {
  if (!local) return remote ? normalizeDay(remote) : createEmptyDay();
  if (!remote) return normalizeDay(local);

  const l = normalizeDay(local);
  const r = normalizeDay(remote);
  const merged = createEmptyDay();

  for (let i = 0; i < 96; i++) {
    const lt = l.slotUpdatedAt[i] || 0;
    const rt = r.slotUpdatedAt[i] || 0;
    if (rt > lt) {
      merged.slots[i] = r.slots[i];
      merged.slotUpdatedAt[i] = rt;
    } else if (lt > rt) {
      merged.slots[i] = l.slots[i];
      merged.slotUpdatedAt[i] = lt;
    } else {
      merged.slots[i] = l.slots[i] ?? r.slots[i];
      merged.slotUpdatedAt[i] = Math.max(lt, rt);
    }
  }

  const allMetaKeys = new Set([...Object.keys(l.slotMeta), ...Object.keys(r.slotMeta)]);
  for (const k of allMetaKeys) {
    const lm = l.slotMeta[k];
    const rm = r.slotMeta[k];
    if (!lm) {
      merged.slotMeta[k] = rm;
    } else if (!rm) {
      merged.slotMeta[k] = lm;
    } else {
      merged.slotMeta[k] = (rm.updatedAt || 0) > (lm.updatedAt || 0) ? rm : lm;
    }
  }

  merged.updatedAt = Math.max(l.updatedAt || 0, r.updatedAt || 0);
  return merged;
}

export function normalizeDay(day?: DayRecord): DayRecord {
  const base = createEmptyDay();
  if (!day) return base;
  for (let i = 0; i < 96; i++) {
    base.slots[i] = day.slots?.[i] ?? null;
    base.slotUpdatedAt[i] = day.slotUpdatedAt?.[i] ?? 0;
  }
  base.slotMeta = day.slotMeta ? { ...day.slotMeta } : {};
  base.updatedAt = day.updatedAt || 0;
  return base;
}

/** Conflict-free LWW merge between local and remote AppData */
export function mergeAppData(local: AppData, remote: AppData): AppData {
  const blocks = mergeById<ColorBlock>(local.blocks || [], remote.blocks || []).sort(
    (a, b) => a.order - b.order
  );
  const triggerTypes = mergeById<TriggerType>(local.triggerTypes || [], remote.triggerTypes || []).sort(
    (a, b) => a.order - b.order
  );
  const triggers = mergeById<TriggerEvent>(local.triggers || [], remote.triggers || []).sort(
    (a, b) => a.timestamp - b.timestamp
  );

  const dayKeys = new Set([...Object.keys(local.days || {}), ...Object.keys(remote.days || {})]);
  const days: Record<string, DayRecord> = {};
  for (const key of dayKeys) {
    days[key] = mergeDay(local.days?.[key], remote.days?.[key]);
  }

  return {
    schemaVersion: 1,
    blocks,
    triggerTypes,
    days,
    triggers,
    settings: { ...remote.settings, ...local.settings }
  };
}

export interface SyncPullResult {
  exists: boolean;
  payload: AppData | null;
  version: number;
  updatedAt: number;
}

export async function pullFromCloud(config: SyncConfig): Promise<SyncPullResult> {
  const url = `${config.endpoint.replace(/\/$/, "")}/api/sync`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "X-Sync-Key": config.syncKey
    }
  });
  if (!res.ok) {
    throw new Error(`云端拉取失败 (${res.status})`);
  }
  return (await res.json()) as SyncPullResult;
}

export interface SyncPushResult {
  mergedData: AppData;
  version: number;
  updatedAt: number;
}

export async function pushToCloud(
  config: SyncConfig,
  localData: AppData
): Promise<SyncPushResult> {
  const url = `${config.endpoint.replace(/\/$/, "")}/api/sync`;

  const attempt = async (dataToSend: AppData, baseVersion: number): Promise<SyncPushResult> => {
    const res = await fetch(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Sync-Key": config.syncKey
      },
      body: JSON.stringify({
        payload: dataToSend,
        baseVersion
      })
    });

    if (res.status === 409) {
      const conflict = (await res.json()) as {
        serverVersion: number;
        serverPayload: AppData;
      };
      const merged = mergeAppData(dataToSend, conflict.serverPayload);
      return attempt(merged, conflict.serverVersion);
    }

    if (!res.ok) {
      throw new Error(`云端同步失败 (${res.status})`);
    }

    const result = (await res.json()) as { version: number; updatedAt: number };
    return {
      mergedData: dataToSend,
      version: result.version,
      updatedAt: result.updatedAt
    };
  };

  return attempt(localData, config.lastSyncedVersion);
}
