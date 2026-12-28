import { addDays, formatDateKey, parseDateKey } from "./defaults";
import type { AppData, ColorBlock, TriggerEvent, TriggerType } from "./types";

export interface CategoryStat {
  id: string;
  name: string;
  color: string;
  slots: number;
  hours: number;
  percentage: number;
  interruptionCount: number;
}

export interface WeekAnalytics {
  dateKeys: string[];
  totalRecordedSlots: number;
  totalPossibleSlots: number;
  blankPercentage: number;
  /** Continuous stretches >= 4 slots (60 minutes) */
  deepBlockCount: number;
  deepBlockHours: number;
  /** Interruptions (Time Confetti) */
  totalTriggers: number;
  interruptionTriggers: number;
  peakInterruptionHour: number | null;
  /** Energy breakdown in hours */
  energyHours: { high: number; neutral: number; low: number };
  byBlock: CategoryStat[];
  byGroup: CategoryStat[];
  triggerCounts: Array<{ type: TriggerType; count: number }>;
  triggersByDaySlot: Map<string, TriggerEvent[]>;
}

/** Return Monday's dateKey for the week containing dateKey */
export function getWeekStart(dateKey: string): string {
  const dt = parseDateKey(dateKey);
  const day = dt.getDay(); // 0=Sun, 1=Mon...
  const diff = day === 0 ? -6 : 1 - day;
  dt.setDate(dt.getDate() + diff);
  return formatDateKey(dt);
}

export function getWeekDateKeys(weekStartKey: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStartKey, i));
}

export function computeWeekAnalytics(data: AppData, weekStartKey: string): WeekAnalytics {
  const dateKeys = getWeekDateKeys(weekStartKey);
  const dateSet = new Set(dateKeys);

  const blockMap = new Map<string, ColorBlock>();
  for (const b of data.blocks) blockMap.set(b.id, b);

  const triggerTypeMap = new Map<string, TriggerType>();
  for (const t of data.triggerTypes) triggerTypeMap.set(t.id, t);

  const triggersByDaySlot = new Map<string, TriggerEvent[]>();
  const triggerCountMap = new Map<string, number>();
  const interruptionByHour = new Array<number>(24).fill(0);

  let totalTriggers = 0;
  let interruptionTriggers = 0;

  for (const ev of data.triggers) {
    if (ev.deleted || !dateSet.has(ev.dateKey)) continue;
    totalTriggers++;
    triggerCountMap.set(ev.typeId, (triggerCountMap.get(ev.typeId) || 0) + 1);

    const k = `${ev.dateKey}:${ev.slotIndex}`;
    const list = triggersByDaySlot.get(k) || [];
    list.push(ev);
    triggersByDaySlot.set(k, list);

    const tType = triggerTypeMap.get(ev.typeId);
    if (tType?.isInterruption) {
      interruptionTriggers++;
      const hour = Math.floor(ev.slotIndex / 4);
      if (hour >= 0 && hour < 24) interruptionByHour[hour]++;
    }
  }

  let peakInterruptionHour: number | null = null;
  let peakVal = 0;
  for (let h = 0; h < 24; h++) {
    if (interruptionByHour[h] > peakVal) {
      peakVal = interruptionByHour[h];
      peakInterruptionHour = h;
    }
  }

  let totalRecordedSlots = 0;
  let deepBlockCount = 0;
  let deepBlockSlots = 0;
  const energySlots = { high: 0, neutral: 0, low: 0 };

  const blockSlotCount = new Map<string, number>();
  const blockInterruptCount = new Map<string, number>();

  for (const dk of dateKeys) {
    const day = data.days[dk];
    if (!day) continue;

    let runBlockId: string | null = null;
    let runLength = 0;

    const flushRun = () => {
      if (runBlockId && runLength >= 4) {
        const blk = blockMap.get(runBlockId);
        // Exclude sleep from "deep active focus blocks" so the metric reflects waking focus
        if (blk && blk.id !== "blk_sleep" && blk.name !== "睡眠") {
          deepBlockCount++;
          deepBlockSlots += runLength;
        }
      }
      runBlockId = null;
      runLength = 0;
    };

    for (let i = 0; i < 96; i++) {
      const bid = day.slots[i];
      if (bid) {
        totalRecordedSlots++;
        blockSlotCount.set(bid, (blockSlotCount.get(bid) || 0) + 1);

        const meta = day.slotMeta?.[String(i)];
        if (meta?.energy) {
          energySlots[meta.energy]++;
        }

        // Count interruptions falling inside this block
        const slotTrigs = triggersByDaySlot.get(`${dk}:${i}`) || [];
        let slotInterrupts = 0;
        for (const ev of slotTrigs) {
          if (triggerTypeMap.get(ev.typeId)?.isInterruption) {
            slotInterrupts++;
          }
        }
        if (slotInterrupts > 0) {
          blockInterruptCount.set(bid, (blockInterruptCount.get(bid) || 0) + slotInterrupts);
        }

        if (bid === runBlockId) {
          runLength++;
        } else {
          flushRun();
          runBlockId = bid;
          runLength = 1;
        }
      } else {
        flushRun();
      }
    }
    flushRun();
  }

  const totalPossibleSlots = 7 * 96;
  const blankPercentage = Math.round(((totalPossibleSlots - totalRecordedSlots) / totalPossibleSlots) * 100);

  const byBlock: CategoryStat[] = [];
  for (const [bid, slots] of blockSlotCount.entries()) {
    const blk = blockMap.get(bid);
    byBlock.push({
      id: bid,
      name: blk?.name || "已删除色块",
      color: blk?.color || "#9AA5B1",
      slots,
      hours: Number((slots * 0.25).toFixed(2)),
      percentage: totalRecordedSlots > 0 ? Math.round((slots / totalRecordedSlots) * 100) : 0,
      interruptionCount: blockInterruptCount.get(bid) || 0
    });
  }
  byBlock.sort((a, b) => b.slots - a.slots);

  // Aggregate by user-defined group (柳比歇夫后期归类整理)
  const groupAcc = new Map<string, { slots: number; color: string; interruptionCount: number }>();
  for (const item of byBlock) {
    const blk = blockMap.get(item.id);
    const groupName = blk?.group?.trim() || "未分组";
    const prev = groupAcc.get(groupName);
    if (prev) {
      prev.slots += item.slots;
      prev.interruptionCount += item.interruptionCount;
    } else {
      groupAcc.set(groupName, {
        slots: item.slots,
        color: item.color,
        interruptionCount: item.interruptionCount
      });
    }
  }

  const byGroup: CategoryStat[] = Array.from(groupAcc.entries())
    .map(([groupName, acc]) => ({
      id: groupName,
      name: groupName,
      color: acc.color,
      slots: acc.slots,
      hours: Number((acc.slots * 0.25).toFixed(2)),
      percentage: totalRecordedSlots > 0 ? Math.round((acc.slots / totalRecordedSlots) * 100) : 0,
      interruptionCount: acc.interruptionCount
    }))
    .sort((a, b) => b.slots - a.slots);

  const triggerCounts = data.triggerTypes
    .map((type) => ({ type, count: triggerCountMap.get(type.id) || 0 }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);

  return {
    dateKeys,
    totalRecordedSlots,
    totalPossibleSlots,
    blankPercentage,
    deepBlockCount,
    deepBlockHours: Number((deepBlockSlots * 0.25).toFixed(1)),
    totalTriggers,
    interruptionTriggers,
    peakInterruptionHour,
    energyHours: {
      high: Number((energySlots.high * 0.25).toFixed(1)),
      neutral: Number((energySlots.neutral * 0.25).toFixed(1)),
      low: Number((energySlots.low * 0.25).toFixed(1))
    },
    byBlock,
    byGroup,
    triggerCounts,
    triggersByDaySlot
  };
}
