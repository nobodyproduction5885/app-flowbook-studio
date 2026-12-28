import { mkdir, writeFile as writeOutput } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeDelimited } from '../web/core/csv.js';
import { createXlsxBlob } from '../web/core/xlsx.js';
import { createSampleProject, serializeProject } from '../web/core/workbook.js';
import { collectColumns } from '../web/core/utils.js';
import { sampleRows } from '../web/sample-data.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examples = path.join(root, 'examples');
async function writeFile(file, contents, encoding) {
  if (!process.argv.includes('--missing-only')) return writeOutput(file, contents, encoding);
  try {
    await writeOutput(file, contents, { encoding, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

const columns = collectColumns(sampleRows);

await writeFile(path.join(examples, 'ap-aging-v1.csv'), serializeDelimited(sampleRows, columns, { safeMode: true }), 'utf8');

const removedInvoice = sampleRows[0].invoice_id;
const v2 = sampleRows
  .filter((row) => row.invoice_id !== removedInvoice)
  .map((row, index) => index === 3 ? { ...row, amount_paid: String(Number(row.amount_paid || 0) + 125) } : row)
  .reverse();
v2.push({
  invoice_id: 'INV-NEW-9001',
  vendor_id: 'V-900',
  vendor_name: 'New Horizon Services',
  invoice_date: '2026-08-20',
  due_date: '2026-09-19',
  invoice_amount: '900.00',
  amount_paid: '0.00',
  department: 'Operations',
  owner: 'A. Patel',
});
await writeFile(path.join(examples, 'ap-aging-v2.csv'), serializeDelimited(v2, columns, { safeMode: true }), 'utf8');

const vendors = [...new Map(sampleRows.map((row) => [row.vendor_id, {
  vendor_id: row.vendor_id,
  vendor_name: row.vendor_name,
  payment_terms: 'Net 30',
  active: true,
}])).values()];
await writeFile(path.join(examples, 'vendor-master.json'), JSON.stringify(vendors, null, 2), 'utf8');

const xlsx = createXlsxBlob(sampleRows, columns, { sheetName: 'AP Aging', title: 'AP Aging Example' });
await writeFile(path.join(examples, 'ap-aging-sample.xlsx'), Buffer.from(await xlsx.arrayBuffer()));

const batchDirectory = path.join(examples, 'monthly-batch');
await mkdir(batchDirectory, { recursive: true });
await writeFile(path.join(batchDirectory, '2026-07.csv'), serializeDelimited(sampleRows.slice(0, 6), columns, { safeMode: true }), 'utf8');
const augustColumns = [...columns, 'review_code'];
const augustRows = sampleRows.slice(6, 12).map((row, index) => ({ ...row, review_code: index % 2 ? 'AUTO' : 'MANUAL' }));
await writeFile(path.join(batchDirectory, '2026-08.csv'), serializeDelimited(augustRows, augustColumns, { safeMode: true }), 'utf8');
await writeFile(path.join(batchDirectory, 'README.md'), '# Batch fixture\n\nThis non-tabular file is intentionally skipped during folder ingestion.\n', 'utf8');
await writeFile(path.join(batchDirectory, 'broken.json'), '{"broken": [\n', 'utf8');

const project = await createSampleProject();
await writeFile(path.join(examples, 'accounts-payable.flowbook.json'), serializeProject(project), 'utf8');
console.log(`Generated examples. Removed invoice in v2: ${removedInvoice}`);

const nativeColumns = ['record_id', 'category', 'amount', 'active', 'as_of_date', 'notes'];
const nativeRows = Array.from({ length: 120 }, (_, index) => ({
  record_id: 'R-' + String(index + 1).padStart(3, '0'),
  category: ['Office', 'Supply', 'Travel'][index % 3],
  amount: ((index + 1) * 1.25).toFixed(2),
  active: index % 2 === 0 ? 'true' : 'false',
  as_of_date: '2026-07-' + String(1 + (index % 28)).padStart(2, '0'),
  notes: (index + 1) % 10 === 0 ? null : 'Sample ' + (index + 1),
}));
await writeFile(path.join(examples, 'native-csv-large.csv'),
  serializeDelimited(nativeRows, nativeColumns, { safeMode: true }), 'utf8');
