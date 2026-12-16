const crypto = require('crypto');

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GA4_API_BASE = 'https://analyticsdata.googleapis.com/v1beta';
const SEARCH_CONSOLE_API_BASE = 'https://searchconsole.googleapis.com/webmasters/v3';
const SCOPES = ['https://www.googleapis.com/auth/analytics.readonly', 'https://www.googleapis.com/auth/webmasters.readonly'];
// Bound upstream calls so Express can return JSON before the edge proxy times out.
function reportingFetch(fetchImpl, url, options) {
  return fetchImpl(url, { ...options, signal: AbortSignal.timeout(20000) });
}
let cachedToken = null;

function base64url(value) { return Buffer.from(value).toString('base64url'); }
function loadConfig(env = process.env) {
  const required = ['GOOGLE_SERVICE_ACCOUNT_JSON', 'GA4_PROPERTY_ID', 'SEARCH_CONSOLE_SITE_URL'];
  const missing = required.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Missing reporting configuration: ${missing.join(', ')}`);
  let credentials;
  try { credentials = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON); }
  catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON'); }
  if (credentials.type !== 'service_account' || !credentials.client_email || !credentials.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not a valid service account credential');
  return { credentials: { ...credentials, private_key: credentials.private_key.replace(/\\n/g, '\n') }, propertyId: env.GA4_PROPERTY_ID, siteUrl: env.SEARCH_CONSOLE_SITE_URL, hostname: env.GA4_HOSTNAME || 'profitquote.co.uk' };
}
function validateDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('date must use YYYY-MM-DD');
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error('date must be a real calendar date');
  return date;
}
function ukCalendarDate() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date())
    .reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function yesterday() { return shiftDate(ukCalendarDate(), -1); }
function defaultSearchConsoleDate(date = yesterday()) { return shiftDate(date, -2); }
function shiftDate(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function change(current, previous) {
  return previous ? (current - previous) / previous : null;
}
async function getAccessToken(credentials, fetchImpl) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64url(JSON.stringify({ iss: credentials.client_email, scope: SCOPES.join(' '), aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3600 }));
  const unsigned = `${header}.${claim}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), credentials.private_key).toString('base64url');
  const response = await reportingFetch(fetchImpl, GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }) });
  if (!response.ok) throw new Error(`Google authentication failed (${response.status})`);
  const data = await response.json();
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
  return cachedToken.value;
}
async function googlePost(url, body, token, fetchImpl) {
  const response = await reportingFetch(fetchImpl, url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Google reporting request failed (${response.status})`);
  return response.json();
}
function metric(row, index) { return Number(row?.metricValues?.[index]?.value || 0); }
function searchMetric(row, index) { return Number(row?.[['clicks', 'impressions', 'ctr', 'position'][index]] || 0); }
function topSearchRows(rows, key) {
  return (rows || [])
    .map((row) => ({ [key]: row.keys?.[0] || '', clicks: searchMetric(row, 0), impressions: searchMetric(row, 1), ctr: searchMetric(row, 2), averagePosition: searchMetric(row, 3) }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks || a.averagePosition - b.averagePosition)
    .slice(0, 15);
}

function classifySearchOpportunities(rows, { meaningfulImpressions = 5, lowImpressionThreshold = 2 } = {}) {
  const queryPages = (rows || []).map((row) => {
    const impressions = searchMetric(row, 1);
    const averagePosition = searchMetric(row, 3);
    const lowImpression = impressions <= lowImpressionThreshold;
    let category = 'noise';
    if (impressions >= meaningfulImpressions && averagePosition >= 8 && averagePosition <= 30) category = 'quickWins';
    else if (impressions >= meaningfulImpressions && averagePosition > 30 && averagePosition <= 100) category = 'longerTerm';
    return {
      query: row.keys?.[0] || '',
      page: row.keys?.[1] || '',
      clicks: searchMetric(row, 0),
      impressions,
      ctr: searchMetric(row, 2),
      averagePosition,
      lowImpression,
      positionWarning: lowImpression ? `Position is based on only ${impressions} impression${impressions === 1 ? '' : 's'}` : null,
      category
    };
  }).sort((a, b) => b.impressions - a.impressions || a.averagePosition - b.averagePosition);
  return {
    thresholds: { meaningfulImpressions, lowImpressionThreshold, quickWinPosition: { min: 8, max: 30 }, longerTermPosition: { minExclusive: 30, max: 100 } },
    queryPages,
    quickWins: queryPages.filter((row) => row.category === 'quickWins'),
    longerTerm: queryPages.filter((row) => row.category === 'longerTerm'),
    noise: queryPages.filter((row) => row.category === 'noise')
  };
}

function reportingDimensionFilter(hostname, { includeWwwAlias = false } = {}) {
  const hostFilter = includeWwwAlias
    ? { inListFilter: { values: [hostname, hostname.startsWith('www.') ? hostname.slice(4) : `www.${hostname}`], caseSensitive: false } }
    : { stringFilter: { matchType: 'EXACT', value: hostname, caseSensitive: false } };
  return {
    andGroup: {
      expressions: [
        { filter: { fieldName: 'hostName', ...hostFilter } },
        { notExpression: { filter: { fieldName: 'pagePath', stringFilter: { matchType: 'BEGINS_WITH', value: '/admin', caseSensitive: false } } } }
      ]
    }
  };
}

async function getDailyAggregateSourceReport({ date = yesterday(), hostname: hostnameOverride, siteUrl: siteUrlOverride, env = process.env, fetchImpl = fetch } = {}) {
  validateDate(date);
  const config = loadConfig(env);
  const hostname = hostnameOverride || config.hostname;
  const siteUrl = siteUrlOverride || config.siteUrl;
  const token = await getAccessToken(config.credentials, fetchImpl);
  const gaUrl = `${GA4_API_BASE}/properties/${encodeURIComponent(config.propertyId)}:runReport`;
  const scUrl = `${SEARCH_CONSOLE_API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const dimensionFilter = reportingDimensionFilter(hostname, { includeWwwAlias: true });
  const [gaResult, searchResult] = await Promise.allSettled([
    googlePost(gaUrl, { dateRanges: [{ startDate: date, endDate: date }], dimensionFilter, metrics: [{ name: 'activeUsers' }, { name: 'sessions' }] }, token, fetchImpl),
    googlePost(scUrl, { startDate: date, endDate: date }, token, fetchImpl)
  ]);
  const gaRow = gaResult.status === 'fulfilled' ? gaResult.value.rows?.[0] : null;
  const searchRow = searchResult.status === 'fulfilled' ? searchResult.value.rows?.[0] : null;
  return {
    ga4: gaResult.status === 'fulfilled'
      ? { status: 'OK', date, provisional: true, users: metric(gaRow, 0), sessions: metric(gaRow, 1) }
      : { status: 'MONITORING_UNRESOLVED', date, error: 'Unable to retrieve GA4 data' },
    searchConsole: searchResult.status === 'fulfilled'
      ? { status: 'OK', date, clicks: searchMetric(searchRow, 0), impressions: searchMetric(searchRow, 1), ctr: searchMetric(searchRow, 2), averagePosition: searchMetric(searchRow, 3) }
      : { status: 'MONITORING_UNRESOLVED', date, error: 'Unable to retrieve Search Console data' }
  };
}

async function getDailyTrafficReport({ date = yesterday(), searchConsoleDate, hostname: hostnameOverride, siteUrl: siteUrlOverride, includeComparisons = false, publicLandings = false, env = process.env, fetchImpl = fetch } = {}) {
  validateDate(date);
  searchConsoleDate ??= defaultSearchConsoleDate(date);
  validateDate(searchConsoleDate);
  const config = loadConfig(env);
  const hostname = hostnameOverride || config.hostname;
  const siteUrl = siteUrlOverride || config.siteUrl;
  const token = await getAccessToken(config.credentials, fetchImpl);
  const gaUrl = `${GA4_API_BASE}/properties/${encodeURIComponent(config.propertyId)}:runReport`;
  const scUrl = `${SEARCH_CONSOLE_API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const gaRange = { startDate: date, endDate: date };
  const scRange = { startDate: searchConsoleDate, endDate: searchConsoleDate };
  const scTopRange = { startDate: shiftDate(searchConsoleDate, -29), endDate: searchConsoleDate };
  const dimensionFilter = reportingDimensionFilter(hostname);
  const hostnameFilter = dimensionFilter.andGroup.expressions[0];
  const unknownLanding = { fieldName: 'landingPage', inListFilter: { values: ['(not set)', ''] } };
  if (publicLandings) {
    dimensionFilter.andGroup.expressions[1] = {
      notExpression: { filter: { fieldName: 'landingPage', stringFilter: {
        matchType: 'FULL_REGEXP', value: '^/(admin|dashboard|owner-dashboard|monitoring)([.]html)?(/.*)?$', caseSensitive: false
      } } }
    };
    dimensionFilter.andGroup.expressions.push({ notExpression: { filter: unknownLanding } });
  }
  const comparisonRanges = {
    sevenDay: {
      current: { startDate: shiftDate(date, -6), endDate: date },
      previous: { startDate: shiftDate(date, -13), endDate: shiftDate(date, -7) },
      searchCurrent: { startDate: shiftDate(searchConsoleDate, -6), endDate: searchConsoleDate },
      searchPrevious: { startDate: shiftDate(searchConsoleDate, -13), endDate: shiftDate(searchConsoleDate, -7) }
    },
    thirtyDay: {
      current: { startDate: shiftDate(date, -29), endDate: date },
      previous: { startDate: shiftDate(date, -59), endDate: shiftDate(date, -30) },
      searchCurrent: { startDate: shiftDate(searchConsoleDate, -29), endDate: searchConsoleDate },
      searchPrevious: { startDate: shiftDate(searchConsoleDate, -59), endDate: shiftDate(searchConsoleDate, -30) }
    }
  };
  const gaSummary = (range) => googlePost(gaUrl, { dateRanges: [range], dimensionFilter, metrics: [{ name: 'activeUsers' }, { name: 'sessions' }] }, token, fetchImpl);
  const scSummary = (range) => googlePost(scUrl, range, token, fetchImpl);
  const unknownSessions = publicLandings
    ? googlePost(gaUrl, {
      dateRanges: [gaRange],
      dimensionFilter: { andGroup: { expressions: [hostnameFilter, { filter: unknownLanding }] } },
      metrics: [{ name: 'sessions' }]
    }, token, fetchImpl).then(data => metric(data.rows?.[0], 0), () => null)
    : null;
  const responses = await Promise.all([
    googlePost(gaUrl, { dateRanges: [gaRange], dimensionFilter, metrics: [{ name: 'activeUsers' }, { name: 'sessions' }] }, token, fetchImpl),
    googlePost(gaUrl, { dateRanges: [gaRange], dimensionFilter, dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: [{ name: 'sessions' }, { name: 'activeUsers' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 10 }, token, fetchImpl),
    googlePost(gaUrl, { dateRanges: [gaRange], dimensionFilter, dimensions: [{ name: publicLandings ? 'landingPage' : 'landingPagePlusQueryString' }], metrics: [{ name: 'sessions' }, { name: 'activeUsers' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 10 }, token, fetchImpl),
    googlePost(scUrl, scRange, token, fetchImpl),
    googlePost(scUrl, { ...scTopRange, dimensions: ['query'], rowLimit: 100 }, token, fetchImpl),
    googlePost(scUrl, { ...scTopRange, dimensions: ['page'], rowLimit: 100 }, token, fetchImpl),
    googlePost(scUrl, { ...scTopRange, dimensions: ['query', 'page'], rowLimit: 25000 }, token, fetchImpl),
    ...(includeComparisons ? [
      gaSummary(comparisonRanges.sevenDay.current), gaSummary(comparisonRanges.sevenDay.previous),
      scSummary(comparisonRanges.sevenDay.searchCurrent), scSummary(comparisonRanges.sevenDay.searchPrevious),
      gaSummary(comparisonRanges.thirtyDay.current), gaSummary(comparisonRanges.thirtyDay.previous),
      scSummary(comparisonRanges.thirtyDay.searchCurrent), scSummary(comparisonRanges.thirtyDay.searchPrevious)
    ] : [])
  ]);
  const [gaTotals, gaSources, gaPages, scTotals, scQueries, scPages, scQueryPages, ga7, gaPrevious7, sc7, scPrevious7, ga30, gaPrevious30, sc30, scPrevious30] = responses;
  const totals = scTotals.rows?.[0] || {};
  function comparison(period, ranges, currentGa, previousGa, currentSc, previousSc) {
    const currentGaRow = currentGa.rows?.[0];
    const previousGaRow = previousGa.rows?.[0];
    const currentScRow = currentSc.rows?.[0];
    const previousScRow = previousSc.rows?.[0];
    const current = { users: metric(currentGaRow, 0), sessions: metric(currentGaRow, 1), clicks: searchMetric(currentScRow, 0), impressions: searchMetric(currentScRow, 1), ctr: searchMetric(currentScRow, 2), averagePosition: searchMetric(currentScRow, 3) };
    const previous = { users: metric(previousGaRow, 0), sessions: metric(previousGaRow, 1), clicks: searchMetric(previousScRow, 0), impressions: searchMetric(previousScRow, 1), ctr: searchMetric(previousScRow, 2), averagePosition: searchMetric(previousScRow, 3) };
    return { period, ranges: { ga4: { current: ranges.current, previous: ranges.previous }, searchConsole: { current: ranges.searchCurrent, previous: ranges.searchPrevious } }, current, previous, change: { users: change(current.users, previous.users), sessions: change(current.sessions, previous.sessions), clicks: change(current.clicks, previous.clicks), impressions: change(current.impressions, previous.impressions), ctr: change(current.ctr, previous.ctr), averagePosition: change(current.averagePosition, previous.averagePosition) } };
  }
  const report = {
    date, generatedAt: new Date().toISOString(), reportWindow: { type: 'calendar-day', timezone: 'Europe/London', startDate: date, endDate: date },
    ga4: { date, provisional: true, excludesAdminTraffic: true, users: metric(gaTotals.rows?.[0], 0), sessions: metric(gaTotals.rows?.[0], 1), trafficSources: (gaSources.rows || []).map((row) => ({ source: row.dimensionValues?.[0]?.value || '(not set)', sessions: metric(row, 0), users: metric(row, 1) })), landingPages: (gaPages.rows || []).map((row) => ({ page: row.dimensionValues?.[0]?.value || '(not set)', sessions: metric(row, 0), users: metric(row, 1) })) },
    searchConsole: { date: searchConsoleDate, clicks: searchMetric(totals, 0), impressions: searchMetric(totals, 1), ctr: searchMetric(totals, 2), averagePosition: searchMetric(totals, 3), averagePositionContext: 'Property-wide impression-weighted average across all queries, pages, devices and countries; it is not a rank for a specific search.', topResultsPeriod: { startDate: scTopRange.startDate, endDate: scTopRange.endDate, days: 30 }, topQueries: topSearchRows(scQueries.rows, 'query'), topPages: topSearchRows(scPages.rows, 'page'), opportunities: classifySearchOpportunities(scQueryPages.rows) }
  };
  if (publicLandings) {
    report.ga4.publicLandingsOnly = true;
    report.ga4.unknownLandingSessions = await unknownSessions;
  }
  if (includeComparisons) report.comparisons = {
      sevenDay: comparison('7 days', comparisonRanges.sevenDay, ga7, gaPrevious7, sc7, scPrevious7),
      thirtyDay: comparison('30 days', comparisonRanges.thirtyDay, ga30, gaPrevious30, sc30, scPrevious30)
  };
  return report;
}

function aggregateHourlyRows(rows, latestHour, pageKeyIndex = null) {
  if (!latestHour) return pageKeyIndex === null ? { clicks: 0, impressions: 0, ctr: 0, averagePosition: 0 } : [];
  const cutoff = latestHour.getTime() - (23 * 60 * 60 * 1000);
  const selected = (rows || []).filter((row) => {
    const hour = new Date(row.keys?.[0] || '');
    return !Number.isNaN(hour.getTime()) && hour.getTime() >= cutoff && hour.getTime() <= latestHour.getTime();
  });
  const summarize = (items) => {
    const clicks = items.reduce((sum, row) => sum + searchMetric(row, 0), 0);
    const impressions = items.reduce((sum, row) => sum + searchMetric(row, 1), 0);
    const weightedPosition = items.reduce((sum, row) => sum + (searchMetric(row, 3) * searchMetric(row, 1)), 0);
    return { clicks, impressions, ctr: impressions ? clicks / impressions : 0, averagePosition: impressions ? weightedPosition / impressions : 0 };
  };
  if (pageKeyIndex === null) return summarize(selected);
  const groups = new Map();
  selected.forEach((row) => {
    const key = row.keys?.[pageKeyIndex] || '(not set)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });
  return [...groups.entries()]
    .map(([page, items]) => ({ page, ...summarize(items) }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks)
    .slice(0, 10);
}

async function getLiveSearchReport({ siteUrl: siteUrlOverride, env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const config = loadConfig(env);
  const siteUrl = siteUrlOverride || config.siteUrl;
  const token = await getAccessToken(config.credentials, fetchImpl);
  const scUrl = `${SEARCH_CONSOLE_API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const endDate = ukCalendarDate();
  const startDate = shiftDate(endDate, -2);
  const baseRequest = { startDate, endDate, dataState: 'HOURLY_ALL', rowLimit: 25000 };
  const [hourly, hourlyPages] = await Promise.all([
    googlePost(scUrl, { ...baseRequest, dimensions: ['HOUR'] }, token, fetchImpl),
    googlePost(scUrl, { ...baseRequest, dimensions: ['HOUR', 'PAGE'] }, token, fetchImpl)
  ]);
  const availableHours = (hourly.rows || [])
    .map((row) => new Date(row.keys?.[0] || ''))
    .filter((hour) => !Number.isNaN(hour.getTime()));
  const latestActivityHour = availableHours.length ? new Date(Math.max(...availableHours.map((hour) => hour.getTime()))) : null;
  const configuredLag = Number(env.SEARCH_CONSOLE_LIVE_DELAY_HOURS || 4);
  const lagHours = Number.isFinite(configuredLag) ? Math.min(12, Math.max(1, configuredLag)) : 4;
  const windowEnd = new Date(now - (lagHours * 60 * 60 * 1000));
  windowEnd.setUTCMinutes(0, 0, 0);
  const firstIncompleteHour = new Date(hourly.metadata?.first_incomplete_hour || '');
  const lastCompleteHour = Number.isNaN(firstIncompleteHour.getTime()) ? null : new Date(firstIncompleteHour.getTime() - (60 * 60 * 1000));
  const effectiveWindowEnd = lastCompleteHour && lastCompleteHour < windowEnd ? lastCompleteHour : windowEnd;
  return {
    generatedAt: new Date().toISOString(),
    window: { type: 'latest-24-complete-hours', hours: 24, partial: true, through: effectiveWindowEnd.toISOString(), estimatedThrough: windowEnd.toISOString(), lagHours, latestActivityHour: latestActivityHour?.toISOString() || null, firstIncompleteHour: hourly.metadata?.first_incomplete_hour || null },
    ...aggregateHourlyRows(hourly.rows, effectiveWindowEnd),
    topPages: aggregateHourlyRows(hourlyPages.rows, effectiveWindowEnd, 1)
  };
}
// Private, hostname-scoped dashboard source. Does not change existing scheduled reports.
async function getOwnerDashboardGoogle({hostname,siteUrl,start,end,previousStart,previousEnd,env=process.env,fetchImpl=fetch}) {
  const unavailable=(message)=>({status:'unavailable',error:message});
  let token,config;
  try { config=loadConfig(env); token=await getAccessToken(config.credentials,fetchImpl); }
  catch { return {ga4:unavailable('Google reporting authentication unavailable.'),search:unavailable('Google reporting authentication unavailable.')}; }
  const filter={andGroup:{expressions:[
    {filter:{fieldName:'hostName',inListFilter:{values:[hostname,'www.'+hostname],caseSensitive:false}}},
    {notExpression:{filter:{fieldName:'pagePath',stringFilter:{matchType:'FULL_REGEXP',value:'^/(admin|owner-dashboard\\.html)(/|$).*',caseSensitive:false}}}}
  ]}};
  async function source(type) {
    try {
      const windows=[{startDate:start,endDate:end},{startDate:previousStart,endDate:previousEnd}];
      const summaries=await Promise.all(windows.map(async window=>{
        if (type==='ga4') {
          const data=await googlePost(`${GA4_API_BASE}/properties/${encodeURIComponent(config.propertyId)}:runReport`,{dateRanges:[window],dimensionFilter:filter,metrics:[{name:'totalUsers'},{name:'sessions'},{name:'screenPageViews'},{name:'engagedSessions'}]},token,fetchImpl);
          const names=['totalUsers','sessions','screenPageViews','engagedSessions'];
          const validEmpty=!data.rows?.length && data.kind==='analyticsData#runReport' && !!data.metadata?.timeZone;
          if (!validEmpty && data.metricHeaders?.map(h=>h.name).join(',')!==names.join(',')) throw new Error('Malformed GA report');
          const vals=names.map((_,i)=>data.rows?.[0]?.metricValues?.[i]?.value??'0');
          if (vals.some(v=>!/^\d+$/.test(v))) throw new Error('Malformed GA metrics');
          return {users:Number(vals[0]),sessions:Number(vals[1]),views:Number(vals[2]),engaged:Number(vals[3]),timezone:data.metadata?.timeZone||'Unknown',empty:!data.rows?.length};
        }
        const data=await googlePost(`${SEARCH_CONSOLE_API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,{...window,dataState:'final',type:'web'},token,fetchImpl);
        const r=data.rows?.[0];
        return {clicks:searchMetric(r,0),impressions:searchMetric(r,1),ctr:searchMetric(r,2),position:r?.impressions?searchMetric(r,3):null};
      }));
      return {status:'connected',fetchedAt:new Date().toISOString(),timezone:type==='ga4'?summaries[0].timezone:'America/Los_Angeles',current:summaries[0],previous:summaries[1],note:type==='ga4'?'Recorded traffic, not unique people. Consent, blockers and owner activity affect coverage.':'Finalized web-search data only; recent days can be incomplete.'};
    } catch { return unavailable(type==='ga4'?'GA4 report unavailable.':'Search Console report unavailable.'); }
  }
  const [ga4,search]=await Promise.all([source('ga4'),source('search')]);
  return {ga4,search};
}
function clearTokenCache() { cachedToken = null; }
module.exports = { getDailyTrafficReport, getDailyAggregateSourceReport, getLiveSearchReport, classifySearchOpportunities, clearTokenCache, validateDate, getOwnerDashboardGoogle, defaultSearchConsoleDate };

