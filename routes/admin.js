const router = require('express').Router();
const jwt = require('jsonwebtoken');
const { getDailyTrafficReport, getLiveSearchReport } = require('../utils/google-reporting');
const firstQuoteDates = require('../utils/first-quote-dates');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_SECRET = process.env.ADMIN_SECRET || (process.env.JWT_SECRET && process.env.JWT_SECRET + '_admin');

function requireAdmin(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token || !ADMIN_SECRET) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(token, ADMIN_SECRET);
    if (!decoded.admin) return res.status(401).json({ error: 'Not admin' });
    next();
  } catch(e) {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function logEvent(pool, eventType, userId, source) {
  return pool.query(
    'INSERT INTO events (event_type, user_id, source) VALUES ($1,$2,$3)',
    [eventType, userId || null, source || null]
  ).catch(e => console.error('Event log error:', e.message));
}

router.use((req,res,next)=>{
  if(!req.app.locals.bundleBilling)return next();
  if(!req.app.locals.bundleRouter){const b=require('express').Router();req.app.locals.bundleBilling.register(b,requireAdmin,'/users');req.app.locals.bundleRouter=b;}
  req.app.locals.bundleRouter(req,res,next);
});

router.post('/login', (req, res) => {
  if (!ADMIN_PASSWORD || !ADMIN_SECRET) return res.status(503).json({ error: 'Admin sign-in is unavailable' });
  const { password } = req.body || {};
  if (!password || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Incorrect password' });
  }
  const token = jwt.sign({ admin: true }, ADMIN_SECRET, { expiresIn: '12h' });
  res.json({ token });
});

router.get('/first-quote-refunds', requireAdmin, async (req, res)=>{
  try{
    const {rows}=await req.app.locals.pool.query(`
      SELECT p.payment_intent, p.paid_at, r.reason, r.requested_at
      FROM first_quote_refund_requests r
      JOIN commercial_payments p ON p.session_id=r.session_id
      WHERE p.refunded_at IS NULL
      ORDER BY r.requested_at, r.session_id LIMIT 100`);
    res.set('Cache-Control','private, no-store').json({requests:rows});
  }catch(_){res.status(503).json({error:'Refund requests are temporarily unavailable.'});}
});

router.get('/portfolio-dashboard', requireAdmin, async (req,res)=>{
  res.set('Cache-Control','private, no-store');
  res.set('Vary','Authorization');
  const {start,end}=req.query;
  try { require('../utils/owner-report.cjs').range(start,end); }
  catch(e) { return res.status(400).json({error:e.message}); }
  try { res.json(await require('../utils/owner-dashboard').getDashboard({pool:req.app.locals.pool,start,end})); }
  catch { res.status(503).json({error:'Dashboard temporarily unavailable. Please retry.'}); }
});

router.get('/users', requireAdmin, async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const result = await pool.query(`
      SELECT
        u.id,
        u.name,
        u.email,
        u.trade,
        u.created_at,
        u.paid_at,
        u.billing_managed,
        a.trial_started_at AS access_trial_started_at,
        EXISTS(SELECT 1 FROM commercial_subscriptions s WHERE s.user_id=u.id AND s.status='active' AND s.period_end>NOW()) AS subscription_active,
        EXISTS(SELECT 1 FROM commercial_payments p WHERE p.user_id=u.id AND p.credit_available=true) AS has_quote_credit,
        u.first_login_at,
        u.last_active_at,
        COUNT(q.id)::int AS quote_count
      FROM users u
      LEFT JOIN quote_allowances a ON a.id=u.trial_id
      LEFT JOIN quotes q ON q.user_id = u.id
      GROUP BY u.id, a.trial_started_at
      ORDER BY u.created_at DESC
    `);
    res.json({ users: result.rows });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Funnel metrics — admin only. Periods use Europe/London calendar boundaries.
router.get('/funnel', requireAdmin, async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const period = ['today', '7d', '30d', 'all'].includes(req.query.period) ? req.query.period : 'today';
    const lowerBounds = {
      today: "date_trunc('day', NOW() AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London'",
      '7d': "(date_trunc('day', NOW() AT TIME ZONE 'Europe/London') - INTERVAL '6 days') AT TIME ZONE 'Europe/London'",
      '30d': "(date_trunc('day', NOW() AT TIME ZONE 'Europe/London') - INTERVAL '29 days') AT TIME ZONE 'Europe/London'"
    };
    // Legacy tables use timestamp-without-time-zone values written by a UTC
    // Railway session. Make that assumption explicit instead of depending on
    // the current database/session timezone during comparisons.
    const legacyCondition = (column) => period === 'all' ? 'TRUE' : `(${column} AT TIME ZONE 'UTC') >= ${lowerBounds[period]}`;
    const zonedCondition = (column) => period === 'all' ? 'TRUE' : `${column} >= ${lowerBounds[period]}`;

    const [
      visitors, linkedinVisitors, googleVisitors, trialClicks, accountsCreated,
      firstQuotes, totalQuotes, activePaidCustomers,
      guestStarts, guestQuotes, guestConversions, quoteStarts, quoteSends, quoteDownloads,
      signupViews, signupAttempts, signupFailures
    ] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='page_viewed' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='page_viewed' AND source='linkedin' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='page_viewed' AND source='google' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='trial_click' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM users WHERE ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM (${firstQuoteDates}) AS first_quotes WHERE ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c, COUNT(*) FILTER (WHERE user_id IS NOT NULL)::int AS account_quotes FROM quotes WHERE ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c, COALESCE(SUM(CASE plan WHEN 'starter' THEN 19 WHEN 'pro' THEN 29 ELSE 0 END),0)::int AS mrr FROM (SELECT DISTINCT ON(user_id) user_id,plan FROM commercial_subscriptions WHERE status='active' AND period_end>NOW() ORDER BY user_id, CASE plan WHEN 'pro' THEN 0 ELSE 1 END, period_end DESC) active`),
      pool.query(`SELECT COUNT(*)::int AS c FROM guest_sessions WHERE ${zonedCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='anonymous_quote_completed' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM guest_sessions WHERE converted_user_id IS NOT NULL AND ${zonedCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='quote_started' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='quote_sent' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='quote_downloaded' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='signup_screen_viewed' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='signup_attempted' AND ${legacyCondition('created_at')}`),
      pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='signup_failed' AND ${legacyCondition('created_at')}`)
    ]);

    const activity=(await pool.query(`SELECT event_type,source,COUNT(*)::int AS c FROM events WHERE ${legacyCondition('created_at')} GROUP BY event_type,source`)).rows;
    const count=(type,guestOnly=false)=>activity.filter(r=>r.event_type===type&&(!guestOnly||r.source==='guest')).reduce((n,r)=>n+r.c,0);
    const guestSends=(await pool.query(`SELECT COUNT(*)::int AS c FROM events WHERE event_type='quote_sent' AND meta->>'guest_id' IS NOT NULL AND ${legacyCondition('created_at')}`)).rows[0].c;
    const activePaidCount = activePaidCustomers.rows[0].c;
    const traffic=(await pool.query(`SELECT COUNT(*)::int AS page_views,COUNT(DISTINCT visitor_hash)::int AS unique_visitors
      FROM page_visits WHERE ${zonedCondition('created_at')}`)).rows[0];
    const trackingSince=(await pool.query('SELECT started_at FROM traffic_tracking_state WHERE id=TRUE')).rows[0]?.started_at;
    const checkout=(await pool.query(`SELECT COUNT(*)::int AS attempts,
      COUNT(*) FILTER(WHERE outcome='opened')::int AS opened,
      COUNT(*) FILTER(WHERE outcome='failed')::int AS failed,
      COUNT(*) FILTER(WHERE outcome='pending')::int AS pending FROM checkout_attempts WHERE ${zonedCondition('created_at')}`)).rows[0];
    const webhook=(await pool.query(`SELECT event_id,event_type,attempts,last_received_at,http_status,accepted_at
      FROM billing_webhook_receipts ORDER BY last_received_at DESC LIMIT 1`)).rows[0] || null;
    const stripeOutcomes=(await pool.query(`SELECT
      COUNT(*) FILTER(WHERE event_type='checkout.session.async_payment_failed')::int AS failed,
      COUNT(*) FILTER(WHERE event_type='checkout.session.expired')::int AS expired
      FROM stripe_checkout_outcomes WHERE ${zonedCondition('event_created')}`)).rows[0];
    res.set('Cache-Control', 'private, no-store');
    res.json({
      period,
      timezone: 'Europe/London',
      generatedAt: new Date().toISOString(),
      pageViews: traffic.page_views,
      uniqueVisitors: traffic.unique_visitors,
      trackingSince,
      checkoutAttempts: checkout.attempts,
      checkoutFailures: checkout.failed,
      checkoutPending: checkout.pending,
      stripeCheckoutFailures: stripeOutcomes.failed,
      expiredCheckouts: stripeOutcomes.expired,
      lastWebhook: webhook,
      visitorsToday: visitors.rows[0].c,
      totalVisitors: visitors.rows[0].c,
      linkedinVisitors: linkedinVisitors.rows[0].c,
      googleVisitors: googleVisitors.rows[0].c,
      trialClicks: trialClicks.rows[0].c,
      freeQuoteClicks: count('free_quote_click'),
      paygQuoteClicks: count('payg_quote_click'),
      accountsCreated: accountsCreated.rows[0].c,
      recordedSignups: count('account_created'),
      firstQuotes: firstQuotes.rows[0].c,
      totalQuotes: totalQuotes.rows[0].c,
      savedAccountQuotes: totalQuotes.rows[0].account_quotes,
      paidCustomers: count('payg_purchased')+count('subscription_started'),
      activePaidCustomers: activePaidCount,
      guestStarts: guestStarts.rows[0].c,
      guestQuotes: guestQuotes.rows[0].c,
      guestConversions: guestConversions.rows[0].c,
      quoteStarts: quoteStarts.rows[0].c,
      quoteCompletions: count('quote_completed')+count('anonymous_quote_completed'),
      anonymousFreeStarts:count('anonymous_free_use_started'),
      anonymousQuoteStarts:count('quote_started',true),
      anonymousQuoteCompletions:count('anonymous_quote_completed'),
      anonymousQuoteSends:guestSends,
      savePrompts:count('save_prompt_shown'),
      paidConversions:count('payg_purchased')+count('subscription_started'),
      quoteSends: quoteSends.rows[0].c,
      quoteDownloads: quoteDownloads.rows[0].c,
      signupViews: signupViews.rows[0].c,
      signupAttempts: signupAttempts.rows[0].c,
      signupFailures: signupFailures.rows[0].c,
      checkoutStarts: count('checkout_started') + count('checkout_opened'),
      mrr: activePaidCustomers.rows[0].mrr
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Clear funnel tracking events without touching registered users or their quotes.
router.delete('/funnel/events', requireAdmin, async (req, res) => {
  try {
    const result = await req.app.locals.pool.query('DELETE FROM events');
    res.json({ success: true, deletedEvents: result.rowCount });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Clear unconverted guest sessions and their guest-owned quotes only.
// Converted quotes are safe because conversion moves them to user_id and clears guest_id.
router.delete('/funnel/guest-data', requireAdmin, async (req, res) => {
  const pool = req.app.locals.pool;
  try {
    await pool.query('BEGIN');
    const quotes = await pool.query('DELETE FROM quotes WHERE guest_id IS NOT NULL');
    const sessions = await pool.query('DELETE FROM guest_sessions');
    await pool.query('COMMIT');
    res.json({
      success: true,
      deletedGuestQuotes: quotes.rowCount,
      deletedGuestSessions: sessions.rowCount
    });
  } catch(e) {
    await pool.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  }
});

// Mark a user as paid — admin only
router.patch('/users/:id/mark-paid', requireAdmin, async (req, res) => {
  const pool = req.app.locals.pool;
  const { id } = req.params;
  try {
    const result = await pool.query(
      'UPDATE users SET paid_at = NOW() WHERE id = $1 AND NOT EXISTS(SELECT 1 FROM trade_bundle_access WHERE user_id=$1) RETURNING id',
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ success: true });
    logEvent(pool, 'manual_access_granted', id, null);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Mark a user as cancelled — admin only (revokes manual access; preserves saved quotes)
router.patch('/users/:id/mark-cancelled', requireAdmin, async (req, res) => {
  const pool = req.app.locals.pool;
  const { id } = req.params;
  try {
    if(await req.app.locals.bundleBilling?.hasBinding(Number(id))) return res.status(409).json({error:'Cancel Trade Toolkit in Stripe; linked access will follow it.'});
    const exists = await pool.query('SELECT id,billing_managed FROM users WHERE id=$1', [id]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    if(exists.rows[0].billing_managed) return res.status(409).json({error:'Cancel this subscription in Stripe. This control only removes manual access.'});
    await pool.query('UPDATE users SET paid_at=NULL WHERE id=$1',[id]);
    res.json({ success: true });
    logEvent(pool, 'subscription_cancelled', id, null);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete a user (and their quotes) — admin only
router.delete('/users/:id', requireAdmin, async (req, res) => {
  const pool = req.app.locals.pool;
  const { id } = req.params;
  try {
    await pool.query('BEGIN');
    await pool.query('DELETE FROM quotes WHERE user_id = $1', [id]);
    const result = await pool.query('DELETE FROM users WHERE id = $1 RETURNING id', [id]);
    await pool.query('COMMIT');

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ success: true, deletedId: id });
  } catch(e) {
    await pool.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  }
});

// Read-only Google traffic report — admin only. Defaults to yesterday for complete data.
router.get('/reporting/daily', requireAdmin, async (req, res) => {
  try {
    const report = await getDailyTrafficReport({ date: req.query.date, includeComparisons: true });
    const pool = req.app.locals.pool;
    const appResult = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM events WHERE event_type IN ('quote_completed','anonymous_quote_completed') AND (created_at AT TIME ZONE 'UTC') >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND (created_at AT TIME ZONE 'UTC') < (($1::date + 1)::timestamp AT TIME ZONE 'Europe/London')) AS quote_completions,
        (SELECT COUNT(*)::int FROM events WHERE event_type='quote_started' AND (created_at AT TIME ZONE 'UTC') >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND (created_at AT TIME ZONE 'UTC') < (($1::date + 1)::timestamp AT TIME ZONE 'Europe/London')) AS quote_starts,
        (SELECT COUNT(*)::int FROM events WHERE event_type='quote_sent' AND (created_at AT TIME ZONE 'UTC') >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND (created_at AT TIME ZONE 'UTC') < (($1::date + 1)::timestamp AT TIME ZONE 'Europe/London')) AS quote_sends,
        (SELECT COUNT(*)::int FROM events WHERE event_type='quote_downloaded' AND (created_at AT TIME ZONE 'UTC') >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND (created_at AT TIME ZONE 'UTC') < (($1::date + 1)::timestamp AT TIME ZONE 'Europe/London')) AS quote_downloads,
        (SELECT COUNT(*)::int FROM users WHERE (created_at AT TIME ZONE 'UTC') >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND (created_at AT TIME ZONE 'UTC') < (($1::date + 1)::timestamp AT TIME ZONE 'Europe/London')) AS accounts_created,
        (SELECT COUNT(*)::int FROM events WHERE event_type IN ('payg_purchased','subscription_started') AND (created_at AT TIME ZONE 'UTC') >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND (created_at AT TIME ZONE 'UTC') < (($1::date + 1)::timestamp AT TIME ZONE 'Europe/London')) AS purchases
    `, [report.date]);
    const app = appResult.rows[0] || {};
    report.appFunnel = {
      date: report.date,
      timezone: 'Europe/London',
      quoteStarts: app.quote_starts || 0,
      quoteCompletions: app.quote_completions || 0,
      quoteSends: app.quote_sends || 0,
      quoteDownloads: app.quote_downloads || 0,
      accountsCreated: app.accounts_created || 0,
      purchases: app.purchases || 0,
      note: 'Generated quotes include anonymous previews and saved account quotes. Actions and first plan purchases use recorded events; older activity before event tracking may be incomplete.'
    };
    res.set('Cache-Control', 'private, no-store');
    res.json(report);
  } catch (error) {
    const isInputError = error.message.startsWith('date must');
    console.error('Daily reporting error:', error.message);
    res.status(isInputError ? 400 : 502).json({ error: isInputError ? error.message : 'Unable to retrieve Google reporting data' });
  }
});

// Fresh, partial Search Console data using Google's latest 24 available hourly rows.
router.get('/reporting/live', requireAdmin, async (_req, res) => {
  try {
    const report = await getLiveSearchReport();
    res.set('Cache-Control', 'private, no-store');
    res.json(report);
  } catch (error) {
    console.error('Live reporting error:', error.message);
    res.status(502).json({ error: 'Unable to retrieve live Search Console data' });
  }
});

module.exports = router;


