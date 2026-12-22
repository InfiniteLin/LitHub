import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness } from './pdf-view.harness.mjs';

async function testOutlineAndPagination() {
  const { PdfView, pane, makeDoc, idle } = harness();
  const doc = makeDoc('toc.pdf', Array.from({ length: 12 }, () => [612, 792]));
  doc.getOutline = async () => [
    {
      title: '1 Introduction',
      dest: [{ num: 1 }, { name: 'XYZ' }, 0, 700, null],
      items: [
        { title: '1.1 Motivation', dest: 'sec-motivation', items: [] },
      ],
    },
    { title: '2 Methods', dest: [5, { name: 'FitH' }, 600], items: [] },
  ];
  doc.getDestination = async (name) => name === 'sec-motivation' ? [{ num: 2 }, { name: 'XYZ' }, 0, 500, null] : null;
  doc.getPageIndex = async (ref) => ref.num === 1 ? 0 : ref.num === 2 ? 2 : 0;

  const pageEvents = [];
  await PdfView.mount(pane, 'toc.pdf', { onPageChange: (info) => pageEvents.push(info) });
  await idle(pane);

  assert.deepEqual(PdfView.pageInfo(pane), { current: 1, total: 12 });
  const outline = await PdfView.getOutline(pane);
  assert.equal(outline.length, 2);
  assert.equal(outline[0].page, 1);
  assert.equal(outline[0].items[0].page, 3);
  assert.equal(outline[1].page, 6);

  // Position mock pages vertically so scrollToPage computes distinct scrollTop values.
  pane._pdf.metas.forEach((meta, i) => {
    meta.sides[0].div.rect = () => ({
      top: i * 900 - pane.scrollTop,
      bottom: i * 900 + 860 - pane.scrollTop,
      left: 0,
      right: 660,
      width: 660,
      height: 860,
    });
  });

  const jumped = await PdfView.jumpToDestination(pane, 'sec-motivation');
  assert.equal(jumped, true);
  assert.equal(PdfView.pageInfo(pane).current, 3);
  assert.ok(pane.scrollTop > 1500);
  assert.ok(pageEvents.some((e) => e.current === 3 && e.total === 12));

  assert.equal(PdfView.scrollToPage(pane, 10), true);
  assert.equal(PdfView.pageInfo(pane).current, 10);
  await PdfView.dispose(pane);
  console.log('PASS outline resolution, destination jump and page navigation');
}

async function testCrossPageSearch() {
  const { PdfView, pane, makeDoc, makePage, controls, idle } = harness();
  const texts = [
    ['Abstract: Transformer models scale well.'],
    ['Related work on neural networks.'],
    ['The Transformer architecture uses attention. Another transformer variant appears here.'],
    ['Conclusion and future work.'],
  ];
  makeDoc('search.pdf', Array.from({ length: texts.length }, () => [612, 792]));
  controls.page = (_doc, n) => {
    const page = makePage(n, [612, 792]);
    page.getTextContent = async () => ({ items: texts[n - 1].map((str) => ({ str, hasEOL: true })) });
    return page;
  };

  await PdfView.mount(pane, 'search.pdf');
  await idle(pane);

  const res = await PdfView.search(pane, 'transformer');
  assert.equal(res.total, 3);
  assert.equal(res.current, 1);
  assert.equal(res.page, 1);

  const next = PdfView.stepSearch(pane, 1);
  assert.equal(next.current, 2);
  assert.equal(next.page, 3);

  const next2 = PdfView.stepSearch(pane, 1);
  assert.equal(next2.current, 3);
  assert.equal(next2.page, 3);

  const wrapped = PdfView.stepSearch(pane, 1);
  assert.equal(wrapped.current, 1);
  assert.equal(wrapped.page, 1);

  const sensitive = await PdfView.search(pane, 'Transformer', { caseSensitive: true });
  assert.equal(sensitive.total, 2);

  PdfView.clearSearch(pane);
  assert.equal(pane._pdf.search, null);
  await PdfView.dispose(pane);
  console.log('PASS cross-page PDF search, stepping, case sensitivity and clearing');
}

async function testVisiblePageAntiBlankingUnderTightBudget() {
  const { PdfView, pane, makeDoc, calls, window, idle } = harness();
  window.devicePixelRatio = 4;
  pane.clientWidth = 2000;
  pane.clientHeight = 4000;
  // 4 wide visible pages at DPR=4 would each want ~8M base pixels (32M > 24M MAX_BASE_PIXELS).
  makeDoc('wide.pdf', Array.from({ length: 4 }, () => [1224, 792]));

  await PdfView.mount(pane, 'wide.pdf', { fit: 'width' });
  pane.rect = () => ({ top: 0, bottom: 4000, left: 0, right: 2000, width: 2000, height: 4000 });
  pane._pdf.metas.forEach((meta, i) => {
    meta.sides[0].div.rect = () => ({ top: i * 900, bottom: i * 900 + 850, left: 0, right: 1900, width: 1900, height: 850 });
  });
  const io = calls.observers[0];
  for (const meta of pane._pdf.metas) io.fire(meta.sides[0], true);
  await idle(pane);

  let totalBasePixels = 0;
  for (const meta of pane._pdf.metas) {
    const side = meta.sides[0];
    assert.ok(side.rendered && side.canvas.width > 0 && side.canvas.height > 0,
      `visible page ${side.pageIndex + 1} should not stay blank`);
    totalBasePixels += side.canvas.width * side.canvas.height;
  }
  assert.ok(totalBasePixels <= 24e6, `base pixels ${totalBasePixels} must stay within 24M budget`);
  await PdfView.dispose(pane);
  console.log('PASS visible pages degrade scale gracefully instead of blanking under tight pixel budget');
}

function testAnnotSelectRepaintsOnlyAffectedPages() {
  const source = readFileSync('frontend/js/pdf-annot.js', 'utf8');
  const makeEl = () => ({
    className: '', dataset: {}, style: {}, children: [], innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild(child) { this.children.push(child); return child; },
    querySelector(sel) { return sel === '.pdf-annot' ? this._layer : null; },
  });
  const document = { createElement: () => makeEl() };
  const window = {};
  const PdfAnnot = new Function('window', 'document', source + ';return window.PdfAnnot;')(window, document);

  const paintCounts = [0, 0, 0, 0, 0];
  const pane = {
    id: 'pane-en',
    dataset: { annotationView: 'en' },
    _pdf: {
      metas: paintCounts.map((_, idx) => {
        const layer = makeEl();
        Object.defineProperty(layer, 'innerHTML', {
          get() { return ''; },
          set() { paintCounts[idx]++; },
        });
        const div = makeEl();
        div._layer = layer;
        return { sides: [{ div }] };
      }),
    },
  };
  PdfAnnot.setAll(pane, [
    { id: 'a1', view: 'en', kind: 'highlight', page: 1, color: 'yellow', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] },
    { id: 'a2', view: 'en', kind: 'highlight', page: 4, color: 'blue', rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.05 }] },
  ]);
  paintCounts.fill(0);

  PdfAnnot.select(pane, 'a1');
  assert.deepEqual(paintCounts, [1, 0, 0, 0, 0]);

  paintCounts.fill(0);
  PdfAnnot.select(pane, 'a2');
  assert.deepEqual(paintCounts, [1, 0, 0, 1, 0]);

  paintCounts.fill(0);
  PdfAnnot.select(pane, 'a2');
  assert.deepEqual(paintCounts, [0, 0, 0, 0, 0]);
  console.log('PASS PdfAnnot.select repaints only affected pages');
}

await testOutlineAndPagination();
await testCrossPageSearch();
await testVisiblePageAntiBlankingUnderTightBudget();
testAnnotSelectRepaintsOnlyAffectedPages();
