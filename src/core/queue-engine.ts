import { randomUUID } from 'node:crypto';
import type { QueueItem, RepeatMode, Track } from './types.js';

export interface QueueEngineOptions {
  readonly createId?: () => string;
  readonly random?: () => number;
}

export interface QueueSnapshot {
  readonly items: readonly QueueItem[];
  readonly currentItem?: QueueItem;
  readonly currentPosition?: number;
  readonly shuffled: boolean;
  readonly repeatMode: RepeatMode;
}

export class QueueEngine {
  private items: QueueItem[] = [];
  private originalOrder: QueueItem[] | undefined;
  private currentItem: QueueItem | undefined;
  private repeat: RepeatMode = 'off';
  private readonly createId: () => string;
  private readonly random: () => number;

  constructor(options: QueueEngineOptions = {}) {
    this.createId = options.createId ?? randomUUID;
    this.random = options.random ?? Math.random;
  }

  add(track: Track): QueueItem {
    const item: QueueItem = { id: this.createId(), track };
    this.items.push(item);
    this.originalOrder?.push(item);
    return item;
  }

  remove(position: number): QueueItem {
    this.validatePosition(position);
    const [removed] = this.items.splice(position - 1, 1);
    if (!removed) throw new RangeError(`No queue entry at position ${position}.`);
    if (this.originalOrder) {
      this.originalOrder = this.originalOrder.filter((item) => item.id !== removed.id);
    }
    return removed;
  }

  clear(): void {
    this.items = [];
    this.originalOrder = undefined;
    this.currentItem = undefined;
  }

  getSnapshot(): QueueSnapshot {
    const currentPosition = this.currentItem
      ? this.items.findIndex((item) => item.id === this.currentItem?.id) + 1
      : 0;
    return {
      items: [...this.items],
      ...(this.currentItem ? { currentItem: this.currentItem } : {}),
      ...(currentPosition > 0 ? { currentPosition } : {}),
      shuffled: this.originalOrder !== undefined,
      repeatMode: this.repeat,
    };
  }

  setCurrent(item: QueueItem, allowDetached = false): void {
    if (!allowDetached && !this.items.some((entry) => entry.id === item.id)) {
      throw new Error('The selected queue item is no longer in the queue.');
    }
    this.currentItem = item;
  }

  getNextCandidate(
    reason: 'manual' | 'natural',
    excludedIds: ReadonlySet<string> = new Set(),
  ): QueueItem | undefined {
    if (this.items.length === 0) return undefined;
    const currentIndex = this.currentItem
      ? this.items.findIndex((item) => item.id === this.currentItem?.id)
      : -1;

    if (reason === 'natural' && this.repeat === 'one' && currentIndex >= 0) {
      const current = this.items[currentIndex];
      if (current && !excludedIds.has(current.id)) return current;
    }

    for (let step = 1; step <= this.items.length; step += 1) {
      let index = currentIndex + step;
      if (index >= this.items.length) {
        if (this.repeat !== 'all') return undefined;
        index %= this.items.length;
      }
      const candidate = this.items[index];
      if (candidate && !excludedIds.has(candidate.id)) return candidate;
    }
    return undefined;
  }

  getPreviousCandidate(elapsedMs: number): { readonly item: QueueItem; readonly restart: boolean } | undefined {
    if (elapsedMs > 3000 && this.currentItem) {
      return { item: this.currentItem, restart: true };
    }
    if (!this.currentItem || this.items.length === 0) return undefined;
    const currentIndex = this.items.findIndex((item) => item.id === this.currentItem?.id);
    if (currentIndex < 0) return undefined;
    if (currentIndex > 0) {
      const previous = this.items[currentIndex - 1];
      return previous ? { item: previous, restart: false } : undefined;
    }
    if (this.repeat === 'all') {
      const last = this.items[this.items.length - 1];
      return last ? { item: last, restart: false } : undefined;
    }
    return undefined;
  }

  toggleShuffle(): boolean {
    if (this.originalOrder) {
      this.items = [...this.originalOrder];
      this.originalOrder = undefined;
      return false;
    }

    this.originalOrder = [...this.items];
    const currentIndex = this.currentItem
      ? this.items.findIndex((item) => item.id === this.currentItem?.id)
      : -1;
    const shuffleFrom = Math.max(currentIndex + 1, 0);
    for (let index = this.items.length - 1; index > shuffleFrom; index -= 1) {
      const swapIndex = shuffleFrom + Math.floor(this.random() * (index - shuffleFrom + 1));
      [this.items[index], this.items[swapIndex]] = [this.items[swapIndex]!, this.items[index]!];
    }
    return true;
  }

  cycleRepeatMode(): RepeatMode {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    return this.repeat;
  }

  setRepeatMode(mode: RepeatMode): void {
    this.repeat = mode;
  }

  private validatePosition(position: number): void {
    if (!Number.isInteger(position) || position < 1 || position > this.items.length) {
      throw new RangeError(`Queue position must be between 1 and ${this.items.length}.`);
    }
  }
}
