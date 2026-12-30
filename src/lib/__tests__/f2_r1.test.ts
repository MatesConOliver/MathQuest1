import assert from 'node:assert/strict';
import { GeoPoint, Timestamp } from 'firebase/firestore';
import type { GameItem, GameLocation, StoryEvent } from '../../types/game';
import {
  buildItemSavePayload,
  buildLocationTagIndex,
  buildStorySavePayload,
  cloneStoryEvent,
  deepClone,
  DUPLICATE_ID_ERROR_MSG,
  ID_CHECK_READ_ERROR_MSG,
  resolveEffectiveSingleAiScope,
  stripUndefinedDeep,
  validateDocumentIdBeforeSave,
} from '../gmDataIntegrity';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

class FakeDocRef {
  constructor(public readonly path: string, public readonly id: string) {}
  toString() {
    return `doc(${this.path})`;
  }
}

const LOCATIONS_FIXTURE: Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>> = [
  { id: 'loc_a', name: 'Algebra Valley', order: 1, assignedTags: ['linear'] },
  { id: 'loc_b', name: 'Calculus Ridge', order: 5, assignedTags: ['derivatives'] },
  { id: 'loc_c', name: 'Shared Peak', order: 3, assignedTags: ['shared_tag'] },
  { id: 'loc_d', name: 'Shared Basin', order: 4, assignedTags: ['shared_tag'] },
];

async function run() {
  // ==========================================================================
  // 1. ACCIDENTAL DOCUMENT OVERWRITE PROTECTION
  // ==========================================================================

  await test('F2-R1.1: creation with available trimmed ID succeeds', async () => {
    const db = new Map<string, Record<string, unknown>>([
      ['existing_loc', { name: 'Existing' }],
    ]);

    const check = await validateDocumentIdBeforeSave({
      rawId: '  new_loc  ',
      isEditingSameId: false,
      knownIds: db.keys(),
      checkRemoteExists: async (id) => db.has(id),
    });

    assert.deepEqual(check, { ok: true, id: 'new_loc' });
    if (check.ok) db.set(check.id, { name: 'New Location' });
    assert.deepEqual(db.get('existing_loc'), { name: 'Existing' });
    assert.deepEqual(db.get('new_loc'), { name: 'New Location' });
  });

  await test('F2-R1.2: creation with occupied ID (local or remote-only) is blocked without overwrite', async () => {
    const remoteDb = new Map<string, Record<string, unknown>>([
      ['local_doc', { name: 'Original Local' }],
      ['remote_only_doc', { name: 'Original Remote' }],
    ]);

    const localHit = await validateDocumentIdBeforeSave({
      rawId: '  local_doc  ',
      isEditingSameId: false,
      knownIds: ['local_doc'],
      checkRemoteExists: async (id) => remoteDb.has(id),
    });
    assert.deepEqual(localHit, {
      ok: false,
      reason: 'duplicate',
      message: DUPLICATE_ID_ERROR_MSG,
    });

    const remoteHit = await validateDocumentIdBeforeSave({
      rawId: 'remote_only_doc',
      isEditingSameId: false,
      knownIds: ['local_doc'],
      checkRemoteExists: async (id) => remoteDb.has(id),
    });
    assert.deepEqual(remoteHit, {
      ok: false,
      reason: 'duplicate',
      message: DUPLICATE_ID_ERROR_MSG,
    });

    assert.deepEqual(remoteDb.get('local_doc'), { name: 'Original Local' });
    assert.deepEqual(remoteDb.get('remote_only_doc'), { name: 'Original Remote' });
  });

  await test('F2-R1.3: read error during existence check blocks save cleanly', async () => {
    const res = await validateDocumentIdBeforeSave({
      rawId: 'some_id',
      isEditingSameId: false,
      knownIds: [],
      checkRemoteExists: async () => {
        throw new Error('network unavailable');
      },
    });

    assert.deepEqual(res, {
      ok: false,
      reason: 'read_error',
      message: ID_CHECK_READ_ERROR_MSG,
    });
  });

  await test('F2-R1.4: empty or whitespace ID is rejected', async () => {
    const res = await validateDocumentIdBeforeSave({
      rawId: '   ',
      isEditingSameId: false,
      knownIds: [],
      checkRemoteExists: async () => false,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'empty');
  });

  await test('F2-R1.5: editing the exact same document skips duplicate block', async () => {
    let remoteCalled = false;
    const res = await validateDocumentIdBeforeSave({
      rawId: '  loc_a ',
      isEditingSameId: true,
      knownIds: ['loc_a'],
      checkRemoteExists: async () => {
        remoteCalled = true;
        return true;
      },
    });

    assert.deepEqual(res, { ok: true, id: 'loc_a' });
    assert.equal(remoteCalled, false);
  });

  await test('F2-R1.6: copying an item as a template with a new available ID preserves original', async () => {
    const original: GameItem & Record<string, unknown> = {
      id: 'sword_iron',
      name: 'Iron Sword',
      description: 'Sturdy blade',
      type: 'weapon',
      slot: 'mainHand',
      price: 40,
      order: 2,
      maxDurability: 10,
      inShop: true,
      stats: { a: 1, damage: { mult: 0.1 } },
    };
    const db = new Map<string, Record<string, unknown>>([['sword_iron', deepClone(original)]]);

    const newRawId = '  sword_steel  ';
    const trimmedNewId = newRawId.trim();
    const check = await validateDocumentIdBeforeSave({
      rawId: trimmedNewId,
      isEditingSameId: original.id === trimmedNewId,
      knownIds: db.keys(),
      checkRemoteExists: async (id) => db.has(id),
    });
    assert.deepEqual(check, { ok: true, id: 'sword_steel' });

    if (check.ok) {
      const copyPayload = buildItemSavePayload({
        originalItem: original,
        inShopTouched: false,
        form: {
          id: check.id,
          name: 'Steel Sword',
          description: 'Stronger blade',
          price: 80,
          type: 'weapon',
          slot: 'mainHand',
          order: 3,
          imageUrl: '',
          maxDurability: 15,
          inShop: true,
          valA: 2,
          valB: '',
          valC: '',
          valD: '',
          valX: '',
          dmgMult: 0.2,
          healFlat: '',
          healMult: '',
          maxHpFlat: '',
          maxHpMult: '',
          timeFlat: '',
          timeMult: '',
        },
      });
      db.set(check.id, copyPayload);
    }

    assert.equal(db.get('sword_iron')?.name, 'Iron Sword');
    assert.equal(db.get('sword_iron')?.price, 40);
    assert.equal(db.get('sword_steel')?.id, 'sword_steel');
    assert.equal(db.get('sword_steel')?.name, 'Steel Sword');
    assert.equal(db.get('sword_steel')?.price, 80);
  });

  await test('F2-R1.7: attempting to copy an item over another existing item is blocked', async () => {
    const db = new Map<string, Record<string, unknown>>([
      ['sword_iron', { id: 'sword_iron', name: 'Iron Sword' }],
      ['sword_gold', { id: 'sword_gold', name: 'Gold Sword' }],
    ]);

    const sourceId: string = 'sword_iron';
    const targetId: string = 'sword_gold';
    const check = await validateDocumentIdBeforeSave({
      rawId: targetId,
      isEditingSameId: sourceId === targetId,
      knownIds: db.keys(),
      checkRemoteExists: async (id) => db.has(id),
    });

    assert.deepEqual(check, {
      ok: false,
      reason: 'duplicate',
      message: DUPLICATE_ID_ERROR_MSG,
    });
    assert.equal(db.get('sword_iron')?.name, 'Iron Sword');
    assert.equal(db.get('sword_gold')?.name, 'Gold Sword');
  });

  // ==========================================================================
  // 2. STALE AUTOMATIC CURRICULUM SCOPE
  // ==========================================================================

  await test('F2-R1.8: auto scope recalculates when tags move from location A to location B', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);

    const scopeA = resolveEffectiveSingleAiScope({
      tags: ['linear'],
      locationsOrIndex: index,
      scopeMode: 'auto',
      manualLocationOrder: null,
    });
    assert.equal(scopeA.ok, true);
    assert.equal(scopeA.source, 'auto_detected');
    assert.equal(scopeA.locationOrder, 1);

    const scopeB = resolveEffectiveSingleAiScope({
      tags: ['derivatives'],
      locationsOrIndex: index,
      scopeMode: 'auto',
      manualLocationOrder: null,
    });
    assert.equal(scopeB.ok, true);
    assert.equal(scopeB.source, 'auto_detected');
    assert.equal(scopeB.locationOrder, 5);
  });

  await test('F2-R1.9: auto scope shifts cleanly from unique location to unassigned and to ambiguous', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);

    const unassigned = resolveEffectiveSingleAiScope({
      tags: ['no_location_tag'],
      locationsOrIndex: index,
      scopeMode: 'auto',
      manualLocationOrder: null,
    });
    assert.equal(unassigned.ok, true);
    assert.equal(unassigned.source, 'auto_universal');
    assert.equal(unassigned.locationOrder, null);

    const ambiguousFromTwoTags = resolveEffectiveSingleAiScope({
      tags: ['linear', 'derivatives'],
      locationsOrIndex: index,
      scopeMode: 'auto',
      manualLocationOrder: null,
    });
    assert.equal(ambiguousFromTwoTags.ok, false);
    assert.equal(ambiguousFromTwoTags.source, 'ambiguous');
    assert.equal(ambiguousFromTwoTags.locationOrder, null);
    assert.ok(ambiguousFromTwoTags.message?.includes('Select a Curriculum Scope'));

    const ambiguousFromSharedTag = resolveEffectiveSingleAiScope({
      tags: ['shared_tag'],
      locationsOrIndex: index,
      scopeMode: 'auto',
      manualLocationOrder: null,
    });
    assert.equal(ambiguousFromSharedTag.ok, false);
    assert.equal(ambiguousFromSharedTag.source, 'ambiguous');
    assert.equal(ambiguousFromSharedTag.matchedLocations.length, 2);
  });

  await test('F2-R1.10: manual curriculum scope and explicit Universal override tag detection', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);

    const manualUnit = resolveEffectiveSingleAiScope({
      tags: ['shared_tag'],
      locationsOrIndex: index,
      scopeMode: 'manual',
      manualLocationOrder: 4,
    });
    assert.deepEqual(manualUnit, {
      ok: true,
      locationOrder: 4,
      source: 'explicit_unit',
      matchedLocations: [],
    });

    const explicitUniversal = resolveEffectiveSingleAiScope({
      tags: ['shared_tag'],
      locationsOrIndex: index,
      scopeMode: 'manual',
      manualLocationOrder: null,
    });
    assert.deepEqual(explicitUniversal, {
      ok: true,
      locationOrder: null,
      source: 'explicit_universal',
      matchedLocations: [],
    });
  });

  // ==========================================================================
  // 3. PRESERVE FIRESTORE NATIVE FIELD TYPES
  // ==========================================================================

  await test('F2-R1.11: deepClone and stripUndefinedDeep preserve real Firestore Timestamp, GeoPoint, DocRef, Date', () => {
    const ts = Timestamp.fromDate(new Date('2026-06-15T10:30:00.000Z'));
    const geo = new GeoPoint(41.6488, -0.8891);
    const ref = new FakeDocRef('locations/loc_a', 'loc_a');
    const dt = new Date('2026-07-01T00:00:00.000Z');

    const original = {
      createdAt: ts,
      coords: geo,
      parentRef: ref,
      jsDate: dt,
      zeroVal: 0,
      falseVal: false,
      nullVal: null,
      undefVal: undefined as unknown,
      nested: {
        updatedAt: ts,
        list: [ts, { count: 0, skip: undefined as unknown }],
      },
    };

    const cloned = deepClone(original);
    assert.ok(cloned.createdAt instanceof Timestamp);
    assert.equal(cloned.createdAt.toMillis(), ts.toMillis());
    assert.ok(cloned.coords instanceof GeoPoint);
    assert.equal(cloned.coords.latitude, 41.6488);
    assert.equal(cloned.coords.longitude, -0.8891);
    assert.ok(cloned.parentRef instanceof FakeDocRef);
    assert.equal(cloned.parentRef.path, 'locations/loc_a');
    assert.ok(cloned.jsDate instanceof Date);
    assert.notEqual(cloned.jsDate, dt);
    assert.equal(cloned.jsDate.getTime(), dt.getTime());
    assert.equal(cloned.zeroVal, 0);
    assert.equal(cloned.falseVal, false);
    assert.equal(cloned.nullVal, null);

    // Draft isolation on nested plain objects/arrays
    cloned.nested.list[1] = { count: 99, skip: undefined };
    assert.deepEqual(original.nested.list[1], { count: 0, skip: undefined });

    const stripped = stripUndefinedDeep(original);
    assert.ok(stripped.createdAt instanceof Timestamp);
    assert.equal(stripped.createdAt.toMillis(), ts.toMillis());
    assert.ok(stripped.coords instanceof GeoPoint);
    assert.ok(stripped.parentRef instanceof FakeDocRef);
    assert.ok(stripped.jsDate instanceof Date);
    assert.equal(stripped.jsDate.getTime(), dt.getTime());
    assert.equal('undefVal' in stripped, false);
    assert.equal('skip' in (stripped.nested.list[1] as Record<string, unknown>), false);
    assert.equal(stripped.zeroVal, 0);
    assert.equal(stripped.falseVal, false);
    assert.equal(stripped.nullVal, null);
  });

  await test('F2-R1.12: item and story payload builders preserve Timestamp, unknown fields, 0, false, and null', () => {
    const ts = Timestamp.fromDate(new Date('2026-03-10T08:00:00.000Z'));
    const geo = new GeoPoint(40.4168, -3.7038);

    const originalItem: GameItem & Record<string, unknown> = {
      id: 'ts_item',
      name: 'Chrono Ring',
      description: 'Holds timestamps',
      type: 'misc',
      price: 0,
      order: 1,
      inShop: false,
      createdAt: ts,
      origin: geo,
      nullableNote: null,
      unknownFlag: false,
      unknownCount: 0,
      stats: { time: { flat: 0 } },
    };

    const itemPayload = buildItemSavePayload({
      originalItem,
      inShopTouched: false,
      form: {
        id: 'ts_item',
        name: 'Chrono Ring',
        description: 'Holds timestamps',
        price: 0,
        type: 'misc',
        slot: 'mainHand',
        order: 1,
        imageUrl: '',
        maxDurability: '',
        inShop: false,
        valA: '',
        valB: '',
        valC: '',
        valD: '',
        valX: '',
        dmgMult: '',
        healFlat: '',
        healMult: '',
        maxHpFlat: '',
        maxHpMult: '',
        timeFlat: 0,
        timeMult: '',
      },
    });

    assert.ok(itemPayload.createdAt instanceof Timestamp);
    assert.equal((itemPayload.createdAt as Timestamp).toMillis(), ts.toMillis());
    assert.ok(itemPayload.origin instanceof GeoPoint);
    assert.equal(itemPayload.nullableNote, null);
    assert.equal(itemPayload.unknownFlag, false);
    assert.equal(itemPayload.unknownCount, 0);
    assert.equal(itemPayload.inShop, false);
    assert.equal(itemPayload.price, 0);

    const originalStory: StoryEvent & Record<string, unknown> = {
      id: 'ts_story',
      title: 'Time Story',
      triggerType: 'ON_LOGIN',
      triggerCondition: '',
      oneTime: false,
      createdAt: ts,
      anchor: geo,
      nullableMeta: null,
      unknownCount: 0,
      scenes: [
        {
          id: 's1',
          text: 'Hello',
          nextSceneId: 'END',
          sceneTimestamp: ts,
        } as any,
      ],
      rewards: {
        xp: 0,
        gold: 0,
        grantedAt: ts,
        customFlag: false,
      } as any,
    };

    const storyClone = cloneStoryEvent(originalStory);
    assert.ok((storyClone as any).createdAt instanceof Timestamp);
    assert.ok((storyClone.scenes[0] as any).sceneTimestamp instanceof Timestamp);

    const storyPayload = buildStorySavePayload({
      originalStory,
      draft: {
        id: 'ts_story',
        title: 'Time Story',
        triggerType: 'ON_LOGIN',
        triggerCondition: '',
        oneTime: false,
        scenes: storyClone.scenes,
        rewardXp: 0,
        rewardGold: 0,
        unlockMapId: '',
        unlockEncounterId: '',
        storyFlag: '',
      },
    });

    assert.ok(storyPayload.createdAt instanceof Timestamp);
    assert.equal((storyPayload.createdAt as Timestamp).toMillis(), ts.toMillis());
    assert.ok(storyPayload.anchor instanceof GeoPoint);
    assert.equal(storyPayload.nullableMeta, null);
    assert.equal(storyPayload.unknownCount, 0);
    assert.equal(storyPayload.oneTime, false);
    assert.ok((storyPayload.scenes as any[])[0].sceneTimestamp instanceof Timestamp);
    assert.ok((storyPayload.rewards as any).grantedAt instanceof Timestamp);
    assert.equal((storyPayload.rewards as any).customFlag, false);
    assert.equal((storyPayload.rewards as any).xp, 0);
    assert.equal((storyPayload.rewards as any).gold, 0);
  });

  console.log(`\nALL ${passed} F2-R1 TESTS PASSED`);
}

run().catch((err) => {
  console.error('F2-R1 TEST FAILED:', err);
  process.exit(1);
});
