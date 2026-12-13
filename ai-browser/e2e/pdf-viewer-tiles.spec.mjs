import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {chromium, webkit} from 'playwright';

const generator = await chromium.launch(process.env.PDF_CHROMIUM_PATH ? {executablePath:process.env.PDF_CHROMIUM_PATH} : {});
const source = await generator.newPage({viewport:{width:800, height:700}});
await source.setContent('<style>body{margin:0}p{font:24px sans-serif}</style><p>Top marker</p><div style="height:9000px"></div><p>Bottom marker</p>');
const pdf = await source.pdf({width:'800px', height:'10000px', printBackground:true});
await generator.close();

const root = new URL('../crates/shell/ui/pdf/', import.meta.url);
const server = createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (name === 'data') { res.setHeader('content-type', 'application/pdf'); res.end(pdf); return; }
  try {
    const type = name.endsWith('.mjs') || name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
    res.setHeader('content-type', type);
    res.end(readFileSync(new URL(name, root)));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await (process.env.PDF_VIEWER_WEBKIT ? webkit : chromium).launch();
try {
  const page = await browser.newPage({viewport:{width:800, height:700}, deviceScaleFactor:2});
  await page.goto(`http://127.0.0.1:${server.address().port}/viewer.html?src=fixture.pdf`);
  await page.waitForFunction(() => document.querySelector('.pdf-tile canvas') && document.querySelector('.textLayer')?.textContent.includes('Bottom marker'));
  const checkVisible = async () => {
    await page.waitForFunction(() => [...document.querySelectorAll('.pdf-tile canvas')].some(canvas => {
      const rect = canvas.getBoundingClientRect();
      return rect.top < innerHeight && rect.bottom > 0 && canvas.width / rect.width >= 1.99;
    }));
    const tiles = await page.locator('.pdf-tile canvas').count();
    assert.ok(tiles < 20, `only nearby tiles should be rendered, got ${tiles}`);
  };
  await checkVisible();
  await page.waitForFunction(() => [...document.querySelectorAll('.pdf-tile canvas')].some(canvas => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < data.length; i += 16) if (data[i + 3] && data[i] < 180 && data[i + 1] < 180 && data[i + 2] < 180) return true;
    return false;
  }));
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await checkVisible();
  await page.waitForFunction(() => ![...document.querySelectorAll('.pdf-tile')].find(tile => tile.style.top === '0px')?.querySelector('canvas'));
  await page.evaluate(() => __pdfZoom(1.5));
  await checkVisible();
  assert.equal(await page.locator('#status').textContent(), '');
  console.log('PASS PDF viewer tiled rendering');
} finally {
  await browser.close();
  server.close();
}
