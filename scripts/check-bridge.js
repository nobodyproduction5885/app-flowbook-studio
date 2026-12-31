// Only evaluated by the isolated Windows acceptance test.
(async () => {
  const check = value => { if (!value) throw new Error('Bridge check failed'); };
  const version = navigator.userAgent.match(/Edg\/([\d.]+)/)?.[1];
  check(version);
  for (let attempt = 0; attempt < 200 && !document.querySelector('#main-content'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  check(document.querySelector('.app-shell #main-content'));
  const { invoke } = window.__TAURI__.core;
  const engine = await invoke('native_engine_info');
  check(engine.protocolVersion === 1 && engine.engine === 'duckdb' && engine.authoritative === false);
  const catalog = await invoke('durable_native_catalog_status');
  check(catalog.bindingCount === 0 && catalog.snapshotCount === 0 && catalog.invalidBindingCount === 0);
  const key = { protocolVersion: 1, tableId: 'bridge:invoices', fingerprint: 'a'.repeat(64) };
  const rows = [['INV-24001', 11], ['INV-24002', 20], ['INV-24003', 14]];
  const columns = [{ name: 'id', dataType: 'text' }, { name: 'amount', dataType: 'number' }];
  const register = await invoke('register_native_table', { request: { ...key, columns, rows } });
  check(register.rowCount === 3 && !register.reused && !register.replaced);
  const request = { ...key, offset: 1, limit: 1, sort: { column: 'amount', direction: 'desc' } };
  const query = args => invoke('query_native_table', { request: args });
  let rejected = false;
  try { await query({ ...request, fingerprint: 'b'.repeat(64) }); }
  catch (error) { rejected = error.code === 'fingerprint_mismatch'; }
  check(rejected);
  const page = await query(request);
  check(page.totalRows === 3 && JSON.stringify(page.rows) === JSON.stringify([rows[2]]));
  const match = await query({ ...request, offset: 0, search: '24001' });
  check(match.totalRows === 1 && JSON.stringify(match.rows) === JSON.stringify([rows[0]]));
  check((await invoke('release_native_table', { request: key })).released);
  const status = await invoke('native_execution_status');
  check(!status.tables.some(table => table.tableId === key.tableId));
  document.title = 'flowbook-bridge:pass-' + version;
})().catch(() => { document.title = 'flowbook-bridge:failed'; });
