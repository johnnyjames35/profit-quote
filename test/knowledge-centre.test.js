const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { canonicalForPost, knowledgeCentre } = require('../routes/knowledge-centre');
const base = 'https://profitquote.co.uk/knowledge-centre.html';

test('article and index canonicals are distinct in server-rendered HTML', async () => {
  for (const [post, expected] of [[undefined, base], ['quote-rejection-reasons', base + '?post=quote-rejection-reasons']]) {
    const html = await new Promise((resolve, reject) => knowledgeCentre({query:{post,utm_source:'test'}}, {type(type){assert.equal(type,'html');return this;},send:resolve}, reject));
    const canonicals = html.match(/<link rel="canonical"[^>]*>/g);
    assert.deepEqual(canonicals, [`<link rel="canonical" href="${expected}">`]);
  }
});

test('malformed or repeated post parameters cannot enter canonical HTML', () => {
  for (const post of ['', ['one','two'], {value:'one'}, '"><script>', '../one', 'one&two', 'a'.repeat(201)]) {
    assert.equal(canonicalForPost(post), base);
  }
});

test('canonical route precedes static file serving', () => {
  const server = fs.readFileSync(require.resolve('../server.js'), 'utf8');
  assert.ok(server.indexOf("app.get('/knowledge-centre.html'") < server.indexOf('app.use(express.static'));
});

test('old ?post= guide addresses redirect permanently to their own guide page', () => {
  const { guideRedirect } = require('../routes/knowledge-centre');
  const slugs = fs.readdirSync(require('node:path').join(__dirname, '../public/guides')).filter((f) => f.endsWith('.html')).map((f) => f.slice(0, -5));
  assert.ok(slugs.length >= 55);
  for (const post of slugs) {
    let result;
    guideRedirect({ query: { post } }, { redirect(code, to) { result = [code, to]; } }, () => assert.fail('should redirect ' + post));
    assert.deepEqual(result, [301, `/guides/${post}.html`]);
  }
  for (const post of [undefined, 'not-a-real-guide', '../server', ['a', 'b'], 'index']) {
    let called = false;
    guideRedirect({ query: { post } }, { redirect() { assert.fail('must not redirect'); } }, () => { called = true; });
    assert.ok(called);
  }
});

test('every guide page is self-canonical, tracked, and listed in the sitemap and hub', () => {
  const path = require('node:path');
  const dir = path.join(__dirname, '../public/guides');
  const sitemap = fs.readFileSync(path.join(__dirname, '../public/sitemap.xml'), 'utf8');
  const hub = fs.readFileSync(path.join(__dirname, '../public/knowledge-centre.html'), 'utf8');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(dir, file), 'utf8');
    const url = `https://profitquote.co.uk/guides/${file}`;
    assert.deepEqual(html.match(/<link rel="canonical"[^>]*>/g), [`<link rel="canonical" href="${url}">`], file);
    assert.match(html, /G-D6L8EB3PWK/, file);
    assert.doesNotMatch(html, /noindex/i, file);
    assert.ok(sitemap.includes(`<loc>${url}</loc>`), file + ' missing from sitemap');
    assert.ok(hub.includes(`href="/guides/${file}"`), file + ' missing from hub');
  }
  assert.doesNotMatch(hub, /trysoro/);
});
