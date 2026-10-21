// Word .docx to Markdown-ish text, in the browser with no dependency: the ZIP is read with a
// DataView, word/document.xml is unpacked with DecompressionStream and turned into one line per
// paragraph with regular expressions. Only text, headings and bullets come through. No DOM is used,
// so the Node tests import this file too. Nothing is written to disk.

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_XML_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const DOCUMENT = 'word/document.xml';

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

// The messages are shown to CG as they are, after the file name.
const NOT_DOCX = 'It is not a Word .docx file.';
const DAMAGED = 'The .docx file is damaged, so it cannot be read. Save it again from Word, save it as .txt, or paste the text.';

export class DocxError extends Error {}

// arrayBuffer: the file's bytes (an ArrayBuffer, or a typed array or Buffer over one).
export async function docxText(arrayBuffer) {
  let bytes;
  if (arrayBuffer instanceof ArrayBuffer) bytes = new Uint8Array(arrayBuffer);
  else if (ArrayBuffer.isView(arrayBuffer)) bytes = new Uint8Array(arrayBuffer.buffer, arrayBuffer.byteOffset, arrayBuffer.byteLength);
  else throw new TypeError('docxText needs an ArrayBuffer.');
  if (bytes.length > MAX_FILE_BYTES) throw new DocxError('The file is over 5 MB, too large for a resume. Save it as .txt, or paste the text.');
  try {
    const xml = await unpack(bytes, findEntry(bytes, DOCUMENT));
    return xmlToText(xml);
  } catch (err) {
    if (err instanceof DocxError) throw err;
    throw new DocxError(DAMAGED); // a RangeError from a short file, a broken deflate stream
  }
}

// ---- ZIP ----

function findEntry(bytes, wanted) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is 22 bytes plus a comment of at most 65535 bytes, at the very end.
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (view.getUint32(at, true) === EOCD) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new DocxError(`${NOT_DOCX} It is not a ZIP archive.`);
  const zip64 = (eocd >= 20 && view.getUint32(eocd - 20, true) === ZIP64_LOCATOR) || view.getUint16(eocd + 10, true) === 0xffff || view.getUint32(eocd + 16, true) === 0xffffffff;
  if (zip64) throw new DocxError('The .docx file uses ZIP64, which a resume never needs. Save it again from Word, save it as .txt, or paste the text.');
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0) throw new DocxError(`${NOT_DOCX} It is split over several files.`);
  const count = view.getUint16(eocd + 10, true);
  if (count > MAX_ENTRIES) throw new DocxError(`The .docx file has more than ${MAX_ENTRIES} parts, far more than a resume needs.`);
  const size = view.getUint32(eocd + 12, true);
  let at = view.getUint32(eocd + 16, true);
  if (at + size > eocd) throw new DocxError(DAMAGED);

  const names = new TextDecoder();
  let found = null;
  for (let n = 0; n < count; n++) {
    if (at + 46 > eocd || view.getUint32(at, true) !== CENTRAL) throw new DocxError(DAMAGED);
    const entry = {
      flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true),
      packed: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      local: view.getUint32(at + 42, true),
    };
    const nameLength = view.getUint16(at + 28, true);
    const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (next > eocd) throw new DocxError(DAMAGED);
    if (entry.flags & 1) throw new DocxError('The .docx file is encrypted. Save a copy without a password, save it as .txt, or paste the text.');
    if (names.decode(bytes.subarray(at + 46, at + 46 + nameLength)) === wanted) found = entry;
    at = next;
  }
  if (!found) throw new DocxError(`${NOT_DOCX} It has no ${DOCUMENT}.`);
  if (found.packed === 0xffffffff || found.size === 0xffffffff || found.local === 0xffffffff) {
    throw new DocxError('The .docx file uses ZIP64, which a resume never needs. Save it again from Word, save it as .txt, or paste the text.');
  }
  return found;
}

const TOO_MUCH_TEXT = 'The text inside the .docx file is over 10 MB once unpacked, far too much for a resume.';

// The entry's bytes as text. The size in the header is checked first, but the unpacked bytes are
// counted too and reading stops at the limit, so a file that lies about its size (a zip bomb)
// cannot fill memory.
async function unpack(bytes, entry) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.local + 30 > bytes.length || view.getUint32(entry.local, true) !== LOCAL) throw new DocxError(DAMAGED);
  const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
  if (start + entry.packed > bytes.length) throw new DocxError(DAMAGED);
  if (entry.size > MAX_XML_BYTES) throw new DocxError(TOO_MUCH_TEXT);
  const data = bytes.subarray(start, start + entry.packed);

  if (entry.method === 0) {
    if (entry.packed > MAX_XML_BYTES) throw new DocxError(TOO_MUCH_TEXT);
    return new TextDecoder().decode(data);
  }
  if (entry.method !== 8) throw new DocxError(`The .docx file is packed in a way that cannot be read here (method ${entry.method}). Save it again from Word, save it as .txt, or paste the text.`);

  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_XML_BYTES) {
      await reader.cancel().catch(() => {});
      throw new DocxError(TOO_MUCH_TEXT);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(all);
}

// ---- document.xml to text ----

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decode(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/gi, (whole, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

// The tags that matter, in document order. The paragraph properties come as one token, because
// their tab stops are <w:tab> elements too. Deleted text from tracked changes (<w:delText>) and
// field codes (<w:instrText>) do not match, so they are left out.
const TOKEN = /<w:pPr\b[\s\S]*?<\/w:pPr>|<w:p\b[^>]*?\/>|<w:p\b[^>]*>|<\/w:p>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<w:noBreakHyphen\b[^>]*\/>/g;

// Title and Heading1 become "# ", Heading2 and Heading3 "## ", numbered or bulleted paragraphs "- ".
function line({ props, text }) {
  const style = /<w:pStyle\s+w:val="([^"]*)"/.exec(props)?.[1] ?? '';
  let prefix = '';
  if (/^(Title|Heading1)$/i.test(style)) prefix = '# ';
  else if (/^Heading[23]$/i.test(style)) prefix = '## ';
  else if (/<w:numPr\b/.test(props) || /^ListBullet\d?$/i.test(style)) prefix = '- ';
  const clean = text
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/[  ]+$/gm, '')
    .replace(/^\s+/, '');
  return clean ? prefix + clean : '';
}

// One line per <w:p>; <w:tab/> is a space and <w:br/> a line break. A text box holds paragraphs
// inside a paragraph, so open paragraphs are kept on a stack and each becomes a line when it closes.
function xmlToText(xml) {
  const lines = [];
  const open = [];
  // A text box can be stored twice, once for older Word versions; keep one copy.
  const body = xml.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, '');
  for (const m of body.matchAll(TOKEN)) {
    const tag = m[0];
    const p = open.at(-1);
    if (tag.startsWith('<w:pPr')) {
      if (p) p.props = tag;
    } else if (tag === '</w:p>') {
      if (open.length) lines.push(line(open.pop()));
    } else if (/^<w:p\b/.test(tag)) {
      if (tag.endsWith('/>')) lines.push('');
      else open.push({ props: '', text: '' });
    } else if (!p) {
      continue; // text outside any paragraph
    } else if (m[1] !== undefined) {
      p.text += decode(m[1]);
    } else if (tag.startsWith('<w:tab')) {
      p.text += ' ';
    } else if (tag.startsWith('<w:noBreakHyphen')) {
      p.text += '-';
    } else {
      p.text += '\n';
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\s*$/, '\n');
}
