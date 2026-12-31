import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const expectedVersion = '0.1.0-alpha.3';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ignoredDirectories = new Set([
  '.git',
  '.venv',
  '.venv-browser',
  '__pycache__',
  'node_modules',
  'target',
  'dist',
]);

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(root, relativePath), 'utf8'));
}

async function textFiles(directory) {
  const results = [];
  for (const entry of await readdir(directory)) {
    if (ignoredDirectories.has(entry)) continue;
    const full = path.join(directory, entry);
    const info = await stat(full);
    if (info.isDirectory()) results.push(...await textFiles(full));
    else if (/\.(?:md|txt|json|js|mjs|py|ps1|toml|html|css|rs)$/i.test(entry)) results.push(full);
  }
  return results;
}

test('repository, package, and desktop metadata stay synchronized', async () => {
  const packageJson = await readJson('package.json');
  const tauri = await readJson('src-tauri/tauri.conf.json');
  const cargo = await readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  const index = await readFile(path.join(root, 'web/index.html'), 'utf8');

  assert.equal(packageJson.name, 'app-flowbook-studio');
  assert.equal(packageJson.version, expectedVersion);
  assert.equal(packageJson.repository, undefined);
  assert.match(packageJson.scripts['tauri:dev'], /@tauri-apps\/cli@2\.11\.2/);
  assert.match(packageJson.scripts['tauri:build'], /@tauri-apps\/cli@2\.11\.2/);

  assert.equal(tauri.productName, 'Flowbook Studio');
  assert.equal(tauri.mainBinaryName, 'Flowbook Studio');
  assert.equal(tauri.version, expectedVersion);
  assert.equal(tauri.bundle.windows.wix.version, '0.1.0.3');
  assert.equal(tauri.bundle.windows.nsis.installMode, 'currentUser');

  assert.match(cargo, /^name = "app-flowbook-studio"$/m);
  assert.match(cargo, new RegExp(`^version = "${expectedVersion.replaceAll('.', '\\.')}"$`, 'm'));
  assert.match(cargo, /^rust-version = "1\.88"$/m);
  assert.doesNotMatch(cargo, /^repository = /m);
  assert.match(cargo, /tauri = \{ version = "=2\.13\.1"/);
  assert.match(cargo, /tauri-plugin-dialog = "=2\.9\.0"/);
  assert.match(cargo, /duckdb = \{ version = "=1\.20001\.0"/);

  const duckdb = cargo.split('\n').find(line => line.startsWith('duckdb = '));
  for (const feature of ['bundled', 'json', 'parquet']) assert.ok(duckdb.includes(JSON.stringify(feature)));

  assert.match(readme, /cd app-flowbook-studio/);
  assert.match(readme, /app-flowbook-studio\//);
  assert.match(index, /src="\.\/app\.js"/);
  assert.match(index, /src="\.\/reliability-event-scope\.js"/);
  assert.match(index, /src="\.\/reliability-ui\.js"/);
  assert.match(index, /src="\.\/recovery-acceptance-ui\.js"/);
});

test('verification and browser acceptance remain Windows-safe and fail closed', async () => {
  const verifyScript = await readFile(path.join(root, 'scripts/verify.mjs'), 'utf8');
  const browserAcceptance = await readFile(path.join(root, 'scripts/browser-acceptance.py'), 'utf8');
  const setupScript = await readFile(path.join(root, 'scripts/setup-browser-acceptance.ps1'), 'utf8');
  const runScript = await readFile(path.join(root, 'scripts/run-browser-acceptance.ps1'), 'utf8');
  const validationScript = await readFile(path.join(root, 'scripts/validate-reliability-candidate.ps1'), 'utf8');
  const buildScript = await readFile(path.join(root, 'scripts/build-windows.ps1'), 'utf8');
  const requirements = await readFile(path.join(root, 'requirements-browser.txt'), 'utf8');
  const gitignore = await readFile(path.join(root, '.gitignore'), 'utf8');

  assert.match(verifyScript, /spawnSync\(command, args, \{ cwd: root, stdio: 'inherit', shell: false \}\)/);
  assert.doesNotMatch(verifyScript, /shell:\s*process\.platform/);
  assert.match(verifyScript, /expectedInvalidJsonFixtures/);
  assert.ok(verifyScript.includes("'scripts/generate-examples.mjs', '--missing-only'"));
  assert.ok(validationScript.includes("'@{upstream}'"));
  assert.ok(validationScript.includes('git diff --cached'));
  assert.match(verifyScript, /monthly-batch.*broken\.json/s);

  assert.match(browserAcceptance, /def close_active_modal\(page: Page\)/);
  assert.match(browserAcceptance, /get_by_role\("button", name="Cancel", exact=True\)/);
  assert.doesNotMatch(browserAcceptance, /page\.locator\('\[data-modal-action="cancel"\]'\)\.click\(\)/);
  assert.match(browserAcceptance, /FLOWBOOK_SCREENSHOT_OUTPUT/);

  assert.match(setupScript, /requirements-browser\.txt/);
  assert.match(setupScript, /\.venv-browser/);
  assert.match(runScript, /flowbook-browser-evidence/);
  assert.match(runScript, /FLOWBOOK_SCREENSHOT_OUTPUT/);
  assert.match(runScript, /Copy-Item -Destination \$ScreenshotDestination -Force/);

  assert.match(validationScript, /ValidatePattern\('\^\[0-9a-f\]\{40\}\$'\)/);
  assert.match(validationScript, /ResetGeneratedEvidence/);
  assert.match(validationScript, /Evidence SHA mismatch/);
  assert.match(validationScript, /Reliability candidate validation: PASS/);

  assert.match(buildScript, /\$PSNativeCommandUseErrorActionPreference\s*=\s*\$true/);

  assert.match(requirements, /^playwright==1\.62\.0$/m);
  assert.match(gitignore, /^\.venv-browser\/$/m);
});

test('repository text does not contain user-specific absolute checkout paths', async () => {
  const forbidden = [
    /C:\\Users\\[^\\\r\n]+\\Documents\\GitHub\\app-flowbook-studio/i,
    /\/Users\/[^/\r\n]+\/.*app-flowbook-studio/i,
    /\/home\/[^/\r\n]+\/.*app-flowbook-studio/i,
  ];

  for (const file of await textFiles(root)) {
    const content = await readFile(file, 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(content, pattern, `Local absolute path found in ${path.relative(root, file)}`);
    }
  }
});
