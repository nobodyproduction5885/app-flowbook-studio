import { spawnSync } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
const expectedInvalidJsonFixtures = new Set([
  path.normalize(path.join('examples', 'monthly-batch', 'broken.json')),
]);

async function walk(directory) {
  const files = [];
  for (const entry of await readdir(directory)) {
    if (ignoredDirectories.has(entry)) continue;
    const full = path.join(directory, entry);
    const info = await stat(full);
    if (info.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

function run(command, args) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  // Pass the executable and argument vector directly. Routing through cmd.exe on
  // Windows breaks when process.execPath contains spaces, such as Program Files.
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: false });
  if (result.error) {
    console.error(`Unable to run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// Tests and the desktop build share the same generated fictional fixtures.
// Never repair a missing tracked fixture or silently replace user examples.
for (const fixture of [...expectedInvalidJsonFixtures, 'examples/accounts-payable.flowbook.json', 'examples/vendor-master.json']) {
  if (!(await stat(path.join(root, fixture))).isFile()) throw new Error('Required fixture missing: ' + fixture);
}
run(process.execPath, ['scripts/generate-examples.mjs', '--missing-only']);

const allFiles = await walk(root);
const scriptFiles = allFiles.filter((file) =>
  (file.includes(`${path.sep}web${path.sep}`) || file.includes(`${path.sep}scripts${path.sep}`))
  && (file.endsWith('.js') || file.endsWith('.mjs'))
);
for (const file of scriptFiles) run(process.execPath, ['--check', path.relative(root, file)]);

const testFiles = allFiles.filter((file) => file.endsWith('.test.mjs')).map((file) => path.relative(root, file));
run(process.execPath, ['--test', ...testFiles]);

const jsonFiles = allFiles.filter((file) => file.endsWith('.json'));
const discoveredJsonFiles = new Set(jsonFiles.map((file) => path.normalize(path.relative(root, file))));
for (const fixture of expectedInvalidJsonFixtures) {
  if (!discoveredJsonFiles.has(fixture)) {
    throw new Error(`Expected invalid JSON fixture is missing: ${fixture}`);
  }
}

let validJsonCount = 0;
for (const jsonFile of jsonFiles) {
  const relative = path.normalize(path.relative(root, jsonFile));
  const content = await readFile(jsonFile, 'utf8');
  if (expectedInvalidJsonFixtures.has(relative)) {
    let rejected = false;
    try {
      JSON.parse(content);
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error(`Expected invalid JSON fixture parsed successfully: ${relative}`);
    continue;
  }
  JSON.parse(content);
  validJsonCount += 1;
}
console.log(`Validated ${validJsonCount} JSON files and ${expectedInvalidJsonFixtures.size} expected-invalid JSON fixture.`);
console.log('\nVerification passed.');
