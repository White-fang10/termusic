import { describe, expect, it } from 'vitest';
import { QueueEngine } from '../src/core/queue-engine.js';
import type { Track } from '../src/core/types.js';

function track(id: string): Track {
  return { id, providerId: 'local-files', title: id };
}

function createQueue(random = () => 0): QueueEngine {
  let nextId = 1;
  return new QueueEngine({ createId: () => `queue-${nextId++}`, random });
}

describe('QueueEngine', () => {
  it('starts empty and adds/removes entries by one-based position', () => {
    const queue = createQueue();
    expect(queue.getSnapshot().items).toEqual([]);

    const first = queue.add(track('one'));
    queue.add(track('two'));
    expect(queue.getSnapshot().items.map((item) => item.track.id)).toEqual(['one', 'two']);
    expect(queue.remove(1)).toEqual(first);
    expect(queue.getSnapshot().items.map((item) => item.track.id)).toEqual(['two']);
    expect(() => queue.remove(0)).toThrow(RangeError);
    expect(() => queue.remove(2)).toThrow(RangeError);
  });

  it('keeps a removed current item playing without keeping it in the queue', () => {
    const queue = createQueue();
    const current = queue.add(track('current'));
    queue.add(track('upcoming'));
    queue.setCurrent(current);

    queue.remove(1);

    expect(queue.getSnapshot().currentItem).toEqual(current);
    expect(queue.getSnapshot().currentPosition).toBeUndefined();
    expect(queue.getNextCandidate('manual')?.track.id).toBe('upcoming');
  });

  it('handles next and previous boundaries', () => {
    const queue = createQueue();
    expect(queue.getNextCandidate('manual')).toBeUndefined();
    queue.add(track('one'));
    const second = queue.add(track('two'));
    const third = queue.add(track('three'));
    queue.setCurrent(second);

    expect(queue.getNextCandidate('manual')).toEqual(third);
    expect(queue.getPreviousCandidate(1000)?.item.track.id).toBe('one');
    expect(queue.getPreviousCandidate(3001)).toEqual({ item: second, restart: true });
    queue.setCurrent(queue.getSnapshot().items[0]!);
    expect(queue.getPreviousCandidate(0)).toBeUndefined();
    expect(queue.getNextCandidate('manual')?.track.id).toBe('two');
  });

  it('implements repeat-one for natural completion and repeat-all at the end', () => {
    const queue = createQueue();
    const first = queue.add(track('one'));
    const second = queue.add(track('two'));
    queue.setCurrent(second);

    queue.setRepeatMode('one');
    expect(queue.getNextCandidate('natural')).toEqual(second);
    expect(queue.getNextCandidate('manual')).toBeUndefined();

    queue.setRepeatMode('all');
    expect(queue.getNextCandidate('natural')).toEqual(first);
    expect(queue.getNextCandidate('manual')).toEqual(first);
    expect(queue.cycleRepeatMode()).toBe('one');
    expect(queue.cycleRepeatMode()).toBe('off');
    expect(queue.cycleRepeatMode()).toBe('all');
  });

  it('shuffles without losing or duplicating entries and restores the prior order', () => {
    const queue = createQueue(() => 0);
    const original = ['one', 'two', 'three', 'four'].map((id) => queue.add(track(id)));
    queue.setCurrent(original[0]!);

    expect(queue.toggleShuffle()).toBe(true);
    const shuffled = queue.getSnapshot();
    expect(shuffled.items[0]).toEqual(original[0]);
    expect(shuffled.items.map((item) => item.id).sort()).toEqual(original.map((item) => item.id).sort());
    expect(new Set(shuffled.items.map((item) => item.id)).size).toBe(original.length);

    expect(queue.toggleShuffle()).toBe(false);
    expect(queue.getSnapshot().items).toEqual(original);
  });

  it('keeps shuffle restoration synchronized with additions and removals', () => {
    const queue = createQueue();
    queue.add(track('one'));
    queue.add(track('two'));
    queue.toggleShuffle();
    queue.add(track('three'));
    queue.remove(2);
    queue.toggleShuffle();

    expect(queue.getSnapshot().items.map((item) => item.track.id)).toEqual(['two', 'three']);
  });

  it('clears queue entries and current position', () => {
    const queue = createQueue();
    const item = queue.add(track('one'));
    queue.setCurrent(item);
    queue.clear();

    expect(queue.getSnapshot()).toMatchObject({ items: [], shuffled: false });
    expect(queue.getSnapshot().currentItem).toBeUndefined();
  });
});
