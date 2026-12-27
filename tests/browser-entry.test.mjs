import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const directAcceptanceEntries = ['app.js', 'reliability-event-scope.js', 'reliability-ui.js'];
const shellEntries = [...directAcceptanceEntries, 'recovery-acceptance-ui.js'];

test('browser shell and acceptance runner load every application entry module', async () => {
  const index = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const acceptance = await readFile(new URL('../scripts/browser-acceptance.py', import.meta.url), 'utf8');
  const scope = await readFile(new URL('../web/reliability-event-scope.js', import.meta.url), 'utf8');
  const recovery = await readFile(new URL('../web/recovery-acceptance-ui.js', import.meta.url), 'utf8');
  const reliability = await readFile(new URL('../web/reliability-ui.js', import.meta.url), 'utf8');
  const nativeTable = await readFile(new URL('../web/native-table-integration.js', import.meta.url), 'utf8');
  const nativeTableDom = await readFile(new URL('../web/core/native-table-dom.js', import.meta.url), 'utf8');
  const nativeRefresh = await readFile(new URL('../web/native-refresh-integration.js', import.meta.url), 'utf8');
  const nativeAutoRefresh = await readFile(new URL('../web/native-auto-refresh-integration.js', import.meta.url), 'utf8');
  const nativeAutoController = await readFile(new URL('../web/core/native-auto-refresh.js', import.meta.url), 'utf8');
  const nativeFlowPublication = await readFile(new URL('../web/core/native-flow-publication.js', import.meta.url), 'utf8');

  for (const entry of shellEntries) {
    assert.match(index, new RegExp(`<script type="module" src="\\./${entry.replaceAll('.', '\\.')}\"></script>`));
  }
  for (const entry of directAcceptanceEntries) {
    assert.match(acceptance, new RegExp(`WEB / "${entry.replaceAll('.', '\\.')}"`));
  }
  assert.match(scope, /import '\.\/recovery-acceptance-ui\.js';/);
  assert.match(scope, /import '\.\/native-table-integration\.js';/);
  assert.match(scope, /import '\.\/native-refresh-integration\.js';/);
  assert.match(scope, /import '\.\/native-auto-refresh-integration\.js';/);
  assert.match(recovery, /import '\.\/damaged-records-ui\.js';/);
  assert.match(nativeTable, /createTableExecutionAdapter/);
  assert.match(nativeTable, /getRecentProjectId/);
  assert.match(nativeTable, /loadProjectLocal/);
  assert.match(nativeTable, /\.\/core\/native-table-dom\.js/);
  assert.match(nativeTable, /\.\/core\/native-table-view\.js/);
  assert.match(nativeTable, /data-native-table-panel/);
  assert.match(nativeTable, /native-execution-preference/);
  assert.match(nativeTable, /Browser authoritative/);
  assert.match(nativeTable, /\[data-native-table-panel\], \[data-native-table-notice\]/);
  assert.match(nativeTable, /nativeTableActivating/);
  assert.match(nativeTable, /nativeTableCapabilityReason/);
  assert.match(nativeTable, /normalizeNativeOverlayInputValue/);
  assert.match(nativeTable, /target\.value\.slice\(0, MAX_EXECUTION_SEARCH_LENGTH\)/);
  assert.match(nativeTable, /await deactivateTableIntegration\(workspace\);\s+if \(workspace\?\.isConnected\) showNativeLegacyNotice/);
  assert.match(nativeTableDom, /if \(indicator\.textContent !== label\) indicator\.textContent = label;/);
  assert.match(nativeTableDom, /maxlength="\$\{MAX_EXECUTION_SEARCH_LENGTH\}"/);
  assert.match(nativeRefresh, /createNativeDurableCatalogAdapter/);
  assert.match(nativeRefresh, /createNativeSourceLinkStore/);
  assert.match(nativeRefresh, /runTransactionalNativeRefresh/);
  assert.match(nativeRefresh, /replaceSourceVersion/);
  assert.match(nativeRefresh, /saveProjectLocal/);
  assert.match(nativeRefresh, /data-native-refresh-action/);
  assert.match(nativeRefresh, /MAX_NATIVE_REFRESH_PUBLICATION_ROWS/);
  assert.match(nativeAutoRefresh, /createNativeAutoRefreshController/);
  assert.match(nativeAutoRefresh, /\[data-action="refresh-active"\]/);
  assert.match(nativeAutoRefresh, /browserFallbackDispatching/);
  assert.match(nativeAutoRefresh, /dispatchBrowserRefresh/);
  assert.match(nativeAutoRefresh, /event\.stopImmediatePropagation\(\)/);
  assert.match(nativeAutoRefresh, /native-auto-refresh/);
  assert.match(nativeAutoController, /createNativeFlowPublicationVerifier/);
  assert.match(nativeAutoController, /verifyNativeFlowPublication/);
  assert.match(nativeAutoController, /nativeFlowVerification/);
  assert.match(nativeFlowPublication, /analyzeNativeFlowPlan/);
  assert.match(nativeFlowPublication, /createNativeFlowExecutionAdapter/);
  assert.match(nativeFlowPublication, /native-shadow-verified/);
  assert.match(nativeFlowPublication, /sourceUsesPublicationSafeTextOrNull/);
  assert.match(nativeFlowPublication, /native_flow_publication_mismatch/);
  assert.match(acceptance, /re\.sub\(r'<script type="module"\[\^>\]\*><\/script>'/);
  assert.match(
    reliability,
    /const backups = await listProjectBackups\(project\.id\);\s+const damaged = await listDamagedProjects\(project\.id\);\s+if \(!settingsGrid\.isConnected \|\| settingsGrid\.querySelector\('#reliability-recovery-panel'\)\) return;/,
  );
});
