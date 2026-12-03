// Run with: node --test test/*.test.js
// The PDF tests need pdfjs-dist@4 and pdf-lib; point ZCL_DEVDEPS at a folder
// whose node_modules has them (they're skipped otherwise).
const path = require('path');
const os = require('os');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { T } = require('./_stub');
const {
  computePageParam, offsetFromAnnotations, offsetFromPageText, meaningfulLabels, readPdfPageInfo,
  citations, withTimeout,
} = T;
const test = require('node:test');
const assert = require('node:assert');

const ann = (label, pageIndex) => ({ annotationPageLabel: label, annotationPosition: { pageIndex } });
// Real annotations from the Gifford article: printed page = PDF page + 69.
const GIFFORD = [ann('93', 23), ann('91', 21), ann('73', 3), ann('98', 28)];

test('1. annotation on that exact page wins', () => {
  assert.strictEqual(computePageParam('93', { annotations: GIFFORD }), '24');
});

test('2. PDF page labels: roman front matter, then arabic', () => {
  const labels = ['i', 'ii', 'iii', 'iv', '1', '2', '3', '4'];
  assert.strictEqual(computePageParam('3', { labels }), '7');
  assert.strictEqual(computePageParam('ii', { labels }), '2');
  assert.strictEqual(computePageParam('II', { labels }), '2');
});

test('3. annotation offset covers unannotated pages (issue #1)', () => {
  assert.strictEqual(offsetFromAnnotations(GIFFORD), 69);
  assert.strictEqual(computePageParam('85', { annotations: GIFFORD }), '16');
  // Slade 2018: one annotation, printed 431 on PDF page 4.
  assert.strictEqual(computePageParam('433', { annotations: [ann('431', 3)] }), '6');
});

test('3b. annotation offset ignores roman labels and outvotes stray ones', () => {
  // 10 on PDF page 20 and 12 on 22 agree (offset -10); the stray 5 on page 100 and roman ix don't count.
  assert.strictEqual(offsetFromAnnotations([ann('ix', 8), ann('10', 19), ann('12', 21), ann('5', 99)]), -10);
});

test('4. printed page numbers in the footer', () => {
  const samples = [];
  for (let p = 1; p <= 10; p++) {
    samples.push({ pageNumber: p, height: 792, items: [
      { str: 'Appetite 125 (2018) 428–437', y: 760 },
      { str: 'Body text with 42 in it', y: 400 },
      { str: String(427 + p), y: 30 },
    ] });
  }
  const off = offsetFromPageText(samples);
  assert.strictEqual(off, 427);
  assert.strictEqual(computePageParam('433', { textOffset: off, numPages: 10 }), '6');
});

test('4b. no consistent printed numbers → no offset', () => {
  const samples = [1, 2, 3, 4].map((p) => ({ pageNumber: p, height: 792, items: [{ str: String(p * 7), y: 30 }] }));
  assert.strictEqual(offsetFromPageText(samples), null);
});

test('5. fallback: plain PDF page, or no page when out of range (not page 1)', () => {
  assert.strictEqual(computePageParam('5', {}), '5');
  assert.strictEqual(computePageParam('500', { numPages: 30 }), null);
  assert.strictEqual(computePageParam('85', { annotations: [ann('xv', 2)], numPages: 30 }), null);
});

test('trivial 1..N page labels are ignored', () => {
  assert.strictEqual(meaningfulLabels(['1', '2', '3']), null);
  // so the annotation offset still applies
  assert.strictEqual(computePageParam('433', { labels: ['1', '2', '3', '4', '5', '6'], annotations: [ann('431', 3)] }), '6');
});

test('4c. page numbers in the header band count too', () => {
  const samples = [1, 2, 3, 4, 5, 6].map((p) => ({ pageNumber: p, height: 792, items: [{ str: String(100 + p), y: 760 }] }));
  assert.strictEqual(offsetFromPageText(samples), 100);
});

test('locators: p., pp., bare numbers and roman numerals', () => {
  const pages = (text) => [...citations(text)].map((c) => [c.key, c.page]);
  assert.deepStrictEqual(pages('[@Gifford, p. 93; @Slade2018, 431]'), [['Gifford', '93'], ['Slade2018', '431']]);
  assert.deepStrictEqual(pages('[@Book2001, pp. xiv]'), [['Book2001', 'xiv']]);
  assert.deepStrictEqual(pages('[@Book2001, ch. 3]'), [['Book2001', null]]);
  assert.deepStrictEqual(pages('mail me@example.com'), []);
  // roman numerals only count after p./pp., so prose isn't read as a page
  assert.deepStrictEqual(pages('@Smith2020, civil rights'), [['Smith2020', null]]);
  assert.deepStrictEqual(pages('@Smith2020, i.e. later'), [['Smith2020', null]]);
  assert.deepStrictEqual(pages('[@Book2001, p. ii]'), [['Book2001', 'ii']]);
});

test('withTimeout falls back when slow or failing', async () => {
  assert.strictEqual(await withTimeout(new Promise(() => {}), 20, 'fallback'), 'fallback');
  assert.strictEqual(await withTimeout(Promise.reject(new Error('x')), 20, 'fallback'), 'fallback');
  assert.strictEqual(await withTimeout(Promise.resolve('ok'), 20, 'fallback'), 'ok');
});

// --- Real PDFs, read with pdf.js ---------------------------------------------
const DEV = process.env.ZCL_DEVDEPS;
const haveDeps = DEV && fs.existsSync(path.join(DEV, 'node_modules', 'pdfjs-dist'))
  && fs.existsSync(path.join(DEV, 'node_modules', 'pdf-lib'));

async function makePdf(file, { pages, footer, labels }) {
  const { PDFDocument, StandardFonts, PDFName } = require(path.join(DEV, 'node_modules', 'pdf-lib'));
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= pages; p++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Body text on PDF page ${p}`, { x: 72, y: 400, size: 12, font });
    if (footer) page.drawText(String(footer(p)), { x: 300, y: 30, size: 10, font });
  }
  if (labels) doc.catalog.set(PDFName.of('PageLabels'), doc.context.obj({ Nums: labels }));
  fs.writeFileSync(file, await doc.save());
}

test('PDF files read through pdf.js', { skip: !haveDeps && 'set ZCL_DEVDEPS to run' }, async () => {
  const pdfjs = await import(pathToFileURL(path.join(DEV, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcl-pdf-'));
  try {
    // Journal article: printed pages 428–437, no page labels in the file.
    const journal = path.join(dir, 'journal.pdf');
    await makePdf(journal, { pages: 10, footer: (p) => 427 + p });
    let info = await readPdfPageInfo(pdfjs, journal);
    assert.deepStrictEqual(info, { numPages: 10, labels: null, textOffset: 427 });
    assert.strictEqual(computePageParam('433', info), '6');

    // Book: roman front matter (i–iv), then 1, 2, … via the PDF's page labels.
    const book = path.join(dir, 'book.pdf');
    await makePdf(book, { pages: 12, labels: [0, { S: 'r' }, 4, { S: 'D' }] });
    info = await readPdfPageInfo(pdfjs, book);
    assert.strictEqual(info.labels[0], 'i');
    assert.strictEqual(computePageParam('3', info), '7');

    // Plain 1..N labels, no printed numbers: locator used as-is, in range only.
    const plain = path.join(dir, 'plain.pdf');
    await makePdf(plain, { pages: 5, labels: [0, { S: 'D' }] });
    info = await readPdfPageInfo(pdfjs, plain);
    assert.strictEqual(info.labels, null);
    assert.strictEqual(computePageParam('4', info), '4');
    assert.strictEqual(computePageParam('9', info), null);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
