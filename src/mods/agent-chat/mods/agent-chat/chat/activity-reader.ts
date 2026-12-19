import type { ActivityGroup, ActivityPage } from "../core/types.ts";

export const ACTIVITY_PAGE_SIZE = 64;

export class ActivityReader {
  readonly sessionId: string | null;
  readonly messageId: string;
  readonly block: number;
  readonly ref: string | null;
  readonly length: number;
  readonly epoch: number;
  readonly pages = new Map<number, ActivityPage>();
  readonly pending = new Set<number>();
  readonly failed = new Set<number>();
  readonly heights = new Map<number, number>();
  visible = new Set<number>([0]);
  prefix = 0;
  preceding = 0;
  mounted = false;

  constructor(sessionId: string | null, messageId: string, block: number, group: ActivityGroup, epoch: number) {
    this.sessionId = sessionId;
    this.messageId = messageId;
    this.block = block;
    this.ref = group.overview?.ref ?? null;
    this.length = group.overview?.length ?? group.items.length;
    this.epoch = epoch;
  }

  refresh(group: ActivityGroup) {
    if (this.ref === (group.overview?.ref ?? null)) return this;
    const next = new ActivityReader(this.sessionId, this.messageId, this.block, group, this.epoch);
    next.prefix = this.prefix;
    next.preceding = this.preceding;
    for (const [offset, height] of this.heights) {
      if (offset >= next.length) continue;
      const oldCount = Math.min(this.length - offset, ACTIVITY_PAGE_SIZE);
      const newCount = Math.min(next.length - offset, ACTIVITY_PAGE_SIZE);
      next.heights.set(offset, height + (newCount - oldCount) * 22);
    }
    return next;
  }

  item(index: number) {
    const offset = index - (index % ACTIVITY_PAGE_SIZE);
    return this.pages.get(offset)?.items[index - offset];
  }

  release() {
    this.visible.clear();
    this.pages.clear();
  }

  accept(offset: number, page: ActivityPage | undefined) {
    if (!this.visible.has(offset)) return;
    if (
      !page ||
      page.ref !== this.ref ||
      page.offset !== offset ||
      page.length !== this.length ||
      page.size !== ACTIVITY_PAGE_SIZE ||
      !Array.isArray(page.items) ||
      page.items.length !== Math.min(page.size, page.length - offset) ||
      !page.items.every((item) => item && typeof item.title === "string" && typeof item.kind === "string")
    ) {
      this.failed.add(offset);
      return;
    }
    this.failed.delete(offset);
    this.pages.set(offset, page);
  }

  window(top: number, height: number) {
    const chunks = [];
    let before = 0,
      after = 0,
      position = 0;
    for (let offset = 0; offset < this.length; offset += ACTIVITY_PAGE_SIZE) {
      const count = Math.min(this.length - offset, ACTIVITY_PAGE_SIZE);
      const size = this.heights.get(offset) ?? count * 22;
      if (position + size < top - height) before += size;
      else if (position > top + 2 * height) after += size;
      else chunks.push({ offset, size });
      position += size;
    }
    this.visible = new Set(chunks.map((chunk) => chunk.offset));
    for (const offset of this.pages.keys()) if (!this.visible.has(offset)) this.pages.delete(offset);
    return { chunks, before, after };
  }
}
