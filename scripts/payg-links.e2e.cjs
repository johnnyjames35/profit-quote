const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const express = require('express');
const {PGlite} = require('@electric-sql/pglite');
const {chromium, devices} = require('playwright');

async function run() {
  const root = path.resolve(__dirname, '..');
  process.env.JWT_SECRET = 'isolated-browser-test';
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(root, 'schema.sql'), 'utf8'));
  const app = express();
  const query = db.query.bind(db);
  app.locals.pool = {query, connect: async () => ({query, release() {}})};
  let checkoutAttempts = 0;
  app.use(express.json());
  app.get('/api/billing/offer', (_req, res) => res.json({paid_first: true}));
  app.use('/api/billing', (_req, res) => {
    checkoutAttempts++;
    res.sendStatus(418);
  });
  for (const route of ['guest','quotes','settings','auth']) {
    app.use('/api/'+route, require('../routes/'+route));
  }
  app.post('/api/events', (_req, res) => res.json({ok: true}));
  app.use(require('../routes/commercial-pages'));
  app.use(express.static(path.join(root, 'public'), {extensions: ['html']}));
  const srv = app.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const base = 'http://127.0.0.1:'+srv.address().port;
  let browser;
  try {
    const binary = process.env.PQ_BROWSER_PATH;
    const args = binary && path.basename(binary) === 'chromium' ? require('@sparticuz/chromium').args : [];
    const paygPages = require('../utils/commercial-pages').filter(s => s === 'trade-estimating-software-uk' || (s.startsWith('quoting-software-for-') && s !== 'quoting-software-for-plumbers'));
    for (const opts of [{viewport:{width:1440,height:1000}}, {...devices['Pixel 7'],viewport:{width:390,height:844}}]) {
      browser = await chromium.launch({headless:true, args, ...(binary ? {executablePath:binary} : {})});
      const context = await browser.newContext(opts);
      await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      const page = await context.newPage();
      const noOldOffer = async () => {
        assert.doesNotMatch(await page.locator('body').innerText(), /7[ -]day unlimited trial|seven[ -]day unlimited trial/i);
      };
      const open = async (slug) => {
        await page.goto(base+'/'+slug);
        const no = page.getByRole('button',{name:'No thanks',exact:true});
        if(await no.isVisible()) await no.click();
      };
      const checkPayg = async () => {
        await page.locator('#register-screen').waitFor({state:'visible'});
        const description = page.locator('#register-screen .login-sub:not(#quote-signup-prompt)');
        await description.waitFor({state:'visible'});
        assert.match(await description.innerText(), /£5 for one quote/);
        assert.match(await description.innerText(), /No payment is taken when you register/);
        assert.equal(await page.locator('#app-screen').isVisible(), false);
        await noOldOffer();
      };
      for (const slug of paygPages) {
        await open(slug);
        const links = page.getByRole('link',{name:/£5/}).filter({hasText:/quote|price/i});
        const hrefs = await links.evaluateAll(nodes => nodes.map(node => node.href));
        assert.equal(hrefs.length,5,slug);
        for (const href of hrefs) {
          const url = new URL(href);
          assert.equal(url.pathname,'/dashboard');
          assert.equal(url.searchParams.get('buy'),'payg');
          assert.equal(url.searchParams.get('source'),slug);
        }
        await links.nth(opts.viewport.width < 500 ? 3 : 1).click();
        await page.waitForURL(u => u.pathname === '/dashboard' && u.searchParams.get('buy') === 'payg');
        await checkPayg();
      }
      await open('quoting-software-for-plumbers');
      await page.getByRole('link',{name:'Buy one quote for £5',exact:true}).click();
      await checkPayg();
      await open('quoting-software-for-plumbers');
      await page.getByRole('link',{name:/Try three free guest quotes/i}).first().click();
      await page.locator('#step-1').waitFor({state:'visible'});
      assert.equal(await page.locator('#register-screen').isVisible(),false);
      assert.equal(await page.locator('#subscription-dialog').isVisible(),false);
      await noOldOffer();
      await browser.close();
      browser = null;
      console.log('Passed at '+opts.viewport.width+'px: 20 paid link targets, 4 signed-out journeys, plumber paid/free controls, no outdated offer');
    }
    assert.equal(checkoutAttempts,0);
    console.log('No checkout request made; external browser requests blocked.');
  } finally {
    if(browser) await browser.close();
    await new Promise(r=>srv.close(r));
    await db.close();
  }
}
run().catch(e => { console.error(e); process.exitCode=1; });
