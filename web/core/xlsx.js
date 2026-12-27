import { matrixToRows, rowsToMatrix } from './utils.js';

export function measureXlsxMatrixWidth(matrix, minimum = 0) {
  let width = minimum;
  for (const row of matrix ?? []) {
    width = Math.max(width, Array.isArray(row) ? row.length : 0);
  }
  return width;
}

export async function parseXlsx(arrayBuffer, options = {}) {
  const entries = await unzip(arrayBuffer);
  const workbookXml = textEntry(entries, 'xl/workbook.xml');
  if (!workbookXml) throw new Error('Invalid XLSX file: xl/workbook.xml is missing.');
  const workbook = parseXml(workbookXml);
  const relsXml = textEntry(entries, 'xl/_rels/workbook.xml.rels');
  const relationshipMap = new Map();
  if (relsXml) {
    for (const rel of parseXml(relsXml).querySelectorAll('Relationship')) {
      relationshipMap.set(rel.getAttribute('Id'), rel.getAttribute('Target'));
    }
  }
  const sheets = [...workbook.querySelectorAll('sheet')].map((sheet, index) => {
    const relationshipId = sheet.getAttribute('r:id') ?? sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    const target = relationshipMap.get(relationshipId) ?? `worksheets/sheet${index + 1}.xml`;
    const normalized = target.startsWith('/') ? target.slice(1) : target.startsWith('xl/') ? target : `xl/${target.replace(/^\.\//, '')}`;
    return { name: sheet.getAttribute('name') ?? `Sheet${index + 1}`, path: normalized };
  });
  if (!sheets.length) throw new Error('The XLSX workbook contains no worksheets.');

  const selected = typeof options.sheet === 'number'
    ? sheets[options.sheet] ?? sheets[0]
    : sheets.find((sheet) => sheet.name === options.sheet) ?? sheets[0];
  const sharedStrings = readSharedStrings(entries);
  const sheetXml = textEntry(entries, selected.path);
  if (!sheetXml) throw new Error(`Worksheet data is missing for ${selected.name}.`);
  const matrix = parseSheetMatrix(sheetXml, sharedStrings);
  const skipRows = Math.max(0, Number(options.skipRows ?? 0));
  const sliced = matrix.slice(skipRows);
  if (options.hasHeader === false) {
    const width = measureXlsxMatrixWidth(sliced);
    sliced.unshift(Array.from({ length: width }, (_, index) => `Column ${index + 1}`));
  }
  const table = matrixToRows(sliced);
  return { ...table, sheets: sheets.map((sheet) => sheet.name), selectedSheet: selected.name, matrix };
}

function readSharedStrings(entries) {
  const xml = textEntry(entries, 'xl/sharedStrings.xml');
  if (!xml) return [];
  const document = parseXml(xml);
  return [...document.querySelectorAll('si')].map((item) => [...item.querySelectorAll('t')].map((node) => node.textContent ?? '').join(''));
}

function parseSheetMatrix(xml, sharedStrings) {
  const document = parseXml(xml);
  const matrix = [];
  for (const rowNode of document.querySelectorAll('sheetData > row')) {
    const rowIndex = Math.max(0, Number(rowNode.getAttribute('r') ?? matrix.length + 1) - 1);
    const row = matrix[rowIndex] ?? [];
    for (const cell of rowNode.querySelectorAll(':scope > c')) {
      const reference = cell.getAttribute('r') ?? '';
      const columnIndex = columnReferenceToIndex(reference);
      const type = cell.getAttribute('t') ?? 'n';
      const valueNode = cell.querySelector(':scope > v');
      let value = null;
      if (type === 'inlineStr') value = [...cell.querySelectorAll('is t')].map((node) => node.textContent ?? '').join('');
      else if (type === 's') value = sharedStrings[Number(valueNode?.textContent ?? -1)] ?? null;
      else if (type === 'b') value = valueNode?.textContent === '1';
      else if (type === 'str') value = valueNode?.textContent ?? '';
      else if (type === 'e') value = `#${valueNode?.textContent ?? 'ERROR'}`;
      else {
        const raw = valueNode?.textContent;
        value = raw === null || raw === undefined || raw === '' ? null : Number(raw);
        if (typeof value === 'number' && Number.isNaN(value)) value = raw;
      }
      row[columnIndex] = value;
    }
    matrix[rowIndex] = row;
  }
  const width = measureXlsxMatrixWidth(matrix);
  for (let index = 0; index < matrix.length; index += 1) {
    const row = matrix[index] ?? [];
    while (row.length < width) row.push(null);
    matrix[index] = row;
  }
  while (matrix.length && matrix[matrix.length - 1].every((value) => value === null || value === '')) matrix.pop();
  return matrix;
}

function columnReferenceToIndex(reference) {
  const letters = String(reference).match(/^[A-Za-z]+/)?.[0]?.toUpperCase() ?? 'A';
  let index = 0;
  for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
  return Math.max(0, index - 1);
}

function indexToColumnReference(index) {
  let number = index + 1;
  let result = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    number = Math.floor((number - 1) / 26);
  }
  return result;
}

function parseXml(text) {
  if (typeof DOMParser === 'undefined') throw new Error('XLSX parsing requires a browser or Tauri webview.');
  const document = new DOMParser().parseFromString(text, 'application/xml');
  const error = document.querySelector('parsererror');
  if (error) throw new Error(`Invalid XLSX XML: ${error.textContent?.slice(0, 180)}`);
  return document;
}

async function unzip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  const eocd = findSignature(view, 0x06054b50, Math.max(0, bytes.length - 65_557), bytes.length - 22, -1);
  if (eocd < 0) throw new Error('Invalid ZIP/XLSX file: end-of-central-directory record not found.');
  const entryCount = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  let offset = centralOffset;
  const entries = new Map();

  for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error('Invalid ZIP central directory.');
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.slice(offset + 46, offset + 46 + nameLength));

    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`Invalid local ZIP header for ${name}.`);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.slice(dataOffset, dataOffset + compressedSize);
    let data;
    if (method === 0) data = compressed;
    else if (method === 8) data = await inflateRaw(compressed);
    else throw new Error(`Unsupported XLSX ZIP compression method ${method} for ${name}.`);
    if (uncompressedSize && data.length !== uncompressedSize) {
      // Some writers use data descriptors; accepting the decoded data is safer than rejecting a usable workbook.
    }
    entries.set(name.replaceAll('\\', '/'), data);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function findSignature(view, signature, start, end, direction = 1) {
  if (direction < 0) {
    for (let offset = end; offset >= start; offset -= 1) if (view.getUint32(offset, true) === signature) return offset;
  } else {
    for (let offset = start; offset <= end; offset += 1) if (view.getUint32(offset, true) === signature) return offset;
  }
  return -1;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot decompress XLSX files. Use current Edge, Chrome, or the Tauri build.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function textEntry(entries, path) {
  const bytes = entries.get(path);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

export function createXlsxBlob(rows, columns = null, options = {}) {
  const sheetName = sanitizeSheetName(options.sheetName ?? 'Data');
  const matrix = rowsToMatrix(rows, columns ?? undefined);
  const now = new Date().toISOString();
  const files = new Map([
    ['[Content_Types].xml', contentTypesXml()],
    ['_rels/.rels', rootRelationshipsXml()],
    ['docProps/app.xml', appPropertiesXml(sheetName)],
    ['docProps/core.xml', corePropertiesXml(now, options.title ?? 'Flowbook Export')],
    ['xl/workbook.xml', workbookXml(sheetName)],
    ['xl/_rels/workbook.xml.rels', workbookRelationshipsXml()],
    ['xl/styles.xml', stylesXml()],
    ['xl/worksheets/sheet1.xml', worksheetXml(matrix)],
  ]);
  return new Blob([zipStore(files)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function worksheetXml(matrix) {
  const rows = matrix.map((cells, rowIndex) => {
    const cellXml = cells.map((value, columnIndex) => cellToXml(value, `${indexToColumnReference(columnIndex)}${rowIndex + 1}`, rowIndex === 0)).join('');
    return `<row r="${rowIndex + 1}">${cellXml}</row>`;
  }).join('');
  const width = measureXlsxMatrixWidth(matrix, 1);
  const end = `${indexToColumnReference(width - 1)}${Math.max(1, matrix.length)}`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${end}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><sheetData>${rows}</sheetData><autoFilter ref="A1:${end}"/></worksheet>`;
}

function cellToXml(value, reference, header) {
  if (value === null || value === undefined) return `<c r="${reference}"${header ? ' s="1"' : ''}/>`;
  if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${reference}"${header ? ' s="1"' : ''}><v>${value}</v></c>`;
  if (typeof value === 'boolean') return `<c r="${reference}" t="b"${header ? ' s="1"' : ''}><v>${value ? 1 : 0}</v></c>`;
  return `<c r="${reference}" t="inlineStr"${header ? ' s="1"' : ''}><is><t xml:space="preserve">${xmlEscape(String(value))}</t></is></c>`;
}

function contentTypesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`;
}
function rootRelationshipsXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`;
}
function appPropertiesXml(sheetName) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Flowbook Studio</Application><TitlesOfParts><vt:vector size="1" baseType="lpstr"><vt:lpstr>${xmlEscape(sheetName)}</vt:lpstr></vt:vector></TitlesOfParts></Properties>`;
}
function corePropertiesXml(now, title) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(title)}</dc:title><dc:creator>Flowbook Studio</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
}
function workbookXml(sheetName) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
}
function workbookRelationshipsXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
}
function stylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Aptos"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Aptos"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF183B45"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

function sanitizeSheetName(name) {
  return String(name ?? 'Data').replace(/[\\/*?:\[\]]/g, '-').slice(0, 31) || 'Data';
}
function xmlEscape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function zipStore(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = encoder.encode(name);
    const data = typeof content === 'string' ? encoder.encode(content) : content;
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, 0, true);
    localView.setUint16(12, 0, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length;
  }
  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, files.size, true);
  eocdView.setUint16(10, files.size, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, centralOffset, true);
  eocdView.setUint16(20, 0, true);
  return concatBytes([...localParts, ...centralParts, eocd]);
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
