import "./styles.css";
import { computeWeekAnalytics, getWeekStart } from "./analytics";
import {
  addDays,
  COLOR_PALETTE,
  formatClockTime,
  formatDateKey,
  formatSlotTime,
  generateId,
  generateSyncKey,
  getSlotIndexFromDate,
  parseDateKey,
  TRIGGER_ICON_PRESETS
} from "./defaults";
import {
  loadLocalData,
  loadSyncConfig,
  mergeAppData,
  normalizeDay,
  pullFromCloud,
  pushToCloud,
  saveLocalData,
  saveSyncConfig
} from "./storage";
import type {
  AppData,
  ColorBlock,
  EnergyLevel,
  SyncConfig,
  SyncStatus,
  TriggerEvent,
  TriggerType
} from "./types";

type ActiveTab = "today" | "week" | "organize";

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  timerId?: number;
}

type ModalState =
  | { type: "none" }
  | { type: "slot"; dateKey: string; slotIndex: number }
  | { type: "block"; block?: ColorBlock }
  | { type: "trigger"; triggerType?: TriggerType }
  | { type: "sync" };

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

class TimeBlockApp {
  private root: HTMLElement;
  private data: AppData;
  private syncConfig: SyncConfig;
  private syncStatus: SyncStatus = "idle";
  private syncErrorMsg = "";

  private activeTab: ActiveTab = "today";
  private currentDateKey: string = formatDateKey(new Date());
  private currentWeekStart: string = getWeekStart(formatDateKey(new Date()));
  private analyticsMode: "block" | "group" = "block";

  private selectedBrush: string | "eraser" | "inspect";
  private selectedTriggerId: string | null = null;
  private lastPaintedSlot: { dateKey: string; slotIndex: number } | null = null;
  private rangeAnchorSlot: number | null = null;

  private selectedSlots = new Set<number>();
  private isDraggingSelect = false;
  private selectDragStart: number | null = null;
  private selectDragMoved = false;

  private isDraggingPaint = false;
  private paintedInDrag = new Set<number>();
  private dragPaintStartSlot: number | null = null;
  private dragPaintMoved = false;
  private dragPaintHadSameColor = false;
  private dragPaintPendingSnapshot: AppData | null = null;

  private undoStack: AppData[] = [];
  private modalBackdropPointerDown = false;

  private modal: ModalState = { type: "none" };
  private toast: ToastState | null = null;
  private syncDebounceTimer: number | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.data = loadLocalData();
    this.syncConfig = loadSyncConfig();
    this.selectedBrush = this.getActiveBlocks()[0]?.id || "eraser";

    this.handleUrlPairing();
    this.bindGlobalEvents();
    this.render();

    if (this.syncConfig.syncKey) {
      void this.syncNow(true);
    }
  }

  private handleUrlPairing(): void {
    const params = new URLSearchParams(window.location.search);
    const keyFromUrl = params.get("syncKey")?.trim();
    const endpointFromUrl = params.get("endpoint")?.trim();

    if (keyFromUrl && keyFromUrl.length >= 8) {
      this.syncConfig.syncKey = keyFromUrl;
      if (endpointFromUrl) {
        this.syncConfig.endpoint = endpointFromUrl;
      }
      this.syncConfig.lastSyncedVersion = 0;
      saveSyncConfig(this.syncConfig);

      // Clean URL without reloading
      const cleanUrl = `${window.location.pathname}${window.location.hash}`;
      window.history.replaceState({}, "", cleanUrl);
      this.showToast("已通过配对链接连接云端同步空间");
    }
  }

  private bindGlobalEvents(): void {
    window.addEventListener("pointerup", () => {
      if (this.isDraggingSelect) {
        const startSlot = this.selectDragStart;
        const moved = this.selectDragMoved;
        this.isDraggingSelect = false;
        this.selectDragStart = null;
        this.selectDragMoved = false;

        if (!moved && startSlot !== null) {
          const day = this.ensureDay(this.currentDateKey);
          const isPainted = Boolean(day.slots[startSlot]);
          if (isPainted && this.selectedSlots.size <= 1 && this.selectedSlots.has(startSlot)) {
            this.selectedSlots.clear();
            this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: startSlot };
            this.render();
            return;
          }
        }
        this.render();
        return;
      }

      if (this.isDraggingPaint) {
        const startSlot = this.dragPaintStartSlot;
        const moved = this.dragPaintMoved;
        const hadSameColor = this.dragPaintHadSameColor;
        const pendingSnap = this.dragPaintPendingSnapshot;

        this.isDraggingPaint = false;
        this.paintedInDrag.clear();
        this.dragPaintStartSlot = null;
        this.dragPaintMoved = false;
        this.dragPaintHadSameColor = false;
        this.dragPaintPendingSnapshot = null;

        if (!moved && hadSameColor && startSlot !== null) {
          // Single-click on an already-painted slot with the same color -> open note/detail editor
          this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: startSlot };
          this.render();
          return;
        }

        if (pendingSnap) {
          this.pushUndoSnapshot(pendingSnap);
        }
        this.commitLocalChange();
        this.render();
      }
    });

    window.addEventListener("pointermove", (e) => {
      if (this.isDraggingSelect && this.selectDragStart !== null) {
        const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const slotEl = el?.closest<HTMLElement>("[data-slot-index]");
        if (!slotEl) return;
        const idx = Number(slotEl.dataset.slotIndex);
        if (!Number.isInteger(idx)) return;
        if (idx !== this.selectDragStart) {
          this.selectDragMoved = true;
        }
        const lo = Math.min(this.selectDragStart, idx);
        const hi = Math.max(this.selectDragStart, idx);
        this.selectedSlots.clear();
        for (let i = lo; i <= hi; i++) this.selectedSlots.add(i);
        this.syncSelectionDom();
        return;
      }

      if (!this.isDraggingPaint) return;
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const slotEl = el?.closest<HTMLElement>("[data-slot-index]");
      if (!slotEl) return;
      const idx = Number(slotEl.dataset.slotIndex);
      if (Number.isInteger(idx) && !this.paintedInDrag.has(idx)) {
        this.dragPaintMoved = true;
        this.paintedInDrag.add(idx);
        this.applyBrushToSlot(this.currentDateKey, idx, false);
        this.updateSingleSlotDom(slotEl, idx);
      }
    });

    window.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.syncConfig.syncKey) {
        void this.syncNow(true);
      }
    });

    window.addEventListener("keydown", (e) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        if (this.modal.type === "none") {
          e.preventDefault();
          this.performUndo();
        }
        return;
      }

      if (this.activeTab !== "today" || this.modal.type !== "none") return;

      if (e.key === "Escape") {
        if (this.selectedTriggerId || this.selectedSlots.size > 0 || this.rangeAnchorSlot !== null) {
          this.selectedTriggerId = null;
          this.selectedSlots.clear();
          this.rangeAnchorSlot = null;
          this.render();
        }
        return;
      }

      const num = Number(e.key);
      if (num >= 1 && num <= 9) {
        const activeBlocks = this.getActiveBlocks();
        if (activeBlocks[num - 1]) {
          this.handleBrushSelection(activeBlocks[num - 1].id);
        }
      } else if (e.key === "0" || e.key.toLowerCase() === "e") {
        this.handleBrushSelection("eraser");
      }
    });
  }

  private cloneAppData(src: AppData): AppData {
    return JSON.parse(JSON.stringify(src)) as AppData;
  }

  private pushUndoSnapshot(snapshot?: AppData): void {
    const snap = snapshot || this.cloneAppData(this.data);
    this.undoStack.push(snap);
    if (this.undoStack.length > 40) {
      this.undoStack.shift();
    }
  }

  private performUndo(): void {
    const prev = this.undoStack.pop();
    if (!prev) {
      this.showToast("没有可撤销的操作");
      return;
    }
    this.data = prev;
    this.selectedSlots.clear();
    this.rangeAnchorSlot = null;
    this.commitLocalChange();
    this.showToast("已撤销上一步操作");
  }

  private getBrushNote(blockId: string): string {
    return this.data.settings.brushNotes?.[blockId] || "";
  }

  private setBrushNote(blockId: string, note: string): void {
    if (!this.data.settings.brushNotes) {
      this.data.settings.brushNotes = {};
    }
    this.data.settings.brushNotes[blockId] = note;
    saveLocalData(this.data);
  }

  private syncSelectionDom(): void {
    this.root.querySelectorAll<HTMLElement>("[data-slot-index]").forEach((el) => {
      const idx = Number(el.dataset.slotIndex);
      el.classList.toggle("slot-selected", this.selectedSlots.has(idx));
    });
  }

  private handleBrushSelection(brush: string | "eraser" | "inspect"): void {
    this.selectedTriggerId = null;
    this.rangeAnchorSlot = null;

    // If slots are currently selected, apply the chosen block/eraser immediately!
    if (this.selectedSlots.size > 0 && brush !== "inspect") {
      this.pushUndoSnapshot();
      const prevBrush = this.selectedBrush;
      this.selectedBrush = brush;
      const sorted = Array.from(this.selectedSlots).sort((a, b) => a - b);
      for (const idx of sorted) {
        this.applyBrushToSlot(this.currentDateKey, idx, false);
      }
      this.selectedSlots.clear();
      this.commitLocalChange();
      if (brush === "eraser") {
        this.selectedBrush = prevBrush;
        this.showToast(`已清除 ${sorted.length * 15} 分钟色块`);
      } else {
        const blk = this.getBlockById(brush);
        this.showToast(`已填充 ${sorted.length * 15} 分钟为「${blk?.name || ""}」`);
      }
      return;
    }

    if (this.selectedSlots.size > 0 && brush === "inspect") {
      const first = Math.min(...Array.from(this.selectedSlots));
      this.selectedSlots.clear();
      this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: first };
      this.render();
      return;
    }

    this.selectedBrush = brush;
    this.render();
  }

  private getActiveBlocks(): ColorBlock[] {
    return this.data.blocks.filter((b) => !b.archived).sort((a, b) => a.order - b.order);
  }

  private getActiveTriggerTypes(): TriggerType[] {
    return this.data.triggerTypes.filter((t) => !t.archived).sort((a, b) => a.order - b.order);
  }

  private getBlockById(id: string | null): ColorBlock | undefined {
    if (!id) return undefined;
    return this.data.blocks.find((b) => b.id === id);
  }

  private getTriggerTypeById(id: string): TriggerType | undefined {
    return this.data.triggerTypes.find((t) => t.id === id);
  }

  private ensureDay(dateKey: string) {
    if (!this.data.days[dateKey]) {
      this.data.days[dateKey] = normalizeDay();
    } else {
      this.data.days[dateKey] = normalizeDay(this.data.days[dateKey]);
    }
    return this.data.days[dateKey];
  }

  private commitLocalChange(): void {
    saveLocalData(this.data);
    if (this.syncConfig.syncKey) {
      if (this.syncDebounceTimer) window.clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = window.setTimeout(() => {
        void this.syncNow(false);
      }, 900);
    }
  }

  private async syncNow(pullFirst: boolean): Promise<void> {
    if (!this.syncConfig.syncKey || !this.syncConfig.endpoint) {
      this.syncStatus = "idle";
      this.render();
      return;
    }
    if (!navigator.onLine) {
      this.syncStatus = "offline";
      this.render();
      return;
    }

    this.syncStatus = "syncing";
    this.syncErrorMsg = "";
    this.renderSyncPillOnly();

    try {
      if (pullFirst) {
        const pulled = await pullFromCloud(this.syncConfig);
        if (pulled.exists && pulled.payload) {
          this.data = mergeAppData(this.data, pulled.payload);
          saveLocalData(this.data);
          this.syncConfig.lastSyncedVersion = pulled.version;
          this.syncConfig.lastSyncedAt = pulled.updatedAt;
          saveSyncConfig(this.syncConfig);
        }
      }

      const pushed = await pushToCloud(this.syncConfig, this.data);
      this.data = pushed.mergedData;
      saveLocalData(this.data);
      this.syncConfig.lastSyncedVersion = pushed.version;
      this.syncConfig.lastSyncedAt = pushed.updatedAt;
      saveSyncConfig(this.syncConfig);
      this.syncStatus = "synced";
      this.render();
    } catch (err) {
      this.syncStatus = "error";
      this.syncErrorMsg = err instanceof Error ? err.message : "同步失败";
      this.render();
    }
  }

  private renderSyncPillOnly(): void {
    const pill = this.root.querySelector<HTMLElement>("[data-sync-pill]");
    if (!pill) return;
    pill.innerHTML = this.getSyncPillInner();
  }

  private getSyncPillInner(): string {
    if (!this.syncConfig.syncKey) {
      return `<span class="sync-dot"></span><span>云同步未开启</span>`;
    }
    if (this.syncStatus === "syncing") {
      return `<span class="sync-dot syncing"></span><span>同步中…</span>`;
    }
    if (this.syncStatus === "synced") {
      return `<span class="sync-dot synced"></span><span>已同步</span>`;
    }
    if (this.syncStatus === "offline") {
      return `<span class="sync-dot"></span><span>离线模式</span>`;
    }
    if (this.syncStatus === "error") {
      return `<span class="sync-dot error"></span><span>同步异常</span>`;
    }
    return `<span class="sync-dot"></span><span>云同步</span>`;
  }

  private showToast(message: string, actionLabel?: string, onAction?: () => void): void {
    if (this.toast?.timerId) {
      window.clearTimeout(this.toast.timerId);
    }
    const timerId = window.setTimeout(() => {
      this.toast = null;
      this.render();
    }, 3200);
    this.toast = { message, actionLabel, onAction, timerId };
    this.render();
  }

  private applyBrushToSlot(dateKey: string, slotIndex: number, commit = true): void {
    if (this.selectedBrush === "inspect") return;
    const day = this.ensureDay(dateKey);
    const now = Date.now();
    day.slots[slotIndex] = this.selectedBrush === "eraser" ? null : this.selectedBrush;
    day.slotUpdatedAt[slotIndex] = now;
    day.updatedAt = now;
    if (this.selectedBrush === "eraser") {
      delete day.slotMeta[String(slotIndex)];
    } else {
      const trimmedNote = this.getBrushNote(this.selectedBrush).trim();
      if (trimmedNote) {
        const prevMeta = day.slotMeta[String(slotIndex)];
        day.slotMeta[String(slotIndex)] = {
          ...prevMeta,
          note: trimmedNote,
          updatedAt: now
        };
      }
      this.lastPaintedSlot = { dateKey, slotIndex };
    }
    if (commit) {
      this.commitLocalChange();
    }
  }

  private applyBrushRange(dateKey: string, start: number, end: number): void {
    this.pushUndoSnapshot();
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    for (let i = lo; i <= hi; i++) {
      this.applyBrushToSlot(dateKey, i, false);
    }
    this.commitLocalChange();
  }

  private stampTriggerOnSlot(typeId: string, dateKey: string, slotIndex: number): void {
    const tType = this.getTriggerTypeById(typeId);
    if (!tType) return;

    const day = this.ensureDay(dateKey);
    const bid = day.slots[slotIndex];
    const blk = this.getBlockById(bid);
    if (!blk) {
      this.showToast("请点击已涂色的色块，将瞬发事件添加到该时间段");
      return;
    }

    this.pushUndoSnapshot();
    const now = Date.now();
    const slotBaseDate = parseDateKey(dateKey);
    slotBaseDate.setHours(Math.floor(slotIndex / 4), (slotIndex % 4) * 15, 0, 0);

    const event: TriggerEvent = {
      id: generateId("ev"),
      typeId,
      timestamp: slotBaseDate.getTime(),
      dateKey,
      slotIndex,
      fuzzy: true,
      updatedAt: now
    };

    this.data.triggers.push(event);
    this.commitLocalChange();

    this.showToast(
      `已添加到 ${formatSlotTime(slotIndex)}–${formatSlotTime(slotIndex + 1)}「${blk.name}」· ${tType.icon} ${tType.name}`,
      "撤销",
      () => {
        event.deleted = true;
        event.updatedAt = Date.now();
        this.commitLocalChange();
        this.toast = null;
        this.render();
      }
    );
  }

  private prefillSleep(): void {
    const sleepBlock =
      this.data.blocks.find((b) => b.id === "blk_sleep" && !b.archived) ||
      this.data.blocks.find((b) => b.name.includes("睡") && !b.archived);
    if (!sleepBlock) {
      this.showToast("未找到睡眠色块，请先在色块中添加");
      return;
    }

    const day = this.ensureDay(this.currentDateKey);
    const snap = this.cloneAppData(this.data);
    const now = Date.now();
    // Fill 00:00 - 07:00 (0..27) and 23:00 - 24:00 (92..95) only on empty slots
    let filled = 0;
    for (let i = 0; i < this.data.settings.sleepEndSlot; i++) {
      if (!day.slots[i]) {
        day.slots[i] = sleepBlock.id;
        day.slotUpdatedAt[i] = now;
        filled++;
      }
    }
    for (let i = this.data.settings.sleepStartSlot; i < 96; i++) {
      if (!day.slots[i]) {
        day.slots[i] = sleepBlock.id;
        day.slotUpdatedAt[i] = now;
        filled++;
      }
    }
    if (filled > 0) {
      this.pushUndoSnapshot(snap);
      day.updatedAt = now;
      this.commitLocalChange();
      this.showToast(`已为 ${filled * 15} 分钟空白时段预填「${sleepBlock.name}」`);
    } else {
      this.showToast("默认睡眠时段已有记录，未覆盖");
    }
  }

  private fillUpToNow(): void {
    if (this.selectedBrush === "eraser" || this.selectedBrush === "inspect") {
      this.showToast("请先在底部选择一个色块画笔");
      return;
    }
    const nowSlot = getSlotIndexFromDate(new Date());
    const day = this.ensureDay(this.currentDateKey);
    // Find last filled slot before nowSlot
    let lastFilled = -1;
    for (let i = nowSlot; i >= 0; i--) {
      if (day.slots[i]) {
        lastFilled = i;
        break;
      }
    }
    const start = lastFilled + 1;
    if (start > nowSlot) {
      this.showToast("当前时刻之前已经填满啦");
      return;
    }
    this.applyBrushRange(this.currentDateKey, start, nowSlot);
    const blk = this.getBlockById(this.selectedBrush);
    this.showToast(
      `已填充 ${formatSlotTime(start)}–${formatSlotTime(nowSlot + 1)} 为「${blk?.name || ""}」`
    );
  }

  private updateSingleSlotDom(slotEl: HTMLElement, slotIndex: number): void {
    const day = this.ensureDay(this.currentDateKey);
    const bid = day.slots[slotIndex];
    const blk = this.getBlockById(bid);
    if (blk) {
      slotEl.classList.add("filled");
      slotEl.style.background = blk.color;
    } else {
      slotEl.classList.remove("filled");
      slotEl.style.background = "";
    }
  }

  private getSegmentBounds(dateKey: string, slotIndex: number): { start: number; end: number } {
    const day = this.ensureDay(dateKey);
    const bid = day.slots[slotIndex];
    if (!bid) return { start: slotIndex, end: slotIndex };
    let start = slotIndex;
    let end = slotIndex;
    while (start > 0 && day.slots[start - 1] === bid) start--;
    while (end < 95 && day.slots[end + 1] === bid) end++;
    return { start, end };
  }

  private render(): void {
    const noDock = this.activeTab !== "today";
    this.root.innerHTML = `
      <div class="app-shell ${noDock ? "no-dock" : ""}">
        ${this.renderTopbar()}
        <main class="main">
          ${this.activeTab === "today" ? this.renderTodayView() : ""}
          ${this.activeTab === "week" ? this.renderWeekView() : ""}
          ${this.activeTab === "organize" ? this.renderOrganizeView() : ""}
        </main>
        ${this.activeTab === "today" ? this.renderPaletteDock() : ""}
        ${this.renderModal()}
        ${this.renderToast()}
      </div>
    `;

    this.attachDomListeners();
  }

  private renderTopbar(): string {
    return `
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">
            <span style="background:#5B8DEF"></span>
            <span style="background:#6BBF8A"></span>
            <span style="background:#E69D63"></span>
            <span style="background:#E57A7A;border-radius:50%"></span>
          </div>
          <span>色块时间</span>
        </div>

        <nav class="nav-tabs" aria-label="主导航">
          <button class="nav-tab ${this.activeTab === "today" ? "active" : ""}" data-tab="today">记录</button>
          <button class="nav-tab ${this.activeTab === "week" ? "active" : ""}" data-tab="week">168h全景</button>
          <button class="nav-tab ${this.activeTab === "organize" ? "active" : ""}" data-tab="organize">整理</button>
        </nav>

        <button class="sync-pill" data-open-sync data-sync-pill title="Cloudflare 云端同步">
          ${this.getSyncPillInner()}
        </button>
      </header>
    `;
  }

  private renderTodayView(): string {
    const dt = parseDateKey(this.currentDateKey);
    const isToday = this.currentDateKey === formatDateKey(new Date());
    const dateLabel = `${dt.getMonth() + 1}月${dt.getDate()}日 ${WEEKDAY_CN[dt.getDay()]}${isToday ? " · 今天" : ""}`;

    const day = this.ensureDay(this.currentDateKey);
    const activeTriggers = this.getActiveTriggerTypes();
    const todayEvents = this.data.triggers.filter(
      (ev) => !ev.deleted && ev.dateKey === this.currentDateKey
    );

    const eventsByType = new Map<string, number>();
    const eventsBySlot = new Map<number, TriggerEvent[]>();
    for (const ev of todayEvents) {
      eventsByType.set(ev.typeId, (eventsByType.get(ev.typeId) || 0) + 1);
      const list = eventsBySlot.get(ev.slotIndex) || [];
      list.push(ev);
      eventsBySlot.set(ev.slotIndex, list);
    }

    const filledCount = day.slots.filter(Boolean).length;
    const filledHours = (filledCount * 0.25).toFixed(2).replace(/\.00$/, "");
    const now = new Date();
    const nowSlot = isToday ? getSlotIndexFromDate(now) : -1;
    const nowHour = isToday ? now.getHours() : -1;

    const paintMode = this.data.settings.paintMode;
    const selectedTrigger = this.selectedTriggerId
      ? this.getTriggerTypeById(this.selectedTriggerId)
      : undefined;
    const slotModeClass = selectedTrigger ? "mode-stamp" : `mode-${paintMode}`;

    const rowsHtml = Array.from({ length: 24 }, (_, hour) => {
      const slotsHtml = Array.from({ length: 4 }, (_, q) => {
        const idx = hour * 4 + q;
        const bid = day.slots[idx];
        const blk = this.getBlockById(bid);
        const prevBid = idx > 0 ? day.slots[idx - 1] : null;
        const meta = day.slotMeta[String(idx)];
        const prevMeta = idx > 0 ? day.slotMeta[String(idx - 1)] : undefined;
        const note = meta?.note?.trim() || "";
        const prevNote = prevMeta?.note?.trim() || "";
        const isBlockStart = Boolean(blk && prevBid !== bid);
        const isNoteStart = Boolean(blk && note && (prevBid !== bid || prevNote !== note));
        const energyIcon =
          meta?.energy === "high" ? "⚡" : meta?.energy === "low" ? "🪫" : "";
        const slotTrigs = eventsBySlot.get(idx) || [];
        const trigsHtml = slotTrigs
          .slice(0, 3)
          .map((ev) => {
            const tt = this.getTriggerTypeById(ev.typeId);
            return `<span class="slot-trigger-icon" title="${this.escapeAttr(tt?.name || "")}">${tt?.icon || "•"}</span>`;
          })
          .join("");

        let labelText = "";
        if (isBlockStart && blk) {
          labelText = note ? `${blk.name}·${note}` : blk.name;
        } else if (isNoteStart) {
          labelText = note;
        }

        const classes = [
          "slot-cell",
          blk ? "filled" : "",
          idx === nowSlot ? "is-now" : "",
          this.rangeAnchorSlot === idx ? "range-anchor" : "",
          this.selectedSlots.has(idx) ? "slot-selected" : ""
        ]
          .filter(Boolean)
          .join(" ");

        const tooltipParts = [`${formatSlotTime(idx)}–${formatSlotTime(idx + 1)}`];
        if (blk) tooltipParts.push(blk.name);
        if (note) tooltipParts.push(`备注：${note}`);
        if (slotTrigs.length > 0) {
          tooltipParts.push(
            `瞬发：${slotTrigs
              .map((ev) => {
                const name = this.getTriggerTypeById(ev.typeId)?.name || "事件";
                return ev.note ? `${name}(${ev.note})` : name;
              })
              .join("、")}`
          );
        }

        return `
          <div
            class="${classes}"
            data-slot-index="${idx}"
            style="${blk ? `background:${blk.color}` : ""}"
            title="${this.escapeAttr(tooltipParts.join(" | "))}"
          >
            ${energyIcon ? `<span class="slot-energy-mark">${energyIcon}</span>` : ""}
            ${labelText ? `<span class="slot-label-mini">${this.escapeHtml(labelText)}</span>` : ""}
            ${trigsHtml ? `<div class="slot-triggers" data-open-slot-triggers="${idx}" title="点击编辑或删除瞬发事件">${trigsHtml}</div>` : ""}
          </div>
        `;
      }).join("");

      return `
        <div class="hour-row ${hour === nowHour ? "is-current-hour" : ""}">
          <div class="hour-label">${String(hour).padStart(2, "0")}:00</div>
          <div class="hour-slots ${slotModeClass}">${slotsHtml}</div>
        </div>
      `;
    }).join("");

    return `
      <section class="date-bar">
        <div class="date-nav">
          <button class="icon-btn" data-date-delta="-1" aria-label="前一天">‹</button>
          <button class="date-title" data-go-today>${dateLabel}</button>
          <button class="icon-btn" data-date-delta="1" aria-label="后一天">›</button>
        </div>

        <div class="quick-actions">
          <button class="chip-btn ${paintMode === "select" ? "active" : ""}" data-paint-mode="select" title="先框选时间格再点底部色块填充；单击已有色块直接编辑备注">框选填充</button>
          <button class="chip-btn ${paintMode === "drag" ? "active" : ""}" data-paint-mode="drag" title="先选画笔，在右侧色块区直接滑动涂色">滑动涂色</button>
          <button class="chip-btn ${paintMode === "range" ? "active" : ""}" data-paint-mode="range" title="点起点再点终点，适合单手防误触">两点成段</button>
          <button class="chip-btn" data-undo-action ${this.undoStack.length === 0 ? "disabled style='opacity:0.45'" : ""} title="撤销上一步 (Ctrl+Z)">↩ 撤销</button>
          <button class="chip-btn" data-prefill-sleep>预填睡眠</button>
          <button class="chip-btn" data-fill-now>填满至今</button>
        </div>
      </section>

      <section class="trigger-bar-wrap">
        <div class="section-micro">
          <span>${
            selectedTrigger
              ? `📌 已选「${selectedTrigger.icon} ${this.escapeHtml(selectedTrigger.name)}」— 点击下方已有色块添加（再点取消）`
              : "⚡ 瞬发事件（置顶常驻 · 先点选事件，再点击已有色块添加）"
          }</span>
          <span>今日 ${todayEvents.length} 次</span>
        </div>
        <div class="trigger-scroll">
          ${activeTriggers
            .map((t) => {
              const count = eventsByType.get(t.id) || 0;
              const isSelected = this.selectedTriggerId === t.id;
              return `
                <button class="trigger-pill ${isSelected ? "active" : ""}" data-trigger-id="${t.id}" style="border-color:${t.color}44">
                  <span>${t.icon}</span>
                  <span>${this.escapeHtml(t.name)}</span>
                  ${count > 0 ? `<span class="count-badge">${count}</span>` : ""}
                </button>
              `;
            })
            .join("")}
          <button class="trigger-add-btn" data-add-trigger>+ 自定义</button>
        </div>
      </section>

      <section class="timeline-card">
        <div class="timeline-hint">
          <span>每格 15 分钟 · 已记 ${filledHours}h（留白 ${(24 - Number(filledHours)).toFixed(2).replace(/\.00$/, "")}h）</span>
          <span>${
            selectedTrigger
              ? `点击任意彩色格子标记 ${selectedTrigger.icon} ${this.escapeHtml(selectedTrigger.name)}`
              : this.selectedSlots.size > 0
                ? `已选 ${this.selectedSlots.size} 格（${this.selectedSlots.size * 15}分钟），点下方色块立即填充`
                : paintMode === "select"
                  ? "拖选空白格再选色块 · 单击已有色块编辑备注"
                  : this.selectedBrush === "inspect"
                    ? "点击任意格子写备注 / 标能量 / 管事件"
                    : paintMode === "range"
                      ? this.rangeAnchorSlot !== null
                        ? `已选起点 ${formatSlotTime(this.rangeAnchorSlot)}，请点终点`
                        : "点起点 + 点终点成段"
                      : "左侧滚屏 · 右侧涂抹 · 点击同色块写备注"
          }</span>
        </div>
        <div class="timeline-rows">${rowsHtml}</div>
      </section>
    `;
  }

  private renderPaletteDock(): string {
    const activeBlocks = this.getActiveBlocks();
    const selectedTrigger = this.selectedTriggerId
      ? this.getTriggerTypeById(this.selectedTriggerId)
      : undefined;
    const isPaintingBlock =
      !selectedTrigger && this.selectedBrush !== "eraser" && this.selectedBrush !== "inspect";
    const activeBrushBlock = isPaintingBlock ? this.getBlockById(this.selectedBrush) : undefined;
    const currentBrushNote = isPaintingBlock ? this.getBrushNote(this.selectedBrush) : "";

    const currentLabel = selectedTrigger
      ? `正在贴事件：${selectedTrigger.icon} ${selectedTrigger.name}（点击色块添加）`
      : this.selectedSlots.size > 0
        ? `已选中 ${this.selectedSlots.size} 格（${this.selectedSlots.size * 15}m）— 点下方色块立即填充`
        : this.selectedBrush === "eraser"
          ? "橡皮擦（清除色块）"
          : this.selectedBrush === "inspect"
            ? "详情 / 备注 / 能量模式"
            : `画笔：${activeBrushBlock?.name || ""}`;

    const showQuickAnnotate =
      this.lastPaintedSlot && this.lastPaintedSlot.dateKey === this.currentDateKey;

    return `
      <div class="palette-dock">
        <div class="palette-inner">
          <div class="palette-status">
            <span>${this.escapeHtml(currentLabel)}</span>
            ${
              selectedTrigger
                ? `<button class="palette-quick-note-btn" data-cancel-trigger>退出事件贴标</button>`
                : this.selectedSlots.size > 0
                  ? `<button class="palette-quick-note-btn" data-clear-selection>取消选中</button>`
                  : showQuickAnnotate
                    ? `<button class="palette-quick-note-btn" data-open-last-note>✏️ 给刚涂的写备注</button>`
                    : `<span>Ctrl+Z 撤销 · 1~9 切画笔</span>`
            }
          </div>
          ${
            isPaintingBlock && activeBrushBlock
              ? `
            <div class="palette-note-row">
              <input
                type="text"
                id="paintNoteInput"
                class="palette-note-input"
                placeholder="📝 「${this.escapeAttr(activeBrushBlock.name)}」专属备注（可选，每个画笔独立保存）…"
                value="${this.escapeAttr(currentBrushNote)}"
              />
              ${
                currentBrushNote
                  ? `<button class="btn-secondary" style="padding:5px 8px;font-size:12px" data-clear-paint-note>清空</button>`
                  : ""
              }
            </div>
          `
              : ""
          }
          <div class="palette-grid">
            ${activeBlocks
              .map(
                (b) => `
                  <button class="brush-btn ${!selectedTrigger && this.selectedSlots.size === 0 && this.selectedBrush === b.id ? "active" : ""}" data-brush="${b.id}">
                    <span class="brush-swatch" style="background:${b.color}"></span>
                    <span>${this.escapeHtml(b.name)}</span>
                  </button>
                `
              )
              .join("")}
            <button class="brush-btn ${!selectedTrigger && this.selectedBrush === "inspect" ? "active" : ""}" data-brush="inspect">
              <span>📝</span><span>备注/详情</span>
            </button>
            <button class="brush-btn ${!selectedTrigger && this.selectedBrush === "eraser" ? "active" : ""}" data-brush="eraser">
              <span>🧹</span><span>擦除</span>
            </button>
            <button class="trigger-add-btn" data-add-block>+ 新色块</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderWeekView(): string {
    const stats = computeWeekAnalytics(this.data, this.currentWeekStart);
    const startDt = parseDateKey(stats.dateKeys[0]);
    const endDt = parseDateKey(stats.dateKeys[6]);
    const rangeLabel = `${startDt.getMonth() + 1}/${startDt.getDate()} – ${endDt.getMonth() + 1}/${endDt.getDate()}`;
    const totalHours = (stats.totalRecordedSlots * 0.25).toFixed(1);

    const activeList = this.analyticsMode === "block" ? stats.byBlock : stats.byGroup;

    const matrixHeader = `
      <div></div>
      ${stats.dateKeys
        .map((dk) => {
          const d = parseDateKey(dk);
          return `<div class="matrix-head">${WEEKDAY_CN[d.getDay()]}<small>${d.getMonth() + 1}/${d.getDate()}</small></div>`;
        })
        .join("")}
    `;

    const matrixRows = Array.from({ length: 24 }, (_, hour) => {
      const cells = stats.dateKeys
        .map((dk) => {
          const day = this.data.days[dk];
          const miniSlots = Array.from({ length: 4 }, (_, q) => {
            const idx = hour * 4 + q;
            const bid = day?.slots?.[idx] || null;
            const blk = this.getBlockById(bid);
            const hasTrig = (stats.triggersByDaySlot.get(`${dk}:${idx}`)?.length || 0) > 0;
            return `<div class="matrix-mini-slot" style="${blk ? `background:${blk.color}` : ""}">${
              hasTrig ? `<span class="matrix-trigger-pip"></span>` : ""
            }</div>`;
          }).join("");
          return `<div class="matrix-day-hour" data-jump-date="${dk}" title="点击查看 ${dk}">${miniSlots}</div>`;
        })
        .join("");

      return `<div class="matrix-hour-lbl">${String(hour).padStart(2, "0")}</div>${cells}`;
    }).join("");

    return `
      <section class="date-bar">
        <div class="date-nav">
          <button class="icon-btn" data-week-delta="-7" aria-label="上一周">‹</button>
          <button class="date-title" data-go-this-week>168小时周视图 · ${rangeLabel}</button>
          <button class="icon-btn" data-week-delta="7" aria-label="下一周">›</button>
        </div>
        <div class="quick-actions">
          <button class="chip-btn ${this.analyticsMode === "block" ? "active" : ""}" data-analytics-mode="block">按自定义色块</button>
          <button class="chip-btn ${this.analyticsMode === "group" ? "active" : ""}" data-analytics-mode="group">按整理分组</button>
        </div>
      </section>

      <section class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">本周已记录</div>
          <div class="stat-value">${totalHours}h</div>
          <div class="stat-sub">留白 ${stats.blankPercentage}%（不强迫填满）</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">连续整块 (≥60m)</div>
          <div class="stat-value">${stats.deepBlockCount} 块</div>
          <div class="stat-sub">合计 ${stats.deepBlockHours}h 非睡眠整块时间</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">时间碎屑（打断）</div>
          <div class="stat-value">${stats.interruptionTriggers} 次</div>
          <div class="stat-sub">${
            stats.peakInterruptionHour !== null
              ? `高发时段 ${String(stats.peakInterruptionHour).padStart(2, "0")}:00`
              : "暂无打断记录"
          }</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">能量体验 (DRM)</div>
          <div class="stat-value">⚡${stats.energyHours.high}h</div>
          <div class="stat-sub">🪫耗能 ${stats.energyHours.low}h · ➖平淡 ${stats.energyHours.neutral}h</div>
        </div>
      </section>

      <section class="panel-card">
        <div class="panel-header">
          <div class="panel-title">168 小时色块全景（黑点 = 瞬发事件）</div>
          <span class="manage-sub">点击任意一天可跳转补录</span>
        </div>
        <div class="matrix-wrap">
          <div class="matrix-grid">
            ${matrixHeader}
            ${matrixRows}
          </div>
        </div>
      </section>

      <section class="panel-card">
        <div class="panel-header">
          <div class="panel-title">${this.analyticsMode === "block" ? "色块时间分布" : "归类分组时间分布"}</div>
          <span class="manage-sub">可在「整理」页随时归并分组</span>
        </div>
        ${
          activeList.length === 0
            ? `<div class="empty-note">本周还没有涂色记录，先去「记录」页随手涂几格吧。</div>`
            : `<div class="bar-list">
                ${activeList
                  .map(
                    (item) => `
                      <div>
                        <div class="bar-item-top">
                          <span class="bar-name">
                            <span class="brush-swatch" style="background:${item.color}"></span>
                            ${this.escapeHtml(item.name)}
                          </span>
                          <span class="bar-meta">
                            ${item.hours}h (${item.percentage}%)${
                              item.interruptionCount > 0 ? ` · 碎屑 ${item.interruptionCount}次` : ""
                            }
                          </span>
                        </div>
                        <div class="bar-track">
                          <div class="bar-fill" style="width:${Math.max(3, item.percentage)}%;background:${item.color}"></div>
                        </div>
                      </div>
                    `
                  )
                  .join("")}
              </div>`
        }
      </section>

      <section class="panel-card">
        <div class="panel-header">
          <div class="panel-title">瞬发事件频次</div>
          <span class="manage-sub">本周共 ${stats.totalTriggers} 次</span>
        </div>
        ${
          stats.triggerCounts.length === 0
            ? `<div class="empty-note">本周暂无瞬发打点记录。</div>`
            : `<div class="trigger-scroll">
                ${stats.triggerCounts
                  .map(
                    ({ type, count }) => `
                      <div class="trigger-pill" style="border-color:${type.color}44">
                        <span>${type.icon}</span>
                        <span>${this.escapeHtml(type.name)}</span>
                        <span class="count-badge">${count}次</span>
                      </div>
                    `
                  )
                  .join("")}
              </div>`
        }
      </section>
    `;
  }

  private renderOrganizeView(): string {
    return `
      <section class="panel-card">
        <div class="panel-header">
          <div>
            <div class="panel-title">自定义色块 & 归类分组</div>
            <div class="manage-sub">先自由记录，过一阵子再通过「分组」归并分析（归档不丢历史）</div>
          </div>
          <button class="btn-primary" data-add-block>+ 新增色块</button>
        </div>
        <div class="item-list">
          ${this.data.blocks
            .map(
              (b) => `
                <div class="manage-row ${b.archived ? "archived" : ""}">
                  <div class="manage-left">
                    <span class="brush-swatch" style="background:${b.color};width:18px;height:18px;border-radius:6px"></span>
                    <div>
                      <div class="manage-title">${this.escapeHtml(b.name)} ${b.archived ? "（已归档）" : ""}</div>
                      <div class="manage-sub">分析分组：${this.escapeHtml(b.group || "未分组")}</div>
                    </div>
                  </div>
                  <div class="manage-actions">
                    <button class="btn-secondary" data-edit-block="${b.id}">编辑</button>
                    <button class="btn-secondary" data-toggle-archive-block="${b.id}">${b.archived ? "恢复" : "归档"}</button>
                  </div>
                </div>
              `
            )
            .join("")}
        </div>
      </section>

      <section class="panel-card">
        <div class="panel-header">
          <div>
            <div class="panel-title">自定义瞬发（触发）事件</div>
            <div class="manage-sub">勾选「算作时间碎屑」的项会纳入打断密度统计</div>
          </div>
          <button class="btn-primary" data-add-trigger>+ 新增事件</button>
        </div>
        <div class="item-list">
          ${this.data.triggerTypes
            .map(
              (t) => `
                <div class="manage-row ${t.archived ? "archived" : ""}">
                  <div class="manage-left">
                    <span style="font-size:20px">${t.icon}</span>
                    <div>
                      <div class="manage-title">${this.escapeHtml(t.name)} ${t.archived ? "（已归档）" : ""}</div>
                      <div class="manage-sub">${t.isInterruption ? "算作时间碎屑（打断）" : "普通打卡 / 瞬发记录"}</div>
                    </div>
                  </div>
                  <div class="manage-actions">
                    <button class="btn-secondary" data-edit-trigger="${t.id}">编辑</button>
                    <button class="btn-secondary" data-toggle-archive-trigger="${t.id}">${t.archived ? "恢复" : "归档"}</button>
                  </div>
                </div>
              `
            )
            .join("")}
        </div>
      </section>

      <section class="panel-card">
        <div class="panel-header">
          <div>
            <div class="panel-title">Cloudflare 云端同步 & 数据备份</div>
            <div class="manage-sub">手机与电脑填写同一个「同步口令」即可实时互相同步</div>
          </div>
          <button class="btn-primary" data-open-sync>配置云同步</button>
        </div>
        <div class="quick-actions">
          <button class="btn-secondary" data-export-json>导出 JSON 备份</button>
          <label class="btn-secondary" style="cursor:pointer">
            导入 JSON 恢复
            <input type="file" accept="application/json" data-import-json style="display:none" />
          </label>
        </div>
      </section>
    `;
  }

  private renderModal(): string {
    if (this.modal.type === "none") return "";

    if (this.modal.type === "slot") {
      const { dateKey, slotIndex } = this.modal;
      const day = this.ensureDay(dateKey);
      const bid = day.slots[slotIndex];
      const blk = this.getBlockById(bid);
      const bounds = this.getSegmentBounds(dateKey, slotIndex);
      const meta = day.slotMeta[String(slotIndex)] || { updatedAt: 0 };
      const slotEvents = this.data.triggers.filter(
        (ev) => !ev.deleted && ev.dateKey === dateKey && ev.slotIndex === slotIndex
      );
      const isMultiSlotSegment = bounds.end > bounds.start;
      const activeTriggers = this.getActiveTriggerTypes();

      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <div class="modal-card">
            <div class="modal-title">
              <span>${formatSlotTime(slotIndex)}–${formatSlotTime(slotIndex + 1)} ${blk ? `· ${this.escapeHtml(blk.name)}` : "· 留白"}</span>
              <button class="icon-btn" data-close-modal>✕</button>
            </div>

            ${
              blk
                ? `
              <div class="field">
                <label>具体在做什么（备注）</label>
                <input type="text" id="slotNoteInput" placeholder="例如：写原型初稿 / 陪家人散步 / 改需求" value="${this.escapeAttr(meta.note || "")}" />
              </div>
              <div class="field">
                <label>能量体验（可选）</label>
                <div class="energy-row">
                  <button class="energy-btn ${meta.energy === "high" ? "active" : ""}" data-set-energy="high">⚡ 充能</button>
                  <button class="energy-btn ${meta.energy === "neutral" ? "active" : ""}" data-set-energy="neutral">➖ 平淡</button>
                  <button class="energy-btn ${meta.energy === "low" ? "active" : ""}" data-set-energy="low">🪫 耗能</button>
                </div>
              </div>
              ${
                isMultiSlotSegment
                  ? `
                <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted);margin-bottom:10px">
                  <input type="checkbox" id="applyToSegmentInput" checked />
                  <span>同时应用到整段连续「${this.escapeHtml(blk.name)}」(${formatSlotTime(bounds.start)}–${formatSlotTime(bounds.end + 1)})</span>
                </label>
              `
                  : ""
              }
            `
                : `<p class="manage-sub">该时段尚未涂色。可先选画笔涂色后再写备注或添加瞬发事件。</p>`
            }

            <div class="field" style="margin-top:12px">
              <label>该阶段的瞬发事件（${formatSlotTime(slotIndex)}–${formatSlotTime(slotIndex + 1)}）</label>
              ${
                blk
                  ? `
                <div class="trigger-scroll" style="margin-bottom:8px">
                  ${activeTriggers
                    .map(
                      (t) => `
                        <button type="button" class="trigger-pill" data-modal-add-trigger="${t.id}" style="padding:4px 9px;font-size:12px;border-color:${t.color}44">
                          <span>+ ${t.icon}</span>
                          <span>${this.escapeHtml(t.name)}</span>
                        </button>
                      `
                    )
                    .join("")}
                </div>
              `
                  : ""
              }
              ${
                slotEvents.length === 0
                  ? `<div class="manage-sub">暂无瞬发记录</div>`
                  : `<div class="item-list">
                      ${slotEvents
                        .map((ev) => {
                          const allTypes = this.data.triggerTypes.filter(
                            (t) => !t.archived || t.id === ev.typeId
                          );
                          const timeHint = ev.fuzzy ? "该阶段" : formatClockTime(ev.timestamp);
                          return `
                            <div class="trigger-edit-card">
                              <div class="trigger-edit-top">
                                <select class="trigger-type-select" data-edit-event-type="${ev.id}" aria-label="切换瞬发事件类型">
                                  ${allTypes
                                    .map(
                                      (t) =>
                                        `<option value="${t.id}" ${t.id === ev.typeId ? "selected" : ""}>${t.icon} ${this.escapeHtml(t.name)}（${timeHint}）</option>`
                                    )
                                    .join("")}
                                </select>
                                <button class="btn-danger" data-delete-event="${ev.id}">删除</button>
                              </div>
                              <input
                                type="text"
                                class="trigger-note-input"
                                data-edit-event-note="${ev.id}"
                                placeholder="补充该瞬发事件的备注（可选，输入自动保存）"
                                value="${this.escapeAttr(ev.note || "")}"
                              />
                            </div>
                          `;
                        })
                        .join("")}
                    </div>`
              }
            </div>

            <div class="modal-footer">
              ${blk ? `<button class="btn-primary" data-save-slot-meta>保存备注</button>` : ""}
              <button class="btn-secondary" data-close-modal>关闭</button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.modal.type === "block") {
      const editing = this.modal.block;
      const chosenColor = editing?.color || COLOR_PALETTE[this.data.blocks.length % COLOR_PALETTE.length];
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <div class="modal-card">
            <div class="modal-title">
              <span>${editing ? "编辑色块" : "新增自定义色块"}</span>
              <button class="icon-btn" data-close-modal>✕</button>
            </div>
            <div class="field">
              <label>色块名称</label>
              <input type="text" id="blockNameInput" placeholder="如：写代码 / 陪家人 / 通勤" value="${this.escapeAttr(editing?.name || "")}" />
            </div>
            <div class="field">
              <label>整理分组（后期按组归并统计用）</label>
              <input type="text" id="blockGroupInput" placeholder="如：核心产出 / 自我成长 / 休息恢复" value="${this.escapeAttr(editing?.group || "核心产出")}" />
            </div>
            <div class="field">
              <label>色块配色</label>
              <div class="color-picker-grid" id="blockColorGrid">
                ${COLOR_PALETTE.map(
                  (c) =>
                    `<button type="button" class="color-choice ${c === chosenColor ? "selected" : ""}" data-pick-color="${c}" style="background:${c}"></button>`
                ).join("")}
              </div>
              <input type="hidden" id="blockColorInput" value="${chosenColor}" />
            </div>
            <div class="modal-footer">
              <button class="btn-secondary" data-close-modal>取消</button>
              <button class="btn-primary" data-save-block>保存</button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.modal.type === "trigger") {
      const editing = this.modal.triggerType;
      const chosenColor = editing?.color || COLOR_PALETTE[4];
      const chosenIcon = editing?.icon || TRIGGER_ICON_PRESETS[0];
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <div class="modal-card">
            <div class="modal-title">
              <span>${editing ? "编辑瞬发事件" : "新增瞬发事件"}</span>
              <button class="icon-btn" data-close-modal>✕</button>
            </div>
            <div class="field">
              <label>事件名称</label>
              <input type="text" id="triggerNameInput" placeholder="如：刷手机 / 喝水 / 临时开会 / 灵感" value="${this.escapeAttr(editing?.name || "")}" />
            </div>
            <div class="field">
              <label>自定义图标 / 表情（可输入任意系统 Emoji 或 1~2 个字符）</label>
              <input
                type="text"
                id="triggerIconInput"
                maxlength="8"
                placeholder="例如：🧋 / 🎮 / 摸 / 会（Win+. 呼出系统表情）"
                value="${this.escapeAttr(chosenIcon)}"
              />
            </div>
            <div class="field">
              <label>常用表情快捷选</label>
              <div class="color-picker-grid" id="triggerIconGrid">
                ${TRIGGER_ICON_PRESETS.map(
                  (ic) =>
                    `<button type="button" class="emoji-choice ${ic === chosenIcon ? "selected" : ""}" data-pick-icon="${ic}">${ic}</button>`
                ).join("")}
              </div>
            </div>
            <div class="field">
              <label>打点颜色</label>
              <div class="color-picker-grid" id="triggerColorGrid">
                ${COLOR_PALETTE.map(
                  (c) =>
                    `<button type="button" class="color-choice ${c === chosenColor ? "selected" : ""}" data-pick-tcolor="${c}" style="background:${c}"></button>`
                ).join("")}
              </div>
              <input type="hidden" id="triggerColorInput" value="${chosenColor}" />
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;margin-top:8px">
              <input type="checkbox" id="triggerInterruptInput" ${editing?.isInterruption !== false ? "checked" : ""} />
              <span>算作「时间碎屑 / 打断」（计入周报打断密度）</span>
            </label>
            <div class="modal-footer">
              <button class="btn-secondary" data-close-modal>取消</button>
              <button class="btn-primary" data-save-trigger>保存</button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.modal.type === "sync") {
      const pairingUrl = this.syncConfig.syncKey
        ? `${window.location.origin}${window.location.pathname}?syncKey=${encodeURIComponent(this.syncConfig.syncKey)}`
        : "";
      const lastSyncText = this.syncConfig.lastSyncedAt
        ? new Date(this.syncConfig.lastSyncedAt).toLocaleString("zh-CN")
        : "尚未同步";

      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <div class="modal-card">
            <div class="modal-title">
              <span>Cloudflare 云端同步</span>
              <button class="icon-btn" data-close-modal>✕</button>
            </div>
            <p class="manage-sub" style="margin-top:0">
              无需注册账号。生成一个专属「同步口令」，在手机和电脑填入同一口令（或直接发配对链接到手机打开）即可自动多端同步。
            </p>
            <div class="field">
              <label>同步口令（8 位以上，越随机越安全）</label>
              <div style="display:flex;gap:6px">
                <input type="text" id="syncKeyInput" style="flex:1" placeholder="例如：tb-xxxx-xxxx-xxxx" value="${this.escapeAttr(this.syncConfig.syncKey)}" />
                <button class="btn-secondary" data-gen-sync-key>随机生成</button>
              </div>
            </div>
            <div class="field">
              <label>Cloudflare Worker 地址</label>
              <input type="url" id="syncEndpointInput" value="${this.escapeAttr(this.syncConfig.endpoint)}" />
            </div>
            ${
              pairingUrl
                ? `
              <div class="field">
                <label>手机一键配对链接（发到微信/备忘录在手机打开即同步）</label>
                <div class="sync-link-box">${this.escapeHtml(pairingUrl)}</div>
                <button class="btn-secondary" data-copy-pairing-url>复制配对链接</button>
              </div>
            `
                : ""
            }
            <div class="manage-sub">
              状态：${this.syncStatus}${this.syncErrorMsg ? `（${this.escapeHtml(this.syncErrorMsg)}）` : ""} · 上次同步：${lastSyncText}
            </div>
            <div class="modal-footer">
              <button class="btn-secondary" data-close-modal>关闭</button>
              <button class="btn-primary" data-save-sync>保存并立即同步</button>
            </div>
          </div>
        </div>
      `;
    }

    return "";
  }

  private renderToast(): string {
    if (!this.toast) return "";
    return `
      <div class="toast" role="status">
        <span>${this.escapeHtml(this.toast.message)}</span>
        ${
          this.toast.actionLabel
            ? `<button class="toast-action" data-toast-action>${this.escapeHtml(this.toast.actionLabel)}</button>`
            : ""
        }
      </div>
    `;
  }

  private attachDomListeners(): void {
    // Tabs
    this.root.querySelectorAll<HTMLElement>("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tab as ActiveTab;
        if (this.activeTab === "week") {
          this.currentWeekStart = getWeekStart(this.currentDateKey);
        }
        this.rangeAnchorSlot = null;
        this.render();
      });
    });

    // Date navigation
    this.root.querySelectorAll<HTMLElement>("[data-date-delta]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.currentDateKey = addDays(this.currentDateKey, Number(btn.dataset.dateDelta));
        this.rangeAnchorSlot = null;
        this.selectedSlots.clear();
        this.render();
      });
    });

    this.root.querySelector("[data-go-today]")?.addEventListener("click", () => {
      this.currentDateKey = formatDateKey(new Date());
      this.rangeAnchorSlot = null;
      this.selectedSlots.clear();
      this.render();
    });

    // Week navigation
    this.root.querySelectorAll<HTMLElement>("[data-week-delta]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.currentWeekStart = addDays(this.currentWeekStart, Number(btn.dataset.weekDelta));
        this.render();
      });
    });

    this.root.querySelector("[data-go-this-week]")?.addEventListener("click", () => {
      this.currentWeekStart = getWeekStart(formatDateKey(new Date()));
      this.render();
    });

    this.root.querySelectorAll<HTMLElement>("[data-analytics-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.analyticsMode = btn.dataset.analyticsMode as "block" | "group";
        this.render();
      });
    });

    this.root.querySelectorAll<HTMLElement>("[data-jump-date]").forEach((el) => {
      el.addEventListener("click", () => {
        if (el.dataset.jumpDate) {
          this.currentDateKey = el.dataset.jumpDate;
          this.activeTab = "today";
          this.render();
        }
      });
    });

    // Paint mode & quick actions
    this.root.querySelectorAll<HTMLElement>("[data-paint-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.data.settings.paintMode = btn.dataset.paintMode as "select" | "drag" | "range";
        this.rangeAnchorSlot = null;
        this.selectedSlots.clear();
        this.commitLocalChange();
        this.render();
      });
    });

    this.root.querySelector("[data-undo-action]")?.addEventListener("click", () => this.performUndo());
    this.root.querySelector("[data-prefill-sleep]")?.addEventListener("click", () => this.prefillSleep());
    this.root.querySelector("[data-fill-now]")?.addEventListener("click", () => this.fillUpToNow());

    // Trigger pills: if painted slots are selected, stamp directly onto them; otherwise toggle stamp mode
    this.root.querySelectorAll<HTMLElement>("[data-trigger-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.dataset.triggerId;
        if (!tid) return;

        if (this.selectedSlots.size > 0) {
          const day = this.ensureDay(this.currentDateKey);
          const paintedSelected = Array.from(this.selectedSlots)
            .filter((i) => Boolean(day.slots[i]))
            .sort((a, b) => a - b);
          if (paintedSelected.length > 0) {
            this.pushUndoSnapshot();
            const now = Date.now();
            for (const slotIdx of paintedSelected) {
              const dt = parseDateKey(this.currentDateKey);
              dt.setHours(Math.floor(slotIdx / 4), (slotIdx % 4) * 15, 0, 0);
              this.data.triggers.push({
                id: generateId("ev"),
                typeId: tid,
                timestamp: dt.getTime(),
                dateKey: this.currentDateKey,
                slotIndex: slotIdx,
                fuzzy: true,
                updatedAt: now
              });
            }
            this.selectedSlots.clear();
            this.commitLocalChange();
            const tt = this.getTriggerTypeById(tid);
            this.showToast(`已给选中的 ${paintedSelected.length} 个色块添加 ${tt?.icon || ""} ${tt?.name || ""}`);
            return;
          }
        }

        this.selectedTriggerId = this.selectedTriggerId === tid ? null : tid;
        this.rangeAnchorSlot = null;
        this.render();
      });
    });

    this.root.querySelector("[data-cancel-trigger]")?.addEventListener("click", () => {
      this.selectedTriggerId = null;
      this.render();
    });

    this.root.querySelector("[data-clear-selection]")?.addEventListener("click", () => {
      this.selectedSlots.clear();
      this.render();
    });

    this.root.querySelector("[data-open-last-note]")?.addEventListener("click", () => {
      if (this.lastPaintedSlot) {
        this.modal = {
          type: "slot",
          dateKey: this.lastPaintedSlot.dateKey,
          slotIndex: this.lastPaintedSlot.slotIndex
        };
        this.render();
      }
    });

    const paintNoteInput = this.root.querySelector<HTMLInputElement>("#paintNoteInput");
    paintNoteInput?.addEventListener("input", () => {
      if (this.selectedBrush !== "eraser" && this.selectedBrush !== "inspect") {
        this.setBrushNote(this.selectedBrush, paintNoteInput.value);
      }
    });

    this.root.querySelector("[data-clear-paint-note]")?.addEventListener("click", () => {
      if (this.selectedBrush !== "eraser" && this.selectedBrush !== "inspect") {
        this.setBrushNote(this.selectedBrush, "");
        this.render();
      }
    });

    // Brush dock
    this.root.querySelectorAll<HTMLElement>("[data-brush]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.handleBrushSelection(btn.dataset.brush || "eraser");
      });
    });

    // Click directly on trigger badges on a painted block to edit/delete them
    this.root.querySelectorAll<HTMLElement>("[data-open-slot-triggers]").forEach((el) => {
      el.addEventListener("pointerdown", (e) => {
        if (this.selectedTriggerId) return;
        e.stopPropagation();
        const idx = Number(el.dataset.openSlotTriggers);
        if (Number.isInteger(idx)) {
          this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: idx };
          this.render();
        }
      });
    });

    // Timeline slot interactions
    this.root.querySelectorAll<HTMLElement>("[data-slot-index]").forEach((slotEl) => {
      const idx = Number(slotEl.dataset.slotIndex);

      slotEl.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;

        // If a trigger event is selected, stamp it onto the clicked painted color block
        if (this.selectedTriggerId) {
          this.stampTriggerOnSlot(this.selectedTriggerId, this.currentDateKey, idx);
          return;
        }

        if (this.selectedBrush === "inspect") {
          this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: idx };
          this.render();
          return;
        }

        const paintMode = this.data.settings.paintMode;

        if (paintMode === "select") {
          this.isDraggingSelect = true;
          this.selectDragStart = idx;
          this.selectDragMoved = false;
          this.selectedSlots.clear();
          this.selectedSlots.add(idx);
          this.syncSelectionDom();
          return;
        }

        if (paintMode === "range") {
          if (this.rangeAnchorSlot === null) {
            const day = this.ensureDay(this.currentDateKey);
            if (this.selectedBrush !== "eraser" && day.slots[idx] === this.selectedBrush) {
              this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: idx };
              this.render();
              return;
            }
            this.pushUndoSnapshot();
            this.rangeAnchorSlot = idx;
            this.applyBrushToSlot(this.currentDateKey, idx, true);
            this.render();
          } else {
            this.applyBrushRange(this.currentDateKey, this.rangeAnchorSlot, idx);
            this.rangeAnchorSlot = null;
            this.render();
          }
          return;
        }

        // Drag paint mode
        const day = this.ensureDay(this.currentDateKey);
        const alreadySameColor =
          this.selectedBrush !== "eraser" && day.slots[idx] === this.selectedBrush;
        this.dragPaintPendingSnapshot = this.cloneAppData(this.data);
        this.dragPaintStartSlot = idx;
        this.dragPaintMoved = false;
        this.dragPaintHadSameColor = alreadySameColor;
        this.isDraggingPaint = true;
        this.paintedInDrag.clear();
        this.paintedInDrag.add(idx);

        if (!alreadySameColor) {
          this.applyBrushToSlot(this.currentDateKey, idx, false);
          this.updateSingleSlotDom(slotEl, idx);
        }
      });

      slotEl.addEventListener("dblclick", () => {
        if (this.selectedTriggerId) return;
        this.selectedSlots.clear();
        this.modal = { type: "slot", dateKey: this.currentDateKey, slotIndex: idx };
        this.render();
      });
    });

    // Modals open
    this.root.querySelectorAll("[data-open-sync]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.modal = { type: "sync" };
        this.render();
      });
    });

    this.root.querySelectorAll("[data-add-block]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.modal = { type: "block" };
        this.render();
      });
    });

    this.root.querySelectorAll<HTMLElement>("[data-edit-block]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const blk = this.getBlockById(btn.dataset.editBlock || null);
        if (blk) {
          this.modal = { type: "block", block: blk };
          this.render();
        }
      });
    });

    this.root.querySelectorAll<HTMLElement>("[data-toggle-archive-block]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const blk = this.getBlockById(btn.dataset.toggleArchiveBlock || null);
        if (blk) {
          blk.archived = !blk.archived;
          blk.updatedAt = Date.now();
          this.commitLocalChange();
          this.render();
        }
      });
    });

    this.root.querySelectorAll("[data-add-trigger]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.modal = { type: "trigger" };
        this.render();
      });
    });

    this.root.querySelectorAll<HTMLElement>("[data-edit-trigger]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tt = this.getTriggerTypeById(btn.dataset.editTrigger || "");
        if (tt) {
          this.modal = { type: "trigger", triggerType: tt };
          this.render();
        }
      });
    });

    this.root.querySelectorAll<HTMLElement>("[data-toggle-archive-trigger]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tt = this.getTriggerTypeById(btn.dataset.toggleArchiveTrigger || "");
        if (tt) {
          tt.archived = !tt.archived;
          tt.updatedAt = Date.now();
          this.commitLocalChange();
          this.render();
        }
      });
    });

    // Modal close & safe backdrop click (prevents closing when dragging text out of modal)
    this.root.querySelectorAll<HTMLElement>("[data-modal-backdrop]").forEach((backdrop) => {
      backdrop.addEventListener("pointerdown", (e) => {
        this.modalBackdropPointerDown = e.target === backdrop;
      });
      backdrop.addEventListener("click", (e) => {
        if (this.modalBackdropPointerDown && e.target === backdrop) {
          this.modal = { type: "none" };
          this.render();
        }
        this.modalBackdropPointerDown = false;
      });
    });

    this.root.querySelectorAll("[data-close-modal]").forEach((el) => {
      el.addEventListener("click", () => {
        this.modal = { type: "none" };
        this.render();
      });
    });

    // Slot meta modal actions
    if (this.modal.type === "slot") {
      const { dateKey, slotIndex } = this.modal;
      const bounds = this.getSegmentBounds(dateKey, slotIndex);
      const day = this.ensureDay(dateKey);
      let pendingEnergy: EnergyLevel | undefined = day.slotMeta[String(slotIndex)]?.energy;

      this.root.querySelectorAll<HTMLElement>("[data-set-energy]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const val = btn.dataset.setEnergy as EnergyLevel;
          pendingEnergy = pendingEnergy === val ? undefined : val;
          this.root.querySelectorAll("[data-set-energy]").forEach((b) => b.classList.remove("active"));
          if (pendingEnergy) btn.classList.add("active");
        });
      });

      this.root.querySelector("[data-save-slot-meta]")?.addEventListener("click", () => {
        this.pushUndoSnapshot();
        const noteInput = this.root.querySelector<HTMLInputElement>("#slotNoteInput");
        const applyToSegment =
          this.root.querySelector<HTMLInputElement>("#applyToSegmentInput")?.checked ?? false;
        const note = noteInput?.value.trim() || undefined;
        const now = Date.now();
        this.root.querySelectorAll<HTMLInputElement>("[data-edit-event-note]").forEach((inp) => {
          const ev = this.data.triggers.find((x) => x.id === inp.dataset.editEventNote);
          if (ev) {
            ev.note = inp.value.trim() || undefined;
            ev.updatedAt = now;
          }
        });
        const start = applyToSegment ? bounds.start : slotIndex;
        const end = applyToSegment ? bounds.end : slotIndex;
        for (let i = start; i <= end; i++) {
          day.slotMeta[String(i)] = {
            energy: pendingEnergy,
            note,
            updatedAt: now
          };
        }
        day.updatedAt = now;
        this.commitLocalChange();
        this.modal = { type: "none" };
        this.showToast("已保存备注与标注");
      });

      this.root.querySelectorAll<HTMLElement>("[data-modal-add-trigger]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tid = btn.dataset.modalAddTrigger;
          if (!tid) return;
          this.stampTriggerOnSlot(tid, dateKey, slotIndex);
        });
      });

      this.root.querySelectorAll<HTMLSelectElement>("[data-edit-event-type]").forEach((sel) => {
        sel.addEventListener("change", () => {
          const ev = this.data.triggers.find((x) => x.id === sel.dataset.editEventType);
          if (ev && sel.value) {
            ev.typeId = sel.value;
            ev.updatedAt = Date.now();
            this.commitLocalChange();
            this.render();
          }
        });
      });

      this.root.querySelectorAll<HTMLInputElement>("[data-edit-event-note]").forEach((inp) => {
        inp.addEventListener("change", () => {
          const ev = this.data.triggers.find((x) => x.id === inp.dataset.editEventNote);
          if (ev) {
            ev.note = inp.value.trim() || undefined;
            ev.updatedAt = Date.now();
            this.commitLocalChange();
          }
        });
      });

      this.root.querySelectorAll<HTMLElement>("[data-delete-event]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const ev = this.data.triggers.find((x) => x.id === btn.dataset.deleteEvent);
          if (ev) {
            this.pushUndoSnapshot();
            ev.deleted = true;
            ev.updatedAt = Date.now();
            this.commitLocalChange();
            this.render();
          }
        });
      });
    }

    // Block modal actions
    if (this.modal.type === "block") {
      const editing = this.modal.block;
      this.root.querySelectorAll<HTMLElement>("[data-pick-color]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const color = btn.dataset.pickColor || COLOR_PALETTE[0];
          const hidden = this.root.querySelector<HTMLInputElement>("#blockColorInput");
          if (hidden) hidden.value = color;
          this.root.querySelectorAll("[data-pick-color]").forEach((b) => b.classList.remove("selected"));
          btn.classList.add("selected");
        });
      });

      this.root.querySelector("[data-save-block]")?.addEventListener("click", () => {
        const name = this.root.querySelector<HTMLInputElement>("#blockNameInput")?.value.trim();
        const group = this.root.querySelector<HTMLInputElement>("#blockGroupInput")?.value.trim() || "未分组";
        const color = this.root.querySelector<HTMLInputElement>("#blockColorInput")?.value || COLOR_PALETTE[0];
        if (!name) {
          this.showToast("请输入色块名称");
          return;
        }
        const now = Date.now();
        if (editing) {
          editing.name = name;
          editing.group = group;
          editing.color = color;
          editing.updatedAt = now;
        } else {
          const newBlock: ColorBlock = {
            id: generateId("blk"),
            name,
            group,
            color,
            archived: false,
            order: this.data.blocks.length,
            updatedAt: now
          };
          this.data.blocks.push(newBlock);
          this.selectedBrush = newBlock.id;
        }
        this.commitLocalChange();
        this.modal = { type: "none" };
        this.render();
      });
    }

    // Trigger modal actions
    if (this.modal.type === "trigger") {
      const editing = this.modal.triggerType;
      const iconInput = this.root.querySelector<HTMLInputElement>("#triggerIconInput");

      this.root.querySelectorAll<HTMLElement>("[data-pick-icon]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const icon = btn.dataset.pickIcon || "⚡";
          if (iconInput) iconInput.value = icon;
          this.root.querySelectorAll("[data-pick-icon]").forEach((b) => b.classList.remove("selected"));
          btn.classList.add("selected");
        });
      });

      iconInput?.addEventListener("input", () => {
        const val = iconInput.value.trim();
        this.root.querySelectorAll<HTMLElement>("[data-pick-icon]").forEach((b) => {
          b.classList.toggle("selected", b.dataset.pickIcon === val);
        });
      });

      this.root.querySelectorAll<HTMLElement>("[data-pick-tcolor]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const color = btn.dataset.pickTcolor || COLOR_PALETTE[4];
          const hidden = this.root.querySelector<HTMLInputElement>("#triggerColorInput");
          if (hidden) hidden.value = color;
          this.root.querySelectorAll("[data-pick-tcolor]").forEach((b) => b.classList.remove("selected"));
          btn.classList.add("selected");
        });
      });

      this.root.querySelector("[data-save-trigger]")?.addEventListener("click", () => {
        const name = this.root.querySelector<HTMLInputElement>("#triggerNameInput")?.value.trim();
        const icon = this.root.querySelector<HTMLInputElement>("#triggerIconInput")?.value.trim() || "⚡";
        const color = this.root.querySelector<HTMLInputElement>("#triggerColorInput")?.value || COLOR_PALETTE[4];
        const isInterruption =
          this.root.querySelector<HTMLInputElement>("#triggerInterruptInput")?.checked ?? true;
        if (!name) {
          this.showToast("请输入事件名称");
          return;
        }
        const now = Date.now();
        if (editing) {
          editing.name = name;
          editing.icon = icon;
          editing.color = color;
          editing.isInterruption = isInterruption;
          editing.updatedAt = now;
        } else {
          this.data.triggerTypes.push({
            id: generateId("trg"),
            name,
            icon,
            color,
            isInterruption,
            archived: false,
            order: this.data.triggerTypes.length,
            updatedAt: now
          });
        }
        this.commitLocalChange();
        this.modal = { type: "none" };
        this.render();
      });
    }

    // Sync modal actions
    if (this.modal.type === "sync") {
      this.root.querySelector("[data-gen-sync-key]")?.addEventListener("click", () => {
        const input = this.root.querySelector<HTMLInputElement>("#syncKeyInput");
        if (input) input.value = generateSyncKey();
      });

      this.root.querySelector("[data-copy-pairing-url]")?.addEventListener("click", async () => {
        const url = `${window.location.origin}${window.location.pathname}?syncKey=${encodeURIComponent(this.syncConfig.syncKey)}`;
        try {
          await navigator.clipboard.writeText(url);
          this.showToast("已复制手机配对链接");
        } catch {
          this.showToast("复制失败，请手动长按复制");
        }
      });

      this.root.querySelector("[data-save-sync]")?.addEventListener("click", () => {
        const key = this.root.querySelector<HTMLInputElement>("#syncKeyInput")?.value.trim() || "";
        const endpoint =
          this.root.querySelector<HTMLInputElement>("#syncEndpointInput")?.value.trim() ||
          this.syncConfig.endpoint;

        if (key && key.length < 8) {
          this.showToast("同步口令至少需要 8 位字符");
          return;
        }

        const changedKey = key !== this.syncConfig.syncKey;
        this.syncConfig.syncKey = key;
        this.syncConfig.endpoint = endpoint;
        if (changedKey) {
          this.syncConfig.lastSyncedVersion = 0;
        }
        saveSyncConfig(this.syncConfig);
        this.modal = { type: "none" };

        if (key) {
          void this.syncNow(true);
          this.showToast("正在连接 Cloudflare 同步…");
        } else {
          this.syncStatus = "idle";
          this.render();
          this.showToast("已关闭云同步（数据保留在本地）");
        }
      });
    }

    // Export / Import JSON
    this.root.querySelector("[data-export-json]")?.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(this.data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `timeblock-backup-${formatDateKey(new Date())}.json`;
      a.click();
      URL.revokeObjectURL(url);
      this.showToast("已导出 JSON 备份");
    });

    this.root.querySelector<HTMLInputElement>("[data-import-json]")?.addEventListener("change", async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const imported = JSON.parse(text) as AppData;
        if (!imported || !Array.isArray(imported.blocks)) {
          throw new Error("格式不正确");
        }
        this.data = mergeAppData(this.data, imported);
        this.commitLocalChange();
        this.render();
        this.showToast("已合并导入备份数据");
      } catch {
        this.showToast("导入失败：请选择有效的 JSON 备份文件");
      }
    });

    // Toast action
    this.root.querySelector("[data-toast-action]")?.addEventListener("click", () => {
      this.toast?.onAction?.();
    });
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private escapeAttr(str: string): string {
    return this.escapeHtml(str).replace(/'/g, "&#39;");
  }
}

const appRoot = document.querySelector<HTMLElement>("#app");
if (appRoot) {
  new TimeBlockApp(appRoot);
}
