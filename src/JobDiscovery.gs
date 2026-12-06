/**
 * JobDiscovery.gs — job-board poller for Adam's job tracker.
 *
 * Checks employer job boards directly (Greenhouse, Lever, Ashby, Workable, Recruitee) for every company in the
 * "Discovery Companies" tab, plus a few public remote-job feeds, and writes matching roles to "Discovery Leads".
 * The Codex broad-discovery workflow verifies and scores the leads. This file never edits Applications,
 * Job Alerts Review, Screened, Archived, Email Events or Review Queue; it only reads them to avoid duplicates.
 *
 * Install: add this as a NEW file (JobDiscovery.gs) in the tracker's Apps Script project, then run
 * jobDiscoverySetup() once. Everything lives inside the JobDiscovery namespace so it cannot collide with
 * JobTrackerLive.gs. It does not use the script lock, so it never blocks the tracker or its edit handler.
 */
var JobDiscovery = (function () {
  'use strict';

  var VERSION = '2026-12-02.1';

  var CFG = {
    TABS: { companies: 'Discovery Companies', leads: 'Discovery Leads', terms: 'Discovery Terms', log: 'Discovery Log', misses: 'Discovery Misses' },
    TRACKER_TABS: ['Applications', 'Job Alerts Review', 'Screened', 'Archived'],
    MAX_RUNTIME_MS: 4.5 * 60 * 1000,
    WRITE_RESERVE_MS: 40 * 1000,
    POLL_INTERVAL_HOURS: 20,
    FEED_INTERVAL_HOURS: 20,
    HARVEST_INTERVAL_HOURS: 20,
    BATCH_SIZE: 20,
    DETECT_PER_RUN: 60,
    DETECT_PER_DAY: 500,
    IMPORT_INTERVAL_DAYS: 30,
    IMPORT_MIN_RUN_MS: 90 * 1000,
    LISTS: {
      yc: { enabled: true, url: 'https://yc-oss.github.io/api/companies/hiring.json', minTeamSize: 15 },
      remoteintech: { enabled: true, sitemap: 'https://remoteintech.company/sitemap.xml',
        raw: 'https://raw.githubusercontent.com/remoteintech/remote-jobs/main/src/companies/' }
    },
    DAILY_FETCH_BUDGET: 15000,
    PAY_FLOOR: 150000,   // a published maximum base below this is dropped; set your own (the tests assume this value)
    NOT_FOUND_AFTER: 3,
    DESCRIPTION_CHARS: 40000,       // a Sheets cell holds 50,000 characters; 2026-12-02.1 raised this from 20,000 so fewer descriptions are cut
    // Description check: a title with none of the search phrases still becomes a lead when it contains one of these
    // general words and its description has at least DESC_MIN_SIGNALS different Signal phrases from Discovery Terms.
    DESC_TITLE_GATE: /\b(operations|operational|director|manager|lead|head|program|programs|transformation|automation|enablement|delivery|implementation|systems|strategy|excellence|services|experience|productivity)\b/,
    DESC_MIN_SIGNALS: 4,
    DESC_MAX_PER_RUN: 30,
    // 2026-12-02.1: stored posting text, so Lead review can score without re-opening pages it often can't read
    ENRICH_PER_RUN: 40,             // New leads from captures (web search, emails, feeds), Workable and Workday checked against their job board per run
    ENRICH_RECHECK_HOURS: 24,       // a lead whose posting was seen live more recently than this is not checked again
    ENRICH_MIN_CHARS: 600,          // a stored description shorter than this counts as missing
    ENRICH_RETRY_HOURS: 6,          // a lead whose board gave no clear answer waits this long, doubling per failure up to 2 days
    ENRICH_GONE_CONFIRM_HOURS: 24,  // a posting the board no longer has is marked Removed only when a second check this long after the first agrees
    ENRICH_INTERVAL_HOURS: 1,
    EMPTY_BOARD_RECHECK_AFTER: 7,   // an Active board with no open jobs on this many polls in a row (about a week) is detected again; the company may have changed job systems
    WORKDAY_QUERIES: ['operations', 'automation', 'product manager', 'program manager', 'AI'],
    WORKDAY_PAGE_LIMIT: 20,         // Workday returns at most 20 postings per search request
    WORKDAY_MAX_PAGES: 3,
    MUTEX_MS: 6 * 60 * 1000,
    DETECT_PROVIDERS: ['greenhouse', 'ashby', 'lever'],   // Workable is tried last and must match by name with open jobs; Recruitee only when pasted or linked
    WORKABLE_PER_BATCH: 3,          // Workable rate-limits bursts (HTTP 429), so at most 3 Workable requests go out at once
    WORKABLE_PAUSE_MS: 1500,
    RATE_LIMIT_RETRY_HOURS: 2,
    DETECT_RETRY_HOURS: 6,
    FEEDS: ['himalayas', 'jobicy', 'remoteok', 'wwr', 'hn'],
    HIMALAYAS_PAGE_LIMIT: 50,
    HIMALAYAS_MAX_PAGES: 12,
    WWR_FEEDS: [
      'https://weworkremotely.com/categories/remote-customer-support-jobs.rss',
      'https://weworkremotely.com/categories/remote-product-jobs.rss'
    ]
  };

  var COMPANY_HEADERS = ['Company', 'ATS', 'Token', 'Status', 'Last Checked', 'Open Jobs', 'Matching Jobs', 'Failures', 'Source', 'Script Notes', 'Website'];
  // 2026-12-02.1 adds Last Seen (the last time the script saw the posting live on its job board) and Review Priority
  // (0–100; Lead review works the queue highest first). Both are appended at the end so no existing column moves.
  var LEAD_HEADERS = ['Found', 'Lane', 'Company', 'Title', 'Location', 'Location Check', 'Pay', 'Posted', 'Source', 'Posting URL', 'Key', 'Listed', 'Status', 'Decision', 'Score', 'Notes', 'Description', 'Last Seen', 'Review Priority'];
  var TERM_HEADERS = ['Type', 'Lane', 'Phrase', 'Enabled'];
  var MISS_HEADERS = ['Logged', 'Company', 'Role', 'Where Found', 'Posting Link', 'Job System', 'Why Missed', 'Fix', 'Fixed In', 'Status'];
  // Roles Adam found himself that the pipeline missed (Nov 2026). Seeded once; Adam and the automations add rows after that.
  var MISS_SEED = [
    ['2026-11-28', 'Company A', 'Director, Automation Operations', 'LinkedIn', '', '', 'Title: no search phrase matched', 'Added "automation operations" and the description check', '2026-11-28.1', 'Title fixed; job system not checked'],
    ['2026-11-28', 'Company B', 'AI Workflow Enablement Sr Manager', 'LinkedIn', '', '', 'Title: "workflow" sits between "AI" and "enablement"', 'Added a pattern for AI followed later by enablement, workflow, automation and similar words', '2026-11-28.1', 'Title fixed; job system not checked'],
    ['2026-11-28', 'Company C', 'Technical Program Manager', 'Link Adam pasted', 'https://jobs.ashbyhq.com/company-c/aaec441c-156a-45dd-a0a0-452db8f00ef2', 'Ashby', 'Title: "technical program manager" was switched off', 'Switched on', '2026-11-28.1', 'Fixed if the board is in Discovery Companies'],
    ['2026-11-28', 'Company D', 'Implementation Manager', 'Posting Adam pasted', 'https://jobs.ashbyhq.com/company-d/e055fdcd-205c-4da5-8421-252eaf0a6131', 'Ashby', 'Title: no implementation phrases', 'Added "implementation manager" and "implementation lead"', '2026-11-28.1', 'Fixed if the board is in Discovery Companies'],
    ['2026-11-28', 'Company E', 'AD, Tech/Ops Data Partnerships', 'Posting Adam pasted', '', 'Workday', 'Title: excluded by "partnerships"; Workday is not read by the poller', 'Exclusion now allows "data partnerships"', '2026-11-28.1', 'Title fixed; needs alert emails (Workday)'],
    ['2026-11-28', 'Company F', 'Senior Enterprise AI Platform Administrator', 'Recruiter', '', 'Workday', 'Title: excluded by "administrator"; Workday is not read by the poller', 'Exclusion now allows AI and automation administrator roles', '2026-11-28.1', 'Title fixed; needs alert emails (Workday)'],
    ['2026-11-28', 'Company G', 'Manager, AI Transformation', 'LinkedIn', '', 'Workday', 'Workday is not read by the poller (title would match)', 'LinkedIn alerts with Director and Manager levels; Indeed and Built In alert emails', '', 'Open']
  ];
  // Added once by 2026-12-02.1 to existing Discovery Misses tabs (rows already there are left alone).
  var MISS_SEED_VERSION = 2;
  var MISS_SEED_V2 = [
    ['2026-12-02', 'Company H', 'Customer Experience Lead, Support Systems and AI', 'Link Adam pasted', 'https://jobs.ashbyhq.com/company-h/1ffb8d68-a7bc-447d-aba2-38f145f1ce4a', 'Ashby', 'Company H moved to Ashby; the Discovery Companies row did not point at the Ashby board', 'Company H set to Ashby (company-h); boards with no open jobs for about a week are detected again', '2026-12-02.1', 'Fixed if the Ashby board polls'],
    ['2026-12-02', 'Company I', 'Program Manager, Product Data Operations', 'Link Adam pasted (Glassdoor)', '', 'Company I careers site', 'Job system not read by the poller (Company I runs its own careers site)', 'LinkedIn alerts (see Job_Alert_Settings.md)', '', 'Open'],
    ['2026-12-02', 'Company J', 'Lead Product Manager, AI Agents', 'Link Adam pasted', 'https://apply.workable.com/company-j/j/EXAMPLE1234/', 'Workable', 'Captured Nov 19 and 21 but never reviewed: Workable leads had no pay or description, and the queue ran oldest first', 'Poller reads Workable job details; Lead review works the queue by Review Priority', '2026-12-02.1', 'Fixed in code; confirm in live runs']
  ];
  var LOG_HEADERS = ['Time', 'Version', 'Summary', 'Boards Polled', 'Boards Failed', 'Jobs Seen', 'Matches', 'Leads Added', 'Leads Removed', 'Detected', 'Not Found', 'Feeds', 'Fetches Today', 'Seconds', 'Errors'];
  var C = { NAME: 0, ATS: 1, TOKEN: 2, STATUS: 3, CHECKED: 4, OPEN: 5, MATCH: 6, FAIL: 7, SOURCE: 8, NOTES: 9, WEBSITE: 10 };
  var L = { FOUND: 0, LANE: 1, COMPANY: 2, TITLE: 3, LOCATION: 4, LOCCHECK: 5, PAY: 6, POSTED: 7, SOURCE: 8, URL: 9, KEY: 10, LISTED: 11, STATUS: 12, DECISION: 13, SCORE: 14, NOTES: 15, DESC: 16, SEEN: 17, PRIORITY: 18 };
  var LANE_NAMES = { 1: '1 Support Ops', 2: '2 Product Ops', 3: '3 AI building', 4: '4 Business systems', 5: '5 Adjacent', 6: '6 Internal tools PM', 7: '7 Description match' };
  // Bump when DEFAULT_TERMS gains rows; existing Discovery Terms tabs get the new rows once (see syncTerms_).
  var TERMS_VERSION = 3;
  // Changes to rows an earlier version shipped. Applied once, and only to a row whose Enabled cell still holds the
  // shipped value, so a row you changed yourself is left alone.
  var TERM_MIGRATIONS = [
    { version: 3, type: 'include', phrase: 'technical program manager', from: 'no', to: 'Yes' },
    { version: 3, type: 'exclude', phrase: 'partnerships', from: 'yes', to: 'No' },     // replaced by a pattern that allows "data partnerships"
    { version: 3, type: 'exclude', phrase: 'administrator', from: 'yes', to: 'No' }     // replaced by a pattern that allows AI and automation administrators
  ];

  // ---------- clock and properties (overridable in tests) ----------
  var clock = function () { return Date.now(); };
  function now_() { return clock(); }
  function props_() { return PropertiesService.getScriptProperties(); }
  function tz_() { try { return Session.getScriptTimeZone() || 'America/Detroit'; } catch (e) { return 'America/Detroit'; } }
  function dayKey_() { return Utilities.formatDate(new Date(now_()), tz_(), 'yyyyMMdd'); }

  // ---------- text helpers ----------
  function decodeEntities_(s) {
    return String(s == null ? '' : s)
      .replace(/&nbsp;/g, ' ')
      .replace(/&#x([0-9a-f]+);/gi, function (m, h) { return String.fromCharCode(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); })
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  function htmlToText_(html) {
    var s = String(html == null ? '' : html);
    if (/&lt;\s*[a-z\/]/i.test(s)) s = decodeEntities_(s);          // Greenhouse double-escapes its HTML
    s = s.replace(/<\s*(br|p|\/p|\/li|\/h\d|\/div|\/tr)(\s[^>]*)?\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '\n- ').replace(/<[^>]+>/g, ' ');
    s = decodeEntities_(s);
    return s.replace(/[ \t ]+/g, ' ').replace(/ *\n[ \n]*/g, '\n').trim();
  }
  function truncate_(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + ' …[cut]' : s; }

  var COMPANY_SUFFIX_RE = /\b(incorporated|inc|llc|l\.l\.c|ltd|limited|corp|corporation|co|company|plc|gmbh|pbc|sa|ag|bv)\b\.?/g;
  function normCompany_(name) {
    return String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/\.(com|io|ai|co|app|dev|so|xyz|net|org)\b/g, ' ')
      .replace(COMPANY_SUFFIX_RE, ' ').replace(/^\s*the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  // Same rules as the tracker and the Codex prompts: expand abbreviations, keep seniority words.
  function normTitle_(title) {
    var s = ' ' + String(title || '').toLowerCase()
      .replace(/[‐-―]/g, '-').replace(/&/g, ' and ').replace(/\+/g, ' and ')
      .replace(/\bsr\.?(?=[\s,\-\/)]|$)/g, 'senior').replace(/\bjr\.?(?=[\s,\-\/)]|$)/g, 'junior')
      .replace(/\bmgr\b/g, 'manager').replace(/\bops\b/g, 'operations').replace(/\bmgmt\b/g, 'management')
      .replace(/[^a-z0-9]+/g, ' ') + ' ';
    return s.replace(/\s+/g, ' ');
  }
  function titleKey_(title) {
    return normTitle_(title).replace(/\b(remote|hybrid|onsite|on site|us|usa|united states|north america|americas)\b/g, ' ')
      .replace(/\b(req|requisition|job)?\s*\d{3,}\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function nameKey_(company, title) { return 'name:' + normCompany_(company) + '|' + titleKey_(title); }
  function fallbackKey_(company, title, location) {
    return 'name:' + normCompany_(company) + '|' + normTitle_(title).trim() + '|' + String(location || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function boardKey_(provider, board, id) {
    if (!provider || !board || !id || /^(undefined|null)$/i.test(String(id))) return '';
    if (String(provider).toLowerCase() === 'workday') board = String(board).split('/')[0];   // workday:<tenant>:<requisition id>
    return String(provider).toLowerCase() + ':' + String(board).toLowerCase() + ':' + String(id).toLowerCase();
  }
  function postingKey_(provider, board, id, url, company, title, location) {
    var k = boardKey_(provider, board, id), u = canonicalUrl_(url);
    return k || (u ? 'url:' + u : fallbackKey_(company, title, location));
  }
  // Greenhouse, Lever, Ashby and Workable posting IDs are unique across each whole system, so provider + ID names one
  // posting with or without the board. Older rows, the tracker and the Codex automations write provider:id; this script
  // writes provider:board:id. Both reduce to the same ID key, so either form matches the other.
  function idKey_(key) {
    var m = String(key || '').toLowerCase().match(/^(greenhouse|lever|ashby|workable):(?:[^:\s]+:)?([^:\s]+)$/);
    return m ? m[1] + ':' + m[2] : '';
  }
  function keyKnown_(ex, key) {
    var k = String(key || '').toLowerCase(), id = idKey_(k);
    return !!(k && (ex.keys[k] || (id && ex.ids[id])));
  }

  // ---------- URL and key helpers ----------
  var TRACKING_PARAM_RE = /^(utm_.*|gh_src|ref|refid|ref_id|source|src|lever-source|lever-origin|trk|trackingid|fbclid|gclid|mc_cid|mc_eid)$/i;
  function canonicalUrl_(url) {
    var m = String(url || '').trim().match(/^(?:https?:)?\/\/([^\/?#\s]+)([^?#\s]*)(\?[^#\s]*)?/i);
    if (!m) return '';
    var path = m[2].replace(/\/+$/, '');
    var q = (m[3] || '').replace(/^\?/, '').split('&').filter(function (kv) { return kv && !TRACKING_PARAM_RE.test(kv.split('=')[0]); }).sort();
    return 'https://' + m[1].toLowerCase().replace(/^www\./, '') + path + (q.length ? '?' + q.join('&') : '');
  }
  function safeDecode_(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  // Recognize ATS URLs. Returns {provider, token, jobId, key} (jobId/key empty for a board URL) or null.
  function parseAtsUrl_(url) {
    var u = String(url || '').trim(), m;
    if (!u) return null;
    m = u.match(/[?&]gh_jid=(\d+)/i);
    var ghJob = m ? m[1] : '';
    m = u.match(/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_(?:app|board)\?for=)?([a-z0-9_-]+)(?:\/jobs\/(\d+))?/i) ||
        u.match(/boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)(?:\/jobs\/(\d+))?/i);
    if (m && !/^(embed|v1)$/i.test(m[1])) { var gid = m[2] || ghJob; return { provider: 'greenhouse', token: m[1].toLowerCase(), jobId: gid, key: gid ? 'greenhouse:' + gid : '' }; }
    if (ghJob) return { provider: 'greenhouse', token: '', jobId: ghJob, key: 'greenhouse:' + ghJob };
    m = u.match(/jobs(?:\.eu)?\.lever\.co\/([a-z0-9._-]+)(?:\/([0-9a-f-]{36}))?/i) || u.match(/api\.lever\.co\/v0\/postings\/([a-z0-9._-]+)/i);
    if (m) return { provider: 'lever', token: m[1].toLowerCase(), jobId: m[2] ? m[2].toLowerCase() : '', key: m[2] ? 'lever:' + m[2].toLowerCase() : '' };
    m = u.match(/jobs\.ashbyhq\.com\/([^\/?#\s]+)(?:\/([0-9a-f-]{36}))?/i) || u.match(/api\.ashbyhq\.com\/posting-api\/job-board\/([^\/?#\s]+)/i);
    if (m) { var org = safeDecode_(m[1]); return { provider: 'ashby', token: org, jobId: m[2] ? m[2].toLowerCase() : '', key: m[2] ? 'ashby:' + m[2].toLowerCase() : '' }; }
    m = u.match(/apply\.workable\.com\/(?:api\/v\d\/widget\/accounts\/)?([a-z0-9_-]+)(?:\/j\/([a-z0-9]+))?/i);
    if (m) {
      if (m[1].toLowerCase() === 'j') { var sc = (u.match(/apply\.workable\.com\/j\/([a-z0-9]+)/i) || [])[1]; return sc ? { provider: 'workable', token: '', jobId: sc.toUpperCase(), key: 'workable:' + sc.toUpperCase() } : null; }
      return { provider: 'workable', token: m[1].toLowerCase(), jobId: m[2] ? m[2].toUpperCase() : '', key: m[2] ? 'workable:' + m[2].toUpperCase() : '' };
    }
    m = u.match(/\/\/([a-z0-9-]+)\.recruitee\.com(?:\/(?:api\/offers\/?)?(?:o\/([a-z0-9-]+))?)?/i);
    if (m && m[1] !== 'www' && m[1] !== 'api') return { provider: 'recruitee', token: m[1].toLowerCase(), jobId: m[2] || '', key: m[2] ? 'recruitee:' + m[1].toLowerCase() + ':' + m[2].toLowerCase() : '' };
    // Workday (2026-12-02.1): https://<tenant>.wd<N>.myworkdayjobs.com/[en-US/]<site>[/job/<location>/<title>_<requisition id>]
    m = u.match(/\/\/([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:wday\/cxs\/[a-z0-9-]+\/)?(?:[a-z]{2}-[a-z]{2}\/)?([a-z0-9_-]+)(\/(?:job|details)\/[^?#\s]*)?/i);
    var ms = u.match(/\/\/(wd\d+)\.myworkdaysite\.com\/(?:[a-z]{2}-[a-z]{2}\/)?recruiting\/([a-z0-9-]+)\/([a-z0-9_-]+)(\/(?:job|details)\/[^?#\s]*)?/i);
    if (ms) m = [ms[0], ms[2], ms[1], ms[3], ms[4]];                      // same tenant, wd number, site and path
    if (m && m[3].toLowerCase() !== 'wday') {
      var wpath = (m[4] || '').replace(/\/(apply|login)(\/.*)?$/i, '').replace(/\/+$/, ''), wid = wpath ? wpath.split('_').pop() : '';
      if (!/\d/.test(wid) || !/^[a-z0-9-]+$/i.test(wid)) wid = '';
      var tenant = m[1].toLowerCase();
      return { provider: 'workday', token: tenant + '/' + m[2].toLowerCase() + '/' + m[3], jobId: wid, key: wid ? 'workday:' + tenant + ':' + wid.toLowerCase() : '', path: wpath };
    }
    return null;
  }
  var KEY_TOKEN_RE = /\b(greenhouse|lever|ashby|workable|recruitee|smartrecruiters|workday|icims|linkedin|url):([^\s;|,]+)/gi;
  var URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;


  // ---------- search terms ----------
  // Phrases are matched as whole words on the normalized title (Sr. = Senior, Ops = Operations, & = and).
  // Wrap a phrase in /.../ to use a regular expression instead.
  var DEFAULT_TERMS = [
    ['Include', 1, 'support operations'], ['Include', 1, 'support systems'], ['Include', 1, 'support tooling'], ['Include', 1, 'support tools'],
    ['Include', 1, 'customer experience operations'], ['Include', 1, 'cx operations'], ['Include', 1, 'customer operations'],
    ['Include', 1, 'support strategy'], ['Include', 1, 'support programs'], ['Include', 1, 'support enablement'], ['Include', 1, 'support excellence'],
    ['Include', 1, 'escalations'], ['Include', 1, 'escalation manager'], ['Include', 1, 'escalation lead'], ['Include', 1, 'escalation management'],
    ['Include', 1, 'platform operations'], ['Include', 1, 'service operations'],
    ['Include', 1, 'support automation'], ['Include', 1, 'agent assist'], ['Include', 1, 'contact center technology'], ['Include', 1, 'contact center transformation'],
    ['Include', 2, 'product operations'], ['Include', 2, 'product systems'], ['Include', 2, 'product enablement'], ['Include', 2, 'epd operations'],
    ['Include', 2, 'r and d operations'], ['Include', 2, 'engineering operations'], ['Include', 2, 'technical operations'],
    ['Include', 3, 'ai operations'], ['Include', 3, 'ai enablement'], ['Include', 3, 'ai automation'], ['Include', 3, 'ai adoption'],
    ['Include', 3, 'ai transformation'], ['Include', 3, 'ai implementation'], ['Include', 3, 'ai program'], ['Include', 3, 'ai programs'],
    ['Include', 3, 'applied ai'], ['Include', 3, 'generative ai'], ['Include', 3, 'genai'], ['Include', 3, 'ai agents'], ['Include', 3, 'ai agent'],
    ['Include', 3, 'agentic'], ['Include', 3, 'ai workflows'], ['Include', 3, 'automation lead'], ['Include', 3, 'automation manager'],
    ['Include', 3, 'automation program'], ['Include', 3, 'intelligent automation'], ['Include', 3, 'internal tools'], ['Include', 3, 'internal tooling'],
    ['Include', 3, 'automation operations'], ['Include', 3, 'automated operations'], ['Include', 3, 'agent operations'], ['Include', 3, '/^(?!.*\\bproduct (manager|owner)\\b).*\\bworkflow automation\\b/'],
    ['Include', 3, 'conversational ai'],
    // AI with other words in between: "AI Workflow Enablement Manager", "Delivery Lead, Data and AI"
    ['Include', 3, '/\\bai\\b.*\\b(enablement|transformation|adoption|operations|automation|workflow|workflows|platform|programs?|strategy|delivery|implementation|governance|agents?)\\b/'],
    ['Include', 3, '/\\b(enablement|transformation|adoption|operations|automation|delivery|implementation|governance|strategy)\\b.*\\bai\\b/'],
    ['Include', 4, 'business systems'], ['Include', 4, 'business operations'], ['Include', 4, 'bizops'], ['Include', 4, 'biz operations'],
    ['Include', 4, 'operations strategy'], ['Include', 4, 'strategy and operations'], ['Include', 4, 'business process'], ['Include', 4, 'process improvement'],
    ['Include', 4, 'process excellence'], ['Include', 4, 'process transformation'], ['Include', 4, 'operational excellence'], ['Include', 4, 'operations excellence'],
    ['Include', 4, 'business transformation'], ['Include', 4, 'operations transformation'], ['Include', 4, 'internal systems'], ['Include', 4, 'operations systems'],
    ['Include', 4, 'systems and operations'], ['Include', 4, 'process automation'],
    ['Include', 5, 'data operations'], ['Include', 5, 'dataops'], ['Include', 5, 'operations lead'], ['Include', 5, 'head of operations'],
    ['Include', 5, 'operations program manager'], ['Include', 5, 'program manager operations'],
    ['Include', 5, 'technical program manager'],
    ['Include', 5, 'implementation manager'], ['Include', 5, 'implementation lead'], ['Include', 5, 'implementation program manager'],
    ['Include', 5, 'data partnerships'], ['Include', 5, 'technical onboarding'],
    // Lane 6: product manager roles for internal tools, AI automation and operations platforms
    ['Include', 6, '/\\b(product manager|product owner)\\b.*\\b(internal|automation|automations|workflow|workflows|operations|tooling|tools|business systems|back office|employee experience|enablement|productivity)\\b/'],
    ['Include', 6, '/\\b(internal|automation|workflow|workflows|tooling|business systems|back office|productivity)\\b.*\\b(product manager|product owner)\\b/'],
    // Excluded functions
    ['Exclude', '', 'sales'], ['Exclude', '', 'account executive'], ['Exclude', '', 'account manager'], ['Exclude', '', 'account director'],
    ['Exclude', '', 'business development'], ['Exclude', '', 'bdr'], ['Exclude', '', 'sdr'], ['Exclude', '', 'customer success'], ['Exclude', '', 'csm'],
    ['Exclude', '', 'solutions engineer'], ['Exclude', '', 'solutions consultant'], ['Exclude', '', 'solutions architect'], ['Exclude', '', 'solution engineer'],
    ['Exclude', '', 'solution consultant'], ['Exclude', '', 'solution architect'], ['Exclude', '', 'presales'], ['Exclude', '', 'pre sales'],
    ['Exclude', '', 'revenue operations'], ['Exclude', '', 'revops'], ['Exclude', '', 'gtm'], ['Exclude', '', 'go to market'], ['Exclude', '', 'marketing'],
    ['Exclude', '', 'partner manager'], ['Exclude', '', '/^(?!.*\\bdata partnerships\\b).*\\bpartnerships\\b/'], ['Exclude', '', 'recruiter'], ['Exclude', '', 'recruiting'], ['Exclude', '', 'talent'],
    ['Exclude', '', 'people operations'], ['Exclude', '', 'human resources'], ['Exclude', '', 'payroll'], ['Exclude', '', 'accounting'], ['Exclude', '', 'accountant'],
    ['Exclude', '', 'tax'], ['Exclude', '', 'legal'], ['Exclude', '', 'counsel'], ['Exclude', '', 'paralegal'],
    ['Exclude', '', 'engineer'], ['Exclude', '', 'engineering manager'], ['Exclude', '', 'developer'], ['Exclude', '', 'data scientist'], ['Exclude', '', 'scientist'],
    ['Exclude', '', 'machine learning'], ['Exclude', '', 'designer'],
    // Levels below his target or above his scope
    ['Exclude', '', 'intern'], ['Exclude', '', 'internship'], ['Exclude', '', 'co op'], ['Exclude', '', 'apprentice'], ['Exclude', '', 'junior'],
    ['Exclude', '', '/\\bassociate\\b(?!\\s+director)/'], ['Exclude', '', 'coordinator'], ['Exclude', '', 'assistant'], ['Exclude', '', 'representative'], ['Exclude', '', 'support agent'],
    ['Exclude', '', 'specialist'], ['Exclude', '', 'analyst'], ['Exclude', '', 'technician'], ['Exclude', '', '/^(?!.*\\b(ai|automation)\\b.*\\badministrator\\b).*\\badministrator\\b/'],
    ['Exclude', '', 'group product manager'], ['Exclude', '', 'vp'], ['Exclude', '', 'vice president'], ['Exclude', '', 'svp'], ['Exclude', '', 'evp'], ['Exclude', '', 'chief'],
    // Contract work
    ['Exclude', '', 'contract'], ['Exclude', '', 'contractor'], ['Exclude', '', 'temporary'], ['Exclude', '', 'temp'], ['Exclude', '', 'part time'],
    ['Exclude', '', 'freelance'], ['Exclude', '', 'fixed term'],
    // Infrastructure and physical operations
    ['Exclude', '', 'network operations'], ['Exclude', '', 'security operations'], ['Exclude', '', 'secops'], ['Exclude', '', 'devops'],
    ['Exclude', '', 'site reliability'], ['Exclude', '', 'sre'], ['Exclude', '', 'cloud operations'], ['Exclude', '', 'it operations'], ['Exclude', '', 'noc'],
    ['Exclude', '', 'clinical'], ['Exclude', '', 'nurse'], ['Exclude', '', 'medical'], ['Exclude', '', 'pharmacy'], ['Exclude', '', 'claims'], ['Exclude', '', 'billing'],
    ['Exclude', '', 'revenue cycle'], ['Exclude', '', 'warehouse'], ['Exclude', '', 'fulfillment'], ['Exclude', '', 'logistics'], ['Exclude', '', 'supply chain'],
    ['Exclude', '', 'manufacturing'], ['Exclude', '', 'plant'], ['Exclude', '', 'field operations'], ['Exclude', '', 'store'], ['Exclude', '', 'restaurant'],
    ['Exclude', '', 'retail'], ['Exclude', '', 'fleet'], ['Exclude', '', 'facilities'],
    // Signals for the description check (see CFG.DESC_TITLE_GATE). Each row counts once however often it appears.
    ['Signal', 7, '/\\bai agents?\\b/'], ['Signal', 7, 'agentic'], ['Signal', 7, '/\\bllms?\\b/'], ['Signal', 7, '/\\blarge language models?\\b/'],
    ['Signal', 7, '/\\b(generative ai|genai|gen ai)\\b/'], ['Signal', 7, 'conversational ai'], ['Signal', 7, '/\\bvirtual assistants?\\b/'], ['Signal', 7, 'agent assist'],
    ['Signal', 7, 'support automation'], ['Signal', 7, 'workflow automation'], ['Signal', 7, 'process automation'], ['Signal', 7, 'intelligent automation'],
    ['Signal', 7, 'ai governance'], ['Signal', 7, 'ai adoption'], ['Signal', 7, 'ai enablement'], ['Signal', 7, 'ai transformation'],
    ['Signal', 7, '/\\b(low code|no code)\\b/'], ['Signal', 7, '/\\bprompt (engineering|design)\\b/'], ['Signal', 7, 'claude'], ['Signal', 7, 'chatgpt'],
    ['Signal', 7, '/\\bautomat(e|es|ed|ing) (manual|repetitive)\\b/'], ['Signal', 7, '/\\bhuman in the loop\\b/'], ['Signal', 7, '/\\bescalation (logic|paths?|accuracy)\\b/']
  ];

  function compileTerms_(rows) {
    var inc = [], exc = [], sig = [];
    (rows || []).forEach(function (r) {
      var type = String(r[0] || '').trim().toLowerCase(), lane = Number(r[1]) || 5, phrase = String(r[2] || '').trim();
      var enabled = String(r[3] == null || r[3] === '' ? 'Yes' : r[3]).trim().toLowerCase();
      if (!phrase || enabled === 'no' || enabled === 'false' || (type !== 'include' && type !== 'exclude' && type !== 'signal')) return;
      var test;
      var rx = phrase.match(/^\/(.+)\/([a-z]*)$/i);
      if (rx) { try { var re = new RegExp(rx[1], rx[2].indexOf('i') >= 0 ? rx[2] : rx[2] + 'i'); test = function (t) { return re.test(t); }; } catch (e) { return; } }
      else { var p = normTitle_(phrase); test = function (t) { return t.indexOf(p) >= 0; }; }
      (type === 'include' ? inc : type === 'signal' ? sig : exc).push({ lane: lane, phrase: phrase, test: test });
    });
    inc.sort(function (a, b) { return a.lane - b.lane; });
    return { include: inc, exclude: exc, signals: sig };
  }
  // Returns {lane, phrase} for a matching title, or {lane:0, reason}.
  function matchTitle_(title, terms) {
    var t = normTitle_(title);
    for (var i = 0; i < terms.exclude.length; i++) if (terms.exclude[i].test(t)) return { lane: 0, reason: 'excluded: ' + terms.exclude[i].phrase };
    for (var j = 0; j < terms.include.length; j++) if (terms.include[j].test(t)) return { lane: terms.include[j].lane, phrase: terms.include[j].phrase };
    return { lane: 0, reason: 'no matching phrase' };
  }
  // Description check for titles with no search phrase. Excluded titles never get here. Returns the Signal phrases
  // found, or null when the title lacks a general operations word or the description has too few signals.
  function signalLabel_(phrase) {
    return String(phrase).replace(/^\/|\/[a-z]*$/gi, '').replace(/\\b/g, '').replace(/[()?^$]/g, '').replace(/\|/g, ' or ').replace(/\s+/g, ' ').trim();
  }
  function matchDescription_(job, terms) {
    if (!terms.signals || !terms.signals.length) return null;
    if (!CFG.DESC_TITLE_GATE.test(normTitle_(job.title))) return null;
    if (!job.description && job.contentHtml) job.description = htmlToText_(job.contentHtml);
    if (!job.description) return null;
    var d = normTitle_(String(job.description).slice(0, CFG.DESCRIPTION_CHARS)), hits = [];
    terms.signals.forEach(function (s) { if (s.test(d)) hits.push(signalLabel_(s.phrase)); });
    return hits.length >= CFG.DESC_MIN_SIGNALS ? hits : null;
  }
  function matchJob_(job, terms) {
    var m = matchTitle_(job.title, terms);
    if (m.lane || m.reason !== 'no matching phrase') return m;
    var hits = matchDescription_(job, terms);
    return hits ? { lane: 7, phrase: 'description', descNote: 'matched on description, not title (' + hits.length + ' signals: ' + hits.slice(0, 5).join(', ') + ')' } : m;
  }

  // ---------- employment type ----------
  function isExcludedEmployment_(type) {
    return /contract|intern|part.?time|temporary|\btemp\b|fixed.?term|freelance|seasonal/i.test(String(type || ''));
  }

  // ---------- location ----------
  var US_WORD_RE = /\b(united states|usa|u s a|u s|us|americas|north america|anywhere|worldwide|global|nationwide)\b/;
  var US_ONLY_TEXT_RE = /^[\s,]*(united states( of america)?|usa|u s a|u s|us|north america)[\s,]*$/;
  var US_STATE_NAME_RE = /\b(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming|district of columbia)\b/;
  var US_STATE_CODE_RE = /,\s*(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|dc)\b/;
  var NON_US_RE = /\b(canada|canadian|uk|united kingdom|england|scotland|wales|ireland|dublin|london|emea|europe|european|eu|apac|asia|india|bangalore|bengaluru|hyderabad|pune|singapore|australia|sydney|melbourne|new zealand|germany|berlin|munich|france|paris|spain|madrid|barcelona|portugal|lisbon|netherlands|amsterdam|poland|warsaw|krakow|israel|tel aviv|japan|tokyo|korea|seoul|china|hong kong|taiwan|philippines|manila|brazil|sao paulo|mexico|argentina|colombia|chile|latam|latin america|south america|central america|toronto|vancouver|montreal|ontario|british columbia|quebec|alberta|dubai|uae|south africa|nigeria|kenya|egypt|turkey|romania|ukraine|czech|prague|sweden|stockholm|norway|denmark|copenhagen|finland|switzerland|zurich|austria|vienna|belgium|italy|milan|greece|estonia|lithuania|serbia|bulgaria|hungary|vietnam|indonesia|malaysia|thailand|pakistan)\b/;
  var REMOTE_RE = /\b(remote|anywhere|distributed|work from home|wfh|telecommute|virtual)\b/;
  var WEST_MI_RE = /\b(grand rapids|kalamazoo|muskegon|lansing|east lansing|battle creek|grandville|kentwood|zeeland|grand haven|hudsonville|byron center|allendale|portage|holland|wyoming|walker|rockford|caledonia|ada)\b/;
  var MI_RE = /\b(michigan|mi)\b/;
  function isUsCountry_(c) { return /^(us|usa|u\.s\.a?\.?|united states|united states of america)$/i.test(String(c || '').trim()); }

  // loc: {text, remote (true/false/null), countries: [..], workplaceType}
  // Returns {keep: bool, check: 'remote-us'|'remote-unclear'|'west-michigan'|'unclear', reason}
  function classifyLocation_(loc) {
    var t = ' ' + String(loc.text || '').toLowerCase().replace(/[()\[\],;|\/]+/g, ' , ').replace(/\s+/g, ' ') + ' ';
    var countries = (loc.countries || []).filter(function (c) { return String(c || '').trim(); });
    var wt = String(loc.workplaceType || '').toLowerCase().replace(/[^a-z]/g, '');
    var nearMi = WEST_MI_RE.test(t) && (MI_RE.test(t) || /grand rapids|kalamazoo|muskegon|lansing|battle creek|grandville|kentwood|zeeland|grand haven|hudsonville/.test(t));
    if (nearMi) return { keep: true, check: 'west-michigan', reason: 'within commuting distance of Grand Rapids' };
    // From live version 2026-11-16.3: some ATS feeds (notably Ashby) set isRemote=true on hybrid jobs that are limited to
    // named offices. Treat explicit Hybrid/On-site as authoritative unless a listed location itself says Remote.
    var remoteText = REMOTE_RE.test(t);
    if ((wt === 'hybrid' || wt === 'onsite') && !remoteText)
      return { keep: false, check: '', reason: (wt === 'hybrid' ? 'hybrid' : 'onsite') + ' outside West Michigan' };
    var remote = loc.remote === true || wt === 'remote' || remoteText;
    var usStrong = US_WORD_RE.test(t) || US_STATE_NAME_RE.test(t);
    var usCode = US_STATE_CODE_RE.test(t);
    var nonUsText = NON_US_RE.test(t);
    var usCountry = countries.some(isUsCountry_);
    var nonUsCountryOnly = countries.length > 0 && !usCountry;
    if (remote) {
      if (usCountry || usStrong) return { keep: true, check: 'remote-us', reason: 'remote, U.S. eligible' };
      if (nonUsCountryOnly || nonUsText) return { keep: false, check: '', reason: 'remote outside the U.S.' };
      if (usCode) return { keep: true, check: 'remote-us', reason: 'remote, U.S. state given' };
      return { keep: true, check: 'remote-unclear', reason: 'remote, country not stated' };
    }
    if (!String(loc.text || '').trim() && !countries.length && !wt) return { keep: true, check: 'unclear', reason: 'no location given' };
    if (wt !== 'hybrid' && wt !== 'onsite' && US_ONLY_TEXT_RE.test(t.replace(/[^a-z ,]/g, ' ').replace(/\s+/g, ' ')))
      return { keep: true, check: 'unclear', reason: 'country only; remote not stated' };
    return { keep: false, check: '', reason: (wt === 'hybrid' || /hybrid/.test(t) ? 'hybrid' : 'onsite') + ' outside West Michigan' };
  }

  // ---------- pay ----------
  function annualize_(value, interval) {
    var v = Number(value);
    if (!isFinite(v) || v <= 0) return null;
    var i = String(interval || '').toLowerCase();
    if (/hour/.test(i)) return v * 2080;
    if (/month/.test(i)) return v * 12;
    if (/week/.test(i)) return v * 52;
    return v;
  }
  function payDisplay_(p) {
    if (!p) return '';
    if (p.text) return p.text;
    var f = function (n) { return '$' + Math.round(n).toLocaleString('en-US'); };
    var cur = p.currency && p.currency !== 'USD' ? ' ' + p.currency : '';
    if (p.min && p.max) return f(p.min) + '–' + f(p.max) + cur;
    return (p.max ? 'up to ' + f(p.max) : 'from ' + f(p.min)) + cur;
  }
  function moneyValue_(s) {
    var m = String(s).replace(/[$,\s]/g, '').match(/^(\d+(?:\.\d+)?)(k)?$/i);
    if (!m) return null;
    return Number(m[1]) * (m[2] ? 1000 : 1);
  }
  // Finds an annual USD salary range in free text. Ignores hourly ranges.
  var PAY_TEXT_RE = /\$\s?(\d{2,3}(?:,\d{3})+(?:\.\d+)?|\d{2,3}(?:\.\d+)?\s?[kK])\s*(?:usd)?\s*(?:-|–|—|to)\s*\$?\s?(\d{2,3}(?:,\d{3})+(?:\.\d+)?|\d{2,3}(?:\.\d+)?\s?[kK])(?!\s*(?:\/|per)\s*(?:hr|hour))/i;
  var PAY_USD_SUFFIX_RE = /(\d{2,3}(?:,\d{3})+(?:\.\d+)?)\s*USD\s*(?:-|–|—|to)\s*\$?\s?(\d{2,3}(?:,\d{3})+(?:\.\d+)?)\s*USD/i;
  function payFromText_(text) {
    var s = String(text || ''), re = new RegExp(PAY_TEXT_RE.source, 'gi'), m, best = null;
    while ((m = re.exec(s))) {
      var after = s.slice(re.lastIndex, re.lastIndex + 12);
      if (/^\s*(cad|aud|nzd|sgd|hkd|mxn)\b/i.test(after) || /(c|a|ca|au|nz|s)\$\s?$/i.test(s.slice(Math.max(0, m.index - 3), m.index + 1))) continue;
      var a = moneyValue_(m[1]), b = moneyValue_(m[2]);
      if (!a || !b || a < 20000 || b < 20000) continue;
      var cand = { min: Math.min(a, b), max: Math.max(a, b), currency: 'USD', text: m[0].replace(/\s+/g, ' ').trim() };
      if (!best || cand.max > best.max) best = cand;
    }
    if (!best) {
      var u = s.match(PAY_USD_SUFFIX_RE), lo = u && moneyValue_(u[1]), hi = u && moneyValue_(u[2]);
      if (lo && hi && lo >= 20000 && hi >= 20000) best = { min: Math.min(lo, hi), max: Math.max(lo, hi), currency: 'USD', text: u[0].replace(/\s+/g, ' ').trim() };
    }
    return best;
  }
  // Returns '' when pay passes, or a reason when its maximum is below the floor.
  function payBelowFloor_(p) {
    if (!p || !p.max) return '';
    if (p.currency && p.currency !== 'USD') return '';
    return p.max < CFG.PAY_FLOOR ? 'published maximum ' + payDisplay_(p) + ' is below $' + CFG.PAY_FLOOR.toLocaleString('en-US') : '';
  }

  // ---------- ATS adapters ----------
  // Each parser returns normalized jobs:
  // {id, key, groupKey, title, company, loc:{text, remote, countries, workplaceType}, url, posted, employmentType, pay, description, needsDetail}
  function listUrl_(provider, token) {
    var t = encodeURIComponent(token);
    switch (provider) {
      case 'greenhouse': return 'https://boards-api.greenhouse.io/v1/boards/' + t + '/jobs?content=true';   // content feeds the description check
      case 'lever': return 'https://api.lever.co/v0/postings/' + t + '?mode=json';
      case 'ashby': return 'https://api.ashbyhq.com/posting-api/job-board/' + t + '?includeCompensation=true';
      case 'workable': return 'https://apply.workable.com/api/v1/widget/accounts/' + t;
      case 'recruitee': return 'https://' + t + '.recruitee.com/api/offers/';
      case 'workday': var wp = workdayParts_(token); return wp ? wp.api + '/jobs' : '';   // searched with POST requests; see pollWorkday_
    }
    return '';
  }
  function workableDetailUrl_(token, id) {
    return 'https://apply.workable.com/api/v2/accounts/' + encodeURIComponent(token) + '/jobs/' + encodeURIComponent(id);
  }
  function detailUrl_(ats, token, id) { return ats === 'workable' ? workableDetailUrl_(token, id) : greenhouseDetailUrl_(token, id); }
  function applyDetail_(ats, job, json) { if (ats === 'workable') applyWorkableDetail_(job, json); else applyGreenhouseDetail_(job, json); }
  function greenhouseDetailUrl_(token, id) {
    return 'https://boards-api.greenhouse.io/v1/boards/' + encodeURIComponent(token) + '/jobs/' + encodeURIComponent(id) + '?pay_transparency=true';
  }
  function parseDate_(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v);
    var s = String(v).trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/, '$1T$2Z');
    var d = new Date(s);
    return isNaN(d.getTime()) ? '' : d;
  }
  function parseBoard_(provider, token, json) {
    var out = [];
    if (provider === 'greenhouse') {
      (json && json.jobs || []).forEach(function (j) {
        var emp = ((j.metadata || []).filter(function (m) { return /employment type/i.test(m && m.name); })[0] || {}).value;
        out.push({ id: String(j.id), key: 'greenhouse:' + j.id, groupKey: 'gh:' + (j.requisition_id || j.internal_job_id || j.id) + '|' + titleKey_(j.title),
          title: String(j.title || '').trim(), company: j.company_name || '', internalId: j.internal_job_id ? String(j.internal_job_id) : '',
          loc: { text: j.location && j.location.name || '', remote: null, countries: [], workplaceType: '' },
          url: j.absolute_url || '', posted: parseDate_(j.first_published || j.updated_at), employmentType: Array.isArray(emp) ? emp.join(' ') : (emp || ''),
          pay: null, description: '', contentHtml: j.content || '', needsDetail: true });   // contentHtml is converted only when the description check needs it
      });
    } else if (provider === 'lever') {
      (Array.isArray(json) ? json : []).forEach(function (j) {
        var cat = j.categories || {};
        var locs = [cat.location].concat(cat.allLocations || []).filter(Boolean);
        var sr = j.salaryRange, pay = null;
        if (sr && (sr.min || sr.max)) pay = { min: annualize_(sr.min, sr.interval), max: annualize_(sr.max, sr.interval), currency: sr.currency || 'USD' };
        var desc = j.descriptionPlain || htmlToText_(j.description) || '';
        (j.lists || []).forEach(function (l) { desc += '\n' + (l.text || '') + '\n' + htmlToText_(l.content); });
        desc += '\n' + (j.additionalPlain || htmlToText_(j.additional) || '');
        out.push({ id: String(j.id).toLowerCase(), key: 'lever:' + String(j.id).toLowerCase(), groupKey: 'lv:' + j.id, title: String(j.text || '').trim(), company: '',
          loc: { text: locs.join(' ; '), remote: String(j.workplaceType || '').toLowerCase() === 'remote' ? true : null, countries: j.country ? [j.country] : [], workplaceType: j.workplaceType || '' },
          url: j.hostedUrl || j.applyUrl || '', posted: parseDate_(j.createdAt), employmentType: cat.commitment || '', pay: pay || payFromText_(desc), description: desc.trim(), needsDetail: false });
      });
    } else if (provider === 'ashby') {
      (json && json.jobs || []).forEach(function (j) {
        if (j.isListed === false) return;
        var locs = [j.location], countries = [];
        var addr = j.address && j.address.postalAddress;
        if (addr && addr.addressCountry) countries.push(addr.addressCountry);
        (j.secondaryLocations || []).forEach(function (s) {
          locs.push(s.location);
          var a = s.address && s.address.postalAddress;
          if (a && a.addressCountry) countries.push(a.addressCountry);
        });
        out.push({ id: String(j.id).toLowerCase(), key: 'ashby:' + String(j.id).toLowerCase(), groupKey: 'ab:' + j.id, title: String(j.title || '').trim(), company: '',
          loc: { text: locs.filter(Boolean).join(' ; '), remote: j.isRemote === true ? true : null, countries: countries, workplaceType: j.workplaceType || '' },
          url: j.jobUrl || j.applyUrl || '', posted: parseDate_(j.publishedAt), employmentType: j.employmentType || '',
          pay: ashbyPay_(j.compensation) || payFromText_(j.descriptionPlain), description: String(j.descriptionPlain || htmlToText_(j.descriptionHtml) || '').trim(), needsDetail: false });
      });
    } else if (provider === 'workable') {
      (json && json.jobs || []).forEach(function (j) {
        var locs = [[j.city, j.state, j.country].filter(Boolean).join(', ')], countries = j.country ? [j.country] : [];
        (j.locations || []).forEach(function (l) { if (l.hidden) return; locs.push([l.city, l.region, l.country].filter(Boolean).join(', ')); if (l.country || l.countryCode) countries.push(l.country || l.countryCode); });
        out.push({ id: String(j.shortcode).toUpperCase(), key: 'workable:' + String(j.shortcode).toUpperCase(), groupKey: 'wk:' + j.shortcode, title: String(j.title || '').trim(),
          company: json.name || '', loc: { text: locs.filter(Boolean).join(' ; '), remote: j.telecommuting === true ? true : null, countries: countries, workplaceType: '' },
          url: j.url || j.shortlink || j.application_url || '', posted: parseDate_(j.published_on || j.created_at), employmentType: j.employment_type || '',
          pay: null, description: '', needsDetail: true });   // the widget list has no pay or description; matching jobs get one detail call (2026-12-02.1)
      });
    } else if (provider === 'recruitee') {
      (json && json.offers || []).forEach(function (j) {
        if (j.status && j.status !== 'published') return;
        var countries = [j.country_code || j.country].filter(Boolean), locs = [j.location || [j.city, j.state_name, j.country].filter(Boolean).join(', ')];
        (j.locations || []).forEach(function (l) { if (l && (l.city || l.country)) locs.push([l.city, l.state, l.country].filter(Boolean).join(', ')); if (l && (l.country_code || l.country)) countries.push(l.country_code || l.country); });
        var s = j.salary || {}, pay = null;
        if (s.min || s.max) pay = { min: annualize_(s.min, s.period), max: annualize_(s.max, s.period), currency: s.currency || 'USD' };
        var desc = htmlToText_(j.description) + '\n' + htmlToText_(j.requirements);
        var slug = String(j.id || j.slug || '');
        out.push({ id: slug, key: 'recruitee:' + token + ':' + slug.toLowerCase(), groupKey: 'rc:' + j.id, title: String(j.title || '').trim(), company: j.company_name || '',
          loc: { text: locs.filter(Boolean).join(' ; '), remote: j.remote === true ? true : null, countries: countries, workplaceType: j.remote ? 'remote' : (j.hybrid ? 'hybrid' : '') },
          url: j.careers_url || '', posted: parseDate_(j.published_at || j.created_at), employmentType: j.employment_type_code || '',
          pay: pay || payFromText_(desc), description: desc.trim(), needsDetail: false });
      });
    }
    out.forEach(function (job) {
      job.key = postingKey_(provider, token, job.id, job.url, job.company, job.title, job.loc && job.loc.text);
      job.groupKey = job.internalId ? 'gh:' + String(token).toLowerCase() + ':' + job.internalId : job.key;
    });
    return out;
  }
  function ashbyPay_(comp) {
    if (!comp) return null;
    var comps = [];
    (comp.summaryComponents || []).forEach(function (c) { comps.push(c); });
    (comp.compensationTiers || []).forEach(function (t) { (t.components || []).forEach(function (c) { comps.push(c); }); });
    var lo = null, hi = null, cur = '';
    comps.forEach(function (c) {
      if (!c || c.compensationType !== 'Salary') return;
      var mn = annualize_(c.minValue, c.interval), mx = annualize_(c.maxValue, c.interval);
      if (mn != null) lo = lo == null ? mn : Math.min(lo, mn);
      if (mx != null) hi = hi == null ? mx : Math.max(hi, mx);
      cur = cur || c.currencyCode || '';
    });
    if (lo == null && hi == null) return null;
    return { min: lo, max: hi, currency: cur || 'USD', text: comp.scrapeableCompensationSalarySummary || '' };
  }
  function applyGreenhouseDetail_(job, json) {
    if (!json) return;
    var ranges = json.pay_input_ranges || [], lo = null, hi = null, cur = '';
    var usd = ranges.filter(function (r) { return String(r.currency_type || '').toUpperCase() === 'USD'; });
    if (usd.length) ranges = usd;
    ranges.forEach(function (r) {
      var mn = Number(r.min_cents) / 100, mx = Number(r.max_cents) / 100;
      if (isFinite(mn) && mn > 0) lo = lo == null ? mn : Math.min(lo, mn);
      if (isFinite(mx) && mx > 0) hi = hi == null ? mx : Math.max(hi, mx);
      cur = cur || r.currency_type || '';
    });
    job.description = htmlToText_(json.content);
    job.pay = (lo != null || hi != null) ? { min: lo, max: hi, currency: cur || 'USD' } : payFromText_(job.description);
    var offices = (json.offices || []).map(function (o) { return o.location || o.name; }).filter(Boolean);
    if (offices.length) job.loc.officeText = offices.join(' ; ');
    if (ranges.length > 1) job.payNote = ranges.length + ' pay ranges by location';
  }

  // Workable job detail (v2): description, requirements, benefits, salary and workplace. 2026-12-02.1.
  function applyWorkableDetail_(job, json) {
    if (!json) return;
    job.description = [json.description, json.requirements, json.benefits].map(function (h) { return htmlToText_(h); }).filter(Boolean).join('\n\n');
    var mn = annualize_(json.salary_from, json.salary_frequency), mx = annualize_(json.salary_to, json.salary_frequency);
    job.pay = (mn || mx) ? { min: mn, max: mx, currency: json.salary_currency_iso_code || 'USD' } : payFromText_(job.description);
    var wp = String(json.workplace || '').toLowerCase();
    if (wp === 'remote') { job.loc.remote = true; job.loc.workplaceType = 'remote'; }
    else if (/hybrid/.test(wp)) job.loc.workplaceType = 'hybrid';
    else if (/on.?site/.test(wp)) job.loc.workplaceType = 'onsite';
  }

  // ---------- Workday (2026-12-02.1) ----------
  // Token: tenant/wdN/site, for example examplehealth/wd1/Careers for https://examplehealth.wd1.myworkdayjobs.com/Careers.
  // Workday's public career-site search (the same JSON the careers page loads) is searched with a few phrases
  // instead of paging through every opening, then each matching title gets one detail call.
  function workdayParts_(token) {
    var p = String(token || '').split('/');
    if (p.length !== 3 || !/^[a-z0-9-]+$/i.test(p[0]) || !/^wd\d+$/i.test(p[1]) || !/^[a-z0-9_-]+$/i.test(p[2])) return null;
    var tenant = p[0].toLowerCase(), host = 'https://' + tenant + '.' + p[1].toLowerCase() + '.myworkdayjobs.com';
    return { tenant: tenant, wd: p[1].toLowerCase(), site: p[2], host: host, api: host + '/wday/cxs/' + tenant + '/' + p[2] };
  }
  function workdaySearch_(parts, query, offset) {
    return { url: parts.api + '/jobs', method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ appliedFacets: {}, limit: CFG.WORKDAY_PAGE_LIMIT, offset: offset, searchText: query }) };
  }
  function workdayReqId_(posting) {
    var tail = String(posting.externalPath || '').split('_').pop();
    if (/\d/.test(tail) && /^[a-z0-9-]+$/i.test(tail)) return tail;
    return (posting.bulletFields || []).filter(function (x) { return /\d/.test(x) && /^[a-z0-9-]+$/i.test(x); })[0] || '';
  }
  function parseWorkdayList_(parts, json) {
    return (json && json.jobPostings || []).filter(function (j) { return j && j.title && j.externalPath; }).map(function (j) {
      var id = workdayReqId_(j), url = parts.host + '/' + parts.site + j.externalPath;
      return { id: id, key: boardKey_('workday', parts.tenant, id) || 'url:' + canonicalUrl_(url), title: String(j.title).trim(), company: '',
        loc: { text: String(j.locationsText || ''), remote: null, countries: [], workplaceType: '' }, url: url, externalPath: String(j.externalPath),
        posted: '', employmentType: '', pay: null, description: '', needsDetail: true };
    });
  }
  function applyWorkdayDetail_(job, json) {
    var info = json && json.jobPostingInfo;
    if (!info) return false;
    job.description = htmlToText_(info.jobDescription || '');
    var locs = [info.location].concat(info.additionalLocations || []).filter(Boolean);
    if (info.remoteType) locs.push(String(info.remoteType));
    if (locs.length) job.loc.text = locs.join(' ; ');
    var country = info.country && (info.country.descriptor || info.country.id);
    if (country) job.loc.countries = [country];
    if (info.timeType) job.employmentType = info.timeType;
    if (info.jobReqId && !job.id) job.id = String(info.jobReqId);
    if (info.startDate) job.posted = parseDate_(info.startDate) || job.posted;
    job.pay = payFromText_(job.description);
    return true;
  }

  // ---------- fetching (quota-counted, never throws) ----------
  function Fetcher_(budgetLeft) {
    this.used = 0;
    this.budgetLeft = budgetLeft;
  }
  Fetcher_.prototype.canFetch = function (n) { return this.used + (n || 1) <= this.budgetLeft; };
  // urls: array of URL strings or {url, method, payload, contentType}. Returns [{url, code, text, json, error}] in the same order.
  Fetcher_.prototype.fetchAll = function (urls) {
    var self = this, results = [];
    if (!urls.length) return results;
    var reqs = urls.map(function (u) {
      var o = typeof u === 'string' ? { url: u } : u;
      var r = { url: o.url, method: o.method || 'get', muteHttpExceptions: true, followRedirects: true, headers: { Accept: 'application/json, application/rss+xml, */*' } };
      if (o.payload != null) { r.payload = o.payload; r.contentType = o.contentType || 'application/json'; }
      return r;
    });
    var responses;
    self.used += urls.length;
    try { responses = UrlFetchApp.fetchAll(reqs); }
    catch (e) {
      self.used += urls.length;                                   // the fallback fetches each URL again
      responses = reqs.map(function (r) { try { return UrlFetchApp.fetch(r.url, r); } catch (err) { return { error: String(err && err.message || err) }; } });
    }
    for (var i = 0; i < urls.length; i++) {
      var r = responses[i], item = { url: reqs[i].url, code: 0, text: '', json: null, error: '' };
      if (!r || r.error) { item.error = (r && r.error) || 'no response'; results.push(item); continue; }
      try { item.code = r.getResponseCode(); item.text = r.getContentText(); } catch (e2) { item.error = String(e2 && e2.message || e2); }
      if (item.code >= 200 && item.code < 300 && /^\s*[\[{]/.test(item.text)) {
        try { item.json = JSON.parse(item.text); } catch (e3) { item.error = 'malformed JSON'; }
      }
      results.push(item);
    }
    return results;
  };

  // ---------- sheets ----------
  function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
  function ensureSheet_(name, headers) {
    var ss = ss_(), sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getMaxColumns && sh.insertColumnsAfter && sh.getMaxColumns() < headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
    var first = sh.getLastRow() >= 1 ? sh.getRange(1, 1, 1, headers.length).getValues()[0] : [];
    if (headers.some(function (h, i) { return String(first[i] || '') !== h; })) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
      try { sh.setFrozenRows(1); sh.getRange(1, 1, 1, headers.length).setFontWeight('bold'); } catch (e) { /* cosmetic */ }
    }
    return sh;
  }
  function readBody_(sh, width) {
    var n = sh.getLastRow() - 1;
    return n > 0 ? sh.getRange(2, 1, n, width).getValues() : [];
  }
  function appendRows_(sh, rows, width) {
    if (!rows.length) return;
    var start = Math.max(sh.getLastRow(), 1) + 1;
    var need = start + rows.length - 1 - sh.getMaxRows();
    if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
    sh.getRange(start, 1, rows.length, width).setValues(rows);
  }

  // ---------- exclusion set from the tracker and from earlier leads ----------
  // Schema-agnostic: reads every cell of the tracker tabs and pulls out keys, posting URLs, and company+title pairs.
  function findHeader_(values) {
    for (var r = 0; r < Math.min(values.length, 12); r++) {
      var row = values[r].map(function (v) { return String(v || '').trim().toLowerCase(); });
      var c = row.findIndex(function (v) { return /^(company|employer)$/.test(v); });
      var t = row.findIndex(function (v) { return /^(role|title|job title|position)$/.test(v); });
      var loc = row.findIndex(function (v) { return /^(location|job location)$/.test(v); });
      if (c >= 0) return { row: r, company: c, title: t, location: loc };
    }
    return null;
  }
  function buildExclusions_(leadRows, companies) {
    var ex = { keys: {}, ids: {}, urls: {}, names: {}, titles: {}, trackerTitles: {}, atsBoards: [], companyNames: [] };
    var companyBoards = {};
    (companies || []).forEach(function (c) {
      var v = c.values, nk = normCompany_(v[C.NAME]), provider = String(v[C.ATS] || '').toLowerCase(), token = String(v[C.TOKEN] || '').toLowerCase();
      if (nk && provider && token) (companyBoards[nk] || (companyBoards[nk] = [])).push({provider:provider, token:token});
    });
    function addText(text, company) {
      var s = String(text || ''), m;
      var pipe = /\b(greenhouse|lever|ashby|workable|recruitee):([^\s|:;,]+)\|([a-z0-9-]+)/gi;
      while ((m = pipe.exec(s))) ex.keys[boardKey_(m[1], m[2], m[3])] = true;
      KEY_TOKEN_RE.lastIndex = 0;
      while ((m = KEY_TOKEN_RE.exec(s))) {
        var foundKey = (m[1] + ':' + m[2]).toLowerCase();
        if (idKey_(foundKey)) ex.ids[idKey_(foundKey)] = true;            // recorded even when the board is unknown
        if (/^(greenhouse|lever|ashby|workable|recruitee|workday):[^:]+:[^:]+$/.test(foundKey) || /^url:/.test(foundKey)) ex.keys[foundKey] = true;
        else {
          var matching = (companyBoards[normCompany_(company)] || []).filter(function (b) { return b.provider === m[1].toLowerCase(); });
          if (matching.length === 1) ex.keys[boardKey_(matching[0].provider, matching[0].token, m[2])] = true;
        }
      }
      var urls = s.match(URL_RE) || [];
      urls.forEach(function (u) {
        var c = canonicalUrl_(u);
        if (c) ex.urls[c] = true;
        var a = parseAtsUrl_(u);
        if (a && a.key && idKey_(a.key)) ex.ids[idKey_(a.key)] = true;
        if (a) {
          var matches = (companyBoards[normCompany_(company)] || []).filter(function (b) { return b.provider === a.provider; });
          var board = a.token || (matches.length === 1 ? matches[0].token : '');
          if (board && a.jobId) ex.keys[boardKey_(a.provider, board, a.jobId)] = true;
          if (a.token) { a.company = company || ''; ex.atsBoards.push(a); }
        }
      });
    }
    var ss = ss_();
    CFG.TRACKER_TABS.forEach(function (name) {
      var sh = ss.getSheetByName(name);
      if (!sh || sh.getLastRow() < 1) return;
      var trackerRange = sh.getRange(1, 1, sh.getLastRow(), Math.max(1, sh.getLastColumn()));
      var values = trackerRange.getValues();
      var formulas = trackerRange.getFormulas ? trackerRange.getFormulas() : [];
      var rich = trackerRange.getRichTextValues ? trackerRange.getRichTextValues() : [];
      var h = findHeader_(values);
      for (var r = 0; r < values.length; r++) {
        var company = h && r > h.row ? values[r][h.company] : '', title = h && r > h.row && h.title >= 0 ? values[r][h.title] : '';
        var links = [];
        (rich[r] || []).forEach(function (v) {
          if (!v) return;
          var u = v.getLinkUrl && v.getLinkUrl(); if (u) links.push(u);
          if (v.getRuns) (v.getRuns() || []).forEach(function (run) { var ru = run.getLinkUrl && run.getLinkUrl(); if (ru) links.push(ru); });
        });
        var rowText = values[r].join(' | ') + ' | ' + (formulas[r] || []).join(' | ') + ' | ' + links.join(' | ');
        addText(rowText, String(company || '').trim());
        if (h && r > h.row) {
          if (String(company || '').trim()) {
            ex.companyNames.push({ name: String(company).trim(), tab: name });
            KEY_TOKEN_RE.lastIndex = 0;
            if (title && !KEY_TOKEN_RE.test(rowText) && !/https?:\/\//i.test(rowText)) {
              ex.keys[fallbackKey_(company, title, h.location >= 0 ? values[r][h.location] : '')] = true;
              // No link saved: a new posting with the same company and title may be this one. Flag it; don't drop it.
              var tk = nameKey_(company, title);
              if (!ex.trackerTitles[tk]) ex.trackerTitles[tk] = name + ' row ' + (r + 1);
            }
          }
        }
      }
    });
    (leadRows || []).forEach(function (r, i) {
      var raw = String(r[L.KEY] || '').toLowerCase(), source = String(r[L.SOURCE] || '').toLowerCase();
      var a = parseAtsUrl_(r[L.URL]), sm = source.match(/^(greenhouse|lever|ashby|workable|recruitee)\/([^\s]+)/);
      var old = raw.match(/^(greenhouse|lever|ashby|workable):([^:]+)$/);
      var qualified = /^(greenhouse|lever|ashby|workable|recruitee|workday):[^:]+:[^:]+$/.test(raw);
      if (idKey_(raw)) ex.ids[idKey_(raw)] = true;
      if (a && a.key && idKey_(a.key)) ex.ids[idKey_(a.key)] = true;
      var k = qualified ? raw : ((a && a.token && a.jobId) ? boardKey_(a.provider, a.token, a.jobId) : (old && sm && old[1] === sm[1] ? boardKey_(old[1], sm[2], old[2]) : raw));
      if (k && !/^(greenhouse|lever|ashby|workable):[^:]+$/.test(k)) ex.keys[k] = true;
      var c = canonicalUrl_(r[L.URL]); if (c) ex.urls[c] = true;
      if (!k && !c) ex.keys[fallbackKey_(r[L.COMPANY], r[L.TITLE], r[L.LOCATION])] = true;
      if (r[L.COMPANY] && r[L.TITLE]) (ex.titles[nameKey_(r[L.COMPANY], r[L.TITLE])] = ex.titles[nameKey_(r[L.COMPANY], r[L.TITLE])] || []).push({key:k, row:i+2, originalKey:raw});
    });
    Object.keys(ex.keys).forEach(function (k) { if (idKey_(k)) ex.ids[idKey_(k)] = true; });
    return ex;
  }
  function isExcluded_(ex, key, url, company, title) {
    if (keyKnown_(ex, key)) return 'key already in the tracker';
    var c = canonicalUrl_(url);
    if (/^url:/.test(String(key || '')) && c && ex.urls[c]) return 'posting URL already in the tracker';
    return '';
  }

  // ---------- companies ----------
  function loadCompanies_(sh) {
    return readBody_(sh, COMPANY_HEADERS.length).map(function (r, i) { return { row: i + 2, values: r.slice(), orig: r.slice(), changed: false }; });
  }
  function companyIndex_(companies) {
    var byName = {}, byBoard = {};
    companies.forEach(function (c) {
      var n = normCompany_(c.values[C.NAME]); if (n) byName[n] = c;
      var ats = String(c.values[C.ATS] || '').toLowerCase().trim(), tok = String(c.values[C.TOKEN] || '').toLowerCase().trim();
      if (ats && tok) byBoard[ats + ':' + tok] = c;
    });
    return { byName: byName, byBoard: byBoard };
  }
  // Writes back only the rows this run changed, into the row that still holds the same company name.
  function saveCompanies_(sh, companies, added) {
    var changed = companies.filter(function (c) { return c.changed && c.row > 0; });
    if (changed.length) {
      var fresh = readBody_(sh, COMPANY_HEADERS.length);
      var rowsByName = {};
      fresh.forEach(function (r, i) { var n = normCompany_(r[C.NAME]); (rowsByName[n] = rowsByName[n] || []).push(i); });
      changed.forEach(function (c) {
        var idx = c.row - 2;
        if (!(fresh[idx] && normCompany_(fresh[idx][C.NAME]) === normCompany_(c.values[C.NAME]))) {
          var cands = rowsByName[normCompany_(c.values[C.NAME])] || [];
          if (cands.length !== 1) return;                         // row moved and is ambiguous: skip; next run retries
          idx = cands[0];
        }
        // Only cells nobody else changed since this run read them are written; a user's edit mid-run wins.
        for (var k = C.ATS; k < COMPANY_HEADERS.length; k++) if (sameCell_(fresh[idx][k], c.orig[k])) fresh[idx][k] = c.values[k];
      });
      if (fresh.length) sh.getRange(2, 1, fresh.length, COMPANY_HEADERS.length).setValues(fresh);
    }
    appendRows_(sh, (added || []).map(function (c) { return c.values; }), COMPANY_HEADERS.length);
  }
  function sameCell_(a, b) {
    if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
    return String(a == null ? '' : a) === String(b == null ? '' : b);
  }
  function newCompany_(name, ats, token, status, source, note, website) {
    return { row: 0, values: [name, ats || '', token || '', status, '', '', '', 0, source, note || '', website || ''], changed: false };
  }

  // ---------- run context ----------
  function Run_(opts) {
    opts = opts || {};
    this.start = now_();
    this.deadline = this.start + CFG.MAX_RUNTIME_MS - CFG.WRITE_RESERVE_MS;
    this.stats = { polled: 0, failed: 0, seen: 0, matches: 0, added: 0, removed: 0, detected: 0, notFound: 0, feeds: [], errors: [], enriched: 0, workday: 0 };
    this.newLeads = [];
    this.seenKeys = {};    // key -> true: posting seen live this run (Last Seen)
    this.removed = {};     // key -> true (Listed -> Removed)
    this.addedCompanies = [];
  }
  Run_.prototype.timeLeft = function () { return now_() < this.deadline; };
  Run_.prototype.error = function (msg) { if (this.stats.errors.length < 25) this.stats.errors.push(msg); };

  function laneLabel_(lane) { return LANE_NAMES[lane] || String(lane); }
  function fmtDate_(d) { return d ? Utilities.formatDate(d, tz_(), 'yyyy-MM-dd') : ''; }

  function leadRow_(run, job, lane, check, source, note) {
    var row = [new Date(now_()), laneLabel_(lane), job.company, truncate_(job.title, 200), truncate_(job.loc.text + (job.loc.officeText ? ' (offices: ' + job.loc.officeText + ')' : ''), 300),
      truncate_(check, 40), payDisplay_(job.pay) + (job.payNote ? ' (' + job.payNote + ')' : ''), job.posted ? fmtDate_(job.posted) : '', source, job.url, job.key, 'Yes', 'New', '', '',
      [note, job.pay ? '' : 'Pay not published'].filter(Boolean).join('; '), truncate_(job.description, CFG.DESCRIPTION_CHARS), new Date(now_()), ''];
    row[L.PRIORITY] = priorityOf_(row);
    return row;
  }

  // ---------- Review Priority (2026-12-02.1) ----------
  // 0–100. Lead review works New leads highest first, so strong, fresh roles in the core lanes are decided the day they
  // arrive instead of waiting behind older, weaker leads. Lane up to 35, pay up to 30, location 15, core title 10, freshness 10.
  var PRIORITY_LANE = { 1: 35, 2: 35, 3: 28, 6: 28, 4: 20, 7: 15, 5: 10 };
  var CORE_TITLE_RE = /\b(product|support|customer support|technical support|cx|customer experience) (operations|systems)\b/;
  function payRangeFromCell_(cell) {
    var t = String(cell || ''), nums = (t.match(/\$\s?\d[\d,]*(?:\.\d+)?\s?[kK]?|\d{2,3}(?:,\d{3})+(?:\.\d+)?(?=\s*USD)/gi) || []).map(moneyValue_).filter(function (v) { return v && v >= 20000; });
    if (!nums.length) return null;
    if (nums.length === 1) return /up to/i.test(t) ? { min: null, max: nums[0] } : { min: nums[0], max: /\bfrom\b/i.test(t) ? null : nums[0] };
    return { min: Math.min.apply(null, nums), max: Math.max.apply(null, nums) };
  }
  function priorityOf_(row) {
    var lane = Number(String(row[L.LANE] || '').charAt(0)) || 5, score = PRIORITY_LANE[lane] || 10;
    var p = payRangeFromCell_(row[L.PAY]);
    if (!p) score += 12;
    else if (p.min && p.min >= 170000) score += 30;
    else if (p.max && p.max >= 170000) score += 22;
    else if (p.max && p.max >= CFG.PAY_FLOOR) score += 8;
    var chk = String(row[L.LOCCHECK] || '');
    score += (chk === 'remote-us' || chk === 'west-michigan') ? 15 : 8;
    var t = normTitle_(row[L.TITLE]);
    if (CORE_TITLE_RE.test(t)) score += 10; else if (/\b(ai|automation|agent|agents|agentic)\b/.test(t)) score += 5;
    var posted = row[L.POSTED] instanceof Date ? row[L.POSTED] : parseDate_(row[L.POSTED]);
    if (posted) { var days = (now_() - posted.getTime()) / 86400000; score += days <= 7 ? 10 : days <= 30 ? 5 : 0; }
    return Math.min(100, Math.round(score));
  }

  // Screens one board's jobs. Returns {open, matched: [{job, lane, check}]} and records drop reasons in counters only.
  function screenJobs_(jobs, terms, ex) {
    var res = { open: jobs.length, matched: [], groups: {} };
    jobs.forEach(function (job) {
      var m = matchJob_(job, terms);
      if (!m.lane) return;
      if (isExcludedEmployment_(job.employmentType)) return;
      var loc = classifyLocation_(job.loc);
      if (!loc.keep) return;
      if (payBelowFloor_(job.pay)) return;
      // Collapse copies of one requisition posted to several locations; keep the lowest id so the choice is stable.
      var g = res.groups[job.groupKey];
      if (g) { g.keys.push(job.key); if (job.id < g.item.job.id) g.item.job = job; return; }
      var item = { job: job, lane: m.lane, check: loc.check, phrase: m.phrase, descNote: m.descNote || '' };
      res.groups[job.groupKey] = { item: item, keys: [job.key] };
      res.matched.push(item);
    });
    // A group is already known if any of its copies is in the tracker or the leads.
    res.matched.forEach(function (it) {
      var g = res.groups[it.job.groupKey];
      it.known = g.keys.some(function (k) { return keyKnown_(ex, k); });
    });
    return res;
  }

  // ---------- polling ----------
  function boardsDue_(companies) {
    var cutoff = now_() - CFG.POLL_INTERVAL_HOURS * 3600 * 1000;
    var migrationCutoff = Number(props_().getProperty('JD_DEDUP_RESCAN_CUTOFF') || 0);
    return companies.filter(function (c) {
      var st = String(c.values[C.STATUS] || '').toLowerCase();
      if (st !== 'active') return false;
      if (!c.values[C.ATS] || !c.values[C.TOKEN] || !listUrl_(String(c.values[C.ATS]).toLowerCase(), String(c.values[C.TOKEN]))) return false;
      var last = c.values[C.CHECKED] instanceof Date ? c.values[C.CHECKED].getTime() : parseDate_(c.values[C.CHECKED]) ? parseDate_(c.values[C.CHECKED]).getTime() : 0;
      return last < cutoff || (migrationCutoff && last < migrationCutoff);
    }).sort(function (a, b) {
      var ta = a.values[C.CHECKED] instanceof Date ? a.values[C.CHECKED].getTime() : 0, tb = b.values[C.CHECKED] instanceof Date ? b.values[C.CHECKED].getTime() : 0;
      return ta - tb;
    });
  }
  function pollBoards_(run, fetcher, companies, terms, ex, leadsBySource) {
    var due = boardsDue_(companies);
    var atsOf = function (c) { return String(c.values[C.ATS]).toLowerCase(); };
    var isWk = function (c) { return atsOf(c) === 'workable'; };
    var wd = due.filter(function (c) { return atsOf(c) === 'workday'; });
    var others = due.filter(function (c) { return !isWk(c) && atsOf(c) !== 'workday'; }), wk = due.filter(isWk);
    var limited = 0;
    while ((others.length || wk.length) && run.timeLeft()) {
      var wkPart = wk.splice(0, CFG.WORKABLE_PER_BATCH);
      var batch = others.splice(0, CFG.BATCH_SIZE - wkPart.length).concat(wkPart);
      if (!fetcher.canFetch(batch.length)) { run.error('Daily fetch budget reached; remaining boards wait for tomorrow.'); break; }
      var results = fetcher.fetchAll(batch.map(function (c) { return listUrl_(String(c.values[C.ATS]).toLowerCase(), String(c.values[C.TOKEN])); }));
      var detailNeeded = [];
      batch.forEach(function (c, k) {
        var r = results[k], ats = String(c.values[C.ATS]).toLowerCase(), token = String(c.values[C.TOKEN]);
        c.changed = true;
        c.values[C.CHECKED] = new Date(now_());
        if (!r.json && r.code === 429) {
          // Rate limited: not the board's fault. Retry in a couple of hours without counting a failure.
          limited++;
          c.values[C.CHECKED] = new Date(now_() - (CFG.POLL_INTERVAL_HOURS - CFG.RATE_LIMIT_RETRY_HOURS) * 3600 * 1000);
          c.values[C.NOTES] = 'Rate limited by ' + ats + '; will retry.';
          return;
        }
        if (!r.json) {
          run.stats.failed++;
          c.values[C.FAIL] = (Number(c.values[C.FAIL]) || 0) + 1;
          var why = r.error || ('HTTP ' + r.code);
          if (r.code >= 400 && r.code < 500 && r.code !== 429 && c.values[C.FAIL] >= CFG.NOT_FOUND_AFTER) {
            c.values[C.STATUS] = 'Not found';
            c.values[C.NOTES] = 'Board returned ' + why + ' on ' + c.values[C.FAIL] + ' checks in a row. Fix the token, or paste the careers URL into Token and set Status to Detect.';
          } else {
            c.values[C.NOTES] = 'Last check failed: ' + why + '. Will retry.';
            if (r.code >= 400 && r.code < 500 && r.code !== 429) c.values[C.CHECKED] = '';   // retry soon, not tomorrow
          }
          run.error(c.values[C.NAME] + ' (' + ats + '/' + token + '): ' + why);
          return;
        }
        run.stats.polled++;
        c.values[C.FAIL] = 0;
        var jobs = parseBoard_(ats, token, r.json);
        jobs.forEach(function (j) {
          if (!j.company || ats !== 'workable') j.company = c.values[C.NAME];
          j.key = postingKey_(ats, token, j.id, j.url, j.company, j.title, j.loc && j.loc.text);
          if (!j.internalId) j.groupKey = j.key;
        });
        run.stats.seen += jobs.length;
        var screened = screenJobs_(jobs, terms, ex);
        c.values[C.OPEN] = jobs.length;
        c.values[C.MATCH] = screened.matched.length;
        var prevNote = String(c.values[C.NOTES] || '');
        c.values[C.NOTES] = '';
        if (!jobs.length) {
          // A board that stays empty may belong to a company that moved to another job system (Company H, Dec 2026).
          var empties = Number((prevNote.match(/^Empty on (\d+) check/) || [])[1] || 0) + 1;
          if (empties >= CFG.EMPTY_BOARD_RECHECK_AFTER && /^(greenhouse|ashby|lever)$/.test(ats)) {
            // The board stays in ATS and Token; detection keeps it unless it finds another board with open jobs.
            c.values[C.NOTES] = 'No open jobs at ' + ats + '/' + token + ' on ' + empties + ' checks in a row; looking for a new board.';
            c.values[C.STATUS] = 'Detect'; c.values[C.CHECKED] = '';
          } else c.values[C.NOTES] = 'Empty on ' + empties + ' check' + (empties > 1 ? 's' : '') + ' in a row.';
        }
        // Leads from this board whose posting is gone (and no copy with the same title is open) are marked Removed;
        // a Removed lead whose posting is back is marked Yes again.
        var liveKeys = {};
        jobs.forEach(function (j) {
          liveKeys[j.key.toLowerCase()] = true;
          // The old format is retained only to match the same posting on existing lead rows.
          if (j.id) liveKeys[(ats + ':' + String(j.id)).toLowerCase()] = true;
        });
        (leadsBySource[ats + '/' + token.toLowerCase()] || []).forEach(function (lr) {
          var k = String(lr[L.KEY]).toLowerCase(), listed = String(lr[L.LISTED]);
          var live = !!liveKeys[k];
          if (live && k) run.seenKeys[k] = true;
          if (listed === 'Yes' && !live) run.removed[k] = 'remove';
          else if (/^Removed/.test(listed) && live) run.removed[k] = 'relist';
        });
        screened.matched.forEach(function (it) {
          if (it.known || isExcluded_(ex, it.job.key, it.job.url, it.job.company, it.job.title)) return;
          if (it.job.needsDetail) detailNeeded.push({ token: token, ats: ats, item: it, company: c }); else queueLead_(run, ex, it, ats + '/' + token.toLowerCase());
        });
      });
      // One detail call per matching job for pay and the description: Greenhouse, and Workable (2026-12-02.1, paced like its lists).
      var ghDet = detailNeeded.filter(function (x) { return x.ats !== 'workable'; }), wkDet = detailNeeded.filter(function (x) { return x.ats === 'workable'; });
      [[ghDet, CFG.BATCH_SIZE], [wkDet, CFG.WORKABLE_PER_BATCH]].forEach(function (grp) {
        var list = grp[0], size = grp[1];
        for (var d = 0; d < list.length; d += size) {
          var chunk = list.slice(d, d + size);
          if (list === wkDet) Utilities.sleep(CFG.WORKABLE_PAUSE_MS);   // the Workable list requests just went out
          var det = fetcher.canFetch(chunk.length) ? fetcher.fetchAll(chunk.map(function (x) { return detailUrl_(x.ats, x.token, x.item.job.id); })) : [];
          chunk.forEach(function (x, k) {
            var r = det[k];
            if (r && r.json) applyDetail_(x.ats, x.item.job, r.json); else x.item.job.payNote = 'details not fetched';
            if (payBelowFloor_(x.item.job.pay)) { x.company.values[C.MATCH] = Math.max(0, (Number(x.company.values[C.MATCH]) || 0) - 1); return; }
            queueLead_(run, ex, x.item, x.ats + '/' + x.token.toLowerCase());
          });
        }
      });
      if (wkPart.length) Utilities.sleep(CFG.WORKABLE_PAUSE_MS);
    }
    wd.forEach(function (c) { if (run.timeLeft()) pollWorkday_(run, fetcher, c, terms, ex, leadsBySource); });
    if (limited) run.error(limited + ' board check(s) were rate-limited and will be retried in about ' + CFG.RATE_LIMIT_RETRY_HOURS + ' hours.');
    return due.length;
  }
  // One Workday careers site: a few searches, title screen, then one detail call per matching title for location, pay and
  // description. Searches don't list every opening, so leads from Workday are never marked Removed here; Last Seen is
  // refreshed for the ones found again.
  function pollWorkday_(run, fetcher, c, terms, ex, leadsBySource) {
    var token = String(c.values[C.TOKEN]), parts = workdayParts_(token), src = 'workday/' + token.toLowerCase();
    c.changed = true;
    c.values[C.CHECKED] = new Date(now_());
    if (!parts) { c.values[C.STATUS] = 'Not found'; c.values[C.NOTES] = 'Workday Token must look like tenant/wd1/Site. Paste the myworkdayjobs.com careers URL into Token and set Status to Detect.'; return; }
    var seen = {}, jobs = [], ok = 0, failed = 0, queries = CFG.WORKDAY_QUERIES.slice(), totals = {};
    for (var page = 0; page < CFG.WORKDAY_MAX_PAGES && queries.length && run.timeLeft(); page++) {
      if (!fetcher.canFetch(queries.length)) { run.error('Daily fetch budget reached during Workday searches.'); break; }
      var res = fetcher.fetchAll(queries.map(function (q) { return workdaySearch_(parts, q, page * CFG.WORKDAY_PAGE_LIMIT); }));
      var next = [];
      queries.forEach(function (q, k) {
        var r = res[k];
        if (!r.json || !Array.isArray(r.json.jobPostings)) { failed++; return; }
        ok++;
        parseWorkdayList_(parts, r.json).forEach(function (j) { if (!seen[j.key]) { seen[j.key] = true; jobs.push(j); } });
        if (Number(r.json.total)) totals[q] = Number(r.json.total);        // Workday may send the total only on the first page
        if (r.json.jobPostings.length >= CFG.WORKDAY_PAGE_LIMIT && (page + 1) * CFG.WORKDAY_PAGE_LIMIT < (totals[q] || 0)) next.push(q);
      });
      queries = next;
    }
    if (!ok && !failed) { c.values[C.CHECKED] = c.orig ? c.orig[C.CHECKED] : ''; return; }   // no request went out (time or budget): try again next run
    if (!ok) {
      run.stats.failed++;
      c.values[C.FAIL] = (Number(c.values[C.FAIL]) || 0) + 1;
      if (c.values[C.FAIL] >= CFG.NOT_FOUND_AFTER) {
        c.values[C.STATUS] = 'Not found';
        c.values[C.NOTES] = 'Workday search failed on ' + c.values[C.FAIL] + ' checks in a row. Check the Token (tenant/wdN/Site), or paste the careers URL into Token and set Status to Detect.';
      } else c.values[C.NOTES] = 'Workday search failed; will retry.';
      run.error(c.values[C.NAME] + ' (workday/' + token + '): search failed');
      return;
    }
    run.stats.polled++; run.stats.workday++;
    c.values[C.FAIL] = 0;
    run.stats.seen += jobs.length;
    (leadsBySource[src] || []).forEach(function (lr) { var k = String(lr[L.KEY]).toLowerCase(); if (seen[k]) run.seenKeys[k] = true; });
    var cands = [];
    jobs.forEach(function (j) {
      j.company = c.values[C.NAME];
      var m = matchTitle_(j.title, terms);
      if (!m.lane || keyKnown_(ex, j.key) || isExcluded_(ex, j.key, j.url, j.company, j.title)) return;
      cands.push({ job: j, lane: m.lane });
    });
    c.values[C.OPEN] = jobs.length;
    c.values[C.MATCH] = cands.length;
    c.values[C.NOTES] = 'Workday: ' + jobs.length + ' postings from ' + CFG.WORKDAY_QUERIES.length + ' searches (not every opening)' + (failed ? '; ' + failed + ' search requests failed' : '') + '.';
    for (var d = 0; d < cands.length && run.timeLeft(); d += CFG.BATCH_SIZE) {
      var chunk = cands.slice(d, d + CFG.BATCH_SIZE);
      if (!fetcher.canFetch(chunk.length)) { run.error('Daily fetch budget reached during Workday details.'); break; }
      var det = fetcher.fetchAll(chunk.map(function (x) { return parts.api + x.job.externalPath; }));
      chunk.forEach(function (x, k) {
        var r = det[k], job = x.job;
        if (!(r && r.json && applyWorkdayDetail_(job, r.json))) job.payNote = 'details not fetched';
        if (isExcludedEmployment_(job.employmentType)) return;
        var loc = classifyLocation_(job.loc);
        if (!loc.keep || payBelowFloor_(job.pay)) { c.values[C.MATCH] = Math.max(0, (Number(c.values[C.MATCH]) || 0) - 1); return; }
        queueLead_(run, ex, { job: job, lane: x.lane, check: loc.check, descNote: '' }, src);
      });
    }
  }
  function queueLead_(run, ex, it, source, note) {
    var k = String(it.job.key).toLowerCase();
    if (isExcluded_(ex, it.job.key, it.job.url, it.job.company, it.job.title)) return;
    if (it.descNote) {
      // Cap description matches per run so a first pass over many boards can't flood the queue; the rest come next poll.
      if ((run.descMatches || 0) >= CFG.DESC_MAX_PER_RUN) { run.descSkipped = (run.descSkipped || 0) + 1; return; }
      run.descMatches = (run.descMatches || 0) + 1;
      note = [it.descNote, note].filter(Boolean).join('; ');
    }
    ex.keys[k] = true;
    if (idKey_(k)) ex.ids[idKey_(k)] = true;
    var c = canonicalUrl_(it.job.url); if (c) ex.urls[c] = true;
    var nk = nameKey_(it.job.company, it.job.title), others = ex.titles[nk] || [];
    if (ex.trackerTitles[nk]) note = [note, 'possible repeat of ' + ex.trackerTitles[nk] + ' (same company and title; no posting link saved there)'].filter(Boolean).join('; ');
    if (others.some(function (x) { return x.key !== k; })) {
      note = [note, 'same title as another opening'].filter(Boolean).join('; ');
      others.forEach(function (x) { if (x.row && x.key !== k) (run.titleFlagRows || (run.titleFlagRows = {}))[x.row] = {name:nk, key:x.originalKey}; });
      run.newLeads.forEach(function (r) {
        if (nameKey_(r[L.COMPANY], r[L.TITLE]) === nk && String(r[L.KEY]).toLowerCase() !== k && String(r[L.NOTES]).indexOf('same title as another opening') < 0)
          r[L.NOTES] = [r[L.NOTES], 'same title as another opening'].filter(Boolean).join('; ');
      });
    }
    (ex.titles[nk] || (ex.titles[nk] = [])).push({key:k});
    run.stats.matches++;
    run.newLeads.push(leadRow_(run, it.job, it.lane, it.check, source, note || ''));
  }

  // ---------- board detection ----------
  // Registrable name of a website: https://about.gitlab.com -> gitlab, www.acme.co.uk -> acme.
  function domainRoot_(url) {
    var m = String(url || '').toLowerCase().match(/^(?:[a-z]+:\/\/)?([^\/?#:\s]+)/);
    if (!m) return '';
    var parts = m[1].split('.').filter(Boolean);
    while (parts.length > 2 && /^(www|about|careers|jobs|app|get|try|go|en|us|home|join|work|team|hire)$/.test(parts[0])) parts.shift();
    if (parts.length >= 3 && /^(co|com|org|net|ac|gov)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2) return parts[parts.length - 3];
    return parts.length >= 2 ? parts[parts.length - 2].replace(/[^a-z0-9-]/g, '') : '';
  }
  function slugCandidates_(name) {
    var base = String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/\.(com|io|ai|co|app|dev|so)\b/g, ' $1').replace(COMPANY_SUFFIX_RE, ' ').replace(/^\s*the\s+/, '');
    var words = base.split(/[^a-z0-9]+/).filter(Boolean);
    if (!words.length) return [];
    var raw = String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/^\s*the\s+/, '').split(/[^a-z0-9]+/).filter(Boolean);
    var out = [words.join(''), words.join('-'), words.join('') + 'hq', raw.join(''), raw.join('-')];
    if (words.length > 1 && /^(ai|io|labs|lab|technologies|technology|tech|health|software|app|hq|inc|group|systems|solutions|data|cloud|security|financial|money)$/.test(words[words.length - 1])) {
      out.push(words.slice(0, -1).join('')); out.push(words.slice(0, -1).join('-'));
    }
    return out.filter(function (s, i) { return s.length >= 2 && out.indexOf(s) === i; });
  }
  function probeUrl_(provider, slug) {
    switch (provider) {
      case 'greenhouse': return 'https://boards-api.greenhouse.io/v1/boards/' + slug + '/jobs';
      case 'ashby': return 'https://api.ashbyhq.com/posting-api/job-board/' + slug;
      case 'lever': return 'https://api.lever.co/v0/postings/' + slug + '?mode=json&limit=5';
      case 'workable': return 'https://apply.workable.com/api/v1/widget/accounts/' + slug;
      case 'recruitee': return 'https://' + slug + '.recruitee.com/api/offers/';
    }
    return '';
  }
  // Same company if the names match ignoring spaces, or one name's words are the leading words of the other's.
  function namesAgree_(a, b) {
    var wa = normCompany_(a).split(' ').filter(Boolean), wb = normCompany_(b).split(' ').filter(Boolean);
    if (!wa.length || !wb.length) return false;
    if (wa.join('') === wb.join('')) return true;
    var s = wa.length <= wb.length ? wa : wb, l = s === wa ? wb : wa;
    return s.join('').length >= 4 && s.every(function (w, i) { return l[i] === w; });
  }
  // Evaluates one probe response. Returns null if no board, else {provider, token, jobs, verified}.
  function evalProbe_(provider, slug, name, r) {
    if (!r || !r.json) return null;
    var j = r.json, jobs = 0, boardName = '';
    if (provider === 'greenhouse') { if (!j.jobs) return null; jobs = j.jobs.length; boardName = jobs ? j.jobs[0].company_name : ''; }
    else if (provider === 'ashby') { if (!j.jobs) return null; jobs = j.jobs.length; }
    else if (provider === 'lever') { if (!Array.isArray(j)) return null; jobs = j.length; }
    else if (provider === 'workable') {
      // Workable answers for almost any account name, so only a board whose name matches and that has open jobs counts.
      if (!j.jobs || !j.jobs.length || !j.name) return null;
      jobs = j.jobs.length; boardName = j.name;
    }
    else if (provider === 'recruitee') { if (!j.offers) return null; jobs = j.offers.length; boardName = jobs ? j.offers[0].company_name : ''; }
    var verified = boardName ? namesAgree_(boardName, name) : false;
    if (boardName && !verified) return null;                       // the slug belongs to a different company
    return { provider: provider, token: slug, jobs: jobs, verified: verified };
  }
  function pickDetection_(found) {
    var order = { greenhouse: 0, workable: 1, ashby: 2, lever: 3, recruitee: 4 };
    found.sort(function (a, b) {
      if ((b.jobs > 0) !== (a.jobs > 0)) return (b.jobs > 0) - (a.jobs > 0);
      if (b.verified !== a.verified) return b.verified - a.verified;
      if (a.slugRank !== b.slugRank) return a.slugRank - b.slugRank;
      return order[a.provider] - order[b.provider];
    });
    return found[0] || null;
  }
  function detectBoards_(run, fetcher, companies, limit) {
    var retryCutoff = now_() - CFG.DETECT_RETRY_HOURS * 3600 * 1000, attempts = 0;
    var pending = companies.filter(function (c) {
      if (String(c.values[C.STATUS] || '').toLowerCase() !== 'detect') return false;
      var last = parseDate_(c.values[C.CHECKED]);
      return !last || last.getTime() < retryCutoff;
    }).slice(0, Math.min(CFG.DETECT_PER_RUN, limit == null ? CFG.DETECT_PER_RUN : limit));
    for (var i = 0; i < pending.length && run.timeLeft(); i++) {
      var c = pending[i], name = String(c.values[C.NAME] || '');
      attempts++;
      var recheck = String(c.values[C.NOTES] || '').match(/^No open jobs at (greenhouse|ashby|lever)\/(\S+) on \d+ checks/);   // 2026-12-02.1
      if (!recheck && c.values[C.ATS] && c.values[C.TOKEN] && listUrl_(String(c.values[C.ATS]).toLowerCase(), String(c.values[C.TOKEN]))) {
        c.values[C.STATUS] = 'Active'; c.values[C.FAIL] = 0; c.values[C.NOTES] = 'Board taken from the ATS and Token columns.'; c.changed = true; run.stats.detected++;
        continue;
      }
      // A careers URL pasted into Token is used directly.
      var pasted = parseAtsUrl_(c.values[C.TOKEN]);
      if (pasted && pasted.token) {
        c.values[C.ATS] = pasted.provider; c.values[C.TOKEN] = pasted.token; c.values[C.STATUS] = 'Active'; c.values[C.NOTES] = 'Board taken from the pasted URL.'; c.changed = true; run.stats.detected++;
        continue;
      }
      // Two stages: the likeliest names first (website domain and the plain name), the variants only if those miss.
      var dom = domainRoot_(c.values[C.WEBSITE]), all = slugCandidates_(name);
      var stage1 = [dom, all[0]].filter(function (s, i, a) { return s && s.length >= 2 && a.indexOf(s) === i; });
      var stage2 = all.filter(function (s) { return stage1.indexOf(s) < 0; });
      var slugs = stage1.concat(stage2);
      if (!slugs.length) { c.values[C.STATUS] = 'Not found'; c.values[C.NOTES] = 'No usable name.'; c.changed = true; continue; }
      var found = [], transient = false, budgetHit = false;
      [[stage1, CFG.DETECT_PROVIDERS], [stage2, CFG.DETECT_PROVIDERS], [stage1, ['workable']]].forEach(function (st) {
        var stage = st[0], providers = st[1];
        if (budgetHit || !stage.length || found.some(function (f) { return f.jobs > 0 || f.verified; })) return;
        if (providers[0] === 'workable') Utilities.sleep(CFG.WORKABLE_PAUSE_MS);
        var probes = [];
        stage.forEach(function (s) { providers.forEach(function (p) { probes.push({ provider: p, slug: s, rank: slugs.indexOf(s) }); }); });
        if (!fetcher.canFetch(probes.length)) { budgetHit = true; return; }
        var results = fetcher.fetchAll(probes.map(function (p) { return probeUrl_(p.provider, p.slug); }));
        probes.forEach(function (p, k) {
          var r = results[k];
          if (!r.json && (r.error && r.error !== 'malformed JSON' || r.code === 429 || r.code >= 500)) transient = true;
          var e = evalProbe_(p.provider, p.slug, name, r);
          if (e) { e.slugRank = p.rank; found.push(e); }
        });
      });
      if (budgetHit && !found.length) { attempts--; run.error('Daily fetch budget reached during detection.'); break; }
      var best = pickDetection_(found);
      c.changed = true;
      c.values[C.CHECKED] = '';
      if (recheck) {
        // Move only to a different board that has open jobs; otherwise keep the old board.
        var moved = best && best.jobs > 0 && !(best.provider === recheck[1] && String(best.token).toLowerCase() === recheck[2].toLowerCase());
        if (moved) {
          c.values[C.ATS] = best.provider; c.values[C.TOKEN] = best.token; c.values[C.STATUS] = 'Active'; c.values[C.FAIL] = 0;
          c.values[C.NOTES] = 'Moved from ' + recheck[1] + '/' + recheck[2] + ' (no open jobs) to a board with ' + best.jobs + ' open jobs' + (best.verified ? '; board name matches.' : '; confirm the board belongs to this company.');
          run.stats.detected++;
        } else {
          c.values[C.ATS] = recheck[1]; c.values[C.TOKEN] = recheck[2]; c.values[C.STATUS] = 'Active';
          c.values[C.NOTES] = 'Looked for a new board on ' + fmtDate_(new Date(now_())) + '; none with open jobs, so kept ' + recheck[1] + '/' + recheck[2] + '.';
        }
        continue;
      }
      if (best) {
        c.values[C.ATS] = best.provider; c.values[C.TOKEN] = best.token; c.values[C.STATUS] = 'Active';
        c.values[C.NOTES] = best.verified ? 'Detected; board name matches.' : 'Detected by name; confirm the board belongs to this company.';
        if (found.length > 1) c.values[C.NOTES] += ' Also found: ' + found.slice(1, 4).map(function (f) { return f.provider + '/' + f.token; }).join(', ') + '.';
        run.stats.detected++;
      } else if (transient && (Number(c.values[C.FAIL]) || 0) + 1 < CFG.NOT_FOUND_AFTER) {
        c.values[C.FAIL] = (Number(c.values[C.FAIL]) || 0) + 1;
        c.values[C.CHECKED] = new Date(now_());
        c.values[C.NOTES] = 'Detection hit network errors; will retry in ' + CFG.DETECT_RETRY_HOURS + ' hours.';
      } else {
        c.values[C.STATUS] = 'Not found';
        c.values[C.NOTES] = 'No public board on Greenhouse, Lever, Ashby or Workable under ' + slugs.join(', ') + (transient ? ' (some checks failed)' : '') +
          '. Paste the careers URL (Workday myworkdayjobs.com URLs work too) into Token and set Status to Detect, or leave it to the Codex web search.';
        run.stats.notFound++;
      }
    }
    return attempts;
  }
  // A careers URL pasted into Token on an Active row is turned into the board it names.
  function normalizePastedTokens_(companies) {
    companies.forEach(function (c) {
      var tok = String(c.values[C.TOKEN] || '');
      if (!/^https?:\/\//i.test(tok)) return;
      var a = parseAtsUrl_(tok);
      if (a && a.token) {
        c.values[C.ATS] = a.provider; c.values[C.TOKEN] = a.token; c.changed = true;
        if (/^(detect|not found|)$/.test(String(c.values[C.STATUS] || '').trim().toLowerCase())) { c.values[C.STATUS] = 'Active'; c.values[C.FAIL] = 0; c.values[C.NOTES] = 'Board taken from the pasted URL.'; }
      }
      else if (String(c.values[C.STATUS]).toLowerCase() === 'active') { c.values[C.STATUS] = 'Not found'; c.values[C.NOTES] = 'That URL is not a Greenhouse, Lever, Ashby, Workable, Recruitee or Workday board.'; c.changed = true; }
    });
  }

  // ---------- harvesting companies from the tracker ----------
  function harvest_(run, companies, ex) {
    var idx = companyIndex_(companies), pending = {};
    function add(name, ats, token, status, source, note) {
      var nk = normCompany_(name);
      if (!nk) return;
      if (ats && token && (idx.byBoard[ats + ':' + token.toLowerCase()] || pending['b:' + ats + ':' + token.toLowerCase()])) return;
      var existing = idx.byName[nk] || pending['n:' + nk];
      if (existing) {
        // A known company that has no board yet gets the board we just learned.
        if (ats && token && !existing.values[C.TOKEN] && /^(detect|not found|)$/.test(String(existing.values[C.STATUS] || '').trim().toLowerCase())) {
          existing.values[C.ATS] = ats; existing.values[C.TOKEN] = token; existing.values[C.STATUS] = 'Active'; existing.values[C.NOTES] = 'Board learned from ' + source + '.'; existing.changed = true;
        } else if (ats && token && existing.values[C.TOKEN] && String(existing.values[C.STATUS] || '').toLowerCase() === 'active' &&
                   Number((String(existing.values[C.NOTES] || '').match(/^Empty on (\d+) check/) || [])[1] || 0) >= 3 &&
                   (String(existing.values[C.ATS]).toLowerCase() !== ats || String(existing.values[C.TOKEN]).toLowerCase() !== token.toLowerCase())) {
          // 2026-12-02.1: the known board has had no open jobs on 3 or more polls and a link shows a different one; the company probably moved.
          var was = existing.values[C.ATS] + '/' + existing.values[C.TOKEN];
          delete idx.byBoard[String(existing.values[C.ATS]).toLowerCase() + ':' + String(existing.values[C.TOKEN]).toLowerCase()];
          existing.values[C.NOTES] = 'Was ' + was + ' (no open jobs); board learned from ' + source + '.';
          existing.values[C.ATS] = ats; existing.values[C.TOKEN] = token; existing.values[C.FAIL] = 0; existing.values[C.CHECKED] = ''; existing.values[C.OPEN] = '';
          existing.changed = true;
          idx.byBoard[ats + ':' + token.toLowerCase()] = existing;
        }
        return;
      }
      var c = newCompany_(name, ats, token, status, source, note);
      pending['n:' + nk] = c; if (ats && token) pending['b:' + ats + ':' + token.toLowerCase()] = c;
      run.addedCompanies.push(c);
    }
    ex.atsBoards.forEach(function (a) { add(a.company || a.token, a.provider, a.token, 'Active', 'tracker link'); });
    ex.companyNames.forEach(function (n) { add(n.name, '', '', 'Detect', 'tracker: ' + n.tab); });
    return add;
  }
  // Used by feeds to add boards they reveal.
  function snowballAdder_(run, companies) {
    var idx = companyIndex_(companies), seen = {};
    run.addedCompanies.forEach(function (c) { seen['b:' + String(c.values[C.ATS]) + ':' + String(c.values[C.TOKEN]).toLowerCase()] = true; seen['n:' + normCompany_(c.values[C.NAME])] = true; });
    return function (name, a, source) {
      if (!a || !a.token) return;
      var bk = 'b:' + a.provider + ':' + a.token.toLowerCase(), nk = normCompany_(name || a.token);
      if (idx.byBoard[a.provider + ':' + a.token.toLowerCase()] || seen[bk] || idx.byName[nk] || seen['n:' + nk]) return;
      seen[bk] = true; seen['n:' + nk] = true;
      run.addedCompanies.push(newCompany_(name || a.token, a.provider, a.token, 'Active', source));
    };
  }

  // ---------- remote-job feeds ----------
  // Feed leads point to the job site unless the post links an employer ATS posting. Codex must find the employer posting.
  function feedJob_(o) {
    var text = (o.description || '') + ' ' + (o.extraUrls || []).join(' ');
    var urls = [o.url].concat(text.match(URL_RE) || []);
    var ats = null;
    for (var i = 0; i < urls.length; i++) { var a = parseAtsUrl_(urls[i]); if (a && a.key) { ats = a; ats.url = urls[i]; break; } if (a && a.token && !ats) ats = a; }
    var url = (ats && ats.key) ? ats.url : String(o.url || '').replace(/[?&]utm_[^&]+/g, '').replace(/\?$/, '');
    return {
      id: ats && ats.jobId || '', key: postingKey_(ats && ats.provider, ats && ats.token, ats && ats.jobId, url, o.company, o.title, o.loc && o.loc.text), groupKey: 'feed:' + url, title: String(o.title || '').trim(), company: String(o.company || '').trim(),
      loc: o.loc, url: url, posted: o.posted || '', employmentType: o.employmentType || '', pay: o.pay || payFromText_(o.description), description: o.description || '',
      board: ats && ats.token ? ats : null
    };
  }
  function screenFeedJob_(run, ex, terms, job, source, addBoard) {
    run.stats.seen++;
    if (job.board && addBoard) addBoard(job.company, job.board, source);
    var m = matchJob_(job, terms);
    if (!m.lane) return;
    if (isExcludedEmployment_(job.employmentType)) return;
    var loc = classifyLocation_(job.loc);
    if (!loc.keep) return;
    if (payBelowFloor_(job.pay)) return;
    if (isExcluded_(ex, job.key, job.url, job.company, job.title)) return;
    var note = /^url:/.test(job.key) ? 'From a job site; find the employer posting' : '';
    queueLead_(run, ex, { job: job, lane: m.lane, check: loc.check, descNote: m.descNote || '' }, source + (/^url:/.test(job.key) ? '' : ' → ' + job.key.split(':')[0]), note);
  }
  function feedPay_(min, max, period, currency) {
    var mn = annualize_(min, period), mx = annualize_(max, period);
    if (!mn && !mx) return null;
    return { min: mn, max: mx, currency: currency || 'USD' };
  }

  var FEED_HANDLERS = {
    himalayas: function (run, fetcher, terms, ex, addBoard) {
      var p = props_(), hwm = Number(p.getProperty('JD_HWM_himalayas') || 0), newHwm = hwm, cursor = '', pages = 0;
      while (pages < CFG.HIMALAYAS_MAX_PAGES && run.timeLeft() && fetcher.canFetch(1)) {
        var r = fetcher.fetchAll(['https://himalayas.app/jobs/api?limit=' + CFG.HIMALAYAS_PAGE_LIMIT + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')])[0];
        if (!r.json) throw new Error('himalayas: ' + (r.error || 'HTTP ' + r.code));
        pages++;
        var jobs = r.json.jobs || [], older = false;
        jobs.forEach(function (j) {
          var ts = Number(j.pubDate) || 0;
          if (ts > newHwm) newHwm = ts;
          if (hwm && ts <= hwm) { older = true; return; }
          var restr = j.locationRestrictions || [];
          screenFeedJob_(run, ex, terms, feedJob_({
            title: j.title, company: j.companyName, url: j.applicationLink || j.guid, description: htmlToText_(j.description),
            loc: { text: restr.length ? restr.join(' ; ') : 'Anywhere', remote: true, countries: restr, workplaceType: 'remote' },
            posted: ts ? new Date(ts * 1000) : '', employmentType: j.employmentType, pay: feedPay_(j.minSalary, j.maxSalary, j.salaryPeriod, j.currency)
          }), 'feed:himalayas', addBoard);
        });
        cursor = r.json.nextCursor;
        if (older || !cursor || !jobs.length) break;
      }
      if (newHwm > hwm) p.setProperty('JD_HWM_himalayas', String(newHwm));
    },
    jobicy: function (run, fetcher, terms, ex, addBoard) {
      var r = fetcher.fetchAll(['https://jobicy.com/api/v2/remote-jobs?count=50&geo=usa'])[0];
      if (!r.json) throw new Error('jobicy: ' + (r.error || 'HTTP ' + r.code));
      (r.json.jobs || []).forEach(function (j) {
        var geo = String(j.jobGeo || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        screenFeedJob_(run, ex, terms, feedJob_({
          title: decodeEntities_(j.jobTitle), company: decodeEntities_(j.companyName), url: j.url, description: htmlToText_(j.jobDescription),
          loc: { text: geo.join(' ; '), remote: true, countries: geo, workplaceType: 'remote' }, posted: parseDate_(j.pubDate),
          employmentType: (j.jobType || []).join(' '), pay: feedPay_(j.salaryMin, j.salaryMax, j.salaryPeriod, j.salaryCurrency)
        }), 'feed:jobicy', addBoard);
      });
    },
    remoteok: function (run, fetcher, terms, ex, addBoard) {
      var r = fetcher.fetchAll(['https://remoteok.com/api'])[0];
      if (!Array.isArray(r.json)) throw new Error('remoteok: ' + (r.error || 'HTTP ' + r.code));
      r.json.forEach(function (j) {
        if (!j || j.legal || !j.position) return;
        screenFeedJob_(run, ex, terms, feedJob_({
          title: decodeEntities_(j.position), company: decodeEntities_(j.company), url: j.url, description: htmlToText_(j.description),
          loc: { text: j.location || '', remote: true, countries: [], workplaceType: 'remote' }, posted: parseDate_(j.date),
          employmentType: (j.tags || []).filter(function (t) { return /contract|part.?time|intern|freelance/i.test(t); }).join(' '),
          pay: feedPay_(j.salary_min || null, j.salary_max || null, 'year', 'USD')
        }), 'feed:remoteok', addBoard);
      });
    },
    wwr: function (run, fetcher, terms, ex, addBoard) {
      var res = fetcher.fetchAll(CFG.WWR_FEEDS);
      res.forEach(function (r) {
        if (!(r.code >= 200 && r.code < 300) || !/<rss/i.test(r.text)) { run.error('wwr: ' + r.url + ' ' + (r.error || 'HTTP ' + r.code)); return; }
        var items = r.text.match(/<item>[\s\S]*?<\/item>/gi) || [];
        items.forEach(function (it) {
          var tag = function (n) { var m = it.match(new RegExp('<' + n + '>([\\s\\S]*?)</' + n + '>', 'i')); return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim() : ''; };
          var full = decodeEntities_(tag('title')), cut = full.indexOf(': ');
          screenFeedJob_(run, ex, terms, feedJob_({
            title: cut > 0 ? full.slice(cut + 2) : full, company: cut > 0 ? full.slice(0, cut) : '', url: tag('link') || tag('guid'), description: htmlToText_(tag('description')),
            loc: { text: decodeEntities_(tag('region')) || '', remote: true, countries: [], workplaceType: 'remote' }, posted: parseDate_(tag('pubDate')), employmentType: tag('type')
          }), 'feed:wwr', addBoard);
        });
      });
    },
    hn: function (run, fetcher, terms, ex, addBoard) {
      var s = fetcher.fetchAll(['https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=6'])[0];
      if (!s.json) throw new Error('hn: ' + (s.error || 'HTTP ' + s.code));
      var story = (s.json.hits || []).filter(function (h) { return /who is hiring/i.test(h.title || '') && !/wants to be hired/i.test(h.title || ''); })[0];
      if (!story) return;
      var sid = String(story.objectID);
      var c = fetcher.fetchAll(['https://hn.algolia.com/api/v1/search?tags=comment,story_' + sid + '&hitsPerPage=1000'])[0];
      if (!c.json) throw new Error('hn comments: ' + (c.error || 'HTTP ' + c.code));
      (c.json.hits || []).forEach(function (h) {
        if (String(h.parent_id) !== sid) return;                     // top-level job posts only
        var text = htmlToText_(h.comment_text), first = text.split('\n')[0] || '';
        var parts = first.split('|').map(function (x) { return x.trim(); }).filter(Boolean);
        if (parts.length < 2) return;
        var title = '', lane = 0;
        for (var i = 1; i < parts.length && !lane; i++) { var m = matchTitle_(parts[i], terms); if (m.lane) { title = parts[i]; lane = m.lane; } }
        if (!lane) return;
        var job = feedJob_({ title: title, company: parts[0], url: 'https://news.ycombinator.com/item?id=' + h.objectID, description: text,
          loc: { text: first, remote: null, countries: [], workplaceType: '' }, posted: h.created_at_i ? new Date(h.created_at_i * 1000) : '', employmentType: /\bcontract\b/i.test(first) ? 'contract' : '' });
        screenFeedJob_(run, ex, terms, job, 'feed:hn', addBoard);
      });
    }
  };
  function runFeeds_(run, fetcher, terms, ex, addBoard) {
    var p = props_();
    CFG.FEEDS.forEach(function (src) {
      if (!run.timeLeft() || !fetcher.canFetch(3)) return;
      var last = Number(p.getProperty('JD_FEED_' + src) || 0);
      if (now_() - last < CFG.FEED_INTERVAL_HOURS * 3600 * 1000) return;
      try { FEED_HANDLERS[src](run, fetcher, terms, ex, addBoard); p.setProperty('JD_FEED_' + src, String(now_())); run.stats.feeds.push(src); }
      catch (e) {
        run.error('Feed ' + src + ' failed: ' + (e && e.message || e));
        p.setProperty('JD_FEED_' + src, String(now_() - (CFG.FEED_INTERVAL_HOURS - 6) * 3600 * 1000));   // retry in about 6 hours
      }
    });
  }

  // ---------- monthly company-list imports ----------
  // Adds companies from public directories to Discovery Companies (Status Detect, or Active when the list links a known board).
  function parseFrontmatter_(text) {
    var m = String(text || '').match(/^﻿?---\s*\n([\s\S]*?)\n---/);
    var out = {};
    if (!m) return out;
    m[1].split('\n').forEach(function (line) {
      var kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (kv) out[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
    });
    return out;
  }
  var IMPORTERS = {
    // Y Combinator companies currently hiring (yc-oss open dataset).
    yc: function (run, fetcher, cfg, add) {
      var r = fetcher.fetchAll([cfg.url])[0];
      if (!Array.isArray(r.json)) throw new Error(r.error || 'HTTP ' + r.code);
      r.json.forEach(function (co) {
        if (!co || !co.name || co.isHiring === false) return;
        if (co.status && !/^(active|public)$/i.test(co.status)) return;
        if (cfg.minTeamSize && !(Number(co.team_size) >= cfg.minTeamSize)) return;
        var where = (co.regions || []).join(' ; ') + ' ; ' + (co.all_locations || '');
        if (!/united states|america \/ canada|north america|remote|\busa\b/i.test(where)) return;
        add(String(co.name).trim(), co.website || '', '', 'list: YC');
      });
      return true;
    },
    // Remote In Tech directory: one Markdown profile per company with region, size and careers link.
    remoteintech: function (run, fetcher, cfg, add, cursor, known) {
      var sm = fetcher.fetchAll([cfg.sitemap])[0];
      if (!(sm.code >= 200 && sm.code < 300)) throw new Error(sm.error || 'HTTP ' + sm.code);
      var slugs = [], re = /<loc>\s*https?:\/\/(?:www\.)?remoteintech\.company\/companies\/([a-z0-9-]+)\/?\s*<\/loc>/gi, m;
      while ((m = re.exec(sm.text))) if (slugs.indexOf(m[1]) < 0) slugs.push(m[1]);
      if (!slugs.length) throw new Error('no companies in the sitemap');
      slugs.sort();
      slugs = slugs.filter(function (s) { return !known[normCompany_(s.replace(/-/g, ' '))] && !known[normCompany_(s)]; });
      var start = Math.min(Number(cursor || 0), slugs.length);
      for (var i = start; i < slugs.length; i += CFG.BATCH_SIZE) {
        var batch = slugs.slice(i, i + CFG.BATCH_SIZE);
        if (!run.timeLeft() || !fetcher.canFetch(batch.length)) return i;          // resume from here next run
        var res = fetcher.fetchAll(batch.map(function (s) { return cfg.raw + s + '.md'; }));
        res.forEach(function (r, k) {
          if (!(r.code >= 200 && r.code < 300)) return;
          var fm = parseFrontmatter_(r.text);
          var region = String(fm.region || '').toLowerCase(), size = String(fm.company_size || '').toLowerCase();
          if (region && !/^(worldwide|americas|americas-europe)$/.test(region)) return;
          if (size === 'tiny') return;
          add(fm.title || batch[k].replace(/-/g, ' '), fm.website || '', fm.careers_url || '', 'list: Remote In Tech');
        });
      }
      return true;
    }
  };
  function importLists_(run, fetcher, companies) {
    var p = props_();
    var idx = companyIndex_(companies.concat(run.addedCompanies)), known = {};
    Object.keys(idx.byName).forEach(function (k) { known[k] = true; });
    run.addedCompanies.forEach(function (c) { known[normCompany_(c.values[C.NAME])] = true; });
    function add(name, website, careersUrl, source) {
      var nk = normCompany_(name);
      if (!nk || known[nk]) return false;
      var a = parseAtsUrl_(careersUrl);
      if (a && a.token && idx.byBoard[a.provider + ':' + a.token.toLowerCase()]) return false;
      known[nk] = true;
      var c = (a && a.token) ? newCompany_(name, a.provider, a.token, 'Active', source, 'Board from the list’s careers link.', website)
                             : newCompany_(name, '', '', 'Detect', source, '', website);
      run.addedCompanies.push(c);
      run.stats.imported = (run.stats.imported || 0) + 1;
      return true;
    }
    Object.keys(CFG.LISTS).forEach(function (key) {
      var cfg = CFG.LISTS[key];
      if (!cfg.enabled || !IMPORTERS[key]) return;
      var cursorProp = 'JD_IMPORT_CURSOR_' + key, cursor = p.getProperty(cursorProp);
      if (cursor == null && !due_('JD_IMPORT_' + key, CFG.IMPORT_INTERVAL_DAYS * 24)) return;
      if (run.deadline - now_() < CFG.IMPORT_MIN_RUN_MS) return;                       // wait for a run with time to spare
      try {
        var done = IMPORTERS[key](run, fetcher, cfg, add, cursor, known);
        if (done === true) { p.setProperty('JD_IMPORT_' + key, String(now_())); p.deleteProperty(cursorProp); }
        else p.setProperty(cursorProp, String(done));
      } catch (e) {
        run.error('List ' + key + ' failed: ' + (e && e.message || e));
        p.setProperty('JD_IMPORT_' + key, String(now_() - (CFG.IMPORT_INTERVAL_DAYS * 24 - 12) * 3600 * 1000));   // retry in about 12 hours
        p.deleteProperty(cursorProp);
      }
    });
  }

  // ---------- main run ----------
  function due_(prop, hours) { return now_() - Number(props_().getProperty(prop) || 0) >= hours * 3600 * 1000; }

  function run() {
    var p = props_();
    if (Number(p.getProperty('JD_MUTEX_UNTIL') || 0) > now_()) return 'Skipped: another discovery run is active.';
    p.setProperty('JD_MUTEX_UNTIL', String(now_() + CFG.MUTEX_MS));
    var ctx = new Run_(), day = dayKey_(), fetcher = null, shLog = null, harvested = false;
    try {
      var shC = ensureSheet_(CFG.TABS.companies, COMPANY_HEADERS), shL = ensureSheet_(CFG.TABS.leads, LEAD_HEADERS);
      var shT = ensureSheet_(CFG.TABS.terms, TERM_HEADERS);
      shLog = ensureSheet_(CFG.TABS.log, LOG_HEADERS);
      ensureMisses_();
      var termRows = readBody_(shT, TERM_HEADERS.length);
      if (!termRows.length) { appendRows_(shT, defaultTermRows_(), TERM_HEADERS.length); termRows = readBody_(shT, TERM_HEADERS.length); }
      termRows = syncTerms_(shT, termRows);
      var terms = compileTerms_(termRows);
      var companies = loadCompanies_(shC);
      // Revisit boards checked under the old name-based exclusion without deleting existing tracker history.
      if (!p.getProperty('JD_DEDUP_RESCAN_CUTOFF')) p.setProperty('JD_DEDUP_RESCAN_CUTOFF', String(now_()));
      normalizePastedTokens_(companies);
      fixWorkableMatches_(companies);
      if (applySeedBoards_(companies, ctx)) {
        saveCompanies_(shC, companies, ctx.addedCompanies);
        p.setProperty('JD_SEED_BOARDS_VERSION', String(SEED_BOARDS_VERSION));
        ctx.addedCompanies = [];
        companies = loadCompanies_(shC);
      }
      var harvestDue = due_('JD_LAST_HARVEST', CFG.HARVEST_INTERVAL_HOURS);
      var feedDue = CFG.FEEDS.some(function (f) { return due_('JD_FEED_' + f, CFG.FEED_INTERVAL_HOURS); }) ||
        Object.keys(CFG.LISTS).some(function (k) { return CFG.LISTS[k].enabled && (props_().getProperty('JD_IMPORT_CURSOR_' + k) || due_('JD_IMPORT_' + k, CFG.IMPORT_INTERVAL_DAYS * 24)); });
      var detectDue = Number(p.getProperty('JD_DETECT_' + day) || 0) < CFG.DETECT_PER_DAY &&
        companies.some(function (c) { return String(c.values[C.STATUS] || '').toLowerCase() === 'detect'; });
      var enrichDue = due_('JD_LAST_ENRICH', CFG.ENRICH_INTERVAL_HOURS);
      if (!harvestDue && !feedDue && !detectDue && !boardsDue_(companies).length) {
        if (!enrichDue) return 'Nothing due.';
        // Only the stored-text check is due this hour: skip the tracker read and the board work.
        fetcher = new Fetcher_(Math.max(0, CFG.DAILY_FETCH_BUDGET - Number(p.getProperty('JD_FETCH_' + day) || 0)));
        var onlyRows = enrichLeads_(ctx, fetcher, shL);
        p.setProperty('JD_LAST_ENRICH', String(now_()));
        ctx.stats.removed = markListed_(shL, ctx.removed);
        refreshLeadColumns_(shL, ctx.seenKeys, onlyRows);
        companies = null;
      }
      if (companies) {   // the full run; the body keeps its original indentation
      var leadRows = readBody_(shL, L.LISTED + 1);                 // A:L only; the Description column is never read back
      var leadsBySource = {};
      leadRows.forEach(function (r) { var s = String(r[L.SOURCE] || '').toLowerCase(); (leadsBySource[s] = leadsBySource[s] || []).push(r); });
      var ex = buildExclusions_(leadRows, companies);
      fetcher = new Fetcher_(Math.max(0, CFG.DAILY_FETCH_BUDGET - Number(p.getProperty('JD_FETCH_' + day) || 0)));

      if (harvestDue) { harvest_(ctx, companies, ex); harvested = true; }
      var all = companies.concat(ctx.addedCompanies);
      pollBoards_(ctx, fetcher, all, terms, ex, leadsBySource);
      runFeeds_(ctx, fetcher, terms, ex, snowballAdder_(ctx, companies));
      importLists_(ctx, fetcher, companies);
      var detectedToday = Number(p.getProperty('JD_DETECT_' + day) || 0);
      if (detectedToday < CFG.DETECT_PER_DAY && ctx.timeLeft()) {
        var attempts = detectBoards_(ctx, fetcher, companies.concat(ctx.addedCompanies), CFG.DETECT_PER_DAY - detectedToday);
        p.setProperty('JD_DETECT_' + day, String(detectedToday + attempts));
      }

      // Writes: new leads, Removed markers, companies.
      appendRows_(shL, ctx.newLeads, LEAD_HEADERS.length);
      Object.keys(ctx.titleFlagRows || {}).forEach(function (row) {
        var currentLead = shL.getRange(Number(row), 1, 1, L.STATUS + 1).getValues()[0], expected = ctx.titleFlagRows[row];
        if (String(currentLead[L.STATUS] || '') !== 'New') return;
        if (nameKey_(currentLead[L.COMPANY], currentLead[L.TITLE]) !== expected.name || String(currentLead[L.KEY] || '').toLowerCase() !== expected.key) {
          ctx.error('Could not flag changed lead row ' + row + '; please check the same-title opening.'); return;
        }
        var cell = shL.getRange(Number(row), L.NOTES + 1), current = String(cell.getValues()[0][0] || '');
        if (current.indexOf('same title as another opening') < 0) cell.setValues([[current ? current + '; same title as another opening' : 'same title as another opening']]);
      });
      ctx.stats.added = ctx.newLeads.length;
      var enrichedRows = {};
      if (enrichDue && ctx.timeLeft()) { enrichedRows = enrichLeads_(ctx, fetcher, shL); p.setProperty('JD_LAST_ENRICH', String(now_())); }
      ctx.stats.removed = markListed_(shL, ctx.removed);
      refreshLeadColumns_(shL, ctx.seenKeys, enrichedRows);
      saveCompanies_(shC, companies, ctx.addedCompanies);
      if (harvested) p.setProperty('JD_LAST_HARVEST', String(now_()));
      }
    } catch (e) {
      ctx.error('Run failed: ' + (e && e.stack || e));
    } finally {
      if (fetcher) p.setProperty('JD_FETCH_' + day, String(Number(p.getProperty('JD_FETCH_' + day) || 0) + fetcher.used));
      cleanupProps_(p, day);
      p.deleteProperty('JD_MUTEX_UNTIL');
    }
    var s = ctx.stats;
    var summary = s.polled + ' boards polled, ' + s.added + ' leads added, ' + s.removed + ' removed, ' + s.detected + ' boards detected, ' + (s.imported ? s.imported + ' companies imported from lists, ' : '') +
      ctx.addedCompanies.length + ' companies added' + (ctx.descMatches ? ', ' + ctx.descMatches + ' matched on description' : '') + (ctx.descSkipped ? ', ' + ctx.descSkipped + ' description matches left for the next poll' : '') +
      (s.workday ? ', ' + s.workday + ' Workday sites searched' : '') + (s.enriched ? ', ' + s.enriched + ' leads given posting text' : '') +
      (s.feeds.length ? ', feeds: ' + s.feeds.join(' ') : '') + (s.errors.length ? ', ' + s.errors.length + ' errors' : '');
    var busy = s.imported || s.polled || s.failed || s.added || s.removed || s.detected || s.notFound || s.feeds.length || s.errors.length || ctx.addedCompanies.length || s.enriched;
    if (busy && shLog) {
      try {
        appendRows_(shLog, [[new Date(now_()), VERSION, summary, s.polled, s.failed, s.seen, s.matches, s.added, s.removed, s.detected, s.notFound, s.feeds.join(' '),
          Number(p.getProperty('JD_FETCH_' + day) || 0), Math.round((now_() - ctx.start) / 1000), s.errors.join('\n').slice(0, 45000)]], LOG_HEADERS.length);
      } catch (e2) { /* logging must never fail the run */ }
    }
    return summary;
  }
  // One-time cleanup (version 2026-11-21.1): earlier versions accepted Workable "boards" that only matched a guessed name.
  // Workable rows with no open jobs go back to Detect, where Workable now needs a name match and open jobs.
  function fixWorkableMatches_(companies) {
    var p = props_();
    if (p.getProperty('JD_FIX_WORKABLE_1')) return 0;
    var n = 0;
    companies.forEach(function (c) {
      if (String(c.values[C.ATS]).toLowerCase() !== 'workable') return;
      var src = String(c.values[C.SOURCE] || '').toLowerCase();
      if (src === 'tracker link' || src.indexOf('feed:') === 0) return;          // learned from a real link
      if ((Number(c.values[C.OPEN]) || 0) > 0) return;                            // has open jobs: keep
      c.values[C.ATS] = ''; c.values[C.TOKEN] = ''; c.values[C.STATUS] = 'Detect'; c.values[C.FAIL] = 0; c.values[C.CHECKED] = '';
      c.values[C.NOTES] = 'Re-checking: an unverified Workable match with no open jobs was removed.';
      c.changed = true; n++;
    });
    p.setProperty('JD_FIX_WORKABLE_1', String(now_()));
    return n;
  }
  // ---------- boards added by a release (2026-12-02.1) ----------
  // Applied once per SEED_BOARDS_VERSION. A company's existing board is kept when it has open jobs.
  var SEED_BOARDS_VERSION = 1;
  var SEED_BOARDS = [
    ['Company H', 'ashby', 'company-h', 'Company H moved to Ashby (found Dec 2026).'],
    ['Example Health', 'workday', 'examplehealth/wd1/Careers', 'Workday careers site (added in 2026-12-02.1).'],
    ['Example Motors', 'workday', 'examplemotors/wd5/Careers', 'Workday careers site (added in 2026-12-02.1).']
  ];
  function applySeedBoards_(companies, run) {
    if (Number(props_().getProperty('JD_SEED_BOARDS_VERSION') || 0) >= SEED_BOARDS_VERSION) return 0;
    var idx = companyIndex_(companies), n = 0;
    SEED_BOARDS.forEach(function (sb) {
      var c = idx.byName[normCompany_(sb[0])];
      if (!c) { run.addedCompanies.push(newCompany_(sb[0], sb[1], sb[2], 'Active', 'release 2026-12-02.1', sb[3])); n++; return; }
      var same = String(c.values[C.ATS]).toLowerCase() === sb[1] && String(c.values[C.TOKEN]).toLowerCase() === sb[2].toLowerCase();
      var busy = String(c.values[C.STATUS]).toLowerCase() === 'active' && (Number(c.values[C.OPEN]) || 0) > 0;
      if (same || busy) return;
      c.values[C.NOTES] = (c.values[C.ATS] && c.values[C.TOKEN] ? 'Was ' + c.values[C.ATS] + '/' + c.values[C.TOKEN] + '. ' : '') + sb[3];
      c.values[C.ATS] = sb[1]; c.values[C.TOKEN] = sb[2]; c.values[C.STATUS] = 'Active'; c.values[C.FAIL] = 0; c.values[C.CHECKED] = ''; c.changed = true; n++;
    });
    return n || -1;    // -1: nothing to change, but the version is still recorded
  }

  // ---------- stored posting text for captured leads (2026-12-02.1) ----------
  // New leads from the web search, alert emails and feeds (and Workable or Workday board leads) whose posting is on a job
  // board the script can read are checked against that board: the posting text and pay are filled in when missing or cut
  // off, Last Seen is set when the posting is live, and a posting the board no longer has is marked Removed. Lead review
  // then scores from the stored text instead of opening pages it often can't read.
  function enrichTarget_(r) {
    var key = String(r[L.KEY] || ''), src = String(r[L.SOURCE] || '').toLowerCase(), a = parseAtsUrl_(r[L.URL]);
    var km = key.toLowerCase().match(/^(greenhouse|lever|ashby|workable|recruitee):([^:]+):([^:]+)$/);
    var sm = src.match(/^(greenhouse|lever|ashby|workable|recruitee|workday)\/(\S+)/);
    var provider = a ? a.provider : km ? km[1] : '';
    if (!provider) return null;
    var token = (a && a.token) || (km && km[1] === provider ? km[2] : '') || (sm && sm[1] === provider ? sm[2] : '');
    var id = (a && a.jobId) || (km && km[1] === provider ? km[3] : '');
    if (!token || !id) return null;
    if (/\.eu\.(greenhouse\.io|lever\.co)/i.test(String(r[L.URL] || ''))) return null;   // EU boards aren't on the U.S. APIs this script reads
    var boardRow = /^(greenhouse|lever|ashby|recruitee)\//.test(src);       // these boards' polls already refresh their leads
    if (boardRow && !detailsMissing_(r)) return null;
    switch (provider) {
      case 'greenhouse': return { provider: provider, token: token, id: id, url: greenhouseDetailUrl_(token, id) };
      case 'lever': return { provider: provider, token: token, id: id, url: 'https://api.lever.co/v0/postings/' + encodeURIComponent(token) + '/' + encodeURIComponent(id) };
      case 'ashby': case 'recruitee': return { provider: provider, token: token, id: id, url: listUrl_(provider, token), list: true };
      case 'workable': return { provider: provider, token: token, id: String(id).toUpperCase(), url: workableDetailUrl_(token, String(id).toUpperCase()) };
      case 'workday':
        var wp = workdayParts_(a && a.token || token);
        return wp && a && /^\/job\//.test(a.path || '') ? { provider: provider, token: a.token, id: id, url: wp.api + a.path } : null;   // /details/ links don't map to the API
    }
    return null;
  }
  // A lead the poller added while a detail call failed says "details not fetched" in Pay; the stored-text check clears it.
  function detailsMissing_(r) { return /details not fetched/.test(String(r[L.PAY] || '')); }
  function payBlank_(cell) { return !String(cell || '').replace(/\(?details not fetched\)?/g, '').trim(); }
  // Per-lead memory for the stored-text check (Script Properties, kept small): when a board last gave no clear answer
  // and how often in a row (for backoff), and when a posting was first found missing (Removed needs a second miss).
  function enrichState_() { try { return JSON.parse(props_().getProperty('JD_ENRICH_STATE') || '{}') || {}; } catch (e) { return {}; } }
  function saveEnrichState_(st) {
    var mins = Math.floor(now_() / 60000), keys = Object.keys(st);
    keys.forEach(function (k) { var e = st[k]; if (!e || Math.max(e.f || 0, e.m || 0) < mins - 14 * 1440) delete st[k]; });
    keys = Object.keys(st).sort(function (a, b) { return Math.max(st[b].f || 0, st[b].m || 0) - Math.max(st[a].f || 0, st[a].m || 0); });
    var out = {}, len = 2;
    for (var i = 0; i < keys.length; i++) {
      var piece = JSON.stringify(keys[i]).length + JSON.stringify(st[keys[i]]).length + 2;
      if (len + piece > 8500) break;                                   // a property value holds about 9 KB
      out[keys[i]] = st[keys[i]]; len += piece;
    }
    props_().setProperty('JD_ENRICH_STATE', JSON.stringify(out));
  }
  // Returns {job} when the posting was found, {gone: true} when the board answered without it, or null when unsure.
  function enrichResult_(t, r) {
    if (!r) return null;
    if (!r.json) return (r.code === 404 || r.code === 410) && !t.list ? { gone: true } : null;
    var job = { id: t.id, loc: { text: '', remote: null, countries: [], workplaceType: '' }, pay: null, description: '' };
    if (t.provider === 'greenhouse') { applyGreenhouseDetail_(job, r.json); return { job: job }; }
    if (t.provider === 'workable') { applyWorkableDetail_(job, r.json); return { job: job }; }
    if (t.provider === 'workday') return applyWorkdayDetail_(job, r.json) ? { job: job } : null;
    if (t.provider === 'lever') { var lv = parseBoard_('lever', t.token, [r.json])[0]; return lv ? { job: lv } : null; }
    if (t.list) {
      if (t.provider === 'ashby' ? !Array.isArray(r.json.jobs) : !Array.isArray(r.json.offers)) return null;
      // Unlisted Ashby postings are still live (the link works); match against every job the board returned.
      var listJson = t.provider === 'ashby' ? { jobs: r.json.jobs.map(function (j) { return Object.assign({}, j, { isListed: true }); }) } : r.json;
      var jobs = parseBoard_(t.provider, t.token, listJson), want = String(t.id).toLowerCase();
      var hit = jobs.filter(function (j) {
        return String(j.id).toLowerCase() === want || String(j.key).toLowerCase().split(':').pop() === want ||
          (t.provider === 'recruitee' && String(j.url || '').toLowerCase().indexOf('/o/' + want) >= 0);    // Recruitee links name the offer by slug, the API by number
      })[0];
      return hit ? { job: hit } : { gone: true };
    }
    return null;
  }
  function enrichLeads_(run, fetcher, sh) {
    var n = sh.getLastRow() - 1, touched = {};
    if (n < 1) return touched;
    var vals = sh.getRange(2, 1, n, L.NOTES + 1).getValues(), extra = sh.getRange(2, L.SEEN + 1, n, 2).getValues();
    var cutoff = now_() - CFG.ENRICH_RECHECK_HOURS * 3600 * 1000, cands = [], st = enrichState_(), mins = Math.floor(now_() / 60000);
    vals.forEach(function (r, i) {
      var k = String(r[L.KEY] || '').trim().toLowerCase();
      if (!k || String(r[L.STATUS]) !== 'New' || String(r[L.LISTED] || '') !== 'Yes') return;
      var e = st[k] || {};
      if (e.f && mins - e.f < CFG.ENRICH_RETRY_HOURS * 60 * Math.min(8, Math.pow(2, (e.n || 1) - 1))) return;   // backing off after no clear answer
      if (e.m && mins - e.m < CFG.ENRICH_GONE_CONFIRM_HOURS * 60) return;                                        // waiting to confirm a miss
      var seen = extra[i][0] instanceof Date ? extra[i][0] : parseDate_(extra[i][0]);
      // Text still missing after a failed detail call is checked again even when a board poll saw the posting recently.
      if (seen && seen.getTime() > cutoff && !detailsMissing_(r) && !e.m) return;
      var t = enrichTarget_(r);
      if (t) cands.push({ row: i + 2, r: r, k: k, t: t, pr: Number(extra[i][1]) || 0 });
    });
    cands.sort(function (a, b) { return (b.pr - a.pr) || (b.row - a.row); });
    cands = cands.slice(0, CFG.ENRICH_PER_RUN);
    var lists = {}, singles = [];
    cands.forEach(function (c) { if (c.t.list) (lists[c.t.url] = lists[c.t.url] || []).push(c); else singles.push(c); });
    var listUrls = Object.keys(lists), wkSingles = singles.filter(function (c) { return c.t.provider === 'workable'; }), other = singles.filter(function (c) { return c.t.provider !== 'workable'; });
    var stopAt = run.deadline - 30 * 1000;                                 // leave room for the writes that follow
    function fetchPart(items, urlOf) {
      if (!items.length || now_() >= stopAt || !fetcher.canFetch(items.length)) return null;
      return fetcher.fetchAll(items.map(urlOf));
    }
    var results = [];
    var lr = fetchPart(listUrls, function (u) { return u; });
    if (lr) listUrls.forEach(function (u, k) { lists[u].forEach(function (c) { results.push({ c: c, r: lr[k] }); }); });
    var orr = fetchPart(other, function (c) { return c.t.url; });
    if (orr) other.forEach(function (c, k) { results.push({ c: c, r: orr[k] }); });
    for (var w = 0; w < wkSingles.length; w += CFG.WORKABLE_PER_BATCH) {
      if (w > 0) Utilities.sleep(CFG.WORKABLE_PAUSE_MS);
      var part = wkSingles.slice(w, w + CFG.WORKABLE_PER_BATCH), wr = fetchPart(part, function (c) { return c.t.url; });
      if (wr) part.forEach(function (c, k) { results.push({ c: c, r: wr[k] }); });
    }
    results.forEach(function (x) {
      var res = enrichResult_(x.c.t, x.r), k = x.c.k, e = st[k] || {};
      if (!res) { st[k] = { f: mins, n: (e.n || 0) + 1, m: e.m || 0 }; return; }          // no clear answer: back off
      if (res.gone) {
        // Removed only when a second check at least ENRICH_GONE_CONFIRM_HOURS later agrees, so one bad answer can't hide a live job.
        if (e.m && mins - e.m >= CFG.ENRICH_GONE_CONFIRM_HOURS * 60) { run.removed[k] = 'remove'; delete st[k]; }
        else st[k] = { m: e.m || mins };
        return;
      }
      delete st[k];
      run.seenKeys[k] = true;
      if (now_() >= stopAt) return;
      var job = res.job, row = x.c.row;
      var desc = String(sh.getRange(row, L.DESC + 1).getValues()[0][0] || ''), stored = desc.replace(/ …\[cut\]$/, '');
      var wrote = false;
      // Replace missing, short or cut-off text, or text the capture shortened silently (the board's is much longer).
      if (job.description && job.description.length > stored.length &&
          (stored.length < CFG.ENRICH_MIN_CHARS || /…\[cut\]$/.test(desc) || job.description.length > stored.length * 1.2)) {
        sh.getRange(row, L.DESC + 1).setValues([[truncate_(job.description, CFG.DESCRIPTION_CHARS)]]); wrote = true;
      }
      if (payBlank_(x.c.r[L.PAY])) {
        // Fill pay, or clear a "details not fetched" marker when the posting has no pay, so the lead isn't checked every hour.
        var newPay = job.pay ? payDisplay_(job.pay) : '';
        if (newPay !== String(x.c.r[L.PAY] || '')) { sh.getRange(row, L.PAY + 1).setValues([[newPay]]); wrote = true; }
      }
      if (wrote) { run.stats.enriched++; touched[row] = true; }
    });
    saveEnrichState_(st);
    return touched;
  }
  // Writes Last Seen for leads whose posting this run saw live, and Review Priority for queued rows that lack one (or
  // whose pay was just filled in). Only these two columns are written.
  function refreshLeadColumns_(sh, seenKeys, recompute) {
    var n = sh.getLastRow() - 1;
    if (n < 1) return 0;
    var vals = sh.getRange(2, 1, n, L.NOTES + 1).getValues(), cur = sh.getRange(2, L.SEEN + 1, n, 2).getValues();
    var stamp = new Date(now_()), changed = false, filled = 0;
    var out = cur.map(function (c, i) {
      var r = vals[i], k = String(r[L.KEY] || '').toLowerCase(), seen = c[0], pr = c[1], st = String(r[L.STATUS] || '');
      if (k && seenKeys[k]) { seen = stamp; changed = true; }
      if ((st === 'New' || st === 'Captured') && (pr === '' || pr == null || (recompute && recompute[i + 2]))) { pr = priorityOf_(r); changed = true; filled++; }
      return [seen, pr];
    });
    if (changed) sh.getRange(2, L.SEEN + 1, n, 2).setValues(out);
    return filled;
  }
  function markListed_(sh, changes) {
    var keys = Object.keys(changes);
    if (!keys.length || sh.getLastRow() < 2) return 0;
    var n = sh.getLastRow() - 1, kv = sh.getRange(2, L.KEY + 1, n, 2).getValues(), count = 0;   // Key and Listed are adjacent
    var stamp = 'Removed ' + Utilities.formatDate(new Date(now_()), tz_(), 'yyyy-MM-dd');
    var listed = kv.map(function (r) {
      var ch = String(r[0] || '').trim() ? changes[String(r[0]).toLowerCase()] : undefined, cur = String(r[1]);   // a blank Key matches nothing
      if (ch === 'remove' && cur === 'Yes') { count++; return [stamp]; }
      if (ch === 'relist' && /^Removed/.test(cur)) return ['Yes'];
      return [r[1]];
    });
    var changedAny = listed.some(function (v, i) { return String(v[0]) !== String(kv[i][1]); });
    if (!changedAny) return 0;
    sh.getRange(2, L.LISTED + 1, n, 1).setValues(listed);
    return count;
  }
  function cleanupProps_(p, day) {
    try {
      p.getKeys().forEach(function (k) { if (/^JD_(FETCH|DETECT)_\d{8}$/.test(k) && k.slice(-8) !== day) p.deleteProperty(k); });
    } catch (e) { /* best effort */ }
  }
  // Adds default rows that a newer version introduced, once. Rows you deleted earlier are not re-added later.
  function syncTerms_(sh, rows) {
    var p = props_(), have = Number(p.getProperty('JD_TERMS_VERSION') || 1);
    if (have >= TERMS_VERSION) return rows;
    TERM_MIGRATIONS.forEach(function (mg) {
      if (mg.version <= have) return;
      rows.forEach(function (r, i) {
        var en = String(r[3] == null || r[3] === '' ? 'yes' : r[3]).trim().toLowerCase();
        if (String(r[0]).trim().toLowerCase() === mg.type && String(r[2]).trim().toLowerCase() === mg.phrase && en === mg.from) {
          sh.getRange(i + 2, 4, 1, 1).setValues([[mg.to]]); r[3] = mg.to;
        }
      });
    });
    var seen = {};
    rows.forEach(function (r) { seen[String(r[0]).toLowerCase() + '|' + String(r[2]).toLowerCase()] = true; });
    var add = defaultTermRows_().filter(function (r) { return !seen[String(r[0]).toLowerCase() + '|' + String(r[2]).toLowerCase()]; });
    appendRows_(sh, add, TERM_HEADERS.length);
    p.setProperty('JD_TERMS_VERSION', String(TERMS_VERSION));
    return add.length ? readBody_(sh, TERM_HEADERS.length) : rows;
  }
  function defaultTermRows_() {
    return DEFAULT_TERMS.map(function (t) { return [t[0], t[1], t[2], t[3] || 'Yes']; });
  }

  // Creates the Discovery Misses tab and seeds it once. The script never edits rows there after that.
  function ensureMisses_() {
    var sh = ensureSheet_(CFG.TABS.misses, MISS_HEADERS), p = props_();
    if (!p.getProperty('JD_MISSES_SEEDED')) {
      if (!readBody_(sh, MISS_HEADERS.length).length) appendRows_(sh, MISS_SEED, MISS_HEADERS.length);
      p.setProperty('JD_MISSES_SEEDED', VERSION);
    }
    if (Number(p.getProperty('JD_MISSES_VERSION') || 1) < MISS_SEED_VERSION) {
      var have = {};
      readBody_(sh, 3).forEach(function (r) { have[normCompany_(r[1]) + '|' + titleKey_(r[2])] = true; });
      appendRows_(sh, MISS_SEED_V2.filter(function (r) { return !have[normCompany_(r[1]) + '|' + titleKey_(r[2])]; }), MISS_HEADERS.length);
      p.setProperty('JD_MISSES_VERSION', String(MISS_SEED_VERSION));
    }
    return sh;
  }

  // ---------- setup ----------
  function setup() {
    var shC = ensureSheet_(CFG.TABS.companies, COMPANY_HEADERS);
    ensureSheet_(CFG.TABS.leads, LEAD_HEADERS);
    var shT = ensureSheet_(CFG.TABS.terms, TERM_HEADERS);
    ensureSheet_(CFG.TABS.log, LOG_HEADERS);
    ensureMisses_();
    if (!readBody_(shT, TERM_HEADERS.length).length) { appendRows_(shT, defaultTermRows_(), TERM_HEADERS.length); props_().setProperty('JD_TERMS_VERSION', String(TERMS_VERSION)); }
    else syncTerms_(shT, readBody_(shT, TERM_HEADERS.length));
    var existing = companyIndex_(loadCompanies_(shC)).byName, add = [];
    SEED_COMPANIES.forEach(function (name) {
      name = String(name).trim();
      if (name && !existing[normCompany_(name)]) { existing[normCompany_(name)] = true; add.push(newCompany_(name, '', '', 'Detect', 'seed').values); }
    });
    appendRows_(shC, add, COMPANY_HEADERS.length);
    var seedRun = { addedCompanies: [] }, seedCompanies = loadCompanies_(shC);
    if (applySeedBoards_(seedCompanies, seedRun)) {
      saveCompanies_(shC, seedCompanies, seedRun.addedCompanies);
      props_().setProperty('JD_SEED_BOARDS_VERSION', String(SEED_BOARDS_VERSION));
    }
    var triggers = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'jobDiscoveryRun'; });
    if (!triggers.length) ScriptApp.newTrigger('jobDiscoveryRun').timeBased().everyHours(1).create();
    return 'Setup done: ' + add.length + ' seed companies added, hourly trigger ' + (triggers.length ? 'already installed' : 'installed') + '.';
  }
  function importNow() {
    Object.keys(CFG.LISTS).forEach(function (k) { props_().deleteProperty('JD_IMPORT_' + k); props_().deleteProperty('JD_IMPORT_CURSOR_' + k); });
    return run();
  }
  function removeTrigger() {
    var n = 0;
    ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'jobDiscoveryRun') { ScriptApp.deleteTrigger(t); n++; } });
    props_().deleteProperty('JD_MUTEX_UNTIL');
    return n + ' discovery trigger(s) removed. The tabs are left in place.';
  }

  // ---------- seed companies ----------
  // Names only. jobDiscoverySetup() adds them with Status "Detect"; the run finds each company's public board.
  // Companies already in your tracker (Applications, Job Alerts Review, Screened, Archived) are added automatically.
  var SEED_COMPANIES = (
    // AI and developer platforms
    'Anthropic|OpenAI|Cursor|Anysphere|Perplexity|Glean|Writer|Jasper|Hebbia|Harvey|Sierra|Decagon|Cohere|Hugging Face|Replit|Vercel|Supabase|Modal|' +
    'Weights & Biases|Scale AI|Runway|ElevenLabs|Synthesia|Descript|Grammarly|Together AI|Fireworks AI|Baseten|Replicate|Anyscale|Lambda|CoreWeave|Crusoe|' +
    'Massed Compute|Vast.ai|Groq|Cerebras|SambaNova|Pinecone|Weaviate|Chroma|Qdrant|LangChain|LlamaIndex|Mistral AI|Character.AI|Pika|Suno|Captions|Tome|' +
    'Gamma|Clay|Lindy|Relevance AI|Dust|Cognition|Codeium|Windsurf|Tabnine|Sourcegraph|Warp|Raycast|Zed Industries|Poolside|Magic|Imbue|Adept|Inflection|' +
    'Abridge|Ambience Healthcare|Hippocratic AI|Credo AI|Arize AI|Fiddler AI|Galileo|Humanloop|Braintrust|Patronus AI|Robust Intelligence|Protect AI|HiddenLayer|' +
    'Lakera|Unstructured|LlamaParse|Reducto|Extend|Vapi|Bland AI|Retell AI|Synthflow|PolyAI|Parloa|Crescendo|ASAPP|Observe.AI|Forethought|Ada|Ultimate|' +
    // Support, CX and product tooling
    'Zendesk|Intercom|Gorgias|Kustomer|Gladly|Front|Help Scout|Freshworks|Sprinklr|Medallia|Qualtrics|Khoros|Assembled|Pylon|Plain|Thena|Unthread|ClearFeed|' +
    'Guru|Tettra|Document360|Stonly|Zingtree|MaestroQA|Klaus|Talkdesk|Dialpad|Aircall|RingCentral|Five9|Calendly|Zoom|Loom|Pendo|Productboard|Dovetail|Maze|' +
    'UserTesting|Sprig|Canny|Enterpret|Unwrap|Chattermill|Amplitude|Mixpanel|Heap|FullStory|Hotjar|Contentsquare|LogRocket|PostHog|Statsig|LaunchDarkly|Split|' +
    'Eppo|Optimizely|Aha!|Coda|Notion|Airtable|Zapier|Retool|Linear|Figma|Canva|Miro|Asana|monday.com|ClickUp|Smartsheet|Wrike|Atlassian|Shortcut|Height|' +
    'Superhuman|Calendly|Doist|Buffer|37signals|Automattic|Ghost|Substack|Medium|Webflow|Squarespace|Wix|Framer|Bubble|Glide|Softr|Appsmith|Budibase|n8n|' +
    'Workato|Tray.io|Celigo|Pipedream|Superblocks|Airplane|Temporal|Prefect|Astronomer|Dagster Labs|Hex|Mode|Sigma Computing|Metabase|Preset|ThoughtSpot|' +
    // Data and infrastructure
    'Datadog|Elastic|Confluent|MongoDB|Snowflake|Databricks|dbt Labs|Fivetran|Airbyte|Hightouch|Census|RudderStack|mParticle|Snowplow|Segment|Twilio|' +
    'Monte Carlo|Atlan|Alation|Collibra|Secoda|Coalesce|Matillion|Starburst|ClickHouse|SingleStore|Cockroach Labs|PlanetScale|Neon|Tiger Data|Redis|Couchbase|' +
    'Neo4j|Grafana Labs|Chronosphere|Honeycomb|Sentry|PagerDuty|incident.io|FireHydrant|Rootly|Cribl|Observe|Mezmo|Coralogix|Kentik|Cloudflare|Fastly|' +
    'Netlify|Render|Fly.io|Railway|DigitalOcean|Teleport|HashiCorp|Pulumi|Spacelift|env0|Harness|CircleCI|Buildkite|GitLab|JFrog|Postman|Kong|' +
    'Apollo GraphQL|Hasura|Mux|Cloudinary|Contentful|Contentstack|Sanity|Storyblok|Builder.io|Algolia|Clerk|Stytch|WorkOS|Okta|1Password|Bitwarden|Keeper Security|' +
    // Security and compliance
    'Vanta|Drata|Secureframe|Thoropass|OneTrust|Hyperproof|AuditBoard|Tines|Torq|Snyk|Wiz|Lacework|Orca Security|Abnormal Security|Material Security|' +
    'Huntress|Arctic Wolf|Expel|Red Canary|Rapid7|Tenable|CrowdStrike|SentinelOne|Zscaler|Netskope|Island|Chainguard|Socket|Semgrep|Coalfire|Persona|Socure|' +
    'Sardine|Alloy|Unit21|Hummingbird|Middesk|Chainalysis|' +
    // Fintech
    'Stripe|Plaid|Ramp|Brex|Mercury|Chime|Affirm|Marqeta|Modern Treasury|Increase|Unit|Treasury Prime|Synctera|Lithic|Highnote|Pipe|Capchase|Bench|Pilot|' +
    'Found|Novo|Relay Financial|Rho|Airbase|Zip|Tropic|Vendr|Navan|Expensify|BILL|Tipalti|Melio|Routable|Paystand|Robinhood|Coinbase|Kraken|Gemini|Circle|' +
    'Alchemy|Consensys|Fireblocks|Anchorage Digital|Paxos|Wealthfront|Betterment|Acorns|Stash|Monarch Money|Copilot Money|Carta|Pulley|AngelList|Justworks|' +
    'Gusto|Rippling|Deel|Remote|Oyster|Papaya Global|Lattice|Culture Amp|15Five|Leapsome|Greenhouse|Lever|Ashby|Gem|Checkr|Sterling|HiBob|Personio|Paycom|Paylocity|' +
    // B2B SaaS and vertical software
    'HubSpot|Klaviyo|Braze|Iterable|Customer.io|Attentive|Postscript|Gong|Outreach|Salesloft|Clari|Highspot|Seismic|Loopio|Responsive|DocuSign|PandaDoc|' +
    'Ironclad|LinkSquares|SpotDraft|Box|Dropbox|Egnyte|Smartling|Lokalise|Phrase|Procore|ServiceTitan|Motive|Toast|Olo|Owner.com|Shopify|BigCommerce|' +
    'Faire|Shippo|ShipBob|Flexport|project44|FourKites|Vertafore|Guidewire|Duck Creek|Mitratech|ECI Software Solutions|' +
    'NICE|Veeva|Benchling|Tempus|Komodo Health|Flatiron Health|Zocdoc|Doximity|Alma|Rula|Spring Health|Lyra Health|Hinge Health|Omada Health|' +
    'Sword Health|Included Health|Ro|Hims & Hers|Noom|Calm|Headspace|Strava|Peloton|Duolingo|Coursera|Udemy|' +
    'Khan Academy|Quizlet|Chegg|Outschool|ClassDojo|Kajabi|Teachable|Thinkific|Patreon|Discord|Reddit|Pinterest|Etsy|Instacart|DoorDash|Lyft|Airbnb|' +
    'Redfin|Opendoor|Thumbtack|Angi|Nextdoor|Yelp|Eventbrite|Spotify|SoundCloud|Netflix|Roku|Vimeo|Twitch|Niantic|Unity|Roblox|Epic Games|' +
    'Nava PBC|Ad Hoc|Fearless|Skylight|Bloomberg|Wikimedia Foundation|Mozilla|Signal|Proton|DuckDuckGo|Brave|Kagi|' +
    // West Michigan employers (often on other job systems; unfound ones are left for the Codex web search)
    'Acrisure|Atomic Object|Open Systems Technologies|Steelcase|MillerKnoll|Haworth|Gentex|Wolverine Worldwide|Amway|Meijer|Gordon Food Service|' +
    'Corewell Health|Stryker|Perrigo|Bissell|SpartanNash|UFP Industries|Mercantile Bank|Independent Bank|Switch|Rockford Construction|Whirlpool|Kellanova|' +
    'Priority Health|Lacks Enterprises|Universal Forest Products|Zeeland Farm Services|Spectrum Health|Trinity Health|Hope Network|Grand Valley State University'
  ).split('|');

  // ---------- in-script regression tests (pure functions; no network, no sheet writes) ----------
  function runTests() {
    var terms = compileTerms_(defaultTermRows_()), fails = [], n = 0;
    function eq(label, got, want) { n++; if (JSON.stringify(got) !== JSON.stringify(want)) fails.push(label + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); }
    var lane = function (t) { return matchTitle_(t, terms).lane; };
    eq('support ops lead', lane('Support Operations Lead'), 1);
    eq('sr product ops', lane('Sr. Product Ops Manager'), 2);
    eq('EPD operations', lane('Program Manager, EPD Operations'), 2);
    eq('AI enablement lead', lane('AI Enablement Lead'), 3);
    eq('SWE AI enablement excluded', lane('Software Engineer, AI Enablement'), 0);
    eq('business systems head', lane('Head of Business Systems'), 4);
    eq('revops excluded', lane('Revenue Operations Manager'), 0);
    eq('VP excluded', lane('VP, Support Operations'), 0);
    eq('support engineer excluded', lane('Customer Support Engineer (Tier 1)'), 0);
    eq('contract excluded', lane('Talent Acquisition Partner (Contract)'), 0);
    eq('customer success excluded', lane('Customer Success Operations Manager'), 0);
    eq('escalations', lane('Escalations Manager'), 1);
    eq('marketing ops excluded', lane('Marketing Operations Lead'), 0);
    eq('analyst excluded', lane('Business Systems Analyst'), 0);
    // 2026-11-28.1: roles found by hand that the title filter missed
    eq('automation operations (Company A)', lane('Director, Automation Operations'), 3);
    eq('AI with words in between (Company B)', lane('AI Workflow Enablement Sr Manager'), 3);
    eq('technical program manager on (Company C)', lane('Technical Program Manager'), 5);
    eq('implementation manager (Company D)', lane('Implementation Manager'), 5);
    eq('data partnerships allowed (Company E)', lane('AD, Tech/Ops Data Partnerships'), 5);
    eq('AI platform administrator allowed (Company F)', lane('Senior Enterprise AI Platform Administrator'), 3);
    eq('AI after the keyword', lane('Delivery Lead, Data and AI'), 3);
    eq('channel partnerships still excluded', lane('Channel Partnerships Manager'), 0);
    eq('systems administrator still excluded', lane('Senior Systems Administrator'), 0);
    eq('Salesforce administrator still excluded', lane('Salesforce Administrator'), 0);
    eq('AI engineer still excluded', lane('Senior AI Engineer'), 0);
    eq('sales AI role still excluded', lane('Sales Operations AI Lead'), 0);
    var job = function (title, desc) { return matchJob_({ title: title, description: desc }, terms); };
    var rich = 'You will own our AI agents and conversational AI support, improve agent assist tools, and build low-code workflow automation with human-in-the-loop review.';
    eq('description match for a general title', job('Director, Member Services Technology', rich).lane, 7);
    eq('description note lists the signals', /matched on description, not title \(\d+ signals: /.test(job('Director, Member Services Technology', rich).descNote), true);
    eq('three signals are not enough', job('Director, Member Services Technology', 'We use AI agents, LLMs and generative AI across our company.').lane, 0);
    eq('repeats count once', job('Operations Manager', 'AI agents. AI agent. AI agents. AI agents. LLM.').lane, 0);
    eq('excluded title never uses the description', job('Sales Operations Manager', rich).lane, 0);
    eq('title without a general operations word is not checked', job('Senior Copywriter', rich).lane, 0);
    eq('title match wins over the description', job('Support Operations Lead', rich).lane, 1);
    var keep = function (loc) { var r = classifyLocation_(loc); return r.keep ? r.check : 'drop'; };
    eq('remote US', keep({ text: 'Remote (United States)' }), 'remote-us');
    eq('remote Canada', keep({ text: 'Remote (Canada)' }), 'drop');
    eq('hybrid Denver', keep({ text: 'Hybrid (Denver, Colorado, United States)' }), 'drop');
    eq('remote NY', keep({ text: 'Remote (New York, New York, United States)' }), 'remote-us');
    eq('Grand Rapids', keep({ text: 'Grand Rapids, MI' }), 'west-michigan');
    eq('Kalamazoo hybrid', keep({ text: 'Hybrid - Kalamazoo, Michigan' }), 'west-michigan');
    eq('SF onsite', keep({ text: 'San Francisco, CA' }), 'drop');
    eq('EMEA', keep({ text: 'Remote - EMEA' }), 'drop');
    eq('US or Canada', keep({ text: 'Remote - US or Canada' }), 'remote-us');
    eq('blank', keep({ text: '' }), 'unclear');
    eq('remote only', keep({ text: 'Remote' }), 'remote-unclear');
    eq('lever remote US', keep({ text: 'San Francisco', workplaceType: 'remote', countries: ['US'] }), 'remote-us');
    eq('Ashby hybrid beats isRemote', keep({ text: 'San Francisco', remote: true, workplaceType: 'Hybrid', countries: ['US'] }), 'drop');
    eq('Ashby hybrid with explicit remote location', keep({ text: 'San Mateo ; United States, Remote', remote: true, workplaceType: 'Hybrid', countries: ['US'] }), 'remote-us');
    eq('workable Paris', keep({ text: 'Paris, France', remote: null, countries: ['France'] }), 'drop');
    eq('Cheyenne Wyoming', keep({ text: 'Cheyenne, Wyoming' }), 'drop');
    eq('pay text', payFromText_('The range is $170,000 - $200,000 per year.'), { min: 170000, max: 200000, currency: 'USD', text: '$170,000 - $200,000' });
    eq('pay k', payFromText_('Base: $150K–$180K'), { min: 150000, max: 180000, currency: 'USD', text: '$150K–$180K' });
    eq('pay hourly ignored', payFromText_('$50 - $60 per hour'), null);
    eq('below floor', !!payBelowFloor_({ min: 114000, max: 143000, currency: 'USD' }), true);
    eq('gh url', parseAtsUrl_('https://job-boards.greenhouse.io/northwind/jobs/4744878005').key, 'greenhouse:4744878005');
    eq('gh_jid', parseAtsUrl_('https://example.com/careers?gh_jid=123456').key, 'greenhouse:123456');
    eq('lever url', parseAtsUrl_('https://jobs.lever.co/palantir/6ed76ce8-4156-4b60-b120-403538bd66cd').key, 'lever:6ed76ce8-4156-4b60-b120-403538bd66cd');
    eq('ashby board', parseAtsUrl_('https://jobs.ashbyhq.com/ramp').token, 'ramp');
    eq('workable job', parseAtsUrl_('https://apply.workable.com/j/81B46579FE').key, 'workable:81B46579FE');
    eq('recruitee', parseAtsUrl_('https://bunq.recruitee.com/o/security-engineer').key, 'recruitee:bunq:security-engineer');
    eq('slugs', slugCandidates_('Credo AI'), ['credoai', 'credo-ai', 'credoaihq', 'credo']);
    eq('slugs keep suffix too', slugCandidates_('Detect Co').indexOf('detectco') >= 0, true);
    eq('title key keeps seniority', titleKey_('Sr. Product Ops Mgr - Remote') === titleKey_('Senior Product Operations Manager'), true);
    eq('senior vs staff differ', titleKey_('Senior Product Operations Manager') === titleKey_('Staff Product Operations Manager'), false);
    eq('country only kept as unclear', keep({ text: 'United States' }), 'unclear');
    eq('Latin America dropped', keep({ text: 'Remote - Latin America' }), 'drop');
    eq('Berlin DE dropped', keep({ text: 'Remote (Berlin, DE)' }), 'drop');
    eq('Toronto CA dropped', keep({ text: 'Remote - Toronto, CA' }), 'drop');
    eq('Austin TX kept', keep({ text: 'Remote (Austin, TX)' }), 'remote-us');
    eq('highest USD range', payFromText_('Zone 3 $120,000 - $140,000. Zone 1 $160,000 - $190,000.').max, 190000);
    eq('CAD range ignored', payFromText_('CA$200,000 - CA$250,000 CAD; US $150,000 - $180,000').max, 180000);
    eq('associate director kept', lane('Associate Director, Support Operations'), 1);
    eq('associate excluded', lane('Product Operations Associate'), 0);
    eq('HN query kept in canonical URL', canonicalUrl_('https://news.ycombinator.com/item?id=1&utm_source=x'), 'https://news.ycombinator.com/item?id=1');
    eq('bad percent does not throw', parseAtsUrl_('https://jobs.ashbyhq.com/acme%ZZ').provider, 'ashby');
    eq('Unit is not United Talent Agency', namesAgree_('Unit', 'United Talent Agency'), false);
    eq('Hugging Face = HuggingFace', namesAgree_('Hugging Face', 'HuggingFace'), true);
    eq('Acrisure = Acrisure Holdings', namesAgree_('Acrisure', 'Acrisure Holdings'), true);
    eq('domain root', [domainRoot_('https://about.gitlab.com/'), domainRoot_('http://www.acme.co.uk'), domainRoot_('ramp.com'), domainRoot_('')], ['gitlab', 'acme', 'ramp', '']);
    eq('frontmatter', parseFrontmatter_('---\ntitle: "GitLab"\nregion: worldwide\ncareers_url: https://about.gitlab.com/jobs/\n---\nbody'), { title: 'GitLab', region: 'worldwide', careers_url: 'https://about.gitlab.com/jobs/' });
    eq('PM internal platforms', lane('Product Manager, Internal Platforms'), 6);
    eq('TPM workflow automation', lane('Technical Product Manager, Workflow Automation'), 6);
    eq('Sr PM applied AI', lane('Senior Product Manager, Applied AI'), 3);
    eq('PM payments not matched', lane('Product Manager, Payments'), 0);
    eq('group PM excluded', lane('Group Product Manager, Internal Tools'), 0);
    eq('product marketing still excluded', lane('Product Marketing Manager, Automation'), 0);
    eq('posting ID wins over same company and title', [postingKey_('lever','acme','id1','https://jobs.example/a','Acme','Ops Lead','Remote'), postingKey_('lever','acme','id2','https://jobs.example/a','Acme','Ops Lead','Remote')], ['lever:acme:id1','lever:acme:id2']);
    eq('board is part of posting identity', [postingKey_('lever','acme','id1','','Acme','Ops Lead','Remote'), postingKey_('lever','other','id1','','Acme','Ops Lead','Remote')], ['lever:acme:id1','lever:other:id1']);
    eq('URL fallback removes tracking', postingKey_('','','','https://example.com/jobs/1?utm_source=x','Acme','Ops Lead','Remote'), 'url:https://example.com/jobs/1');
    eq('name fallback includes location', postingKey_('','','','','Acme','Ops Lead','Grand Rapids'), 'name:acme|operations lead|grand rapids');
    eq('name fallbacks distinguish locations', postingKey_('','','','','Acme','Ops Lead','Detroit') === postingKey_('','','','','Acme','Ops Lead','Grand Rapids'), false);
    eq('old and new key forms name one posting', [idKey_('greenhouse:northwind:4744878005'), idKey_('greenhouse:4744878005'), idKey_('workable:acme:abc123xyz9'), idKey_('WORKABLE:ABC123XYZ9')], ['greenhouse:4744878005', 'greenhouse:4744878005', 'workable:abc123xyz9', 'workable:abc123xyz9']);
    eq('URL, name and Recruitee keys have no ID form', [idKey_('url:https://example.com/jobs/1'), idKey_('name:acme|ops lead|'), idKey_('recruitee:bunq:slug'), idKey_('linkedin:123')], ['', '', '', '']);
    eq('old-format tracker key excludes a board key', isExcluded_({ keys: {}, ids: { 'greenhouse:4744878005': true }, urls: {} }, 'greenhouse:northwind:4744878005', '', 'Northwind', 'X'), 'key already in the tracker');
    eq('name fallbacks preserve title numbers', postingKey_('','','','','Acme','Ops Lead 123','Detroit') === postingKey_('','','','','Acme','Ops Lead 456','Detroit'), false);
    // 2026-12-02.1: Workday links, pay written with USD after the numbers, Review Priority
    var gm = parseAtsUrl_('https://examplemotors.wd5.myworkdayjobs.com/Careers/job/Sunnyvale-California-United-States-of-America/Senior-Technical-Product-Operations-Manager_JR-202602596');
    eq('workday URL: provider and token', [gm.provider, gm.token], ['workday', 'examplemotors/wd5/Careers']);
    eq('workday URL: key uses the tenant', gm.key, 'workday:examplemotors:jr-202602596');
    eq('workday apply URL and locale', parseAtsUrl_('https://examplehealth.wd1.myworkdayjobs.com/en-US/Careers/job/United-States---Remote/Associate-Director_R-253242/apply').key, 'workday:examplehealth:r-253242');
    eq('workday board URL', (function (a) { return [a.token, a.jobId]; })(parseAtsUrl_('https://examplehealth.wd1.myworkdayjobs.com/Careers')), ['examplehealth/wd1/Careers', '']);
    eq('workday board key from a token', boardKey_('workday', 'examplehealth/wd1/careers', 'R-253242'), 'workday:examplehealth:r-253242');
    eq('workday parts', workdayParts_('examplehealth/wd1/Careers').api, 'https://examplehealth.wd1.myworkdayjobs.com/wday/cxs/examplehealth/Careers');
    eq('bad workday token', workdayParts_('examplehealth'), null);
    eq('pay with USD after the numbers (Example Health)', (function (p) { return p && [p.min, p.max]; })(payFromText_('SALARY RANGE: 188,054.85USD -254,427.15 USD')), [188054.85, 254427.15]);
    eq('pay cell range', payRangeFromCell_('$180K - $220K'), { min: 180000, max: 220000 });
    eq('pay cell up to', payRangeFromCell_('up to $160,000'), { min: null, max: 160000 });
    eq('pay cell blank', payRangeFromCell_('Pay not published'), null);
    var pr = function (lane, pay, chk, title) { var r = []; r[L.LANE] = lane; r[L.PAY] = pay; r[L.LOCCHECK] = chk; r[L.TITLE] = title; r[L.POSTED] = ''; return priorityOf_(r); };
    eq('priority: core lane, strong pay, remote, core title', pr('2 Product Ops', '$180K - $220K', 'remote-us', 'Senior Product Operations Manager'), 90);
    eq('priority: adjacent lane, unknown pay, unclear location', pr('5 Adjacent', '', '', 'Program Manager, Data Operations'), 30);
    eq('priority orders core above adjacent', pr('1 Support Ops', '', 'remote-us', 'Support Systems Lead') > pr('5 Adjacent', '$200,000–$250,000', 'remote-us', 'Data Operations Lead'), true);
    eq('workday details link', (function (a) { return [a.key, a.path.slice(0, 9)]; })(parseAtsUrl_('https://acme.wd5.myworkdayjobs.com/External/details/Product-Ops-Lead_R123')), ['workday:acme:r123', '/details/']);
    eq('myworkdaysite link', parseAtsUrl_('https://wd5.myworkdaysite.com/en-US/recruiting/acme/External/job/Remote/Ops-Lead_R-77').token, 'acme/wd5/External');
    eq('pay cell with USD after the numbers', payRangeFromCell_('188,054.85USD - 254,427.15 USD'), { min: 188054.85, max: 254427.15 });
    eq('details-not-fetched pay counts as blank', [payBlank_(' (details not fetched)'), payBlank_('$170,000–$200,000')], [true, false]);
    if (fails.length) throw new Error(fails.length + ' of ' + n + ' discovery tests failed:\n' + fails.join('\n'));
    return n + ' discovery tests passed.';
  }

  return {
    VERSION: VERSION,
    run: run, setup: setup, removeTrigger: removeTrigger, runTests: runTests, importNow: importNow,
    _t: {   // internals for the offline test harness
      setClock: function (fn) { clock = fn; }, CFG: CFG, C: C, L: L, compileTerms_: compileTerms_, defaultTermRows_: defaultTermRows_, matchTitle_: matchTitle_,
      classifyLocation_: classifyLocation_, payFromText_: payFromText_, parseAtsUrl_: parseAtsUrl_, parseBoard_: parseBoard_, ashbyPay_: ashbyPay_,
      applyGreenhouseDetail_: applyGreenhouseDetail_, slugCandidates_: slugCandidates_, titleKey_: titleKey_, nameKey_: nameKey_, normCompany_: normCompany_,
      htmlToText_: htmlToText_, SEED_COMPANIES: SEED_COMPANIES, domainRoot_: domainRoot_, parseFrontmatter_: parseFrontmatter_,
      priorityOf_: priorityOf_, payRangeFromCell_: payRangeFromCell_, workdayParts_: workdayParts_, parseWorkdayList_: parseWorkdayList_,
      applyWorkdayDetail_: applyWorkdayDetail_, applyWorkableDetail_: applyWorkableDetail_, boardKey_: boardKey_, SEED_BOARDS: SEED_BOARDS
    }
  };
})();

// Entry points (time-driven trigger and manual runs). Names are prefixed to avoid clashing with JobTrackerLive.gs.
function jobDiscoveryRun() { return JobDiscovery.run(); }
function jobDiscoverySetup() { return JobDiscovery.setup(); }
function jobDiscoveryRunTests() { return JobDiscovery.runTests(); }
function jobDiscoveryRemoveTrigger() { return JobDiscovery.removeTrigger(); }
function jobDiscoveryImportNow() { return JobDiscovery.importNow(); }
