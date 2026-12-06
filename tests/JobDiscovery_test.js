// Offline test harness for JobDiscovery.gs (2026-12-02.1). Usage: node tests/JobDiscovery_test.js src/JobDiscovery.gs [src/JobTracker.gs]
const fs = require('fs'), vm = require('vm'), path = require('path');
const SRC = fs.readFileSync(process.argv[2] || 'JobDiscovery.gs', 'utf8');
const FX = path.join(__dirname, process.env.FIXTURES || 'fixtures');
const fx = n => JSON.parse(fs.readFileSync(path.join(FX, n), 'utf8'));
const clone = o => JSON.parse(JSON.stringify(o));
let failures = 0, checks = 0;
function check(label, got, want) {
  checks++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

// ---------- Google Apps Script mocks ----------
class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  getValues() { const out = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) { const v = (this.sh.data[this.r - 1 + i] || [])[this.c - 1 + j]; row.push(v === undefined ? '' : v); } out.push(row); } return out; }
  setValues(v) { if (v.length !== this.nr || v.some(r => r.length !== this.nc)) throw new Error(`setValues shape mismatch on ${this.sh.name}`); v.forEach((row, i) => row.forEach((x, j) => { const R = this.r - 1 + i; while (this.sh.data.length <= R) this.sh.data.push([]); this.sh.data[R][this.c - 1 + j] = x; })); return this; }
  setFontWeight() { return this; }
}
class Sheet {
  constructor(name) { this.name = name; this.data = []; this.maxRows = 1000; this.maxCols = 26; }
  getLastRow() { for (let i = this.data.length - 1; i >= 0; i--) if ((this.data[i] || []).some(v => v !== '' && v != null)) return i + 1; return 0; }
  getLastColumn() { return Math.max(0, ...this.data.map(r => r.length)); }
  getMaxRows() { return Math.max(this.maxRows, this.data.length); }
  insertRowsAfter(_, n) { this.maxRows += n; }
  getMaxColumns() { return this.maxCols; }
  insertColumnsAfter(_, n) { this.maxCols += n; }
  getRange(r, c, nr = 1, nc = 1) { if (r < 1 || c < 1 || nr < 1 || nc < 1) throw new Error(`bad range ${this.name} ${r},${c},${nr},${nc}`); if (c + nc - 1 > this.maxCols) throw new Error(`range outside the sheet ${this.name}: column ${c + nc - 1} > ${this.maxCols}`); return new Range(this, r, c, nr, nc); }
  setFrozenRows() {}
  rows(from = 2) { const out = []; for (let i = from; i <= this.getLastRow(); i++) out.push(this.getRange(i, 1, 1, this.getLastColumn()).getValues()[0]); return out; }
}
function makeWorld(router) {
  const sheets = {}, props = {}, calls = [];
  let t = Date.parse('2026-11-16T11:00:00Z');
  const ctx = {
    console, Date, JSON, Math, Number, String, Array, Object, RegExp, Error, isNaN, isFinite, parseInt, encodeURIComponent, decodeURIComponent,
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheets[n] || null, insertSheet: n => (sheets[n] = new Sheet(n)) }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); }, deleteProperty: k => { delete props[k]; }, getKeys: () => Object.keys(props) }) },
    Session: { getScriptTimeZone: () => 'America/Detroit' },
    Utilities: { formatDate: (d, tz, f) => { const iso = new Date(d.getTime() - 5 * 3600e3).toISOString(); return f === 'yyyyMMdd' ? iso.slice(0, 10).replace(/-/g, '') : iso.slice(0, 10); }, sleep: () => {} },
    ScriptApp: { triggers: [], getProjectTriggers() { return this.triggers; }, newTrigger(fn) { const self = this; return { timeBased: () => ({ everyHours: () => ({ create: () => self.triggers.push({ getHandlerFunction: () => fn }) }) }) }; }, deleteTrigger(t) { this.triggers = this.triggers.filter(x => x !== t); } },
    UrlFetchApp: {
      fetchAll: reqs => { world.onFetch && world.onFetch(reqs); return reqs.map(r => resp(r.url, r)); },
      fetch: (u, r) => resp(u, r)
    }
  };
  function resp(url, req) { calls.push(url); const r = router(url, req || {}) || { code: 404, body: '' }; if (r.throw) throw new Error(r.throw); return { getResponseCode: () => r.code, getContentText: () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) }; }
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const world = { ctx, sheets, props, calls, sheet: n => sheets[n] || (sheets[n] = new Sheet(n)), JD: ctx.JobDiscovery, setTime: v => { t = v; }, now: () => t };
  ctx.JobDiscovery._t.setClock(() => t);
  return world;
}

// ---------- fixtures (real API shapes, plus clones for the roles we want to find) ----------
const ghList = { jobs: [
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4744878005', internal_job_id: 4459690005, location: { name: 'Remote (United States)' }, metadata: [{ name: 'Employment Type', value: 'Full-time' }], id: 4744878005, updated_at: '2026-10-16T22:12:47-04:00', requisition_id: '478', title: 'Program Manager, EPD Operations', company_name: 'Northwind', first_published: '2026-10-16T22:12:47-04:00' },
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4744876005', internal_job_id: 4459690005, location: { name: 'Remote (Canada)' }, metadata: [{ name: 'Employment Type', value: 'Full-time' }], id: 4744876005, updated_at: '2026-10-16T22:12:45-04:00', requisition_id: '478', title: 'Program Manager, EPD Operations', company_name: 'Northwind', first_published: '2026-10-16T22:12:45-04:00' },
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4800000001', internal_job_id: 4500000001, location: { name: 'Remote (New York, New York, United States)' }, metadata: [{ name: 'Employment Type', value: 'Full-time' }], id: 4800000001, updated_at: '2026-11-10T10:00:00-05:00', requisition_id: '500', title: 'Support Operations Lead', company_name: 'Northwind', first_published: '2026-11-10T10:00:00-05:00' },
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4800000002', internal_job_id: 4500000001, location: { name: 'Remote (San Francisco, California, United States)' }, metadata: [{ name: 'Employment Type', value: 'Full-time' }], id: 4800000002, updated_at: '2026-11-10T10:00:00-05:00', requisition_id: '500', title: 'Support Operations Lead', company_name: 'Northwind', first_published: '2026-11-10T10:00:00-05:00' },
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4730717005', internal_job_id: 4452023005, location: { name: 'Remote (United States)' }, metadata: [{ name: 'Employment Type', value: 'Contract' }], id: 4730717005, requisition_id: '412', title: 'Business Operations Lead', company_name: 'Northwind', first_published: '2026-09-03T11:05:55-04:00' },
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4738200005', internal_job_id: 4456585005, location: { name: 'Remote (New York, New York, United States)' }, metadata: [{ name: 'Employment Type', value: 'Full-time' }], id: 4738200005, requisition_id: 'EVG-EAE', title: 'Enterprise Account Executive', company_name: 'Northwind', first_published: '2026-09-28T13:44:43-04:00' },
  { absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4900000003', internal_job_id: 4600000003, location: { name: 'Hybrid (Toronto, Ontario)' }, metadata: [], id: 4900000003, requisition_id: '600', title: 'Product Operations Lead', company_name: 'Northwind', first_published: '2026-11-01T10:00:00-05:00' }
], meta: { total: 7 } };
const ghDetailEpd = fx('greenhouse_detail.json');                                   // real: $114K–$143K
const ghDetailSupport = Object.assign(clone(ghDetailEpd), { id: 4800000001, title: 'Support Operations Lead', pay_input_ranges: [{ min_cents: 17000000, max_cents: 21000000, currency_type: 'USD', title: 'US Pay Range', blurb: '' }] });

const ashby = fx('ashby.json');
const pom = clone(ashby.jobs[0]);
Object.assign(pom, { id: '11111111-2222-3333-4444-555555555555', title: 'Senior Product Operations Manager', isRemote: true, workplaceType: 'Remote', location: 'Remote (US)', secondaryLocations: [],
  address: { postalAddress: { addressCountry: 'United States' } }, jobUrl: 'https://jobs.ashbyhq.com/ramp/11111111-2222-3333-4444-555555555555', employmentType: 'FullTime' });
pom.compensation.compensationTiers = [{ components: [{ compensationType: 'Salary', interval: '1 YEAR', currencyCode: 'USD', minValue: 180000, maxValue: 220000 }] }];
pom.compensation.summaryComponents = []; pom.compensation.scrapeableCompensationSalarySummary = '$180K - $220K';
ashby.jobs.push(pom);

const lever = fx('lever.json');
const aiLead = Object.assign(clone(lever[0]), { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', text: 'AI Enablement Lead', workplaceType: 'remote', country: 'US', hostedUrl: 'https://jobs.lever.co/palantir/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', categories: { commitment: 'Full-time', location: 'Remote - US', team: 'Ops', allLocations: ['Remote - US'] } });
lever.push(aiLead);

const workable = fx('workable.json');
workable.jobs.push(Object.assign(clone(workable.jobs[0]), { title: 'Support Operations Lead', shortcode: 'ABC123XYZ9', telecommuting: true, country: 'United States', city: '', state: '', url: 'https://apply.workable.com/j/ABC123XYZ9', locations: [] }));

const recruitee = fx('recruitee.json');
recruitee.offers.push(Object.assign(clone(recruitee.offers[0]), { id: 999, slug: 'business-systems-lead', title: 'Business Systems Lead', remote: true, country_code: 'US', country: 'United States', city: '', location: 'Remote', careers_url: 'https://bunq.recruitee.com/o/business-systems-lead', salary: { min: null, max: null, period: null, currency: null }, status: 'published', locations: [] }));

const himalayas = fx('himalayas.json');
himalayas.jobs.push(Object.assign(clone(himalayas.jobs[0]), { title: 'Product Operations Lead', companyName: 'Initech', employmentType: 'Full Time', minSalary: 170000, maxSalary: 200000, salaryPeriod: 'annual',
  locationRestrictions: ['United States'], pubDate: 1794793000, applicationLink: 'https://himalayas.app/companies/initech/jobs/product-operations-lead?utm_source=api',
  description: '<p>Apply at https://job-boards.greenhouse.io/initech/jobs/7777777</p>' }));
himalayas.nextCursor = null;

const jobicy = fx('jobicy.json');
jobicy.jobs.push(Object.assign(clone(jobicy.jobs[0]), { id: 555, url: 'https://jobicy.com/jobs/555-head-of-support-operations', jobTitle: 'Head of Support Operations', companyName: 'Umbrella', jobGeo: 'USA', jobType: ['Full-Time'], salaryMin: 175000, salaryMax: 210000 }));

const remoteok = fx('remoteok.json');
remoteok.push(Object.assign(clone(remoteok[1]), { id: '9999', position: 'AI Operations Lead', company: 'Hooli', location: 'United States', salary_min: 0, salary_max: 0, url: 'https://remoteOK.com/remote-jobs/9999', tags: ['operations'], description: 'Run AI ops.' }));

let wwr = fs.readFileSync(path.join(FX, 'wwr.xml'), 'utf8').replace('</channel>', `<item><title>Acme Corp: Support Operations Manager</title><region>USA Only</region><type>Full-Time</type><link>https://weworkremotely.com/remote-jobs/acme-support-operations-manager</link><description>&lt;p&gt;Own support systems.&lt;/p&gt;</description><pubDate>Mon, 16 Nov 2026 10:00:00 +0000</pubDate></item></channel>`);

const hnStories = fx('hn_stories.json'), hnComments = fx('hn_comments.json');
const sid = hnStories.hits.find(h => /who is hiring/i.test(h.title)).objectID;
hnComments.hits.push({ objectID: '50400001', parent_id: Number(sid), story_id: Number(sid), created_at_i: 1794000000, comment_text: 'Globex | Product Operations Lead | REMOTE (US) | Full-time<p>Apply: https://jobs.ashbyhq.com/globex/99999999-8888-7777-6666-555555555555' });
hnComments.hits.push({ objectID: '50400002', parent_id: 50400001, story_id: Number(sid), created_at_i: 1794000100, comment_text: 'Reply | Support Operations Lead | Remote US' });

const routes = {
  'https://boards-api.greenhouse.io/v1/boards/northwind/jobs': () => ({ code: 200, body: ghList }),
  'https://boards-api.greenhouse.io/v1/boards/northwind/jobs/4744878005?pay_transparency=true': () => ({ code: 200, body: ghDetailEpd }),
  'https://boards-api.greenhouse.io/v1/boards/northwind/jobs/4800000001?pay_transparency=true': () => ({ code: 200, body: ghDetailSupport }),
  'https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true': () => ({ code: 200, body: ashby }),
  'https://api.lever.co/v0/postings/palantir?mode=json': () => ({ code: 200, body: lever }),
  'https://apply.workable.com/api/v1/widget/accounts/huggingface': () => ({ code: 200, body: workable }),
  'https://bunq.recruitee.com/api/offers/': () => ({ code: 200, body: recruitee }),
  'https://boards-api.greenhouse.io/v1/boards/detectco/jobs': () => ({ code: 200, body: { jobs: [{ id: 1, title: 'X', company_name: 'Detect Co', location: { name: 'Remote' } }], meta: { total: 1 } } }),
  'https://boards-api.greenhouse.io/v1/boards/wrongname/jobs': () => ({ code: 200, body: { jobs: [{ id: 2, title: 'Y', company_name: 'Someone Else Entirely', location: { name: 'Remote' } }], meta: { total: 1 } } }),
  'https://boards-api.greenhouse.io/v1/boards/globex/jobs': () => ({ code: 200, body: { jobs: [], meta: { total: 0 } } }),
  'https://boards-api.greenhouse.io/v1/boards/initech/jobs': () => ({ code: 200, body: { jobs: [], meta: { total: 0 } } }),
  'https://api.ashbyhq.com/posting-api/job-board/pasted-org?includeCompensation=true': () => ({ code: 200, body: { jobs: [] } }),
  'https://api.ashbyhq.com/posting-api/job-board/globex?includeCompensation=true': () => ({ code: 200, body: { jobs: [] } }),
  'https://himalayas.app/jobs/api?limit=50': () => ({ code: 200, body: himalayas }),
  'https://jobicy.com/api/v2/remote-jobs?count=50&geo=usa': () => ({ code: 200, body: jobicy }),
  'https://remoteok.com/api': () => ({ code: 200, body: remoteok }),
  'https://weworkremotely.com/categories/remote-customer-support-jobs.rss': () => ({ code: 200, body: wwr }),
  'https://weworkremotely.com/categories/remote-product-jobs.rss': () => ({ code: 404, body: 'gone' }),
  'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=6': () => ({ code: 200, body: hnStories }),
  [`https://hn.algolia.com/api/v1/search?tags=comment,story_${sid}&hitsPerPage=1000`]: () => ({ code: 200, body: hnComments })
};

const ycHiring = [
  { name: 'Acme Robotics', slug: 'acme-robotics', website: 'https://www.acmebots.com', team_size: 120, isHiring: true, status: 'Active', regions: ['United States of America', 'America / Canada'], all_locations: 'San Francisco, CA, USA' },
  { name: 'Tiny Startup', slug: 'tiny', website: 'https://tiny.dev', team_size: 6, isHiring: true, status: 'Active', regions: ['Remote'], all_locations: 'Remote' },
  { name: 'Euro Only', slug: 'euro', website: 'https://euro.eu', team_size: 80, isHiring: true, status: 'Active', regions: ['Europe'], all_locations: 'Berlin, Germany' },
  { name: 'Sold Co', slug: 'sold', website: 'https://sold.com', team_size: 300, isHiring: true, status: 'Acquired', regions: ['United States of America'], all_locations: 'NYC' },
  { name: 'Ramp', slug: 'ramp', website: 'https://ramp.com', team_size: 900, isHiring: true, status: 'Active', regions: ['United States of America'], all_locations: 'New York' },
  { name: 'Remote Labs', slug: 'remote-labs', website: '', team_size: null, isHiring: true, status: 'Active', regions: ['Remote'], all_locations: '' }
];
const ritSitemap = '<?xml version="1.0"?><urlset><url><loc>https://remoteintech.company/</loc></url>' +
  ['gitlab', 'eurocorp', 'tinyco', 'northwind', 'boardco'].map(s => `<url><loc>https://remoteintech.company/companies/${s}</loc><lastmod>2026-10-01</lastmod></url>`).join('') + '</urlset>';
const ritMd = {
  gitlab: '---\ntitle: "GitLab"\nslug: gitlab\nwebsite: https://about.gitlab.com/\ncareers_url: https://about.gitlab.com/jobs/\nregion: worldwide\ncompany_size: large\n---\n## Company blurb\nx',
  eurocorp: '---\ntitle: "EuroCorp"\nslug: eurocorp\nwebsite: https://eurocorp.eu\nregion: europe\ncompany_size: medium\n---\nx',
  tinyco: '---\ntitle: "TinyCo"\nslug: tinyco\nregion: worldwide\ncompany_size: tiny\n---\nx',
  boardco: '---\ntitle: "Board Co"\nslug: boardco\nwebsite: https://boardco.io\ncareers_url: https://jobs.ashbyhq.com/boardco\nregion: americas\ncompany_size: medium\n---\nx'
};
Object.assign(routes, {
  'https://yc-oss.github.io/api/companies/hiring.json': () => ({ code: 200, body: ycHiring }),
  'https://remoteintech.company/sitemap.xml': () => ({ code: 200, body: ritSitemap }),
  'https://boards-api.greenhouse.io/v1/boards/acmebots/jobs': () => ({ code: 200, body: { jobs: [{ id: 3, title: 'Z', company_name: 'Acme Robotics', location: { name: 'Remote' } }], meta: { total: 1 } } }),
  'https://boards-api.greenhouse.io/v1/boards/acmebots': () => ({ code: 200, body: { name: 'Acme Robotics' } }),
  'https://api.ashbyhq.com/posting-api/job-board/boardco?includeCompensation=true': () => ({ code: 200, body: { jobs: [] } })
});
Object.keys(ritMd).forEach(s => { routes[`https://raw.githubusercontent.com/remoteintech/remote-jobs/main/src/companies/${s}.md`] = () => ({ code: 200, body: ritMd[s] }); });
let overrides = {};
// Board polls ask Greenhouse for ?content=true (descriptions for the description check); detection probes don't.
// Both forms are served by the same fixture unless a test overrides one of them.
const router = (url, req) => {
  const base = url.replace(/\?content=true$/, '');
  const f = overrides[url] || overrides[base] || routes[url] || routes[base];
  return f ? f(req || {}) : null;
};

function seedWorld() {
  const w = makeWorld(router);
  w.props.JD_SEED_BOARDS_VERSION = '1';   // release boards (2026-12-02.1) are tested in their own section below
  const C = w.sheet('Discovery Companies');
  C.getRange(1, 1, 1, 10).setValues([['Company', 'ATS', 'Token', 'Status', 'Last Checked', 'Open Jobs', 'Matching Jobs', 'Failures', 'Source', 'Script Notes']]);
  const rows = [['Northwind', 'greenhouse', 'northwind', 'Active'], ['Ramp', 'ashby', 'ramp', 'Active'], ['Palantir', 'lever', 'palantir', 'Active'],
    ['Hugging Face', 'workable', 'huggingface', 'Active'], ['bunq', 'recruitee', 'bunq', 'Active'], ['Detect Co', '', '', 'Detect'], ['Wrong Name', '', '', 'Detect'],
    ['Pasted Org', '', 'https://jobs.ashbyhq.com/pasted-org', 'Detect'], ['Paused Co', 'greenhouse', 'pausedco', 'Paused']];
  C.getRange(2, 1, rows.length, 10).setValues(rows.map(r => r.concat(['', '', '', 0, 'seed', ''])));
  // Tracker tabs: Applications header on row 8; Screened and Job Alerts Review with keys and links.
  const A = w.sheet('Applications');
  A.getRange(8, 1, 1, 15).setValues([['Application ID', 'Date Applied', 'Company', 'Role', 'Source', 'Stage', 'Outcome', '', '', '', '', '', '', '', 'Job Link']]);
  A.getRange(9, 1, 2, 15).setValues([
    ['APP-1', '', 'bunq', 'Business Systems Lead', '', '', 'Open', '', '', '', '', '', '', '', ''],
    ['APP-2', '', 'Globex', 'Data Lead', '', '', 'Open', '', '', '', '', '', '', '', 'https://boards.greenhouse.io/globex/jobs/1234']]);
  const S = w.sheet('Screened');
  S.getRange(1, 1, 2, 4).setValues([['Date', 'Employer', 'Title', 'Duplicate Key'], ['2026-11-01', 'Palantir', 'AI Enablement Lead', 'lever:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']]);
  const J = w.sheet('Job Alerts Review');
  J.getRange(1, 1, 2, 6).setValues([['Company', 'Role', 'Location', 'Pay', 'Job Link', 'Notes'], ['Hugging Face', 'Support Operations Lead', 'Remote', '', 'https://apply.workable.com/j/ABC123XYZ9', 'Key: workable:ABC123XYZ9']]);
  w.sheet('Discovery Terms');
  return w;
}
const leads = w => w.sheet('Discovery Leads').rows().map(r => ({ key: r[10], title: r[3], company: r[2], lane: r[1], src: r[8], listed: r[11], status: r[12], pay: r[6], check: r[5], notes: r[15] }));
const company = (w, name) => { const r = w.sheet('Discovery Companies').rows().find(r => r[0] === name); return r ? { ats: r[1], token: r[2], status: r[3], open: r[5], match: r[6], fail: r[7], src: r[8], notes: r[9] } : null; };

// ---------- 1. First run ----------
console.log('\n=== First run: poll, screen, dedupe, detect, harvest, feeds ===');
let w = seedWorld();
console.log('  ' + w.JD.run());
let ls = leads(w);
const keys = ls.map(l => l.key).sort();
check('expected leads (boards + feeds), nothing else', keys, [
  'ashby:ramp:11111111-2222-3333-4444-555555555555', 'ashby:globex:99999999-8888-7777-6666-555555555555', 'greenhouse:northwind:4800000001', 'greenhouse:initech:7777777', 'recruitee:bunq:999',
  'url:https://jobicy.com/jobs/555-head-of-support-operations', 'url:https://remoteok.com/remote-jobs/9999', 'url:https://weworkremotely.com/remote-jobs/acme-support-operations-manager',
  'url:https://weworkremotely.com/remote-jobs/customer-io-senior-product-manager-workflows'].sort());
check('lane 6 picks up the real "Senior Product Manager, Workflows" posting in the WWR sample', (l => l && l.lane)(ls.find(l => /customer-io-senior-product-manager-workflows/.test(l.key))), '6 Internal tools PM');
check('Support Ops Lead: one lead for two U.S. copies, lane 1, pay from detail', (({ lane, pay, check, src }) => ({ lane, pay, check, src }))(ls.find(l => l.key === 'greenhouse:northwind:4800000001')), { lane: '1 Support Ops', pay: '$170,000–$210,000', check: 'remote-us', src: 'greenhouse/northwind' });
check('EPD Ops dropped: detail pay $114K–$143K is below the floor', ls.some(l => /EPD/.test(l.title)), false);
check('contract, sales and Canada-only roles dropped', ls.filter(l => /Business Operations Lead|Account Executive|Toronto/.test(l.title)).length, 0);
check('Ashby Senior PO Manager kept with Ashby pay', (l => [l.lane, l.pay])(ls.find(l => l.key.startsWith('ashby:ramp:1111'))), ['2 Product Ops', '$180K - $220K']);
check('Lever AI Enablement Lead skipped (key in Screened)', ls.some(l => l.key.startsWith('lever:')), false);
check('Workable Support Ops Lead skipped (link in Job Alerts Review)', ls.some(l => l.key.startsWith('workable:')), false);
check('same company+title as an Applications row with no link: kept and flagged as a possible repeat', (l => l && /possible repeat of Applications row 9/.test(l.notes))(ls.find(l => l.key.startsWith('recruitee:'))), true);
check('no "dedup recovery" note on new leads', ls.some(l => /dedup recovery/.test(l.notes)), false);
check('all leads New and Listed Yes', ls.every(l => l.status === 'New' && l.listed === 'Yes'), true);
check('HN lead uses the Ashby link in the post and skips replies', (l => [l.company, l.title, l.src])(ls.find(l => l.key.startsWith('ashby:globex:9999'))), ['Globex', 'Product Operations Lead', 'feed:hn → ashby']);
check('Himalayas lead resolved to the employer Greenhouse link', (l => [l.company, l.src])(ls.find(l => l.key === 'greenhouse:initech:7777777')), ['Initech', 'feed:himalayas → greenhouse']);
check('job-site leads flagged to find the employer posting', ls.filter(l => /^url:/.test(l.key)).every(l => /find the employer posting/.test(l.notes)), true);
check('Northwind board row updated', (c => [c.status, c.open, c.match, c.fail])(company(w, 'Northwind')), ['Active', 7, 1, 0]);
check('Detect Co detected and verified', (c => [c.ats, c.token, c.status])(company(w, 'Detect Co')), ['greenhouse', 'detectco', 'Active']);
check('Wrong Name: slug belongs to someone else -> Not found', company(w, 'Wrong Name').status, 'Not found');
check('Pasted careers URL becomes the board', (c => [c.ats, c.token, c.status])(company(w, 'Pasted Org')), ['ashby', 'pasted-org', 'Active']);
check('Paused company untouched', (c => [c.status, c.fail])(company(w, 'Paused Co')), ['Paused', 0]);
check('Harvest: Globex board learned from the Applications link', (c => c && [c.ats, c.token, c.status, c.src])(company(w, 'Globex')), ['greenhouse', 'globex', 'Active', 'tracker link']);
check('Snowball: Initech board learned from a Himalayas post', (c => c && [c.ats, c.token, c.src])(company(w, 'Initech')), ['greenhouse', 'initech', 'feed:himalayas']);
check('one log row written with the WWR 404 recorded', (r => [w.sheet('Discovery Log').getLastRow(), /remote-product-jobs/.test(r[14])])(w.sheet('Discovery Log').rows().pop()), [2, true]);
check('default terms written', w.sheet('Discovery Terms').getLastRow() > 100, true);
check('mutex cleared', 'JD_MUTEX_UNTIL' in w.props, false);
check('tracker tabs untouched', [w.sheet('Screened').getLastRow(), w.sheet('Job Alerts Review').getLastRow(), w.sheet('Applications').getLastRow()], [2, 2, 10]);

// ---------- 2. An hour later: nothing is due ----------
console.log('\n=== One and two hours later ===');
let leadsBefore = ls.length;
w.setTime(w.now() + 3600e3);
console.log('  ' + w.JD.run());
check('boards found late in run 1 (pasted URL, feed snowball) are polled next run', [company(w, 'Pasted Org').open, company(w, 'Initech').open], [0, 0]);
let callsBefore = w.calls.length, logBefore = w.sheet('Discovery Log').getLastRow();
w.setTime(w.now() + 3600e3);
console.log('  ' + w.JD.run());
check('then idle: no fetches, no new leads, no log row', [w.calls.length - callsBefore, leads(w).length, w.sheet('Discovery Log').getLastRow()], [0, leadsBefore, logBefore]);

// ---------- 3. Next day: rerun is idempotent, a removed posting is marked ----------
console.log('\n=== Next day: rerun and a removed posting ===');
w.setTime(w.now() + 20 * 3600e3);
overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs'] = () => ({ code: 200, body: Object.assign(clone(ghList), { jobs: ghList.jobs.filter(j => !/Support Operations Lead/.test(j.title)) }) });
// Codex has processed one lead in the meantime; the script must not touch Status.
const L = w.sheet('Discovery Leads'); const rowIdx = L.rows().findIndex(r => r[10] === 'greenhouse:northwind:4800000001') + 2; L.getRange(rowIdx, 13, 1, 3).setValues([['Added', 'Apply', 88]]);
console.log('  ' + w.JD.run());
ls = leads(w);
check('no duplicate leads after a full rerun', ls.length, leadsBefore);
check('removed posting marked Removed; Codex Status kept', (l => [/^Removed \d{4}-\d{2}-\d{2}$/.test(l.listed), l.status])(ls.find(l => l.key === 'greenhouse:northwind:4800000001')), [true, 'Added']);
delete overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs'];

// ---------- 4. Board failures ----------
console.log('\n=== Board failures ===');
w = seedWorld();
overrides['https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true'] = () => ({ code: 500, body: 'oops' });
overrides['https://api.lever.co/v0/postings/palantir?mode=json'] = () => ({ code: 404, body: '' });
overrides['https://bunq.recruitee.com/api/offers/'] = () => ({ code: 200, body: '{"offers": [ broken' });
w.JD.run();
check('500: stays Active, failure counted, error logged', (c => [c.status, c.fail, /Will retry/.test(c.notes)])(company(w, 'Ramp')), ['Active', 1, true]);
check('malformed JSON counted as a failure', company(w, 'bunq').fail, 1);
for (let i = 0; i < 2; i++) { w.setTime(w.now() + 3600e3); w.JD.run(); }
check('404 three times in a row: Not found with instructions', (c => [c.status, c.fail, /paste the careers URL/.test(c.notes)])(company(w, 'Palantir')), ['Not found', 3, true]);
check('other boards still produced leads despite failures', leads(w).some(l => l.key === 'greenhouse:northwind:4800000001'), true);
overrides = {};

// ---------- 5. Fetch exceptions don't crash the run ----------
console.log('\n=== Network exceptions ===');
w = seedWorld();
overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs'] = () => ({ throw: 'DNS error' });
const origFetchAll = w.ctx.UrlFetchApp.fetchAll;
w.ctx.UrlFetchApp.fetchAll = reqs => { if (reqs.some(r => /northwind\/jobs$/.test(r.url))) throw new Error('fetchAll exploded'); return origFetchAll(reqs); };
const sum5 = w.JD.run();
check('run completes, Northwind failure recorded, other boards fine', [/boards polled/.test(sum5), company(w, 'Northwind').fail, company(w, 'Ramp').status], [true, 1, 'Active']);
overrides = {};

// ---------- 6. Time budget: stops early and resumes ----------
console.log('\n=== Time budget ===');
w = seedWorld();
const Cs = w.sheet('Discovery Companies');
const many = Array.from({ length: 120 }, (_, i) => [`Board ${i}`, 'greenhouse', `board${i}`, 'Active', '', '', '', 0, 'test', '']);
Cs.getRange(Cs.getLastRow() + 1, 1, many.length, 10).setValues(many);
for (let i = 0; i < 120; i++) routes[`https://boards-api.greenhouse.io/v1/boards/board${i}/jobs`] = () => ({ code: 200, body: { jobs: [], meta: { total: 0 } } });
w.onFetch = () => w.setTime(w.now() + 40e3);                                // every batch costs 40 seconds
w.JD.run();
const checked1 = Cs.rows().filter(r => /^Board /.test(r[0]) && r[4] instanceof Date).length;
check('first run stops before the deadline with boards left', checked1 > 0 && checked1 < 120, true);
w.onFetch = null; w.setTime(w.now() + 3600e3); w.JD.run();
const checked2 = Cs.rows().filter(r => /^Board /.test(r[0]) && r[4] instanceof Date).length;
check('next run picks up the remaining boards', checked2, 120);

// ---------- 7. Daily fetch budget and mutex ----------
console.log('\n=== Fetch budget and mutex ===');
w = seedWorld();
w.JD._t.CFG.DAILY_FETCH_BUDGET = 3;
w.JD.run();
check('budget stops polling and is logged', /fetch budget/.test(w.sheet('Discovery Log').rows().pop()[14]), true);
w.JD._t.CFG.DAILY_FETCH_BUDGET = 15000;
w.props.JD_MUTEX_UNTIL = String(w.now() + 60e3);
check('second concurrent run is skipped', /Skipped/.test(w.JD.run()), true);

// ---------- 8. Setup ----------
console.log('\n=== Setup ===');
w = makeWorld(router);
const out = w.JD.setup();
// 2026-12-02.1: release boards (Example Health and Example Motors on Workday) are added when not already a seed name.
const seedCount = new Set(w.JD._t.SEED_COMPANIES.concat(w.JD._t.SEED_BOARDS.map(b => b[0])).map(n => w.JD._t.normCompany_(n))).size;
check('setup seeds every unique company once and installs one trigger', [w.sheet('Discovery Companies').getLastRow() - 1, w.ctx.ScriptApp.triggers.length], [seedCount, 1]);
w.JD.setup();
check('setup is idempotent', [w.sheet('Discovery Companies').getLastRow() - 1, w.ctx.ScriptApp.triggers.length], [seedCount, 1]);
console.log('  seed companies: ' + seedCount);

// ---------- 9. In-script tests ----------
console.log('\n=== In-script tests ===');
try { console.log('  ' + w.ctx.jobDiscoveryRunTests()); check('jobDiscoveryRunTests passes', true, true); } catch (e) { console.log(e.message); check('jobDiscoveryRunTests passes', false, true); }


// ---------- 11. Reviewer cases ----------
console.log('\n=== Reviewer cases ===');
w = seedWorld();
const hnMore = clone(hnComments);
hnMore.hits.push({ objectID: '50400003', parent_id: Number(sid), created_at_i: 1794000200, comment_text: 'Soylent | Support Operations Lead | REMOTE (US)<p>Email jobs@soylent.example' });
hnMore.hits.push({ objectID: '50400004', parent_id: Number(sid), created_at_i: 1794000300, comment_text: 'Pied Piper | Business Systems Lead | Remote, USA<p>Email us' });
hnMore.hits.push({ objectID: '50400005', parent_id: Number(sid), created_at_i: 1794000400, comment_text: 'Vandelay | Product Operations Lead | ONSITE London<p>No remote. Email us' });
overrides[`https://hn.algolia.com/api/v1/search?tags=comment,story_${sid}&hitsPerPage=1000`] = () => ({ code: 200, body: hnMore });
const lv2 = clone(lever); lv2.push(Object.assign(clone(aiLead), { id: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee', text: 'Support Operations Lead', hostedUrl: 'https://jobs.lever.co/palantir/ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee' }));
lv2.push(Object.assign(clone(aiLead), { id: '00000000-bbbb-cccc-dddd-eeeeeeeeeeee', text: 'Support Operations Lead', hostedUrl: 'https://jobs.lever.co/palantir/00000000-bbbb-cccc-dddd-eeeeeeeeeeee', categories: { commitment: 'Full-time', location: 'Remote - Canada', allLocations: ['Remote - US'] } }));
overrides['https://api.lever.co/v0/postings/palantir?mode=json'] = () => ({ code: 200, body: lv2 });
let edited = false;
w.onFetch = () => { if (!edited) { edited = true; const Cs2 = w.sheet('Discovery Companies'); const i = Cs2.rows().findIndex(r => r[0] === 'Ramp') + 2; Cs2.getRange(i, 4, 1, 1).setValues([['Paused']]); } };
w.JD.run();
w.onFetch = null;
ls = leads(w);
check('HN posts without employer links stay separate; onsite London dropped', ls.filter(l => /^feed:hn/.test(l.src)).map(l => l.company).sort(), ['Globex', 'Pied Piper', 'Soylent']);
check('HN location cell is the first line only', w.sheet('Discovery Leads').rows().find(r => r[2] === 'Soylent')[4], 'Soylent | Support Operations Lead | REMOTE (US)');
check('two Lever postings with one title but different IDs: two leads, both flagged', ls.filter(l => l.key.startsWith('lever:') && l.title === 'Support Operations Lead').map(l => /same title as another opening/.test(l.notes)), [true, true]);
check("user's mid-run Status edit (Paused) is kept", company(w, 'Ramp').status, 'Paused');
// Relist: the posting disappears, then comes back.
w.setTime(w.now() + 21 * 3600e3);
overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs'] = () => ({ code: 200, body: Object.assign(clone(ghList), { jobs: ghList.jobs.filter(j => !/Support Operations Lead/.test(j.title)) }) });
w.JD.run();
check('removed when gone', /^Removed/.test(leads(w).find(l => l.key === 'greenhouse:northwind:4800000001').listed), true);
w.setTime(w.now() + 21 * 3600e3);
delete overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs'];
w.JD.run();
check('relisted when back', leads(w).find(l => l.key === 'greenhouse:northwind:4800000001').listed, 'Yes');
check('still no duplicate leads', new Set(leads(w).map(l => l.key)).size, leads(w).length);
overrides = {};
// Detection with network errors backs off and gives up after 3 tries.
w = seedWorld();
overrides['https://boards-api.greenhouse.io/v1/boards/detectco/jobs'] = () => ({ code: 503, body: '' });
for (let i = 0; i < 4; i++) { w.JD.run(); w.setTime(w.now() + 7 * 3600e3); }
check('transient detection errors: retried with backoff, then Not found', (c => [c.status, /some checks failed/.test(c.notes)])(company(w, 'Detect Co')), ['Not found', true]);
overrides = {};


// ---------- 11b. Relisting ignores out-of-area copies ----------
console.log('\n=== Removed lead stays removed when only an out-of-area copy remains ===');
w = seedWorld();
w.JD.run();
w.setTime(w.now() + 21 * 3600e3);
overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs'] = () => ({ code: 200, body: Object.assign(clone(ghList), { jobs: ghList.jobs.filter(j => !/Support Operations Lead/.test(j.title)).concat([Object.assign(clone(ghList.jobs[2]), { id: 4800000009, absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4800000009', location: { name: 'Remote (Canada)' } })]) }) });
w.JD.run();
check('U.S. lead marked Removed even though a Canada copy is open', /^Removed/.test(leads(w).find(l => l.key === 'greenhouse:northwind:4800000001').listed), true);
check('descriptions keep up to 40,000 characters (2026-12-02.1)', w.JD._t.CFG.DESCRIPTION_CHARS, 40000);
overrides = {};

// ---------- 11c. New search terms reach an existing Discovery Terms tab once ----------
console.log('\n=== New default terms are added to an existing tab once ===');
w = seedWorld();
w.JD.run();
const T = w.sheet('Discovery Terms');
const lane6 = () => T.rows().filter(r => String(r[1]) === '6').length;
check('fresh tab already has the lane 6 rows', lane6(), 2);
// Simulate a tab written by the previous version: drop lane 6 rows and reset the version.
T.data = T.data.filter((r, i) => i === 0 || String(r[1]) !== '6'); delete w.props.JD_TERMS_VERSION;
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('older tab gets the lane 6 rows on the next run', lane6(), 2);
T.data = T.data.filter((r, i) => i === 0 || String(r[1]) !== '6');
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('rows you delete afterwards are not re-added', lane6(), 0);

// ---------- 11d. Workable: no false matches, throttled, 429s retried, old matches cleaned up ----------
console.log('\n=== Workable fixes (version 2026-11-21.1) ===');
w = seedWorld();
const Cw = w.sheet('Discovery Companies');
Cw.getRange(Cw.getLastRow() + 1, 1, 4, 11).setValues([
  ['Microsoft', '', '', 'Detect', '', '', '', 0, 'list: YC', '', 'https://microsoft.com'],
  ['Qdrant', '', '', 'Detect', '', '', '', 0, 'list: YC', '', 'https://qdrant.tech'],
  ['Fakeco', 'workable', 'fakeco', 'Active', '', 0, 0, 0, 'list: Remote In Tech', '', ''],
  ['Linked Co', 'workable', 'linkedco', 'Active', '', 0, 0, 0, 'tracker link', '', '']]);
for (let i = 0; i < 12; i++) Cw.getRange(Cw.getLastRow() + 1, 1, 1, 11).setValues([[`WK ${i}`, 'workable', `wk${i}`, 'Active', '', 3, 0, 0, 'tracker link', '', '']]);
// Unknown Workable accounts answer with an empty board; Qdrant's real board has a name and jobs.
overrides['https://apply.workable.com/api/v1/widget/accounts/microsoft'] = () => ({ code: 200, body: { name: '', jobs: [] } });
overrides['https://apply.workable.com/api/v1/widget/accounts/qdrant'] = () => ({ code: 200, body: { name: 'Qdrant', jobs: [{ title: 'Engineer', shortcode: 'Q1', url: 'https://apply.workable.com/j/Q1', country: 'Germany', telecommuting: false, locations: [] }] } });
for (let i = 0; i < 12; i++) overrides[`https://apply.workable.com/api/v1/widget/accounts/wk${i}`] = () => ({ code: 429, body: '' });
let maxWk = 0;
w.onFetch = reqs => { maxWk = Math.max(maxWk, reqs.filter(r => /apply\.workable\.com/.test(r.url)).length); };
w.JD.run();
w.onFetch = null;
check('Microsoft is not matched to an empty Workable account', company(w, 'Microsoft').status, 'Not found');
check('a real Workable board with a matching name and jobs is accepted', (c => [c.ats, c.token, c.status])(company(w, 'Qdrant')), ['workable', 'qdrant', 'Active']);
check('old unverified Workable match with no jobs is reset for re-checking', (c => [c.ats, c.status])(company(w, 'Fakeco')), ['', 'Not found']);
check('Workable board learned from a real tracker link is kept', (c => [c.ats, c.token])(company(w, 'Linked Co')), ['workable', 'linkedco']);
check('at most 3 Workable requests go out at once', maxWk <= 3, true);
check('a 429 is not counted as a failure and the board stays Active', (c => [c.status, c.fail, /Rate limited/.test(c.notes)])(company(w, 'WK 0')), ['Active', 0, true]);
check('rate limits are summarized in one log line', (w.sheet('Discovery Log').rows().pop()[14].match(/rate-limited/g) || []).length, 1);
const lastChecked = Cw.rows().find(r => r[0] === 'WK 0')[4];
check('a rate-limited board is retried in about 2 hours', Math.round((w.now() - lastChecked.getTime()) / 3600e3), 18);
overrides = {};

// ---------- 11e. Location safeguard carried over from live 2026-11-16.3 ----------
console.log('\n=== Ashby hybrid jobs marked isRemote are dropped unless a location says Remote ===');
w = seedWorld();
const ashHybrid = clone(ashby);
ashHybrid.jobs.push(Object.assign(clone(pom), { id: '22222222-2222-3333-4444-555555555555', title: 'Product Operations Lead', isRemote: true, workplaceType: 'Hybrid', location: 'San Francisco, CA', secondaryLocations: [], jobUrl: 'https://jobs.ashbyhq.com/ramp/22222222-2222-3333-4444-555555555555' }));
ashHybrid.jobs.push(Object.assign(clone(pom), { id: '33333333-2222-3333-4444-555555555555', title: 'Support Operations Lead', isRemote: true, workplaceType: 'Hybrid', location: 'San Mateo', secondaryLocations: [{ location: 'United States, Remote' }], jobUrl: 'https://jobs.ashbyhq.com/ramp/33333333-2222-3333-4444-555555555555' }));
overrides['https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true'] = () => ({ code: 200, body: ashHybrid });
w.JD.run();
check('hybrid-only Ashby job dropped; hybrid job that lists Remote kept', [leads(w).some(l => l.key === 'ashby:ramp:22222222-2222-3333-4444-555555555555'), leads(w).some(l => l.key === 'ashby:ramp:33333333-2222-3333-4444-555555555555')], [false, true]);
overrides = {};

// ---------- 11f. Old and new key formats (2026-11-21.5) ----------
console.log('\n=== Old provider:id keys and new provider:board:id keys name one posting ===');
w = seedWorld();
// Tracker row with an old-format key under a company name that matches no board, so the board can't be worked out.
w.sheet('Job Alerts Review').getRange(3, 1, 1, 6).setValues([['Ramp Financial', 'Senior Product Operations Manager', 'Remote', '', '', 'Key: ashby:11111111-2222-3333-4444-555555555555; Run: BROAD-WEB 2026-11-15T08:00 x7k2']]);
// Lead rows written earlier: a feed lead under the old key with a company-site gh_jid link, and a decided same-title lead.
const LH = ['Found', 'Lane', 'Company', 'Title', 'Location', 'Location Check', 'Pay', 'Posted', 'Source', 'Posting URL', 'Key', 'Listed', 'Status', 'Decision', 'Score', 'Notes', 'Description'];
const Lf = w.sheet('Discovery Leads');
Lf.getRange(1, 1, 3, 17).setValues([LH,
  [new Date(w.now() - 86400e3), '1 Support Ops', 'Northwind', 'Support Operations Lead', 'Remote', 'remote-us', '', '', 'feed:himalayas → greenhouse', 'https://northwind.com/careers?gh_jid=4800000002', 'greenhouse:4800000002', 'Yes', 'New', '', '', '', ''],
  [new Date(w.now() - 86400e3), '1 Support Ops', 'Palantir', 'Support Operations Lead', 'Remote', 'remote-us', '', '', 'lever/palantir', 'https://jobs.lever.co/palantir/99999999-0000-0000-0000-000000000000', 'lever:palantir:99999999-0000-0000-0000-000000000000', 'Yes', 'Added', 'Apply', 84, 'Applied 11/18', '']]);
overrides['https://api.lever.co/v0/postings/palantir?mode=json'] = () => ({ code: 200, body: lv2 });
w.JD.run();
ls = leads(w);
check('old-format tracker key blocks the same Ashby posting even when the board is unknown', ls.some(l => l.key === 'ashby:ramp:11111111-2222-3333-4444-555555555555'), false);
check('old-format feed lead blocks the same Greenhouse job (both location copies)', ls.filter(l => /^greenhouse:northwind:48000000/.test(l.key)).length, 0);
check('a decided lead keeps its Notes when a same-title opening arrives', ls.find(l => l.key === 'lever:palantir:99999999-0000-0000-0000-000000000000').notes, 'Applied 11/18');
check('the new same-title leads are flagged', ls.filter(l => /^lever:palantir:(ffffffff|00000000)/.test(l.key)).every(l => /same title as another opening/.test(l.notes)), true);
check('no duplicate keys after the run', new Set(leads(w).map(l => l.key)).size, leads(w).length);
overrides = {};

// ---------- 11g. Coverage fixes (2026-11-28.1) ----------
console.log('\n=== Coverage fixes: new title terms, description check, Discovery Misses, term migration ===');
w = seedWorld();
const RICH = 'You will own the health of our deployed AI agents and conversational AI support, improve agent assist tools for our team, and build low-code workflow automation with human-in-the-loop review and clear escalation paths.';
const BOILER = 'We build AI agents powered by LLMs and generative AI. This role manages office logistics and vendor contracts.';
const ashJob = (id, title, desc) => Object.assign(clone(pom), { id, title, descriptionPlain: desc, descriptionHtml: '', jobUrl: 'https://jobs.ashbyhq.com/ramp/' + id });
const ashCov = clone(ashby);
ashCov.jobs.push(
  ashJob('70000000-0000-0000-0000-000000000001', 'Director, Member Services Technology', RICH),
  ashJob('70000000-0000-0000-0000-000000000002', 'Operations Manager', BOILER),
  ashJob('70000000-0000-0000-0000-000000000003', 'Sales Operations Manager', RICH),
  ashJob('70000000-0000-0000-0000-000000000004', 'Implementation Manager', 'Lead enterprise rollouts.'),
  ashJob('70000000-0000-0000-0000-000000000005', 'Technical Program Manager', 'Own Jira workflow governance.'),
  ashJob('70000000-0000-0000-0000-000000000006', 'Director, Automation Operations', 'Own automation.'));
overrides['https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true'] = () => ({ code: 200, body: ashCov });
const ghCov = clone(ghList);
ghCov.jobs.push(Object.assign(clone(ghList.jobs[2]), { id: 4800000077, internal_job_id: 4500000077, requisition_id: '777', title: 'Head of Member Experience Systems',
  absolute_url: 'https://job-boards.greenhouse.io/northwind/jobs/4800000077', location: { name: 'Remote (United States)' }, content: '&lt;p&gt;' + RICH + '&lt;/p&gt;' }));
overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs?content=true'] = () => ({ code: 200, body: ghCov });
overrides['https://boards-api.greenhouse.io/v1/boards/northwind/jobs/4800000077?pay_transparency=true'] = () => ({ code: 200, body: Object.assign(clone(ghDetailSupport), { id: 4800000077, title: 'Head of Member Experience Systems', content: '&lt;p&gt;' + RICH + '&lt;/p&gt;' }) });
w.JD.run();
ls = leads(w);
const byKey = k => ls.find(l => l.key === k) || {};
check('Ashby: general title with a rich description becomes a description-match lead', [byKey('ashby:ramp:70000000-0000-0000-0000-000000000001').lane, /^matched on description, not title \(\d+ signals: /.test(byKey('ashby:ramp:70000000-0000-0000-0000-000000000001').notes || '')], ['7 Description match', true]);
check('description-match Notes name the signals in plain words', (n => [/ai agents/.test(n), /\\/.test(n)])(byKey('ashby:ramp:70000000-0000-0000-0000-000000000001').notes || ''), [true, false]);
check('Greenhouse: list content feeds the description check', byKey('greenhouse:northwind:4800000077').lane, '7 Description match');
check('Greenhouse boards are polled with ?content=true; detection probes are not', [w.calls.includes('https://boards-api.greenhouse.io/v1/boards/northwind/jobs?content=true'), w.calls.some(u => /\/boards\/(detectco|wrongname)\/jobs\?content=true$/.test(u))], [true, false]);
check('company boilerplate alone (3 signals) does not make a lead', !!byKey('ashby:ramp:70000000-0000-0000-0000-000000000002').key, false);
check('an excluded title never uses its description', !!byKey('ashby:ramp:70000000-0000-0000-0000-000000000003').key, false);
check('new title terms: implementation manager, technical program manager, automation operations', ['4', '5', '6'].map(n => byKey('ashby:ramp:70000000-0000-0000-0000-00000000000' + n).lane), ['5 Adjacent', '5 Adjacent', '3 AI building']);
const M = w.sheet('Discovery Misses');
check('Discovery Misses tab created with its header, the seven known misses and the three from 2026-12-02', [M.getRange(1, 1, 1, 10).getValues()[0][6], M.rows().length, M.rows().map(r => r[1]).join(',')],
  ['Why Missed', 10, 'Company A,Company B,Company C,Company D,Company E,Company F,Company G,Company H,Company I,Company J']);
M.getRange(12, 1, 1, 10).setValues([['2026-11-29', 'Example Co', 'Some Role', 'LinkedIn', '', '', '', '', '', 'Open']]);
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('Misses are seeded once; rows added later are kept', [M.rows().length, M.rows()[10][1]], [11, 'Example Co']);
check('rerun adds no duplicate leads', new Set(leads(w).map(l => l.key)).size, leads(w).length);
// Description matches are capped per run; the rest wait for the next poll.
w = seedWorld();
overrides['https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true'] = () => ({ code: 200, body: ashCov });
w.JD._t.CFG.DESC_MAX_PER_RUN = 1;
const capSummary = w.JD.run();
w.JD._t.CFG.DESC_MAX_PER_RUN = 30;
check('description matches capped per run and reported in the summary', [leads(w).filter(l => l.lane === '7 Description match').length, /1 matched on description, 1 description matches left for the next poll/.test(capSummary)], [1, true]);
overrides = {};
// An existing Discovery Terms tab from the previous version is migrated once.
w = seedWorld();
const Tm = w.sheet('Discovery Terms');
Tm.getRange(1, 1, 5, 4).setValues([['Type', 'Lane', 'Phrase', 'Enabled'], ['Include', 2, 'product operations', 'Yes'], ['Include', 5, 'technical program manager', 'No'], ['Exclude', '', 'partnerships', 'Yes'], ['Exclude', '', 'administrator', 'Yes']]);
w.props.JD_TERMS_VERSION = '2';
w.JD.run();
const termRow = (type, phrase) => (Tm.rows().find(r => r[0] === type && r[2] === phrase) || [])[3];
check('migration: technical program manager switched on; plain partnerships and administrator exclusions switched off',
  [termRow('Include', 'technical program manager'), termRow('Exclude', 'partnerships'), termRow('Exclude', 'administrator')], ['Yes', 'No', 'No']);
check('migration: replacement patterns and Signal rows added', [Tm.rows().some(r => r[0] === 'Exclude' && /data partnerships/.test(r[2])), Tm.rows().filter(r => r[0] === 'Signal').length > 10], [true, true]);
Tm.data.forEach((r, i) => { if (i && r[2] === 'technical program manager') r[3] = 'No'; });
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('migration runs once: a row you change back afterwards stays as you left it', termRow('Include', 'technical program manager'), 'No');

// ---------- 11h. Snapshot, queue and coverage fixes (2026-12-02.1) ----------
console.log('\n=== 2026-12-02.1: Workable details, Workday, empty boards, release boards, stored posting text, Review Priority ===');
const rawLead = (w, key) => w.sheet('Discovery Leads').rows().find(r => String(r[10]).toLowerCase() === key) || [];
const addCompany = (w, row) => { const C = w.sheet('Discovery Companies'); C.getRange(C.getLastRow() + 1, 1, 1, 10).setValues([row.concat(Array(10).fill('')).slice(0, 10)]); };

// Workable: matching jobs get one v2 detail call for pay and description.
w = seedWorld();
w.props.JD_FIX_WORKABLE_1 = '1';      // keep the one-time Workable cleanup (2026-11-21.1) out of this case
const wkPlus = clone(workable);
wkPlus.jobs.push(Object.assign(clone(workable.jobs[0]), { title: 'Product Operations Lead', shortcode: 'NEW1234567', telecommuting: true, country: 'United States', city: '', state: '', url: 'https://apply.workable.com/j/NEW1234567', locations: [] }));
overrides['https://apply.workable.com/api/v1/widget/accounts/huggingface'] = () => ({ code: 200, body: wkPlus });
const wkDetail = { shortcode: 'NEW1234567', title: 'Product Operations Lead', workplace: 'remote', salary_from: 170000, salary_to: 225000, salary_currency_iso_code: 'USD', salary_frequency: 'year',
  description: '<p>Own the product operations system: intake, taxonomy and escalations.</p>', requirements: '<p>6+ years in operations.</p>', benefits: '<p>Equity.</p>' };
overrides['https://apply.workable.com/api/v2/accounts/huggingface/jobs/NEW1234567'] = () => ({ code: 200, body: wkDetail });
w.JD.run();
let wl = rawLead(w, 'workable:huggingface:new1234567');
check('Workable lead gets pay and description from the job detail', [wl[6], /intake, taxonomy/.test(wl[16]), /Pay not published/.test(wl[15])], ['$170,000–$225,000', true, false]);
check('new leads carry Last Seen and Review Priority', [wl[17] instanceof Date, typeof wl[18], wl[18] > 0], [true, 'number', true]);
check('Discovery Leads header gains Last Seen and Review Priority at the end', w.sheet('Discovery Leads').getRange(1, 17, 1, 3).getValues()[0], ['Description', 'Last Seen', 'Review Priority']);
overrides = {};

// Workday: a few searches (POST), title screen, one detail call per match, location and pay checked after the detail.
w = seedWorld();
addCompany(w, ['Example Health', 'workday', 'examplehealth/wd1/Careers', 'Active', '', '', '', 0, 'seed', '']);
w.sheet('Job Alerts Review').getRange(3, 1, 1, 6).setValues([['Example Health', 'Product Operations Lead', 'Remote', '', '', 'Key: workday:examplehealth:R-300004']]);
w.sheet('Applications').getRange(11, 1, 1, 15).setValues([['APP-3', '', 'Example Motors', 'Technical Product Operations Manager', '', '', 'Open', '', '', '', '', '', '', '', 'https://examplemotors.wd5.myworkdayjobs.com/Careers/job/Sunnyvale-California-United-States-of-America/Senior-Technical-Product-Operations-Manager_JR-202602596']]);
const wdSearches = [];
const wdPost = (title, id, loc) => ({ title, externalPath: '/job/' + loc.replace(/\W+/g, '-') + '/' + title.replace(/\W+/g, '-') + '_' + id, locationsText: loc, postedOn: 'Posted Today', bulletFields: [id] });
const wdSM = wdPost('Senior Manager, Product Operations', 'R-300001', 'United States - Remote');
let wdRoutesOn = true;
routes['https://examplehealth.wd1.myworkdayjobs.com/wday/cxs/examplehealth/Careers/jobs'] = req => {
  const b = JSON.parse(req.payload || '{}'); wdSearches.push([req.method, b.searchText, b.offset, b.limit]);
  if (!wdRoutesOn) return { code: 200, body: { total: 0, jobPostings: [] } };
  if (b.searchText === 'operations') return { code: 200, body: { total: 4, jobPostings: [wdSM, wdPost('Manufacturing Operations Associate', 'R-300002', 'Juncos'), wdPost('Director, Support Operations', 'R-300003', '2 Locations'), wdPost('Product Operations Lead', 'R-300004', 'United States - Remote')] } };
  if (b.searchText === 'automation') return { code: 200, body: { total: 1, jobPostings: [wdSM] } };
  return { code: 200, body: { total: 0, jobPostings: [] } };
};
routes['https://examplehealth.wd1.myworkdayjobs.com/wday/cxs/examplehealth/Careers' + wdSM.externalPath] = () => ({ code: 200, body: { jobPostingInfo: { title: wdSM.title, jobReqId: 'R-300001', location: 'United States - Remote', timeType: 'Full time', startDate: '2026-11-15', country: { descriptor: 'United States of America' }, jobDescription: '<p>Own product operations.</p><p>SALARY RANGE: 188,054.85USD - 254,427.15 USD</p>' } } });
routes['https://examplehealth.wd1.myworkdayjobs.com/wday/cxs/examplehealth/Careers' + wdPost('Director, Support Operations', 'R-300003', '2 Locations').externalPath] = () => ({ code: 200, body: { jobPostingInfo: { title: 'Director, Support Operations', jobReqId: 'R-300003', location: 'Thousand Oaks, California', additionalLocations: ['Toronto, Ontario'], timeType: 'Full time', jobDescription: '<p>Onsite.</p>' } } });
console.log('  ' + w.JD.run());
const wdl = rawLead(w, 'workday:examplehealth:r-300001');
check('Workday lead: key uses the tenant, source names the site, pay read from "USD" text', [wdl[8], wdl[5], /254,427/.test(wdl[6]), /Own product operations/.test(wdl[16])], ['workday/examplehealth/wd1/careers', 'remote-us', true, true]);
check('Workday: excluded title, onsite-outside-Michigan detail and a key already in the tracker make no lead', ['r-300002', 'r-300003', 'r-300004'].map(id => !!rawLead(w, 'workday:examplehealth:' + id)[0]), [false, false, false]);
check('Workday: all five searches sent as POST with offset 0 and 20 per page', wdSearches.filter(s => s[2] === 0).map(s => s[0] + ' ' + s[1] + ' ' + s[3]).sort(),
  ['post AI 20', 'post automation 20', 'post operations 20', 'post product manager 20', 'post program manager 20']);
check('Workday: postings found by two searches counted once; one match kept after details', (c => [c.open, c.match, /^Workday: 4 postings/.test(c.notes)])(company(w, 'Example Health')), [4, 1, true]);
check('Workday board learned from an Applications link', (c => c && [c.ats, c.token, c.status, c.src])(company(w, 'Example Motors')), ['workday', 'examplemotors/wd5/Careers', 'Active', 'tracker link']);
wdRoutesOn = false;
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('Workday leads are never marked Removed by a search that misses them', rawLead(w, 'workday:examplehealth:r-300001')[11], 'Yes');
delete routes['https://examplehealth.wd1.myworkdayjobs.com/wday/cxs/examplehealth/Careers/jobs'];

// A board that stays empty is detected again (the company may have changed job systems).
w = seedWorld();
addCompany(w, ['Empty Co', 'greenhouse', 'emptyco', 'Active', '', '', '', 0, 'seed', '']);
const emptyAfter = w.JD._t.CFG.EMPTY_BOARD_RECHECK_AFTER;
check('empty boards are re-detected after about a week of empty polls', emptyAfter, 7);
w.JD._t.CFG.EMPTY_BOARD_RECHECK_AFTER = 3;      // shortened for this case
routes['https://boards-api.greenhouse.io/v1/boards/emptyco/jobs'] = () => ({ code: 200, body: { jobs: [], meta: { total: 0 } } });
routes['https://api.ashbyhq.com/posting-api/job-board/emptyco'] = () => ({ code: 200, body: { jobs: [{ id: 'e1', title: 'Support Operations Lead', isListed: true }] } });
w.JD.run();
check('empty board: first empty poll noted', company(w, 'Empty Co').notes, 'Empty on 1 check in a row.');
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('empty board: second empty poll counted', company(w, 'Empty Co').notes, 'Empty on 2 checks in a row.');
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('empty board: third empty poll sends it back to detection, which finds the new board', (c => [c.ats, c.token, c.status, /^Moved from greenhouse\/emptyco/.test(c.notes)])(company(w, 'Empty Co')), ['ashby', 'emptyco', 'Active', true]);
addCompany(w, ['Still Empty', 'greenhouse', 'stillempty', 'Active', '', '', '', 0, 'seed', 'Empty on 2 checks in a row.']);
addCompany(w, ['Empty Recruitee', 'recruitee', 'emptyrc', 'Active', '', '', '', 0, 'seed', 'Empty on 2 checks in a row.']);
routes['https://boards-api.greenhouse.io/v1/boards/stillempty/jobs'] = () => ({ code: 200, body: { jobs: [], meta: { total: 0 } } });
routes['https://emptyrc.recruitee.com/api/offers/'] = () => ({ code: 200, body: { offers: [] } });
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('empty board with no other board: detection keeps the old board', (c => [c.ats, c.token, c.status, /none with open jobs, so kept greenhouse\/stillempty/.test(c.notes)])(company(w, 'Still Empty')), ['greenhouse', 'stillempty', 'Active', true]);
check('empty Recruitee board is not sent to detection (detection cannot find Recruitee boards)', (c => [c.ats, c.status, c.notes])(company(w, 'Empty Recruitee')), ['recruitee', 'Active', 'Empty on 3 checks in a row.']);
w.JD._t.CFG.EMPTY_BOARD_RECHECK_AFTER = emptyAfter;

// A tracker link to a different board replaces a known board that has no open jobs.
w = seedWorld();
addCompany(w, ['Moved Co', 'greenhouse', 'movedco', 'Active', '', 0, 0, 0, 'seed', 'Empty on 3 checks in a row.']);
addCompany(w, ['Quiet Co', 'greenhouse', 'quietco', 'Active', '', 0, 0, 0, 'seed', '']);
w.sheet('Applications').getRange(11, 1, 2, 15).setValues([['APP-4', '', 'Moved Co', 'Ops Lead', '', '', 'Open', '', '', '', '', '', '', '', 'https://jobs.ashbyhq.com/movedco-new/12345678-1234-1234-1234-123456789012'],
  ['APP-5', '', 'Quiet Co', 'Ops Lead', '', '', 'Open', '', '', '', '', '', '', '', 'https://jobs.ashbyhq.com/quietco-other/12345678-1234-1234-1234-123456789013']]);
w.JD.run();
check('harvest replaces a board empty on 3+ polls by the one a link shows (and polls it in the same run)', (c => [c.ats, c.token, c.fail])(company(w, 'Moved Co')), ['ashby', 'movedco-new', 1]);
check('harvest keeps a board that shows no jobs once (not yet known to be empty for a while)', (c => [c.ats, c.token])(company(w, 'Quiet Co')), ['greenhouse', 'quietco']);

// Release boards: Company H on Ashby, Example Health and Example Motors on Workday; applied once; a board with open jobs is kept.
w = makeWorld(router);
w.sheet('Discovery Companies').getRange(1, 1, 3, 10).setValues([['Company', 'ATS', 'Token', 'Status', 'Last Checked', 'Open Jobs', 'Matching Jobs', 'Failures', 'Source', 'Script Notes'],
  ['Company H', 'greenhouse', 'trmlabs', 'Active', '', 0, 0, 0, 'seed', ''], ['Example Health', '', '', 'Not found', '', '', '', 0, 'seed', '']]);
w.JD.run();
check('release boards: Company H moved to Ashby, Example Health set to Workday, Example Motors added', [company(w, 'Company H'), company(w, 'Example Health'), company(w, 'Example Motors')].map(c => c && c.ats + '/' + c.token),
  ['ashby/company-h', 'workday/examplehealth/wd1/Careers', 'workday/examplemotors/wd5/Careers']);
check('release boards recorded once', w.props.JD_SEED_BOARDS_VERSION, '1');
w.sheet('Discovery Companies').getRange(2, 2, 1, 2).setValues([['greenhouse', 'trmlabs']]);
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('release boards are not applied again after you change a row', company(w, 'Company H').token, 'trmlabs');
w = makeWorld(router);
w.sheet('Discovery Companies').getRange(1, 1, 2, 10).setValues([['Company', 'ATS', 'Token', 'Status', 'Last Checked', 'Open Jobs', 'Matching Jobs', 'Failures', 'Source', 'Script Notes'], ['Company H', 'greenhouse', 'trmlabs', 'Active', '', 12, 1, 0, 'seed', '']]);
w.JD.run();
check('release boards keep a board that has open jobs', company(w, 'Company H').token, 'trmlabs');

// Stored posting text: captured leads on readable boards get their text, pay and Last Seen; gone postings are marked Removed.
w = seedWorld();
w.JD.run();
w.setTime(w.now() + 3600e3); w.JD.run();      // boards found late in the first run are polled here
const LD = w.sheet('Discovery Leads');
const ab1 = ashby.jobs[1];
const mk = (key, src, url, status, seen, pay) => { const r = Array(19).fill(''); r[0] = new Date(w.now()); r[1] = '2 Product Ops'; r[2] = 'X'; r[3] = 'Product Operations Lead'; r[6] = pay || ''; r[8] = src; r[9] = url; r[10] = key; r[11] = 'Yes'; r[12] = status; r[17] = seen || ''; return r; };
const extraRows = [
  mk('ashby:ramp:' + ab1.id, 'feed:web/google', 'https://jobs.ashbyhq.com/ramp/' + ab1.id, 'New'),
  mk('lever:palantir:99999999-0000-0000-0000-000000000000', 'feed:gmail/indeed', 'https://jobs.lever.co/palantir/99999999-0000-0000-0000-000000000000', 'New'),
  mk('workable:huggingface:old1234567', 'workable/huggingface', 'https://apply.workable.com/j/OLD1234567', 'New'),
  mk('greenhouse:northwind:4999999999', 'greenhouse/northwind', 'https://job-boards.greenhouse.io/northwind/jobs/4999999999', 'New'),
  mk('ashby:ramp:' + ashby.jobs[2].id, 'feed:web/google', 'https://jobs.ashbyhq.com/ramp/' + ashby.jobs[2].id, 'New', new Date(w.now())),
  mk('greenhouse:initech:8888888', 'feed:web/google', 'https://job-boards.greenhouse.io/initech/jobs/8888888', 'Passed'),
  mk('url:https://example.com/jobs/1', 'feed:web/google', 'https://example.com/jobs/1', 'New'),
  mk('recruitee:bunq:business-systems-lead', 'feed:web/google', 'https://bunq.recruitee.com/o/business-systems-lead', 'New')
];
LD.getRange(LD.getLastRow() + 1, 1, extraRows.length, 19).setValues(extraRows);
overrides['https://apply.workable.com/api/v2/accounts/huggingface/jobs/OLD1234567'] = () => ({ code: 200, body: Object.assign(clone(wkDetail), { shortcode: 'OLD1234567', salary_from: 160000, salary_to: 190000 }) });
const before = w.calls.length;
w.setTime(w.now() + 3600e3);
console.log('  ' + w.JD.run());
const ecalls = w.calls.slice(before);
const e1 = rawLead(w, ('ashby:ramp:' + ab1.id).toLowerCase()), e2 = rawLead(w, 'lever:palantir:99999999-0000-0000-0000-000000000000'), e3 = rawLead(w, 'workable:huggingface:old1234567');
check('stored text: Ashby lead from the web search gets its description and pay from the board', [e1[16].length > 100, e1[6], e1[17] instanceof Date], [true, '$189K - $330K', true]);
check('stored text: one miss does not remove a posting', e2[11], 'Yes');
check('stored text: an older Workable lead gets pay and description; its priority is recomputed', [e3[6], /intake, taxonomy/.test(e3[16]), typeof e3[18]], ['$160,000–$190,000', true, 'number']);
check('stored text: board leads, fresh leads, decided leads and non-board links are not fetched',
  [/northwind\/jobs\/4999999999/, new RegExp(ashby.jobs[2].id), /initech\/jobs\/8888888/, /example\.com/].map(re => ecalls.some(u => re.test(u))), [false, false, false, false]);
check('stored text: only the queued-text check ran this hour (no board polls)', ecalls.every(u => /ashbyhq\.com\/posting-api\/job-board\/ramp|api\.lever\.co\/v0\/postings\/palantir\/|api\/v2\/accounts\/huggingface|bunq\.recruitee\.com\/api\/offers/.test(u)), true);
check('stored text: a Recruitee link (offer slug) is matched to the board\'s numbered offer, not marked Removed', (r => [r[11], r[17] instanceof Date])(rawLead(w, 'recruitee:bunq:business-systems-lead')), ['Yes', true]);
check('Review Priority filled for queued rows that lacked one; decided rows left alone', [typeof rawLead(w, 'url:https://example.com/jobs/1')[18], rawLead(w, 'greenhouse:initech:8888888')[18]], ['number', '']);
w.setTime(w.now() + 12 * 3600e3); w.JD.run();
check('stored text: a miss is not confirmed before a day has passed', rawLead(w, 'lever:palantir:99999999-0000-0000-0000-000000000000')[11], 'Yes');
w.setTime(w.now() + 13 * 3600e3); w.JD.run();
check('stored text: a second miss a day later marks the posting Removed', /^Removed/.test(rawLead(w, 'lever:palantir:99999999-0000-0000-0000-000000000000')[11]), true);
overrides = {};

// Review fixes: blank keys, failed detail calls, unlisted Ashby jobs, EU boards, backoff, column room.
w = seedWorld();
w.props.JD_FIX_WORKABLE_1 = '1';
w.JD.run(); w.setTime(w.now() + 3600e3); w.JD.run();
const LD2 = w.sheet('Discovery Leads');
const blank = (url, src) => { const r = Array(19).fill(''); r[0] = new Date(w.now()); r[1] = '2 Product Ops'; r[2] = 'B'; r[3] = 'Product Operations Lead'; r[8] = src; r[9] = url; r[10] = ''; r[11] = 'Yes'; r[12] = 'New'; return r; };
const unlistedId = ashby.jobs[3] ? ashby.jobs[3].id : ashby.jobs[1].id;
const fixRows = [
  blank('https://jobs.lever.co/palantir/77777777-0000-0000-0000-000000000000', 'feed:web/google'),
  blank('https://example.com/a', 'feed:web/google'), blank('https://example.com/b', 'feed:web/google'),
  (r => { r[10] = 'workable:huggingface:fail000001'; r[8] = 'workable/huggingface'; r[9] = 'https://apply.workable.com/j/FAIL000001'; r[6] = ' (details not fetched)'; r[17] = new Date(w.now()); return r; })(blank('', '')),
  (r => { r[10] = 'ashby:ramp:' + unlistedId; r[9] = 'https://jobs.ashbyhq.com/ramp/' + unlistedId; return r; })(blank('', 'feed:gmail/linkedin')),
  (r => { r[10] = 'greenhouse:eucorp:1234'; r[9] = 'https://job-boards.eu.greenhouse.io/eucorp/jobs/1234'; return r; })(blank('', 'feed:web/google')),
  (r => { r[10] = 'lever:flaky:88888888-0000-0000-0000-000000000000'; r[9] = 'https://jobs.lever.co/flaky/88888888-0000-0000-0000-000000000000'; return r; })(blank('', 'feed:web/google')),
  (r => { r[10] = 'workable:huggingface:nopay00001'; r[8] = 'workable/huggingface'; r[9] = 'https://apply.workable.com/j/NOPAY00001'; r[6] = ' (details not fetched)'; r[17] = new Date(w.now()); return r; })(blank('', ''))
];
LD2.getRange(LD2.getLastRow() + 1, 1, fixRows.length, 19).setValues(fixRows);
overrides['https://apply.workable.com/api/v2/accounts/huggingface/jobs/FAIL000001'] = () => ({ code: 200, body: Object.assign(clone(wkDetail), { shortcode: 'FAIL000001' }) });
overrides['https://apply.workable.com/api/v2/accounts/huggingface/jobs/NOPAY00001'] = () => ({ code: 200, body: Object.assign(clone(wkDetail), { shortcode: 'NOPAY00001', salary_from: null, salary_to: null }) });
const unlistedAshby = clone(ashby); unlistedAshby.jobs.forEach(j => { if (j.id === unlistedId) j.isListed = false; });
overrides['https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true'] = () => ({ code: 200, body: unlistedAshby });
let flakyCalls = 0;
routes['https://api.lever.co/v0/postings/flaky/88888888-0000-0000-0000-000000000000'] = () => { flakyCalls++; return { code: 500, body: 'oops' }; };
const fb = w.calls.length;
w.setTime(w.now() + 3600e3); w.JD.run();
const fcalls = w.calls.slice(fb);
check('blank-key rows are never fetched or marked Removed', [fcalls.some(u => /77777777/.test(u)), LD2.rows().filter(r => r[2] === 'B' && !r[10]).map(r => r[11])], [false, ['Yes', 'Yes', 'Yes']]);
check('a Workable lead whose detail call failed is fixed later, even though its board poll saw it recently', (r => [r[6], /intake, taxonomy/.test(r[16])])(rawLead(w, 'workable:huggingface:fail000001')), ['$170,000–$225,000', true]);
check('an unlisted Ashby job is live, not gone', (r => [r[11], r[17] instanceof Date])(rawLead(w, ('ashby:ramp:' + unlistedId).toLowerCase())), ['Yes', true]);
check('EU Greenhouse boards are not checked on the U.S. API', fcalls.some(u => /eucorp/.test(u)), false);
check('a board that gives no clear answer is tried once', flakyCalls, 1);
w.setTime(w.now() + 3600e3); w.JD.run();
check('then it waits (backoff) instead of taking a slot every hour', flakyCalls, 1);
check('a retried Workable job with no posted pay clears its marker and is not fetched again', [rawLead(w, 'workable:huggingface:nopay00001')[6], w.calls.filter(u => /NOPAY00001/.test(u)).length], ['', 1]);
w.setTime(w.now() + 6 * 3600e3); w.JD.run();
check('and is tried again after 6 hours', flakyCalls, 2);
delete routes['https://api.lever.co/v0/postings/flaky/88888888-0000-0000-0000-000000000000'];
overrides = {};
w = seedWorld();
w.sheet('Discovery Leads').maxCols = 17;
w.sheet('Discovery Leads').getRange(1, 1, 1, 17).setValues([w.JD._t.CFG && ['Found', 'Lane', 'Company', 'Title', 'Location', 'Location Check', 'Pay', 'Posted', 'Source', 'Posting URL', 'Key', 'Listed', 'Status', 'Decision', 'Score', 'Notes', 'Description']]);
w.JD.run();
check('a Discovery Leads sheet with only 17 columns gets room for Last Seen and Review Priority', [w.sheet('Discovery Leads').maxCols >= 19, w.sheet('Discovery Leads').getRange(1, 18, 1, 2).getValues()[0]], [true, ['Last Seen', 'Review Priority']]);

// ---------- 12. Company lists ----------
console.log('\n=== Monthly company-list import ===');
w = seedWorld();
w.JD.run();
check('Companies header upgraded with Website', w.sheet('Discovery Companies').getRange(1, 1, 1, 11).getValues()[0][10], 'Website');
const src = n => (company(w, n) || {}).src;
check('YC: hiring, 15+ people, U.S. or remote, active -> added', src('Acme Robotics'), 'list: YC');
check('YC: tiny, Europe-only, acquired, unknown size, already-known -> skipped', ['Tiny Startup', 'Euro Only', 'Sold Co', 'Remote Labs'].map(n => company(w, n)), [null, null, null, null]);
check('YC: existing Ramp row untouched', src('Ramp'), 'seed');
check('Detection uses the website domain first (acmebots), stage 1 only', (c => [c.ats, c.token, c.status])(company(w, 'Acme Robotics')), ['greenhouse', 'acmebots', 'Active']);
check('stage 1 used 6 probes (2 names x 3 boards; Workable only if those miss) for Acme Robotics', w.calls.filter(u => /\/(acmebots|acmerobotics|acme-robotics|acmeroboticshq|acme)(\/|\?|\.|$)/.test(u)).length, 6);
check('Remote In Tech: careers link to a known board -> Active without detection', (c => c && [c.ats, c.token, c.status, c.src])(company(w, 'Board Co')), ['ashby', 'boardco', 'Active', 'list: Remote In Tech']);
check('Remote In Tech: Europe-only and tiny skipped; worldwide GitLab added', [company(w, 'EuroCorp'), company(w, 'TinyCo'), src('GitLab')], [null, null, 'list: Remote In Tech']);
check('Remote In Tech: already-known slug (northwind) not fetched', w.calls.some(u => /src\/companies\/northwind\.md$/.test(u)), false);
const callsAfter = w.calls.length;
w.setTime(w.now() + 21 * 3600e3); w.JD.run();
check('lists not re-imported within 30 days', w.calls.filter((u, i) => i >= callsAfter && /hiring\.json|sitemap\.xml/.test(u)).length, 0);
// Resume: a slow import stops and continues next run.
w = seedWorld();
w.onFetch = reqs => { if (reqs.some(r => /raw\.githubusercontent/.test(r.url))) w.setTime(w.now() + 400e3); };
w.JD._t.CFG.BATCH_SIZE = 2;
w.JD.run();
const cur = w.props.JD_IMPORT_CURSOR_remoteintech;
w.onFetch = null; w.setTime(w.now() + 3600e3); w.JD.run();
w.JD._t.CFG.BATCH_SIZE = 20;
check('Remote In Tech import resumes from its cursor next run', [cur != null, 'JD_IMPORT_CURSOR_remoteintech' in w.props, !!company(w, 'GitLab'), !!company(w, 'Board Co')], [true, false, true, true]);

// ---------- 10. Same Apps Script project as the tracker ----------
if (process.argv[3]) {
  console.log('\n=== Loaded together with the tracker script ===');
  const tracker = fs.readFileSync(process.argv[3], 'utf8');
  let ok = true;
  try { new vm.Script(tracker + '\n' + SRC); } catch (e) { ok = false; console.log(e.message); }
  check('tracker + discovery compile together (no duplicate globals)', ok, true);
  const c2 = vm.createContext({ console });
  vm.runInContext(tracker + '\n' + SRC, c2);
  const trackerGlobals = Object.keys(vm.runInContext('this', c2));
  check('discovery adds only JobDiscovery and jobDiscovery* entry points', trackerGlobals.filter(k => /^(JobDiscovery|jobDiscovery)/.test(k)).sort(),
    ['JobDiscovery', 'jobDiscoveryImportNow', 'jobDiscoveryRemoveTrigger', 'jobDiscoveryRun', 'jobDiscoveryRunTests', 'jobDiscoverySetup']);
}
console.log(`\n${failures ? failures + ' of ' + checks + ' CHECKS FAILED' : 'ALL ' + checks + ' DISCOVERY CHECKS PASSED'}`);
process.exit(failures ? 1 : 0);
