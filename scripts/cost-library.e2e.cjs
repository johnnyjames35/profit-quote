const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const {tmpdir} = require('node:os');
const {chromium} = require('playwright');
const {startPreview} = require('./cost-library-preview.cjs');

function httpRequest(socketPath, url, {method='GET',headers={},body}={}) {
  return new Promise((resolve,reject)=>{
    if (body) headers={...headers,'content-length':Buffer.byteLength(body)};
    const req=http.request({socketPath,path:url,method,headers},res=>{
      const bytes=[];
      res.on('data',chunk=>bytes.push(chunk));
      res.on('end',()=>{
        const payload=Buffer.concat(bytes);
        resolve({status:res.statusCode,headers:res.headers,body:payload,json:()=>JSON.parse(payload.toString())});
      });
      res.on('error',reject);
    });
    req.setTimeout(15000,()=>req.destroy(new Error('Test request timed out: '+method+' '+url)));
    req.on('error',reject);
    req.end(body);
  });
}

(async()=>{
  const {app, db, server, url, token, secondToken} = await startPreview();
  const socketPath = process.platform==='win32'
    ? String.raw`\\.\pipe\pq-cost-library-test-`+process.pid
    : path.join(tmpdir(),'pq-cost-library-test-'+process.pid+'.sock');
  const privateServer=http.createServer(app);
  await new Promise((resolve,reject)=>{privateServer.once('error',reject);privateServer.listen(socketPath,resolve);});
  let browser;
  try {
    const headers = jwt=>({Authorization:'Bearer '+jwt,'Content-Type':'application/json'});
    const request = (pathname, jwt, options={})=>httpRequest(socketPath,pathname,{...options,headers:headers(jwt)});
    const otherRate = await request('/api/cost-library', secondToken, {method:'POST',body:JSON.stringify({
      name:'Other account only', trade:'Roofing', unit:'m', unitPence:343
    })});
    assert.equal(otherRate.status, 201);
    const otherId = (await otherRate.json()).id;
    assert.deepEqual(await (await request('/api/cost-library',token)).json(),[]);
    const forbid = await request('/api/cost-library/'+otherId,token,{method:'PATCH',body:JSON.stringify({
      name:'Changed',trade:'Roofing',unit:'m',unitPence:1
    })});
    assert.equal(forbid.status,404);
    const guest = await httpRequest(socketPath,'/api/guest/start',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({browser_id:'cost-library-test-guest'})}).then(response=>response.json());
    assert.equal((await request('/api/cost-library',guest.token)).status,403);

    browser = await chromium.launch({headless:true,...(process.env.PQ_BROWSER_PATH?{executablePath:process.env.PQ_BROWSER_PATH}:{})});
    const page = await browser.newPage({viewport:{width:390,height:844}});
    await page.context().route('**/*', async route=>{
      const req=route.request();
      const target=new URL(req.url());
      if (target.origin!==url) return route.abort();
      const response=await httpRequest(socketPath,target.pathname+target.search,{
        method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()
      });
      const headers=Object.fromEntries(Object.entries(response.headers).map(([name,value])=>[name,String(value)]));
      return route.fulfill({status:response.status,headers,body:response.body});
    });
    const pageErrors=[];
    page.on('pageerror', error=>pageErrors.push(error.message));
    await page.goto(url+'/preview');
    await page.locator('#app-screen').waitFor({state:'visible'});
    await page.getByText('Build a New Quote',{exact:true}).click();
    await page.locator('#q-job-type').selectOption('bathroom');
    await page.getByRole('button',{name:'Wall tiling',exact:true}).click();
    for (let step=1; step<=3; step++) await page.locator('#step-'+step+' .btn-next').click();
    await page.locator('#cost-library summary').click();
    await page.locator('#cost-trade').selectOption('Tiling');
    await page.getByRole('button',{name:'Add White ceramic wall tiles',exact:true}).click();
    await page.getByLabel('Quantity (m²)',{exact:true}).fill('12');
    assert.equal(await page.locator('#cost-subtotal').textContent(),'£240.00');

    await page.locator('#cost-new-rate').click();
    await page.getByLabel('Item name',{exact:true}).fill('Copper pipe');
    await page.getByLabel('Trade name',{exact:true}).fill('Plumbing');
    await page.locator('#cost-form [name="unit"]').selectOption('m');
    await page.locator('#cost-form [name="price"]').fill('7.20');
    await page.getByRole('button',{name:'Save rate',exact:true}).click();
    await page.getByRole('button',{name:'Add Copper pipe',exact:true}).click();
    await page.getByLabel('Quantity (m)',{exact:true}).fill('3');
    await page.locator('#q-materials').fill('15');
    assert.equal(await page.locator('#cost-subtotal').textContent(),'£261.60');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    if(process.env.PQ_COST_CAPTURE_DIR) await page.screenshot({path:path.join(process.env.PQ_COST_CAPTURE_DIR,'profit-quote-cost-library-preview.png')});
    for (let step=4; step<=5; step++) await page.locator('#step-'+step+' .btn-next').click();
    await page.locator('#btn-download-pdf').waitFor({state:'visible'});
    const saved = await page.evaluate(()=>currentQuoteData);
    assert.equal(saved.quote_data.materials,276.6);
    assert.equal(saved.quote_data.manualMaterials,15);
    assert.equal(saved.quote_data.costLibraryLines[1].unitPence,720);

    const pdfDownload = page.waitForEvent('download');
    await page.locator('#btn-download-pdf').click();
    const download = await pdfDownload;
    const fs = require('node:fs');
    const pdfBytes = fs.readFileSync(await download.path());
    assert.equal(pdfBytes.subarray(0,5).toString(),'%PDF-');
    if(process.env.PQ_COST_CAPTURE_DIR) await download.saveAs(path.join(process.env.PQ_COST_CAPTURE_DIR,'profit-quote-cost-library-customer-example.pdf'));

    const accountRates = await (await request('/api/cost-library',token)).json();
    assert.equal(accountRates.length,1);
    assert.equal(accountRates[0].trade,'Plumbing');
    const patchRate = await request('/api/cost-library/'+accountRates[0].id, token, {method:'PATCH',
      body:JSON.stringify({name:'Copper pipe',trade:'Plumbing',unit:'m',unitPence:999})});
    assert.equal(patchRate.status,200);
    const snapshots = await db.query('SELECT quote_data FROM quotes WHERE id=$1',[saved.id]);
    assert.equal(snapshots.rows[0].quote_data.costLibraryLines[1].unitPence,720);
    await page.reload();
    await page.waitForFunction(id=>quotes.some(quote=>quote.id===id),saved.id);
    await page.evaluate(id=>editQuote(id),saved.id);
    assert.equal(await page.locator('#q-materials').inputValue(),'15');
    assert.equal(await page.locator('#cost-subtotal').textContent(),'£261.60');
    const customerDocument = require('../public/quotation-document').render(saved,{name:'Preview Trades'});
    assert.match(customerDocument,/Copper pipe — 3 m/);
    assert.match(customerDocument,/White ceramic wall tiles — 12 m²/);
    assert.doesNotMatch(customerDocument,/£7\.20|£20\.00|unitPence|wickes\.co\.uk/);
    assert.deepEqual(pageErrors,[]);

    await page.goto(url+'/dashboard?login=1');
    await page.locator('#login-screen').waitFor({state:'visible'});
    assert.equal(await page.locator('#app-screen').isVisible(),false);

    await page.evaluate(()=>localStorage.removeItem('pq_token'));
    await page.goto(url+'/dashboard?try=1');
    await page.locator('#sec-builder').waitFor({state:'visible'});
    await page.locator('#q-job-type').selectOption('bathroom');
    await page.getByRole('button',{name:'Wall tiling',exact:true}).click();
    for (let step=1; step<=3; step++) await page.locator('#step-'+step+' .btn-next').click();
    await page.locator('#cost-library summary').click();
    await page.getByRole('button',{name:'Add White ceramic wall tiles',exact:true}).click();
    assert.equal(await page.locator('#cost-new-rate').isVisible(),false);
    assert.equal(await page.locator('#cost-subtotal').textContent(),'£20.00');
    for (let step=4; step<=5; step++) await page.locator('#step-'+step+' .btn-next').click();
    await page.locator('#btn-download-pdf').waitFor({state:'visible'});
    const guestQuote = await page.evaluate(()=>currentQuoteData);
    assert.match(guestQuote.reference,/^Q-/);
    assert.equal(guestQuote.quote_data.materials,20);
    const guestDownload = page.waitForEvent('download');
    await page.locator('#btn-download-pdf').click();
    assert.equal(fs.readFileSync(await (await guestDownload).path()).subarray(0,5).toString(),'%PDF-');
    assert.deepEqual(pageErrors,[]);
    console.log('Cost Library flow passed: starter rates, custom rates, quantity, quote maths, PDF, saved-quote snapshots and account isolation.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve=>privateServer.close(resolve));
    await new Promise(resolve=>server.close(resolve));
    await db.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
