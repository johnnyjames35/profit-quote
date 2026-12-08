const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const {PGlite} = require('@electric-sql/pglite');

async function startPreview(port=0) {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  delete process.env.BREVO_API_KEY;
  delete process.env.GA_API_SECRET;
  delete process.env.GA4_API_SECRET;
  process.env.PROFITQUOTE_PAID_FIRST = '0';
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
  const account = await db.query(
    'INSERT INTO users (name,email,password_hash,trade,trial_started_at) VALUES ($1,$2,$3,$4,NOW()) RETURNING id',
    ['Preview Trades','preview@example.invalid','preview-only','Bathroom fitting']
  );
  const second = await db.query(
    'INSERT INTO users (name,email,password_hash,trade,trial_started_at) VALUES ($1,$2,$3,$4,NOW()) RETURNING id',
    ['Test Trades','test@example.invalid','preview-only','Plumbing']
  );
  const sign = user => jwt.sign({id:user.id,email:user.email,guest:false},process.env.JWT_SECRET,{expiresIn:'12h'});
  const token = sign(account.rows[0]);
  let queue = Promise.resolve();
  const app = express();
  app.locals.pool = {query:db.query.bind(db),connect:async()=>{
    const previous=queue;
    let release;
    queue=new Promise(resolve=>{ release=resolve; });
    await previous;
    return {query:db.query.bind(db),release};
  }};
  app.use((req,res,next)=>{
    res.set('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; form-action 'self'");
    res.set('X-Robots-Tag','noindex, nofollow');
    next();
  });
  app.use(express.json());
  app.get('/preview',(req,res)=>{
    res.send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Profit Quote private preview</title><script>localStorage.setItem('pq_token',${JSON.stringify(token)});location.replace('/dashboard');</script><body>Opening the private Profit Quote preview.</body></html>`);
  });
  app.use((req,res,next)=>{
    if (req.path.startsWith('/api/') &&
        !/^\/api\/(?:auth\/me$|guest\/start$|cost-library(?:\/\d+)?$|quotes(?:\/preview(?:\/(?:pdf|export))?|\/\d+(?:\/(?:pdf|export))?)?$)/.test(req.path)) {
      return res.status(403).json({error:'This action is unavailable in the private preview.'});
    }
    next();
  });
  for (const name of ['auth','guest','quotes','cost-library']) app.use('/api/'+name,require('../routes/'+name));
  app.use(express.static(path.join(__dirname,'../public')));
  app.get('/dashboard',(req,res)=>res.sendFile(path.join(__dirname,'../public/dashboard.html')));
  const server=await new Promise((resolve,reject)=>{
    const listener=app.listen(port,'127.0.0.1',()=>resolve(listener));
    listener.once('error',reject);
  });
  return {app, db, server, url:'http://127.0.0.1:'+server.address().port, token, secondToken:sign(second.rows[0])};
}

if (require.main === module) {
  startPreview(Number(process.argv[2] || 8794)).then(({url})=>{
    console.log('Private Profit Quote preview: '+url+'/preview');
  }).catch(error=>{ console.error(error); process.exitCode=1; });
}

module.exports = {startPreview};
