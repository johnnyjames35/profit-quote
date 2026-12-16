const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('homepage ownership copy is confident and does not undermine trust', () => {
  const homepage = read('public/index.html');
  assert.doesNotMatch(homepage, /early-stage product|invented testimonials/i);
  assert.match(homepage, /built and operated by Big Bulldog UK Ltd/i);
  assert.match(homepage, /hello@profitquote\.co\.uk/i);
});
const publicSearchPages = [
  'index.html',
  'about.html',
  'knowledge-centre.html',
  'turnover-vs-profit-explained.html',
  'how-to-write-a-professional-quote.html',
  'how-to-price-a-building-job.html',
  'how-to-price-labour-correctly.html',
  'how-to-calculate-construction-overheads.html',
  'how-to-calculate-profit-margin.html',
  'quote-vs-estimate.html',
  'stop-underquoting-jobs.html',
  '25-costs-tradespeople-forget.html',
  'employment-law-changes-cost-of-employing-staff.html'
];

test('every public search landing page is included in GA4 measurement', () => {
  publicSearchPages.forEach((file) => {
    assert.match(read(`public/${file}`), /G-D6L8EB3PWK/, `${file} is missing the GA4 tag`);
  });
});

test('homepage has one canonical commercial search identity', () => {
  const html = read('public/index.html');
  assert.match(html, /<title>Quoting Software for UK Tradespeople \| ProfitQuote<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/profitquote\.co\.uk\/">/);
  assert.match(html, /Quoting software for UK tradespeople/);
  assert.match(html, /SoftwareApplication/);
});

test('private application screens explicitly prevent indexing', () => {
  assert.match(read('public/admin.html'), /name="robots" content="noindex, nofollow"/);
  assert.match(read('public/dashboard.html'), /name="robots" content="noindex, nofollow"/);
  assert.match(read('server.js'), /X-Robots-Tag', 'noindex, nofollow'/);
});

test('duplicate homepage URLs permanently redirect to the canonical host', () => {
  const server = read('server.js');
  assert.match(server, /www\.profitquote\.co\.uk/);
  assert.match(server, /res\.redirect\(301, `https:\/\/profitquote\.co\.uk/);
  assert.match(server, /req\.path\.toLowerCase\(\) === '\/index\.html'/);
});

test('transparent company and author page is included in the sitemap', () => {
  const about = read('public/about.html');
  assert.match(about, /Big Bulldog UK Ltd/);
  assert.match(about, /John James/);
  assert.match(read('public/sitemap.xml'), /https:\/\/profitquote\.co\.uk\/about\.html/);
});

test('the demonstrated turnover versus profit opportunity answers its query directly', () => {
  const html = read('public/turnover-vs-profit-explained.html');
  assert.match(html, /<title>Turnover vs Profit: What’s the Difference\? \| ProfitQuote<\/title>/);
  assert.match(html, /<h1 class="article-h1">Turnover vs Profit: What’s the Difference\?<\/h1>/);
  assert.match(html, /Profit = turnover − business costs/);
  const updated = html.match(/Last updated: (\d{1,2} [A-Za-z]+ \d{4})/);
  assert.ok(updated, 'the article shows an update date');
  const visibleDate = new Date(updated[1] + ' 00:00:00 UTC').toISOString().slice(0, 10);
  assert.ok(html.includes(`"dateModified": "${visibleDate}"`), 'structured and visible dates agree');
});

test('the builder quote template page targets commercial intent and routes readers into the free product', () => {
  const html = read('public/how-to-write-a-professional-quote.html');
  assert.match(html, /<title>Free Builder Quote Template: How to Write a Job Quote \| ProfitQuote<\/title>/);
  assert.match(html, /<h1 class="article-h1">Free Builder Quote Template: How to Write a Professional Job Quote<\/h1>/);
  assert.match(html, /"dateModified": "2026-09-01"/);
  assert.match(html, /href="\/dashboard\?try=1&amp;source=builder-quote-template"/);
  assert.match(html, /href="\/dashboard\?try=1&amp;source=builder-quote-template">Create a Profit-Checked Quote Free/);
  assert.match(html, /<script src="\/public-events.js\?v=[a-f0-9]{12}"><\/script>/);
});

