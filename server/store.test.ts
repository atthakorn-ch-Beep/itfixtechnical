import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RepairPlatformStore } from './store.ts';
import type { FullStoreState } from './store.ts';
import type { PostgresPersistence } from './db.ts';

describe('store - persistence & hydration', () => {
  it('defaults to memory-serialized mode when no database is attached', () => {
    const s = new RepairPlatformStore();
    assert.equal(s.getPersistenceMode(), 'memory-serialized');
  });

  it('seeds database on first boot when loadState returns null, and saves on runSerialized', async () => {
    const s = new RepairPlatformStore();
    let savedState: FullStoreState | null = null;
    let saveCalls = 0;

    const mockDb = {
      loadState: async () => null,
      saveState: async (payload: unknown) => {
        saveCalls += 1;
        savedState = payload as FullStoreState;
      },
    } as unknown as PostgresPersistence;

    const outcome = await s.initPersistence(mockDb);
    assert.equal(outcome, 'seeded');
    assert.equal(s.getPersistenceMode(), 'postgres');
    assert.equal(saveCalls, 1);
    assert.ok(savedState);

    await s.runSerialized(() => {
      s.nextId('JOB');
    });
    assert.equal(saveCalls, 2);
  });

  it('hydrates existing state from database when loadState returns saved data', async () => {
    const source = new RepairPlatformStore();
    const customId = source.nextId('CUS');
    const snapshot = source.exportFullState();

    const target = new RepairPlatformStore();
    const mockDb = {
      loadState: async () => snapshot,
      saveState: async () => undefined,
    } as unknown as PostgresPersistence;

    const outcome = await target.initPersistence(mockDb);
    assert.equal(outcome, 'hydrated');
    assert.equal(target.nextId('CUS'), `CUS-${String(Number(customId.split('-')[1]) + 1).padStart(6, '0')}`);
  });
});
