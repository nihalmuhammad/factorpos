/**
 * Integration Test: Held Orders API
 *
 * Tests that:
 * A) POST /held-orders creates a held order for a table
 * B) GET /held-orders returns a list of held orders
 * C) DELETE /held-orders/:tableId consumes matching rows and safely handles stale rows
 *
 * Usage: node tests/run-electron-node-test.cjs tests/held-orders.test.ts
 */

// ── Electron Mock ────────────────────────────────────────────────────────────
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-held-orders-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  seedTable,
  seedCustomer,
  api,
  assertOrThrow,
  assertEqualOrThrow,
  closeDatabase,
  getDatabase,
  now,
} = require('./helpers/test-setup');

const { heldOrderRoutes } = require('../main/routes/held-orders');

async function main() {
  console.log('Integration Test: Held Orders API');
  console.log('='.repeat(50));

  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  seedCategory(db, 'cat-held-365', 'Weighted products');
  seedProduct(db, 'product-mango', 'cat-held-365', 'Mango', 120, {
    sale_unit: 'kg',
    allow_fractional_quantity: true,
    weight_precision: 3,
  });
  seedProduct(db, 'product-each', 'cat-held-365', 'Each item', 10);

  const app = createApp({
    '/api/held-orders': heldOrderRoutes,
  });
  const { baseUrl, server } = await startServer(app);

  try {
    const tableId = 'tbl-test-123';
    seedTable(db, tableId, 1);
    const mockItems = [
      {
        id: 'latte-line',
        product: { id: 'product-latte', name: 'Latte', price: 100 },
        quantity: 2,
        addons: [],
        special_instructions: '',
      },
    ];

    // ═══════════════════════════════════════════════════════════════════
    console.log('\n─── Scenario A: POST /held-orders creates a held order ───');

    const postRes = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId,
        items: mockItems,
        customerId: 1,
        guestCount: 2,
        orderNotes: 'Test Note',
      },
      headers: authHeader,
    });

    assertEqualOrThrow(postRes.status, 200, 'POST /held-orders returns 200');
    assertEqualOrThrow(postRes.data.success, true, 'Returns success: true');
    assertOrThrow(
      typeof postRes.data.id === 'string' && postRes.data.id.length > 0,
      'POST returns the current held-order identity',
    );
    console.log('  ✓ POST /held-orders creates successfully');

    // ═══════════════════════════════════════════════════════════════════
    console.log('\n─── Scenario B: GET /held-orders returns held orders ───');

    const getRes = await api(baseUrl, '/api/held-orders', { headers: authHeader });
    assertEqualOrThrow(getRes.status, 200, 'GET /held-orders returns 200');
    assertOrThrow(Array.isArray(getRes.data.orders), 'Returns an array of orders');
    assertEqualOrThrow(getRes.data.orders.length, 1, 'Array contains one order');

    const held = getRes.data.orders[0];
    assertEqualOrThrow(held.tableId, tableId, 'Table ID matches');
    assertEqualOrThrow(held.guestCount, 2, 'Guest count matches');
    assertEqualOrThrow(held.orderNotes, 'Test Note', 'Notes match');
    assertOrThrow(Array.isArray(held.items), 'Items is an array');
    assertEqualOrThrow(held.items[0].product.name, 'Latte', 'Items parsed correctly');
    console.log('  ✓ GET /held-orders retrieves held order');

    console.log('\n─── Scenario B2: fractional quantities can be held ───');
    const weightedTableId = 'tbl-weighted-365';
    seedTable(db, weightedTableId, 3);
    const weightedItems = [
      {
        id: 'mango-line',
        product: {
          id: 'product-mango',
          name: 'Mango',
          price: 120,
          sale_unit: 'kg',
          allow_fractional_quantity: true,
        },
        quantity: 1.25,
        addons: [],
        special_instructions: '',
      },
    ];
    const weightedPost = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: { tableId: weightedTableId, items: weightedItems },
      headers: authHeader,
    });
    assertEqualOrThrow(
      weightedPost.status,
      200,
      'POST /held-orders accepts fractional weighted quantity',
    );
    const weightedList = await api(baseUrl, '/api/held-orders', { headers: authHeader });
    const weightedHeld = weightedList.data.orders.find(
      (order: any) => order.tableId === weightedTableId,
    );
    assertEqualOrThrow(
      weightedHeld?.items[0].quantity,
      1.25,
      'Fractional quantity survives storage and parsing',
    );
    await api(
      baseUrl,
      `/api/held-orders/${weightedTableId}?heldOrderId=${encodeURIComponent(weightedPost.data.id)}`,
      { method: 'DELETE', headers: authHeader },
    );
    console.log('  ✓ Fractional held-order quantities round-trip');

    const disallowedFraction = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId: weightedTableId,
        items: [
          {
            ...weightedItems[0],
            product: { id: 'product-each', name: 'Each item', price: 10 },
            quantity: 1.25,
          },
        ],
      },
      headers: authHeader,
    });
    assertEqualOrThrow(
      disallowedFraction.status,
      400,
      'POST /held-orders rejects fractional quantity for a whole-unit product',
    );

    // ═══════════════════════════════════════════════════════════════════
    console.log('\n─── Scenario B3: held carts keep waived/opted-in charge choices ───');
    const selectionTableId = 'tbl-selection-365';
    seedTable(db, selectionTableId, 4);
    const readHeldForTable = async (targetTableId: string) =>
      (await api(baseUrl, '/api/held-orders', { headers: authHeader })).data.orders.find(
        (order: any) => order.tableId === targetTableId,
      );
    // A table keeps one hold: a new hold on it needs the old one recalled first.
    const recallTableHold = async (targetTableId: string) => {
      const current = await readHeldForTable(targetTableId);
      if (!current) return;
      await api(
        baseUrl,
        `/api/held-orders/${targetTableId}?heldOrderId=${encodeURIComponent(current.id)}`,
        { method: 'DELETE', headers: authHeader },
      );
    };

    const firstSelectionHold = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId: selectionTableId,
        items: mockItems,
        waivedChargeIds: ['service_charge', 'late_fee', 'late_fee'],
        optedInChargeIds: ['optional_packing'],
      },
      headers: authHeader,
    });
    assertEqualOrThrow(
      firstSelectionHold.status,
      200,
      'POST /held-orders accepts charge selections',
    );
    const heldSelection = await readHeldForTable(selectionTableId);
    assertEqualOrThrow(
      JSON.stringify(heldSelection.waivedChargeIds),
      JSON.stringify(['service_charge', 'late_fee']),
      'waived charge ids round-trip and deduplicate',
    );
    assertEqualOrThrow(
      JSON.stringify(heldSelection.optedInChargeIds),
      JSON.stringify(['optional_packing']),
      'opted-in charge ids round-trip',
    );
    console.log('  ✓ held charge selections round-trip through hold and fetch');

    await recallTableHold(selectionTableId);
    const overwriteSelection = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId: selectionTableId,
        items: mockItems,
        waivedChargeIds: [],
        optedInChargeIds: ['optional_packing', 'gift_wrap'],
      },
      headers: authHeader,
    });
    assertEqualOrThrow(
      overwriteSelection.status,
      200,
      'POST /held-orders re-holds a recalled table',
    );
    const afterOverwriteSelection = await readHeldForTable(selectionTableId);
    assertEqualOrThrow(
      JSON.stringify(afterOverwriteSelection.waivedChargeIds),
      '[]',
      'an emptied waived selection is persisted',
    );
    assertEqualOrThrow(
      JSON.stringify(afterOverwriteSelection.optedInChargeIds),
      JSON.stringify(['optional_packing', 'gift_wrap']),
      'the overwritten opted-in selection is persisted',
    );
    console.log('  ✓ overwriting a hold replaces both saved selections');

    await recallTableHold(selectionTableId);
    const legacyPayloadHold = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: { tableId: selectionTableId, items: mockItems },
      headers: authHeader,
    });
    assertEqualOrThrow(
      legacyPayloadHold.status,
      200,
      'POST /held-orders still accepts the pre-selection payload',
    );
    const afterLegacyPayload = await readHeldForTable(selectionTableId);
    assertEqualOrThrow(
      JSON.stringify(afterLegacyPayload.waivedChargeIds),
      '[]',
      'an omitted waived selection defaults to empty',
    );
    assertEqualOrThrow(
      JSON.stringify(afterLegacyPayload.optedInChargeIds),
      '[]',
      'an omitted opted-in selection defaults to empty',
    );
    assertEqualOrThrow(
      db
        .prepare('SELECT waived_charge_ids FROM held_orders WHERE table_id = ?')
        .get(selectionTableId).waived_charge_ids,
      '[]',
      'an omitted selection is stored as an empty array, not NULL',
    );
    console.log('  ✓ pre-selection clients keep working and store empty selections');

    // A hold whose stored selection JSON is damaged by a foreign build must
    // still be resumable, with only the damaged selection dropped.
    db.prepare(
      'UPDATE held_orders SET waived_charge_ids = ?, opted_in_charge_ids = ? WHERE table_id = ?',
    ).run('not json', '{"packing":true}', selectionTableId);
    const malformedSelectionHold = await readHeldForTable(selectionTableId);
    assertOrThrow(
      Boolean(malformedSelectionHold),
      'a hold with malformed selection JSON is still returned',
    );
    assertEqualOrThrow(
      JSON.stringify(malformedSelectionHold.waivedChargeIds),
      '[]',
      'malformed stored waived selection degrades to empty',
    );
    assertEqualOrThrow(
      JSON.stringify(malformedSelectionHold.optedInChargeIds),
      '[]',
      'malformed stored opted-in selection degrades to empty',
    );
    assertEqualOrThrow(
      malformedSelectionHold.items[0].id,
      'latte-line',
      'a malformed selection keeps the held cart items',
    );
    console.log('  ✓ malformed stored selections degrade to empty without dropping the hold');

    // Restore a good hold, then prove rejected payloads cannot clobber it.
    await recallTableHold(selectionTableId);
    const restoreGoodSelections = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId: selectionTableId,
        items: mockItems,
        waivedChargeIds: ['late_fee'],
        optedInChargeIds: ['optional_packing'],
      },
      headers: authHeader,
    });
    const protectedHoldId = restoreGoodSelections.data.id;
    const invalidSelections = [
      { waivedChargeIds: 'service_charge' },
      { waivedChargeIds: [42] },
      { optedInChargeIds: ['bad id!'] },
      { optedInChargeIds: ['a'.repeat(65)] },
      { optedInChargeIds: [{ id: 'service_charge' }] },
      { waivedChargeIds: Array.from({ length: 51 }, (_, index) => `charge_${index}`) },
    ];
    for (const invalidSelection of invalidSelections) {
      const invalidSelectionRes = await api(baseUrl, '/api/held-orders', {
        method: 'POST',
        body: { tableId: selectionTableId, items: mockItems, ...invalidSelection },
        headers: authHeader,
      });
      assertEqualOrThrow(
        invalidSelectionRes.status,
        400,
        `rejects an invalid charge selection: ${JSON.stringify(invalidSelection).slice(0, 60)}`,
      );
    }
    const afterRejectedSelections = await readHeldForTable(selectionTableId);
    assertEqualOrThrow(
      afterRejectedSelections.id,
      protectedHoldId,
      'a rejected hold leaves the prior identity intact',
    );
    assertEqualOrThrow(
      JSON.stringify(afterRejectedSelections.waivedChargeIds),
      JSON.stringify(['late_fee']),
      'a rejected hold leaves the prior waived selection intact',
    );
    assertEqualOrThrow(
      JSON.stringify(afterRejectedSelections.optedInChargeIds),
      JSON.stringify(['optional_packing']),
      'a rejected hold leaves the prior opted-in selection intact',
    );
    console.log('  ✓ malformed charge selections are rejected without touching the stored hold');

    // A role without held-orders.manage cannot read or write selections.
    const jwt = require('jsonwebtoken');
    const { getJWTSecret } = require('../main/routes/auth');
    db.prepare(`
      INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at)
      VALUES ('chef-held-365', 'Test Chef', 'chef-held@test.local', 'x', 'chef', 1, ?, ?)
    `).run(now(), now());
    const chefAuthHeader = {
      Authorization: `Bearer ${jwt.sign({ userId: 'chef-held-365', email: 'chef-held@test.local', role: 'chef' }, getJWTSecret(), { expiresIn: '1h' })}`,
    };
    const deniedHold = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: { tableId: selectionTableId, items: mockItems, waivedChargeIds: ['late_fee'] },
      headers: chefAuthHeader,
    });
    assertEqualOrThrow(
      deniedHold.status,
      403,
      'a role without held-orders.manage cannot hold an order',
    );
    const deniedRead = await api(baseUrl, '/api/held-orders', { headers: chefAuthHeader });
    assertEqualOrThrow(
      deniedRead.status,
      403,
      'a role without held-orders.manage cannot read held orders',
    );
    assertEqualOrThrow(
      (await readHeldForTable(selectionTableId)).id,
      protectedHoldId,
      'a denied hold leaves the stored cart untouched',
    );
    console.log('  ✓ the held-order authorization boundary covers the new fields');

    await api(
      baseUrl,
      `/api/held-orders/${selectionTableId}?heldOrderId=${encodeURIComponent(protectedHoldId)}`,
      { method: 'DELETE', headers: authHeader },
    );

    // ═══════════════════════════════════════════════════════════════════
    console.log('\n─── Scenario C: POST /held-orders validates request data ───');
    const invalidRequests = [
      { tableId: 123, items: mockItems },
      { tableId, items: mockItems, guestCount: -1 },
      { tableId, items: mockItems, customerId: {} },
      { tableId, items: [{ ...mockItems[0], quantity: 0 }] },
      { tableId, items: mockItems, orderNotes: 'a'.repeat(201) },
    ];
    for (const body of invalidRequests) {
      const invalidRes = await api(baseUrl, '/api/held-orders', {
        method: 'POST',
        body,
        headers: authHeader,
      });
      assertEqualOrThrow(invalidRes.status, 400, 'Invalid held-order input returns 400');
    }
    console.log('  ✓ POST /held-orders rejects malformed input');

    // ═══════════════════════════════════════════════════════════════════
    console.log('\n─── Scenario D: DELETE /held-orders/:tableId removes order ───');

    const noIdDeleteRes = await api(baseUrl, `/api/held-orders/${tableId}`, {
      method: 'DELETE',
      headers: authHeader,
    });
    assertEqualOrThrow(noIdDeleteRes.status, 200, 'ID-less DELETE returns 200');
    assertEqualOrThrow(noIdDeleteRes.data.success, true, 'ID-less DELETE returns success');
    assertEqualOrThrow(
      noIdDeleteRes.data.deleted,
      false,
      'ID-less DELETE is a non-consuming no-op',
    );
    assertEqualOrThrow(
      (db.prepare('SELECT status FROM tables WHERE id = ?').get(tableId) as any).status,
      'held',
      'ID-less DELETE preserves the held table',
    );
    assertEqualOrThrow(
      (await api(baseUrl, '/api/held-orders', { headers: authHeader })).data.orders.length,
      1,
      'ID-less DELETE preserves the held order',
    );

    const delRes = await api(
      baseUrl,
      `/api/held-orders/${tableId}?heldOrderId=${encodeURIComponent(postRes.data.id)}`,
      { method: 'DELETE', headers: authHeader },
    );
    assertEqualOrThrow(delRes.status, 200, 'DELETE /held-orders returns 200');
    assertEqualOrThrow(delRes.data.success, true, 'First DELETE returns success');
    assertEqualOrThrow(delRes.data.deleted, true, 'First DELETE reports that the row was consumed');
    assertEqualOrThrow(
      (db.prepare('SELECT status FROM tables WHERE id = ?').get(tableId) as any).status,
      'available',
      'First DELETE releases the table',
    );

    const verifyRes = await api(baseUrl, '/api/held-orders', { headers: authHeader });
    assertEqualOrThrow(verifyRes.data.orders.length, 0, 'Held orders list is empty after deletion');
    console.log('  ✓ DELETE /held-orders consumes the held order and releases the table');

    // A second terminal can retain the same held-order snapshot and race the
    // first terminal. It must get an explicit no-op result, not a second
    // consumption signal.
    const staleDeleteRes = await api(baseUrl, `/api/held-orders/${tableId}`, {
      method: 'DELETE',
      headers: authHeader,
    });
    assertEqualOrThrow(staleDeleteRes.status, 200, 'Stale DELETE is a successful no-op');
    assertEqualOrThrow(staleDeleteRes.data.success, true, 'Stale DELETE returns success');
    assertEqualOrThrow(
      staleDeleteRes.data.deleted,
      false,
      'Stale DELETE reports that no row was consumed',
    );
    assertEqualOrThrow(
      (db.prepare('SELECT status FROM tables WHERE id = ?').get(tableId) as any).status,
      'available',
      'Stale DELETE preserves the released table',
    );
    console.log('  ✓ Stale DELETE cannot consume the same held order twice');

    // Missing credentials must still be rejected before the idempotent
    // deletion path is reached.
    const unauthorizedDeleteRes = await api(baseUrl, `/api/held-orders/${tableId}`, {
      method: 'DELETE',
    });
    assertEqualOrThrow(
      unauthorizedDeleteRes.status,
      401,
      'DELETE /held-orders requires authentication',
    );
    console.log('  ✓ DELETE /held-orders keeps its authorization boundary');

    // A table holds one cart. A second hold is refused rather than replacing
    // the first; re-holding after a recall gets a new identity, so a terminal
    // retaining the old identity cannot delete the new hold.
    console.log('\n─── Scenario E: one hold per table, identities stay single-consumer ───');
    const replacementTableId = 'tbl-replacement-256';
    seedTable(db, replacementTableId, 2);
    const firstReplacement = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: { tableId: replacementTableId, items: mockItems },
      headers: authHeader,
    });
    const firstReplacementId = firstReplacement.data.id;
    const replacementItems = [
      { ...mockItems[0], product: { ...mockItems[0].product, name: 'Cappuccino' } },
    ];
    const refusedReplacement = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: { tableId: replacementTableId, items: replacementItems },
      headers: authHeader,
    });
    assertEqualOrThrow(refusedReplacement.status, 409, 'A second hold on a held table is refused');
    assertEqualOrThrow(
      refusedReplacement.data.code,
      'TABLE_HAS_HELD_ORDER',
      'The refusal names the held table',
    );
    const afterRefusal = (
      await api(baseUrl, '/api/held-orders', { headers: authHeader })
    ).data.orders.find((order: any) => order.tableId === replacementTableId);
    assertEqualOrThrow(
      afterRefusal?.id,
      firstReplacementId,
      'The first hold is untouched by the refused hold',
    );
    assertEqualOrThrow(
      afterRefusal?.items[0].product.name,
      'Latte',
      'The first hold keeps its cart',
    );

    await api(
      baseUrl,
      `/api/held-orders/${replacementTableId}?heldOrderId=${encodeURIComponent(firstReplacementId)}`,
      { method: 'DELETE', headers: authHeader },
    );
    const secondReplacement = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: { tableId: replacementTableId, items: replacementItems },
      headers: authHeader,
    });
    const secondReplacementId = secondReplacement.data.id;
    assertOrThrow(
      firstReplacementId !== secondReplacementId,
      'Re-holding a table changes its identity',
    );

    const staleReplacementDelete = await api(
      baseUrl,
      `/api/held-orders/${replacementTableId}?heldOrderId=${encodeURIComponent(firstReplacementId)}`,
      { method: 'DELETE', headers: authHeader },
    );
    assertEqualOrThrow(
      staleReplacementDelete.data.deleted,
      false,
      'Stale identity cannot delete a replacement row',
    );
    const replacementList = await api(baseUrl, '/api/held-orders', { headers: authHeader });
    const replacement = replacementList.data.orders.find(
      (order: any) => order.tableId === replacementTableId,
    );
    assertEqualOrThrow(
      replacement?.id,
      secondReplacementId,
      'Replacement row remains listed after stale deletion',
    );
    assertEqualOrThrow(
      replacement?.items[0].product.name,
      'Cappuccino',
      'Replacement contents remain intact',
    );

    const currentReplacementDelete = await api(
      baseUrl,
      `/api/held-orders/${replacementTableId}?heldOrderId=${encodeURIComponent(secondReplacementId)}`,
      { method: 'DELETE', headers: authHeader },
    );
    assertEqualOrThrow(
      currentReplacementDelete.data.deleted,
      true,
      'Current identity can consume the replacement row',
    );

    // ─── Scenario F: malformed legacy rows do not hide valid rows ───
    console.log('\n─── Scenario F: malformed legacy rows are isolated ───');
    db.prepare(`
      INSERT INTO held_orders (id, table_id, items, customer_id, guest_count, order_notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ho-valid-legacy',
      'tbl-valid-legacy',
      JSON.stringify(mockItems),
      null,
      1,
      '',
      now(),
      now(),
    );
    db.prepare(`
      INSERT INTO held_orders (id, table_id, items, customer_id, guest_count, order_notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('ho-malformed', 'tbl-malformed', '{invalid-json', null, 1, '', now(), now());
    const malformedRes = await api(baseUrl, '/api/held-orders', { headers: authHeader });
    assertEqualOrThrow(
      malformedRes.status,
      200,
      'GET /held-orders succeeds with malformed stored data',
    );
    assertEqualOrThrow(malformedRes.data.orders.length, 1, 'Valid stored rows remain visible');
    assertEqualOrThrow(
      malformedRes.data.orders[0].tableId,
      'tbl-valid-legacy',
      'Valid legacy row is returned',
    );
    assertEqualOrThrow(malformedRes.data.skippedCount, 1, 'Malformed row count is reported');
    assertOrThrow(
      !JSON.stringify(malformedRes.data).includes('JSON'),
      'Parser details are not exposed',
    );
    console.log('  ✓ Malformed held orders are isolated');

    // ─── Scenario G: a variant cart line survives the hold/restore round trip ───
    console.log('\n─── Scenario G: a variant cart line is holdable ───');
    // The POS sends the bounded cart line identity its store generates, so a
    // variant line with many add-ons and a long note must fit under the cap.
    const { generateCartItemId } = require('../frontend/src/lib/cart-identity');
    const variantLineId = generateCartItemId(
      'prod-cappuccino',
      'var-sixteen',
      Array.from({ length: 12 }, (_, index) => ({
        addon_group_id: 'grp-sides',
        id: `addon-${index}`,
        is_active: true,
        name: `Side option ${index}`,
        price: 40,
        quantity: 1,
        sort_order: index,
      })),
      'no olives '.repeat(10),
    );
    assertOrThrow(
      variantLineId.length <= 128,
      `a real cart line id is bounded (${variantLineId.length})`,
    );
    const variantTableId = 'tbl-variant-line';
    seedTable(db, variantTableId, 2);
    const variantHold = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId: variantTableId,
        items: [
          {
            id: variantLineId,
            product: { id: 'product-mango', name: 'Mango', price: 120 },
            quantity: 1,
            addons: [],
            special_instructions: '',
          },
        ],
        guestCount: 1,
        orderNotes: '',
      },
      headers: authHeader,
    });
    assertEqualOrThrow(variantHold.status, 200, 'POST /held-orders accepts a variant cart line id');
    const variantHeld = (
      await api(baseUrl, '/api/held-orders', { headers: authHeader })
    ).data.orders.find((held: any) => held.tableId === variantTableId);
    assertEqualOrThrow(
      variantHeld.items[0].id,
      variantLineId,
      'the variant line id round-trips through storage',
    );
    assertEqualOrThrow(
      (
        await api(
          baseUrl,
          `/api/held-orders/${variantTableId}?heldOrderId=${encodeURIComponent(variantHold.data.id)}`,
          { method: 'DELETE', headers: authHeader },
        )
      ).data.deleted,
      true,
      'the held variant line is released with its identity',
    );
    const absurdLineId = await api(baseUrl, '/api/held-orders', {
      method: 'POST',
      body: {
        tableId: variantTableId,
        items: [
          {
            id: 'cart-v2:' + 'x'.repeat(2049),
            product: { id: 'product-mango', name: 'Mango', price: 120 },
            quantity: 1,
            addons: [],
            special_instructions: '',
          },
        ],
        guestCount: 1,
        orderNotes: '',
      },
      headers: authHeader,
    });
    assertEqualOrThrow(absurdLineId.status, 400, 'an absurd cart line id is still rejected');
    console.log('  ✓ Variant cart lines are holdable');

    // ─── Scenario H: any order can be held without a table ───
    console.log('\n─── Scenario H: holds without a table ───');
    const documentTables = [
      'orders',
      'order_items',
      'bills',
      'bill_items',
      'order_audit_log',
      'print_logs',
      'zatca_fiscal_documents',
      'zatca_fiscal_sequence',
      'zatca_reporting_jobs',
    ].filter((name) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name),
    );
    assertOrThrow(
      documentTables.includes('orders') && documentTables.includes('bills'),
      'order and bill tables exist to count',
    );
    const countDocuments = () =>
      Object.fromEntries(
        documentTables.map((name) => [
          name,
          (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n,
        ]),
      );
    const documentsBefore = countDocuments();
    const holdNoTable = (body: Record<string, unknown>) =>
      api(baseUrl, '/api/held-orders', {
        method: 'POST',
        body: { items: mockItems, ...body },
        headers: authHeader,
      });

    const takeawayOne = await holdNoTable({ orderType: 'takeaway' });
    assertEqualOrThrow(takeawayOne.status, 200, 'a takeaway cart is held without a table');
    assertEqualOrThrow(
      takeawayOne.data.holdNumber,
      1,
      'the first unnamed takeaway hold is number 1',
    );
    const takeawayTwo = await holdNoTable({ orderType: 'takeaway' });
    assertEqualOrThrow(
      takeawayTwo.data.holdNumber,
      2,
      'the second unnamed takeaway hold is number 2',
    );
    const deliveryOne = await holdNoTable({
      orderType: 'delivery',
      deliveryAddress: '  Street 5, Villa 2  ',
      deliveryNote: 'Ring twice',
      expectedPaymentMethod: 'cash',
      guestCount: 3,
      orderNotes: 'No onions',
      waivedChargeIds: ['delivery_fee'],
    });
    assertEqualOrThrow(deliveryOne.data.holdNumber, 1, 'each order type numbers its own holds');

    seedCustomer(db, 'cust-held-1', 'Sara', '0500000001');
    const named = await holdNoTable({
      orderType: 'online',
      label: 'Sara · 0500000001',
      customerId: 'cust-held-1',
      onlinePlatform: 'App',
      externalOrderId: 'EXT-9',
    });
    assertEqualOrThrow(named.status, 200, 'a cart with a customer is held with its label');
    assertEqualOrThrow(named.data.holdNumber, null, 'a labelled hold takes no number');

    const listed = (await api(baseUrl, '/api/held-orders', { headers: authHeader })).data.orders;
    const byId = (id: string) => listed.find((order: any) => order.id === id);
    const delivery = byId(deliveryOne.data.id);
    assertEqualOrThrow(delivery.tableId, null, 'a hold without a table lists no table');
    assertEqualOrThrow(delivery.orderType, 'delivery', 'the order type round-trips');
    assertEqualOrThrow(
      delivery.deliveryAddress,
      'Street 5, Villa 2',
      'the delivery address round-trips trimmed',
    );
    assertEqualOrThrow(delivery.deliveryNote, 'Ring twice', 'the delivery note round-trips');
    assertEqualOrThrow(
      delivery.expectedPaymentMethod,
      'cash',
      'the expected payment method round-trips',
    );
    assertEqualOrThrow(delivery.guestCount, 3, 'the guest count round-trips');
    assertEqualOrThrow(delivery.orderNotes, 'No onions', 'the order notes round-trip');
    assertEqualOrThrow(
      JSON.stringify(delivery.waivedChargeIds),
      JSON.stringify(['delivery_fee']),
      'charge choices round-trip',
    );
    const online = byId(named.data.id);
    assertEqualOrThrow(online.label, 'Sara · 0500000001', 'the label round-trips');
    assertEqualOrThrow(online.customer?.name, 'Sara', 'the customer object comes back for recall');
    assertEqualOrThrow(
      online.customer?.phone,
      '0500000001',
      'the customer phone comes back for recall',
    );
    assertEqualOrThrow(online.onlinePlatform, 'App', 'the online platform round-trips');
    assertEqualOrThrow(online.externalOrderId, 'EXT-9', 'the external order id round-trips');
    assertOrThrow(
      listed.findIndex((o: any) => o.id === named.data.id) <
        listed.findIndex((o: any) => o.id === takeawayOne.data.id),
      'the newest hold is listed first',
    );

    const deleteById = (id: string) =>
      api(baseUrl, `/api/held-orders/by-id/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: authHeader,
      });
    assertEqualOrThrow(
      (await deleteById(takeawayOne.data.id)).data.deleted,
      true,
      'a hold without a table is deleted by id',
    );
    assertEqualOrThrow(
      (await deleteById(takeawayOne.data.id)).data.deleted,
      false,
      'deleting by id twice is a no-op',
    );
    const takeawayAgain = await holdNoTable({ orderType: 'takeaway' });
    assertEqualOrThrow(takeawayAgain.data.holdNumber, 1, 'a freed number is reused');

    // KOT till Express: a pay-now takeaway; the flag comes back so the cart reopens on Express.
    const expressHold = await holdNoTable({ orderType: 'takeaway', express: true });
    assertEqualOrThrow(expressHold.status, 200, 'an Express cart can be held');
    const notTakeawayExpress = await holdNoTable({ orderType: 'delivery', express: true });
    const afterExpress = (await api(baseUrl, '/api/held-orders', { headers: authHeader })).data
      .orders;
    assertEqualOrThrow(
      afterExpress.find((order: any) => order.id === expressHold.data.id)?.express,
      true,
      'the Express flag round-trips',
    );
    assertEqualOrThrow(
      afterExpress.find((order: any) => order.id === notTakeawayExpress.data.id)?.express,
      false,
      'Express means nothing on a non-takeaway hold',
    );
    assertEqualOrThrow(
      afterExpress.find((order: any) => order.id === takeawayAgain.data.id)?.express,
      false,
      'an ordinary takeaway hold is not Express',
    );
    assertEqualOrThrow(
      (await holdNoTable({ orderType: 'takeaway', express: 'yes' })).status,
      400,
      'a non-boolean Express flag is rejected',
    );
    await deleteById(expressHold.data.id);
    await deleteById(notTakeawayExpress.data.id);

    assertEqualOrThrow(
      (await holdNoTable({ orderType: 'catering' })).status,
      400,
      'an unknown order type is rejected',
    );
    assertEqualOrThrow(
      (await holdNoTable({ label: 'x'.repeat(121) })).status,
      400,
      'an oversized label is rejected',
    );
    assertEqualOrThrow(
      (await holdNoTable({ expectedPaymentMethodId: -2 })).status,
      400,
      'a bad payment method id is rejected',
    );

    const typedTableId = 'tbl-typed-hold';
    seedTable(db, typedTableId, 8);
    const takeawayOnTable = await holdNoTable({ tableId: typedTableId, orderType: 'takeaway' });
    assertEqualOrThrow(takeawayOnTable.status, 200, 'a takeaway cart can be held on a table');
    const typedHeld = (
      await api(baseUrl, '/api/held-orders', { headers: authHeader })
    ).data.orders.find((order: any) => order.tableId === typedTableId);
    assertEqualOrThrow(typedHeld.orderType, 'takeaway', 'a table hold keeps its own order type');
    assertEqualOrThrow(
      (db.prepare('SELECT status FROM tables WHERE id = ?').get(typedTableId) as any).status,
      'held',
      'the table shows held',
    );
    assertEqualOrThrow(
      (await deleteById(takeawayOnTable.data.id)).data.deleted,
      true,
      'a table hold can be deleted by id',
    );
    assertEqualOrThrow(
      (db.prepare('SELECT status FROM tables WHERE id = ?').get(typedTableId) as any).status,
      'available',
      'deleting a table hold by id frees the table',
    );

    const documentsAfter = countDocuments();
    assertEqualOrThrow(
      JSON.stringify(documentsAfter),
      JSON.stringify(documentsBefore),
      `holding and deleting create no order, bill, KOT, print or ZATCA rows (${documentTables.join(', ')})`,
    );
    console.log('  ✓ Holds without a table keep their details and create no documents');

    // ─── Scenario I: a table with an open order cannot take a hold ───
    console.log('\n─── Scenario I: occupied tables refuse a hold ───');
    const occupiedTableId = 'tbl-occupied-hold';
    seedTable(db, occupiedTableId, 9);
    db.prepare(`INSERT INTO orders (order_number, type, table_id, subtotal, tax_amount, total, status, created_at, updated_at)
      VALUES (?, 'dine_in', ?, 10, 0, 10, 'pending', ?, ?)`).run(
      'HOLD-OCC-1',
      occupiedTableId,
      now(),
      now(),
    );
    const occupiedHold = await holdNoTable({ tableId: occupiedTableId });
    assertEqualOrThrow(occupiedHold.status, 409, 'a hold on a table with an open order is refused');
    assertEqualOrThrow(
      occupiedHold.data.code,
      'TABLE_OCCUPIED',
      'the refusal says the table is occupied',
    );
    assertEqualOrThrow(
      (
        db
          .prepare('SELECT COUNT(*) AS n FROM held_orders WHERE table_id = ?')
          .get(occupiedTableId) as any
      ).n,
      0,
      'nothing is held on the occupied table',
    );
    console.log('  ✓ Occupied tables refuse a hold');

    console.log('\n✅ All held orders tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((err) => {
  console.error('\n❌ Test failed:');
  console.error(err);
  process.exit(1);
});
