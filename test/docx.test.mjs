import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { DocxError, docxText } from '../public/docx.js';

// Writes a ZIP from entries, so no binary fixture is needed. Each entry is { name, data, method
// (0 stored or 8 deflate, default 8), flags, size (the unpacked size to claim, default the real one) }.
function zip(entries, { totalEntries } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data ?? '');
    const method = e.method ?? 8;
    const packed = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(e.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(e.size ?? raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.flags ?? 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(e.size ?? raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(totalEntries ?? entries.length, 8);
  end.writeUInt16LE(totalEntries ?? entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const documentXml = (paragraphs) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${W}><w:body>${paragraphs.join('')}</w:body></w:document>`;
const styled = (style, text) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const para = (...runs) => `<w:p>${runs.map((r) => (r.startsWith('<') ? `<w:r>${r}</w:r>` : `<w:r><w:t xml:space="preserve">${r}</w:t></w:r>`)).join('')}</w:p>`;
const bullet = (text) => `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const docx = (xml, extra = {}) =>
  zip([{ name: '[Content_Types].xml', data: '<Types/>' }, { name: 'word/document.xml', data: xml, ...extra }]);

// Fictional text from examples/resume-weak.md.
const SAM = documentXml([
  styled('Title', 'Sam Rivera'),
  para('Lakeview, OR', '<w:tab/>', 'sam.rivera@example.com'),
  '<w:p/>',
  '<w:p/>',
  '<w:p/>',
  styled('Heading1', 'Summary'),
  para('I am a hard working web developer who loves building websites.'),
  styled('Heading2', 'Experience'),
  styled('Heading3', 'Web Developer, Bright Harbor Agency (2019 to present)'),
  bullet('Responsible for building websites for clients'),
  bullet('Built a booking plugin used by &quot;local&quot; businesses &amp; shops'),
  // Tab stops in the paragraph properties must not become spaces.
  '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr><w:r><w:t>Junior Developer, Pinecone Print Shop</w:t></w:r><w:r><w:tab/><w:t>2016</w:t></w:r></w:p>',
  para('Line one', '<w:br/>', 'Line two'),
  para('&lt;b&gt; &#169; &#x2019;s &apos;x&apos; &amp;lt;'),
  para('Bell&#7;here'),
  '<w:p><w:r><w:delText>deleted words</w:delText></w:r><w:r><w:t>Kept words</w:t></w:r></w:p>',
]);

test('a .docx becomes Markdown-ish text: headings, bullets, tabs, line breaks, entities', async () => {
  const text = await docxText(docx(SAM));
  assert.equal(
    text,
    [
      '# Sam Rivera',
      'Lakeview, OR sam.rivera@example.com',
      '',
      '# Summary',
      'I am a hard working web developer who loves building websites.',
      '## Experience',
      '## Web Developer, Bright Harbor Agency (2019 to present)',
      '- Responsible for building websites for clients',
      '- Built a booking plugin used by "local" businesses & shops',
      'Junior Developer, Pinecone Print Shop 2016',
      'Line one',
      'Line two',
      "<b> © ’s 'x' &lt;",
      'Bellhere',
      'Kept words',
      '',
    ].join('\n'),
  );
});

test('an ArrayBuffer works as well as a Buffer', async () => {
  const bytes = docx(SAM);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
  assert.match(await docxText(buffer), /^# Sam Rivera\n/);
});

test('a stored (not deflated) document.xml is read too', async () => {
  const text = await docxText(docx(documentXml([styled('Title', 'Sam Rivera'), bullet('Built landing pages')]), { method: 0 }));
  assert.equal(text, '# Sam Rivera\n- Built landing pages\n');
});

test('a text box inside a paragraph keeps both the box and the paragraph', async () => {
  const box = `<w:p><w:r><w:t>Before</w:t></w:r><w:r><mc:AlternateContent><mc:Choice><w:txbxContent>${para('In the box')}</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>${para('In the box')}</w:txbxContent></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t> after</w:t></w:r></w:p>`;
  assert.equal(await docxText(docx(documentXml([box]))), 'In the box\nBefore after\n');
});

test('files that are not a readable Word .docx are refused in plain words', async () => {
  const refuses = (bytes, message) => assert.rejects(docxText(bytes), (err) => err instanceof DocxError && message.test(err.message));
  await refuses(Buffer.from('Sam Rivera\nWeb developer\n'), /not a Word \.docx file\. It is not a ZIP archive/);
  await refuses(zip([{ name: 'word/other.xml', data: '<x/>' }]), /not a Word \.docx file\. It has no word\/document\.xml/);
  await refuses(docx(SAM, { flags: 1 }), /encrypted/);
  await refuses(Buffer.alloc(5 * 1024 * 1024 + 1), /over 5 MB/);
  await refuses(zip([{ name: 'word/document.xml', data: SAM }], { totalEntries: 0xffff }), /ZIP64/);
  await refuses(zip(Array.from({ length: 2001 }, (_, n) => ({ name: `word/media/${n}.txt`, data: '', method: 0 }))), /more than 2000 parts/);
  await refuses(docx(SAM).subarray(0, 400), /damaged|not a ZIP/);
});

test('document.xml over 10 MB once unpacked is refused, even when the header claims less', async () => {
  const huge = documentXml([para('x'.repeat(11 * 1024 * 1024))]);
  await assert.rejects(docxText(docx(huge)), /over 10 MB once unpacked/);
  await assert.rejects(docxText(docx(huge, { size: 1000 })), /over 10 MB once unpacked/);
});
