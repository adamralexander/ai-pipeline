/**
 * Job Application Tracker live Gmail refresh.
 * Bound to spreadsheet YOUR_SPREADSHEET_ID.
 *
 * Safety model:
 * - Gmail message ID is the deduplication key.
 * - Decisions (Outcome, Highest Stage, Date Applied, Company, Role) are PROPOSED in Review Queue by
 *   default (APPLICATION_DECISIONS = 'propose'), so the Codex status sync stays the only writer of them.
 * - Handoff: rejection, withdrawal, and submission proposals are written as "Pending decision" /
 *   "Pending application" in Email Events. The Codex status sync applies them and sets that same row to
 *   "Applied by status sync" (or "Needs review"); the next run here settles the Review Queue item.
 * - New applications are PROPOSED in Review Queue unless AUTO_CREATE_APPLICATIONS is true.
 * - A thread or ATS match must agree on employer, role (seniority kept: Senior != Staff), and requisition;
 *   otherwise it goes to Review Queue.
 *   A thread-only match with no employer named must come from a sender already seen on that application.
 * - Boilerplate clauses (scam warnings, sponsorship, EEO, footers) never decide an event, but the rest
 *   of a sentence still counts. Phrases after "if / unless / candidates who" anywhere earlier in the
 *   sentence, and hedged sentences ("a recruiter will reach out to..."), never change stage or outcome.
 * - The whole body is classified (quoted reply history removed); oversized bodies fail closed to review.
 * - Human-owned fields (location, salary, link, notes) are never overwritten.
 * - The 4.5-minute budget covers Gmail collection and processing; runs email you on errors and never
 *   let one bad message block the checkpoint.
 *
 * Classifier 2026-11-16.1. Run runJobTrackerRegressionTests() after any change.
 */

const JOB_TRACKER = Object.freeze({
  SPREADSHEET_ID: 'YOUR_SPREADSHEET_ID',
  TIME_ZONE: 'America/Detroit',
  USER_EMAIL: 'you@example.com',
  // Where failure and "needs attention" emails go. Set to '' to turn notifications off.
  NOTIFY_EMAIL: 'you@example.com',
  MIN_OVERLAP_DAYS: 4,
  MAX_CATCHUP_DAYS: 90,
  MAX_THREADS_PER_RUN: 2000,
  // Apps Script stops personal-account runs at 6 minutes. Stop early, keep the checkpoint, finish next run.
  MAX_RUNTIME_MS: 4.5 * 60 * 1000,
  // After this many failed attempts a message is logged as Failed and sent to Review Queue,
  // so one bad email cannot block the checkpoint forever.
  MAX_MESSAGE_FAILURES: 3,
  // Off by default: new applications are proposed in Review Queue instead of created automatically.
  // When true, only an Application Submitted email with a validated employer AND role can create a row.
  AUTO_CREATE_APPLICATIONS: false,
  // 'propose' (default): Outcome, Highest Stage, Date Applied, Company, and Role changes on existing
  // applications go to Review Queue as "Proposed update" instead of being written. The Codex status sync
  // (or you) stays the only writer of those decisions. Evidence dates (First Contact, Last Employer
  // Activity) and a blank Source are still filled in. 'write': the script writes decisions itself.
  APPLICATION_DECISIONS: 'propose',
  // Bodies longer than this are not classified (fail closed to Review Queue) instead of being cut off.
  MAX_BODY_CHARS: 150000,
  // Gmail collection stops when less than this much of the runtime budget is left, leaving time to write.
  COLLECTION_RESERVE_MS: 90 * 1000,
  CLASSIFIER_VERSION: '2026-11-16.1',
  // The heavy schema repair (headers, validation, formulas, formats) runs only when this changes.
  SCHEMA_VERSION: '2026-11-15.1',
  SHEETS: Object.freeze({
    APPLICATIONS: 'Applications',
    EVENTS: 'Email Events',
    REVIEW: 'Review Queue',
    README: 'Read Me',
  }),
  TENANT_EMPLOYER: Object.freeze({
    northwindglobal: 'Northwind Research',
    examplegitinc: 'Example Git',
    examplesystems: 'Example Systems',
  }),
  DOMAIN_EMPLOYER: Object.freeze({
    'northwind-research.example': 'Northwind Research',
    'recruiting.examplehealthgroup.example': 'Example Health Group',
  }),
});

const APP_COL = Object.freeze({
  ID: 1,
  DATE_APPLIED: 2,
  COMPANY: 3,
  ROLE: 4,
  SOURCE: 5,
  HIGHEST_STAGE: 6,
  OUTCOME: 7,
  CURRENT_STATUS: 8,
  ENGAGEMENT: 9,
  LAST_EMPLOYER_ACTIVITY: 10,
  DAYS_SINCE_ACTIVITY: 11,
  NEXT_FOLLOW_UP: 12,
  LOCATION: 13,
  SALARY: 14,
  LINK: 15,
  NOTES: 16,
  EVIDENCE_MESSAGE_ID: 17,
  RECORD_BASIS: 18,
  REVIEW_FLAGS: 19,
  LEGACY_ROW: 20,
  FIRST_CONTACT: 21,
  OVERRIDE_FIELDS: 22,
});

const EVENT_HEADERS = Object.freeze([
  'Message ID',
  'Email Timestamp',
  'Direction',
  'Event Type',
  'Company',
  'Role',
  'Application ID',
  'Match Status',
  'Match Basis',
  'Sender',
  'Subject',
  'Gmail URL',
  'Thread ID',
  'ATS Tenant',
  'Requisition ID',
  'Classification Reason',
  'Confidence',
  'Classifier Version',
  'Run ID',
  'Status Signal',
  'Employer Activity',
  'Processed At',
]);

/** Run once. Installs one daily trigger and performs the first idempotent refresh. */
function setupJobTrackerAutomation() {
  const handler = 'dailyJobTrackerRefresh';
  ScriptApp.getProjectTriggers()
    .filter(trigger => trigger.getHandlerFunction() === handler)
    .forEach(trigger => ScriptApp.deleteTrigger(trigger));

  ScriptApp.newTrigger(handler)
    .timeBased()
    .atHour(6)
    .nearMinute(15)
    .everyDays(1)
    .inTimezone(JOB_TRACKER.TIME_ZONE)
    .create();

  const spreadsheet = SpreadsheetApp.openById(JOB_TRACKER.SPREADSHEET_ID);
  spreadsheet.setSpreadsheetTimeZone(JOB_TRACKER.TIME_ZONE);
  updateAutomationReadMe_(spreadsheet, true);
  dailyJobTrackerRefresh();
}

/** Daily trigger entry point. Safe to run repeatedly because message IDs are deduplicated. */
function dailyJobTrackerRefresh() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    console.warn('Job tracker refresh skipped: another run holds the script lock.');
    return;
  }

  const startedAt = new Date();
  // One deadline for the whole run: Gmail collection, processing, and final writes.
  const deadline = startedAt.getTime() + JOB_TRACKER.MAX_RUNTIME_MS;
  const runId = Utilities.getUuid();
  const stats = {
    runId,
    messagesExamined: 0,
    eventsWritten: 0,
    applicationsCreated: 0,
    applicationsUpdated: 0,
    reviewItemsCreated: 0,
    proposedApplications: 0,
    proposedUpdates: 0,
    proposalsResolved: 0,
    dismissed: 0,
    failedMessages: 0,
    partial: false,
    remaining: 0,
    warnings: [],
    errors: [],
  };
  let spreadsheet = null;

  try {
    spreadsheet = SpreadsheetApp.openById(JOB_TRACKER.SPREADSHEET_ID);
    spreadsheet.setSpreadsheetTimeZone(JOB_TRACKER.TIME_ZONE);
    const appsSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.APPLICATIONS);
    const eventsSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.EVENTS);
    const reviewSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.REVIEW);
    if (!appsSheet || !eventsSheet || !reviewSheet) {
      throw new Error('Required tracker tabs are missing.');
    }

    checkProjectTimeZone_(stats);
    ensureTrackerSchema_(appsSheet, eventsSheet, reviewSheet, false);
    appsSheet.getRange('B3').setFormula('=TODAY()');

    const state = loadTrackerState_(appsSheet, eventsSheet, reviewSheet);
    stats.proposalsResolved = resolveSatisfiedProposals_(reviewSheet, eventsSheet, state);

    const searchResult = findCandidateMessages_(deadline - JOB_TRACKER.COLLECTION_RESERVE_MS);
    const messages = searchResult.messages;
    stats.messagesExamined = messages.length;
    stats.coverageStart = searchResult.coverageStart;
    stats.searchTruncated = searchResult.truncated;
    if (searchResult.truncated) {
      // Unseen mail may exist past the cap, so this blocks the checkpoint.
      stats.errors.push(`Gmail search reached the ${JOB_TRACKER.MAX_THREADS_PER_RUN}-thread safety cap; manual replay is required.`);
    }
    if (searchResult.collectionStopped) {
      // Collected mail is still processed; the checkpoint is held so the rest is picked up next run.
      stats.partial = true;
      stats.warnings.push('Gmail collection stopped at the time limit; the remaining mail will be collected next run.');
    }
    if (searchResult.coverageLimited) {
      // A warning, not an error: the 90 days that were available were scanned, so the checkpoint can advance.
      stats.warnings.push(`Catch-up coverage was capped at ${JOB_TRACKER.MAX_CATCHUP_DAYS} days; older mail was not scanned. Replay manually if needed.`);
    }

    const failureCounts = loadFailureCounts_();
    for (let index = 0; index < messages.length; index += 1) {
      if (Date.now() > deadline) {
        stats.partial = true;
        stats.remaining = messages.length - index;
        break;
      }
      const message = messages[index];
      let messageId = '';
      try {
        messageId = message.getId();
        if (state.messageIds.has(messageId)) continue;
        processMessage_(message, runId, state, stats, appsSheet, eventsSheet, reviewSheet);
        delete failureCounts[messageId];
      } catch (error) {
        const text = errorText_(error);
        if (messageId && recordMessageFailure_(failureCounts, messageId, message, text, runId, state, eventsSheet, reviewSheet)) {
          stats.failedMessages += 1;
          stats.eventsWritten += 1;
          stats.reviewItemsCreated += 1;
          stats.warnings.push(`Message ${messageId} failed ${JOB_TRACKER.MAX_MESSAGE_FAILURES} times and was sent to Review Queue: ${text}`);
        } else {
          stats.errors.push(messageId ? `${messageId}: ${text}` : text);
        }
      }
    }
    saveFailureCounts_(failureCounts);

    sortApplicationsByDate_(appsSheet);
    appendRunLog_(spreadsheet, stats, startedAt);
    if (!stats.errors.length && !stats.partial) {
      // Use the start time so mail that arrived during the run is still inside the next window.
      PropertiesService.getScriptProperties().setProperty('LAST_SUCCESSFUL_RUN', startedAt.toISOString());
    }
  } catch (error) {
    stats.errors.push(`Run failed: ${errorText_(error)}`);
    try {
      if (spreadsheet) appendRunLog_(spreadsheet, stats, startedAt);
    } catch (ignored) {
      // The notification below still reports the failure.
    }
    throw error;
  } finally {
    notifyIfNeeded_(stats);
    lock.releaseLock();
  }
}

/** Keep complete application rows ordered by Date Applied, then permanent Application ID. */
function sortApplicationsByDate_(sheet) {
  const rowCount = Math.max(0, sheet.getLastRow() - 8);
  if (rowCount < 2) return;
  sheet.getRange(9, 1, rowCount, APP_COL.OVERRIDE_FIELDS).sort([
    { column: APP_COL.DATE_APPLIED, ascending: true },
    { column: APP_COL.ID, ascending: true },
  ]);
}

/** One-time, idempotent repair for confirmed messages missed before classifier 2026-10-21.1. */
function repairKnownMissedApplications() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;

  const startedAt = new Date();
  const runId = Utilities.getUuid();
  const stats = {
    runId,
    runType: 'Known miss repair',
    messagesExamined: 0,
    eventsWritten: 0,
    applicationsCreated: 0,
    applicationsUpdated: 0,
    reviewItemsCreated: 0,
    dismissed: 0,
    errors: [],
  };

  try {
    const spreadsheet = SpreadsheetApp.openById(JOB_TRACKER.SPREADSHEET_ID);
    const appsSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.APPLICATIONS);
    const eventsSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.EVENTS);
    const reviewSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.REVIEW);
    ensureTrackerSchema_(appsSheet, eventsSheet, reviewSheet);
    const state = loadTrackerState_(appsSheet, eventsSheet, reviewSheet);
    const eventRows = new Map();
    if (eventsSheet.getLastRow() > 5) {
      eventsSheet.getRange(6, 1, eventsSheet.getLastRow() - 5, 1).getValues()
        .forEach((row, index) => eventRows.set(String(row[0] || ''), index + 6));
    }

    [
      { messageId: '1a15639168fa55ac', expectedType: 'Application Submitted' },
      { messageId: '1a15c2bedf120de3', expectedType: 'Noise' },
    ].forEach(item => {
      const message = GmailApp.getMessageById(item.messageId);
      if (!message) throw new Error(`Known repair message not found: ${item.messageId}`);
      const parsed = parseMessage_(message, runId);
      stats.messagesExamined += 1;
      if (parsed.eventType !== item.expectedType) {
        throw new Error(`${item.messageId}: expected ${item.expectedType}, got ${parsed.eventType}`);
      }

      let matchStatus = 'Dismissed';
      let matchBasis = parsed.reason;
      let reviewStatus = 'Dismissed';
      let reviewNote = 'Candidate-account setup message; not a job-lifecycle event.';
      if (parsed.eventType === 'Application Submitted') {
        if (!parsed.company) throw new Error(`${item.messageId}: employer was not resolved.`);
        let application = state.evidenceToApplication.has(parsed.messageId)
          ? state.applicationById.get(state.evidenceToApplication.get(parsed.messageId))
          : null;
        if (!application) {
          application = createApplication_(appsSheet, parsed, state);
          stats.applicationsCreated += 1;
          matchStatus = 'Created';
        } else {
          matchStatus = 'Matched';
          if (
            parsed.source &&
            parsed.source !== application.source &&
            canAutomateField_(application, 'Source')
          ) {
            appsSheet.getRange(application.row, APP_COL.SOURCE).setValue(parsed.source);
            application.source = parsed.source;
            stats.applicationsUpdated += 1;
          }
        }
        parsed.applicationId = application.id;
        matchBasis = 'Recovered after classifier repair';
        reviewStatus = 'Resolved';
        reviewNote = 'Resolved after parser repair; the confirmed application was recovered.';
      } else {
        parsed.company = '';
        parsed.role = '';
        parsed.applicationId = '';
        stats.dismissed += 1;
      }

      const eventRow = eventRows.get(parsed.messageId);
      if (eventRow) {
        rewriteEventRow_(eventsSheet, eventRow, parsed, matchStatus, matchBasis, runId);
      } else {
        appendEvent_(eventsSheet, parsed, matchStatus, matchBasis, runId);
        stats.eventsWritten += 1;
      }
      resolveReviewMessage_(
        reviewSheet,
        parsed.messageId,
        parsed.company,
        parsed.role,
        reviewNote,
        reviewStatus
      );
    });

    appendRunLog_(spreadsheet, stats, startedAt);
  } catch (error) {
    stats.errors.push(String(error && error.message ? error.message : error));
    throw error;
  } finally {
    lock.releaseLock();
  }
}

function rewriteEventRow_(sheet, row, parsed, matchStatus, matchBasis, runId) {
  const values = sheet.getRange(row, 1, 1, EVENT_HEADERS.length).getValues()[0];
  values[3] = parsed.eventType;
  values[4] = parsed.company;
  values[5] = parsed.role;
  values[6] = parsed.applicationId;
  values[7] = matchStatus;
  values[8] = matchBasis;
  values[15] = parsed.reason;
  values[16] = parsed.confidence;
  values[17] = parsed.classifierVersion;
  values[18] = runId;
  values[19] = parsed.statusSignal ? 'Yes' : 'No';
  values[20] = parsed.employerActivity ? 'Yes' : 'No';
  values[21] = new Date();
  sheet.getRange(row, 1, 1, EVENT_HEADERS.length).setValues([values]);
  sheet.getRange(row, 2).setNumberFormat('mm/dd/yy hh:mm');
  sheet.getRange(row, 22).setNumberFormat('mm/dd/yy hh:mm');
}

function resolveReviewMessage_(sheet, messageId, company, role, note, status) {
  if (sheet.getLastRow() <= 5) return false;
  const messageIds = sheet.getRange(6, 7, sheet.getLastRow() - 5, 1).getValues().flat();
  const index = messageIds.findIndex(value => String(value || '') === messageId);
  if (index < 0) return false;
  const row = index + 6;
  sheet.getRange(row, 5, 1, 6).setValues([[
    company || 'Unknown',
    role || '',
    messageId,
    note,
    'No further action.',
    status,
  ]]);
  return true;
}

/**
 * Collects candidate messages. Stops paging when the collection deadline passes, so the runtime
 * budget covers Gmail too; collectionStopped tells the caller to hold the checkpoint.
 * A message whose date or ID cannot be read is still collected (dated now) so the per-message
 * failure counter can retire it instead of failing the whole run.
 */
function findCandidateMessages_(collectionDeadline) {
  const now = new Date();
  const properties = PropertiesService.getScriptProperties();
  const lastRunText = properties.getProperty('LAST_SUCCESSFUL_RUN');
  const lastRun = lastRunText ? new Date(lastRunText) : null;
  const minimumOverlap = new Date(now.getTime() - JOB_TRACKER.MIN_OVERLAP_DAYS * 86400000);
  const catchupFloor = new Date(now.getTime() - JOB_TRACKER.MAX_CATCHUP_DAYS * 86400000);
  let desiredStart = minimumOverlap;
  if (lastRun && !isNaN(lastRun.getTime())) {
    desiredStart = new Date(Math.min(
      minimumOverlap.getTime(),
      lastRun.getTime() - 2 * 86400000
    ));
  }
  const coverageLimited = desiredStart < catchupFloor;
  const after = coverageLimited ? catchupFloor : desiredStart;
  const afterEpoch = Math.floor(after.getTime() / 1000);
  const query = buildCandidateQuery_(afterEpoch);
  const deadline = collectionDeadline || Number.POSITIVE_INFINITY;

  const messages = [];
  let truncated = false;
  let collectionStopped = false;
  let unreadable = 0;
  for (let start = 0; start < JOB_TRACKER.MAX_THREADS_PER_RUN; start += 100) {
    if (Date.now() > deadline) {
      collectionStopped = true;
      break;
    }
    const threads = GmailApp.search(query, start, 100);
    for (const thread of threads) {
      if (Date.now() > deadline) {
        collectionStopped = true;
        break;
      }
      try {
        thread.getMessages().forEach(message => messages.push(message));
      } catch (error) {
        unreadable += 1;
      }
    }
    if (collectionStopped || threads.length < 100) break;
    if (start + 100 >= JOB_TRACKER.MAX_THREADS_PER_RUN) truncated = true;
  }

  const byId = new Map();
  const dates = new Map();
  messages.forEach(message => {
    let id = '';
    try {
      id = message.getId();
    } catch (error) {
      unreadable += 1;
      return;
    }
    let date = null;
    try {
      date = message.getDate();
    } catch (error) {
      date = null;
    }
    if (date && date < after) return;
    byId.set(id, message);
    dates.set(id, date ? date.getTime() : now.getTime());
  });
  return {
    messages: Array.from(byId.entries())
      .sort((a, b) => dates.get(a[0]) - dates.get(b[0]))
      .map(entry => entry[1]),
    coverageStart: after,
    coverageLimited,
    truncated,
    collectionStopped,
    unreadable,
  };
}

function loadTrackerState_(appsSheet, eventsSheet, reviewSheet) {
  const appLastRow = Math.max(appsSheet.getLastRow(), 8);
  const appValues = appLastRow > 8
    ? appsSheet.getRange(9, 1, appLastRow - 8, APP_COL.OVERRIDE_FIELDS).getValues()
    : [];
  const applications = appValues
    .map((row, index) => ({
      row: index + 9,
      id: String(row[0] || ''),
      dateApplied: row[1],
      company: String(row[2] || ''),
      role: String(row[3] || ''),
      source: String(row[4] || ''),
      highestStage: String(row[5] || ''),
      outcome: String(row[6] || ''),
      lastEmployerActivity: row[9],
      evidenceMessageId: String(row[16] || ''),
      firstContact: row[20],
      overrides: parseOverrideFields_(row[21]),
      firstEventAt: null,
      latestStatusAt: null,
    }))
    .filter(app => app.id);
  const applicationById = new Map(applications.map(app => [app.id, app]));

  const eventsLastRow = Math.max(eventsSheet.getLastRow(), 5);
  const eventValues = eventsLastRow > 5
    ? eventsSheet.getRange(6, 1, eventsLastRow - 5, EVENT_HEADERS.length).getValues()
    : [];
  const messageIds = new Set();
  const threadToApplications = new Map();
  const tenantReqToApplications = new Map();
  const evidenceToApplication = new Map();
  const appSenders = new Map();
  // Email Events row for each Gmail message ID: used by the Codex handoff (Pending decision, etc.).
  const eventRowByMessageId = new Map();
  // Requisition IDs seen on each application's emails; a different requisition means a different job.
  const appRequisitions = new Map();
  eventValues.forEach((row, index) => {
    const messageId = String(row[0] || '');
    const applicationId = String(row[6] || '');
    const sender = String(row[9] || '');
    const threadId = String(row[12] || '');
    const tenant = String(row[13] || '');
    const requisitionId = String(row[14] || '');
    if (messageId) {
      messageIds.add(messageId);
      eventRowByMessageId.set(messageId, {
        row: index + 6,
        eventType: String(row[3] || ''),
        applicationId,
        matchStatus: String(row[7] || ''),
      });
    }
    if (threadId && applicationId) addMapSet_(threadToApplications, threadId, applicationId);
    if (tenant && requisitionId && applicationId) {
      addMapSet_(tenantReqToApplications, `${tenant}|${requisitionId}`, applicationId);
    }
    if (sender && applicationId) {
      addMapSet_(appSenders, applicationId, emailAddress_(sender).toLowerCase());
    }
    if (requisitionId && applicationId) addMapSet_(appRequisitions, applicationId, requisitionId);
    const app = applicationById.get(applicationId);
    const eventAt = validDate_(row[1]);
    if (app && eventAt) {
      if (!app.firstEventAt || eventAt < app.firstEventAt) app.firstEventAt = eventAt;
      if (isStatusSignalEvent_(String(row[3] || ''))) {
        if (!app.latestStatusAt || eventAt > app.latestStatusAt) app.latestStatusAt = eventAt;
      }
    }
  });
  applications.forEach(app => {
    if (app.evidenceMessageId) evidenceToApplication.set(app.evidenceMessageId, app.id);
  });

  const reviewLastRow = Math.max(reviewSheet.getLastRow(), 5);
  const reviewValues = reviewLastRow > 5
    ? reviewSheet.getRange(6, 1, reviewLastRow - 5, 10).getValues()
    : [];
  const reviewIds = reviewValues.map(row => row[0]);
  const reviewMessageIds = new Set(reviewValues.map(row => String(row[6] || '')).filter(Boolean));

  return {
    applications,
    applicationById,
    messageIds,
    reviewMessageIds,
    threadToApplications,
    tenantReqToApplications,
    evidenceToApplication,
    appSenders,
    appRequisitions,
    eventRowByMessageId,
    nextApplicationNumber: nextNumber_(applications.map(app => app.id)),
    nextReviewNumber: nextNumber_(reviewIds),
  };
}

function parseMessage_(message, runId) {
  const messageId = message.getId();
  const threadId = message.getThread().getId();
  const analysis = analyzeText_(
    message.getSubject(),
    String(message.getFrom() || ''),
    safePlainBody_(message)
  );
  const emailTimestamp = message.getDate();
  const eventType = analysis.classification.eventType;

  return {
    messageId,
    threadId,
    emailTimestamp,
    emailDate: dateOnly_(emailTimestamp),
    dateApplied: eventType === 'Application Submitted' ? dateOnly_(emailTimestamp) : '',
    direction: analysis.direction,
    eventType,
    statusSignal: analysis.classification.statusSignal,
    employerActivity: analysis.classification.employerActivity,
    company: analysis.company,
    role: analysis.role,
    bodyKey: analysis.bodyKey,
    applicationId: '',
    sender: analysis.sender,
    subject: analysis.subject,
    gmailUrl: `https://mail.google.com/mail/u/0/#all/${messageId}`,
    tenant: analysis.tenant,
    requisitionId: analysis.requisitionId,
    source: analysis.source,
    confidence: analysis.confidence,
    classifierVersion: JOB_TRACKER.CLASSIFIER_VERSION,
    runId,
    reason: analysis.classification.reason,
  };
}

/**
 * Clause-level classifier.
 * - The subject is its own sentence; hard-wrapped body lines are rejoined ("we are\nnot moving forward").
 * - Sentences split into clauses at commas, semicolons, and colons. Boilerplate clauses are ignored,
 *   but the rest of the sentence still counts.
 * - Decisions ignore a phrase when "if / unless / until / when / may / does not mean / candidates who"
 *   appears earlier in its sentence. Offer withdrawals also ignore any hedged sentence.
 * - Strong rejections (an explicit decision about you) always win. Weak rejection wording
 *   ("regret to inform", "not moving forward") loses to a clear interview, assessment, or offer step
 *   in the same email ("we regret to inform you the hiring manager is out sick; please pick a new time").
 * - Precedence: withdrawal > strong rejection > weak rejection (if no step) > offer > assessment >
 *   interview > submitted > noise > outreach.
 */
function classifyEvent_(text, direction, sender) {
  const raw = String(text || '').toLowerCase();
  const senderRaw = String(sender || '').toLowerCase();
  if (direction === 'Outbound') {
    return eventClassification_('User Reply', 'Self-authored mail is activity evidence only.', false, false);
  }
  if (NOISE_SENDER_RE.test(senderRaw || raw)) {
    return eventClassification_('Noise', 'Excluded job-discovery, newsletter, or alert sender.', false, false);
  }

  const units = buildUnits_(text);
  const fullText = lightNorm_(text);
  const firstLine = lightNorm_(String(text || '').split('\n')[0]);

  if (/jobs-noreply@linkedin\.com/.test(senderRaw || raw) &&
      !anyClause_(units, /application was sent|thanks for applying/)) {
    return eventClassification_('Noise', 'Excluded LinkedIn discovery or recommendation message.', false, false);
  }
  if (DISCOVERY_SUBJECT_RE.test(firstLine)) {
    return eventClassification_('Noise', 'Job-alert or job-discovery subject line.', false, false);
  }
  if (findDecision_(units.filter(unit => !sentenceHedged_(unit.sentence)), OFFER_WITHDRAWN_PATTERNS)) {
    return eventClassification_('Offer Withdrawn', 'Explicit employer withdrawal or rescission of an offer.', true, true);
  }
  if (findDecision_(units, STRONG_REJECTION_PATTERNS)) {
    return eventClassification_('Rejection', 'Explicit rejection or closed-candidacy language.', true, true);
  }
  const offer = findStep_(units, OFFER_PATTERNS) ||
    (findStep_(units, OFFER_LETTER_PATTERNS) && EMPLOYMENT_CONTEXT_RE.test(fullText));
  const assessment = findStep_(units, ASSESSMENT_PATTERNS);
  const interview = findStep_(units, INTERVIEW_PATTERNS);
  if (findDecision_(units, WEAK_REJECTION_PATTERNS) && !offer && !assessment && !interview) {
    return eventClassification_('Rejection', 'Explicit rejection or closed-candidacy language.', true, true);
  }
  if (offer) {
    return eventClassification_('Offer', 'Explicit offer language.', true, true);
  }
  if (assessment) {
    return eventClassification_('Assessment', 'Explicit assessment or take-home step.', true, true);
  }
  if (interview) {
    return eventClassification_('Interview', 'Explicit interview invitation, scheduling, or availability request.', true, true);
  }
  if (anyClause_(units, SUBMITTED_RE)) {
    return eventClassification_('Application Submitted', 'Explicit application-submission confirmation.', true, true);
  }
  if (NOISE_PHRASE_RE.test(fullText)) {
    return eventClassification_('Noise', 'Excluded transactional, benefits, advertisement, or job-discovery message.', false, false);
  }
  if (anyClause_(units, OUTREACH_RE) && !TALENT_COMMUNITY_RE.test(fullText)) {
    return eventClassification_('Recruiter Outreach', 'Explicit recruiter outreach about a role or opportunity.', true, true);
  }
  if (/application|candidacy|candidate|recruiter|recruiting/.test(fullText)) {
    return eventClassification_('Informational', 'Job-related language without an explicit lifecycle transition.', false, true);
  }
  return eventClassification_('Unresolved', 'Candidate query matched, but no supported job-lifecycle signal was found.', false, true);
}

function isPlausibleRole_(role) {
  const value = normalize_(role);
  if (!value || value.length < 4 || value.length > 160) return false;
  return !/^(?:we (?:will|'ll) contact you|we(?:'ll| will) be in touch|thank you|thanks for applying|your application|application received|next steps)\b/.test(value);
}

function eventClassification_(eventType, reason, statusSignal, employerActivity) {
  return { eventType, reason, statusSignal, employerActivity };
}

function determineConfidence_(eventType, company, role, sender, tenant) {
  if (eventType === 'Noise') return 'high';
  if (!company || ['Unresolved', 'Informational', 'User Reply'].includes(eventType)) return 'low';
  const strongEvent = [
    'Application Submitted',
    'Interview',
    'Assessment',
    'Offer',
    'Offer Withdrawn',
    'Rejection',
  ].includes(eventType);
  const atsEvidence = Boolean(tenant) || isKnownAtsSender_(sender);
  if (strongEvent && (role || atsEvidence || eventType === 'Application Submitted')) return 'high';
  if (eventType === 'Recruiter Outreach' && company && role) return 'high';
  return 'medium';
}

function matchApplication_(parsed, state) {
  const evidenceId = state.evidenceToApplication.get(parsed.messageId);
  if (evidenceId && state.applicationById.has(evidenceId)) {
    return {
      application: state.applicationById.get(evidenceId),
      matchBasis: 'Existing evidence message ID',
      conflict: false,
    };
  }

  const threadIds = existingApplicationIds_(
    state.threadToApplications.get(parsed.threadId),
    state.applicationById
  );
  const atsKey = parsed.tenant && parsed.requisitionId
    ? `${parsed.tenant}|${parsed.requisitionId}`
    : '';
  const atsIds = existingApplicationIds_(
    atsKey ? state.tenantReqToApplications.get(atsKey) : null,
    state.applicationById
  );
  const strongIds = new Set([...threadIds, ...atsIds]);

  if (strongIds.size > 1) {
    return {
      application: null,
      conflict: true,
      reason: `Identity conflict: stable keys point to ${Array.from(strongIds).join(', ')}.`,
    };
  }

  if (strongIds.size === 1) {
    const id = Array.from(strongIds)[0];
    const app = state.applicationById.get(id);
    if (parsed.company && app.company && normalizeCompany_(parsed.company) !== normalizeCompany_(app.company)) {
      return {
        application: null,
        conflict: true,
        reason: `Identity conflict: stable key points to ${id}, but the employer differs (${app.company} vs ${parsed.company}).`,
      };
    }
    // Same employer, different job. Titles must agree once seniority and location words are ignored.
    if (parsed.role && app.role && !rolesCompatible_(parsed.role, app.role)) {
      return {
        application: null,
        conflict: true,
        reason: `Identity conflict: stable key points to ${id} (${app.role}), but this email is about ${parsed.role}.`,
      };
    }
    // A requisition ID that differs from the one recorded for this application means a different job.
    const appReqs = (state.appRequisitions && state.appRequisitions.get(id)) || new Set();
    if (parsed.requisitionId && appReqs.size && !appReqs.has(parsed.requisitionId)) {
      return {
        application: null,
        conflict: true,
        reason: `Identity conflict: stable key points to ${id}, but requisition ${parsed.requisitionId} differs from ${Array.from(appReqs).join(', ')}.`,
      };
    }
    // The email may name another job at this employer that the role extractor did not pick up.
    const siblings = state.applications.filter(other =>
      other.id !== id && other.company && app.company &&
      normalizeCompany_(other.company) === normalizeCompany_(app.company));
    if (!parsed.role) {
      const mentionsSibling = siblings.some(other => mentionsRole_(parsed.bodyKey, other.role));
      if (mentionsSibling && !mentionsRole_(parsed.bodyKey, app.role)) {
        return {
          application: null,
          conflict: true,
          reason: `Identity conflict: stable key points to ${id} (${app.role}), but the email mentions another ${app.company} application.`,
        };
      }
      if (siblings.length && !mentionsRole_(parsed.bodyKey, app.role) && parsed.statusSignal) {
        return {
          application: null,
          conflict: true,
          reason: `Identity conflict: ${app.company} has several applications and this email does not say which job it is about.`,
        };
      }
    }
    // Gmail can thread unrelated emails that share a generic subject. When the email names no employer
    // and the only link is the thread, require an employer-specific sender already seen on that
    // application. Shared ATS addresses (no-reply@greenhouse-mail.io etc.) do not identify an employer.
    if (!atsIds.size && !parsed.company && parsed.direction === 'Inbound') {
      const senders = (state.appSenders && state.appSenders.get(id)) || new Set();
      const senderAddress = emailAddress_(parsed.sender).toLowerCase();
      const sharedSender = isKnownAtsSender_(parsed.sender) && !extractTenant_(parsed.sender);
      if (sharedSender || !senders.has(senderAddress)) {
        return {
          application: null,
          conflict: true,
          reason: `Identity check: the Gmail thread points to ${id}, but this email names no employer and its sender (${senderAddress}) does not identify one.`,
        };
      }
    }
    return {
      application: app,
      matchBasis: atsIds.size ? 'ATS tenant + requisition' : 'Confirmed Gmail thread alias',
      conflict: false,
    };
  }

  if (!parsed.company || !parsed.role) {
    return { application: null, conflict: false, matchBasis: '' };
  }
  const company = normalizeCompany_(parsed.company);
  const candidates = state.applications
    .filter(app => normalizeCompany_(app.company) === company && app.role && rolesCompatible_(parsed.role, app.role))
    .filter(app => {
      const appReqs = (state.appRequisitions && state.appRequisitions.get(app.id)) || new Set();
      return !(parsed.requisitionId && appReqs.size && !appReqs.has(parsed.requisitionId));
    })
    .map(app => ({
      app,
      daysApart: daysApart_(parsed.emailDate, app.dateApplied || app.firstContact || app.firstEventAt),
    }))
    .filter(item => item.daysApart <= 180)
    .filter(item => !(
      parsed.eventType === 'Application Submitted' &&
      item.app.outcome &&
      item.app.outcome !== 'Open' &&
      item.daysApart > 30
    ));

  if (candidates.length === 1) {
    return {
      application: candidates[0].app,
      matchBasis: 'Validated employer + role + date proximity',
      conflict: false,
    };
  }
  if (candidates.length > 1) {
    return {
      application: null,
      conflict: true,
      reason: `Ambiguous fallback match across ${candidates.slice(0, 3).map(item => item.app.id).join(', ')}.`,
    };
  }
  return { application: null, conflict: false, matchBasis: '' };
}

/** Write-mode helper kept for compatibility: plans and writes every change. */
function applyEventToApplication_(sheet, application, parsed, state) {
  const plan = planApplicationChanges_(application, parsed);
  return applyPlannedChanges_(sheet, application, plan.changes, plan.latestStatusAt);
}

function createApplication_(sheet, parsed, state) {
  const row = sheet.getLastRow() + 1;
  ensureRowCapacity_(sheet, row);
  const exemplar = Math.max(9, row - 1);
  sheet.getRange(exemplar, 1, 1, APP_COL.OVERRIDE_FIELDS)
    .copyTo(sheet.getRange(row, 1, 1, APP_COL.OVERRIDE_FIELDS), SpreadsheetApp.CopyPasteType.PASTE_NORMAL, false);

  const id = `APP-${Utilities.formatDate(new Date(), JOB_TRACKER.TIME_ZONE, 'yyyy')}-${String(state.nextApplicationNumber++).padStart(3, '0')}`;
  const stage = stageForEvent_(parsed.eventType);
  const outcome = parsed.eventType === 'Rejection'
    ? 'Rejected'
    : parsed.eventType === 'Offer Withdrawn' ? 'Offer Withdrawn' : 'Open';
  const reviewFlags = buildReviewFlags_(parsed);
  sheet.getRange(row, 1, 1, APP_COL.OVERRIDE_FIELDS).setValues([[
    id,
    parsed.dateApplied || '',
    parsed.company,
    parsed.role,
    parsed.source,
    stage,
    outcome,
    `=IF(G${row}<>"Open",G${row},F${row})`,
    `=IF(G${row}<>"Open","Closed",IF(J${row}="","Needs Review",IF(K${row}<=13,"Active",IF(K${row}<=20,"Follow-up Due",IF(K${row}<=44,"Stale","Ghosted")))))`,
    parsed.employerActivity ? parsed.emailDate : '',
    `=IF(J${row}="","",MAX(0,$B$3-J${row}))`,
    `=IF(AND(G${row}="Open",K${row}>=14,K${row}<45),J${row}+14,"")`,
    '', '', '', '',
    parsed.messageId,
    `Live Gmail automation — ${parsed.eventType}`,
    reviewFlags,
    '',
    parsed.emailDate,
    '',
  ]]);
  sheet.getRange(row, APP_COL.DATE_APPLIED).setNumberFormat('mm/dd/yy');
  sheet.getRange(row, APP_COL.LAST_EMPLOYER_ACTIVITY).setNumberFormat('mm/dd/yy');
  sheet.getRange(row, APP_COL.NEXT_FOLLOW_UP).setNumberFormat('mm/dd/yy');
  sheet.getRange(row, APP_COL.FIRST_CONTACT).setNumberFormat('mm/dd/yy');

  const app = {
    row,
    id,
    dateApplied: parsed.dateApplied || '',
    company: parsed.company,
    role: parsed.role,
    source: parsed.source,
    highestStage: stage,
    outcome,
    lastEmployerActivity: parsed.employerActivity ? parsed.emailDate : '',
    evidenceMessageId: parsed.messageId,
    firstContact: parsed.emailDate,
    overrides: new Set(),
    firstEventAt: parsed.emailTimestamp,
    latestStatusAt: parsed.statusSignal ? parsed.emailTimestamp : null,
  };
  state.applications.push(app);
  state.applicationById.set(id, app);
  state.evidenceToApplication.set(parsed.messageId, id);
  if (state.appSenders) addMapSet_(state.appSenders, id, emailAddress_(parsed.sender).toLowerCase());
  return app;
}

function addReviewItem_(sheet, parsed, state, reason, action, status) {
  if (state.reviewMessageIds.has(parsed.messageId)) return false;
  const row = sheet.getLastRow() + 1;
  ensureRowCapacity_(sheet, row);
  const id = `RQ-${String(state.nextReviewNumber++).padStart(3, '0')}`;
  const priority = ['Interview', 'Rejection', 'Offer', 'Offer Withdrawn'].includes(parsed.eventType) ? 'High' : 'Medium';
  const reasonText = String(reason || '');
  let type = parsed.eventType === 'Unresolved' ? 'Unresolved application' : 'Unmatched Gmail event';
  if (reasonText.startsWith('Identity') || reasonText.startsWith('Ambiguous')) type = 'Identity conflict';
  if (reasonText.startsWith('Proposed new application')) type = 'Proposed application';
  if (reasonText.startsWith('Proposed update')) type = 'Proposed update';
  if (reasonText.startsWith('Processing failed')) type = 'Processing failure';
  const pending = status === 'Pending';
  let defaultAction = 'Confirm the employer, role, and application mapping; then resolve or dismiss this item.';
  if (type === 'Proposed application') {
    defaultAction = pending
      ? 'Waiting for the Codex status sync to create it from Job Alerts Review. If it cannot, this item reopens for you.'
      : 'If this is a real application, add it to Applications (or set AUTO_CREATE_APPLICATIONS); then resolve or dismiss this item.';
  }
  sheet.getRange(row, 1, 1, 10).setValues([[
    id,
    type,
    priority,
    parsed.emailDate,
    parsed.company || 'Unknown',
    parsed.role || '',
    parsed.messageId,
    reason || parsed.reason,
    action || defaultAction,
    status || 'Open',
  ]]);
  sheet.getRange(row, 4).setNumberFormat('mm/dd/yy');
  state.reviewMessageIds.add(parsed.messageId);
  return true;
}

function appendEvent_(sheet, parsed, matchStatus, matchBasis, runId) {
  const row = sheet.getLastRow() + 1;
  ensureRowCapacity_(sheet, row);
  sheet.getRange(row, 1, 1, EVENT_HEADERS.length).setValues([[
    parsed.messageId,
    parsed.emailTimestamp,
    parsed.direction,
    parsed.eventType,
    parsed.company,
    parsed.role,
    parsed.applicationId,
    matchStatus,
    matchBasis,
    parsed.sender,
    parsed.subject,
    parsed.gmailUrl,
    parsed.threadId,
    parsed.tenant,
    parsed.requisitionId,
    parsed.reason,
    parsed.confidence,
    parsed.classifierVersion,
    runId,
    parsed.statusSignal ? 'Yes' : 'No',
    parsed.employerActivity ? 'Yes' : 'No',
    new Date(),
  ]]);
  sheet.getRange(row, 2).setNumberFormat('mm/dd/yy hh:mm');
  sheet.getRange(row, 22).setNumberFormat('mm/dd/yy hh:mm');
}

function appendRunLog_(spreadsheet, stats, startedAt) {
  const sheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.README);
  if (!sheet) return;
  const apps = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.APPLICATIONS);
  const events = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.EVENTS);
  const review = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.REVIEW);
  const appCount = apps ? Math.max(0, apps.getLastRow() - 8) : 0;
  const eventCount = events ? Math.max(0, events.getLastRow() - 5) : 0;
  const reviewValues = review && review.getLastRow() > 5
    ? review.getRange(6, 10, review.getLastRow() - 5, 1).getValues().flat()
    : [];
  const openReview = reviewValues.filter(value => value === 'Open').length;
  const warnings = stats.warnings || [];
  const notes = [
    `Run ${String(stats.runId || '').slice(0, 8)}`,
    stats.coverageStart
      ? `coverage from ${Utilities.formatDate(stats.coverageStart, JOB_TRACKER.TIME_ZONE, 'yyyy-MM-dd HH:mm')}`
      : '',
    `Examined ${stats.messagesExamined}`,
    `wrote ${stats.eventsWritten} events`,
    `created ${stats.applicationsCreated} applications`,
    `updated ${stats.applicationsUpdated}`,
    `queued ${stats.reviewItemsCreated}`,
    stats.proposedApplications ? `proposed ${stats.proposedApplications} new applications` : '',
    stats.proposedUpdates ? `proposed ${stats.proposedUpdates} updates` : '',
    stats.proposalsResolved ? `settled ${stats.proposalsResolved} proposals` : '',
    `dismissed ${stats.dismissed}`,
    stats.partial ? `stopped at time limit${stats.remaining ? ` with ${stats.remaining} left` : ''} (checkpoint held)` : '',
    warnings.length ? `warnings: ${warnings.slice(0, 2).join(' | ')}` : '',
    stats.errors.length ? `errors: ${stats.errors.slice(0, 3).join(' | ')}` : 'no errors',
  ].filter(Boolean).join('; ');
  const row = sheet.getLastRow() + 1;
  ensureRowCapacity_(sheet, row);
  sheet.getRange(row, 1, 1, 8).setValues([[
    dateOnly_(startedAt),
    stats.runType || 'Daily live refresh',
    appCount,
    eventCount,
    openReview,
    0,
    stats.applicationsCreated,
    notes,
  ]]);
  sheet.getRange(row, 1).setNumberFormat('mm/dd/yy');
}

function updateAutomationReadMe_(spreadsheet, active) {
  const sheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.README);
  if (!sheet) return;
  sheet.getRange('B5:B9').setValues([
    ['Application ID is permanent. Provider/requisition keys and confirmed thread aliases are evaluated together; conflicting keys go to Review Queue.'],
    ['Provider/requisition evidence; confirmed thread aliases; validated employer + role + date proximity; otherwise Review Queue. No company-only matching.'],
    ['Highest Stage, Outcome, Current Status, and Engagement are separate. Only explicit lifecycle events change stage/outcome; generic replies update evidence only.'],
    ['Staleness uses Last Employer Activity only. User replies do not keep an application active. Rejected or withdrawn records reopen only on explicit renewed-process evidence.'],
    ['Edits to automation-owned fields add an Override Fields entry automatically. Remove that field name from Override Fields to release it back to automation.'],
  ]);
  sheet.getRange('B10').setValue(active
    ? 'Live Gmail refresh is enabled. Every candidate message receives an auditable event decision; uncertain or conflicting matches go to Review Queue.'
    : 'Live Gmail refresh is not enabled.');
  sheet.getRange('B11').setValue('Original tracker plus connected Gmail evidence backfilled through October 15, 2026; subsequent events are added by the live refresh.');
  sheet.getRange('A12:B13').setValues([
    ['Automation status', active ? 'Active' : 'Inactive'],
    ['Automation schedule', 'Daily near 6:15 AM America/Detroit. Coverage starts from the earlier of the four-day overlap or the previous successful run, with message-ID deduplication.'],
  ]);
}

/**
 * Header, validation, formula, and format repair. Runs only when SCHEMA_VERSION changes
 * (or force is true), so hand-made tweaks are not reverted every morning.
 */
function ensureTrackerSchema_(appsSheet, eventsSheet, reviewSheet, force) {
  const properties = PropertiesService.getScriptProperties();
  if (!force && properties.getProperty('SCHEMA_VERSION') === JOB_TRACKER.SCHEMA_VERSION) return;

  appsSheet.getRange(8, APP_COL.DATE_APPLIED).setValue('Date Applied');
  appsSheet.getRange(8, APP_COL.FIRST_CONTACT, 1, 2).setValues([[
    'First Contact',
    'Override Fields',
  ]]);
  appsSheet.getRange(8, APP_COL.LEGACY_ROW)
    .copyTo(
      appsSheet.getRange(8, APP_COL.FIRST_CONTACT, 1, 2),
      SpreadsheetApp.CopyPasteType.PASTE_FORMAT,
      false
    );
  appsSheet.getRange(9, APP_COL.FIRST_CONTACT, Math.max(1, appsSheet.getMaxRows() - 8), 1)
    .setNumberFormat('mm/dd/yy');

  const stageValidation = SpreadsheetApp.newDataValidation()
    .requireValueInList([
      'Recruiter Contact',
      'Applied',
      'Recruiter Screen',
      'Interview',
      'Assessment',
      'Offer',
    ], true)
    .setAllowInvalid(false)
    .build();
  const outcomeValidation = SpreadsheetApp.newDataValidation()
    .requireValueInList([
      'Open',
      'Rejected',
      'Withdrawn',
      'Offer Accepted',
      'Offer Declined',
      'Offer Withdrawn',
    ], true)
    .setAllowInvalid(false)
    .build();
  const sourceValidation = SpreadsheetApp.newDataValidation()
    .requireValueInList([
      'Direct / ATS',
      'LinkedIn',
      'Indeed Apply',
      'Apply4Me',
      'Recruiter Inbound',
      'Referral',
      'Manual',
    ], true)
    .setAllowInvalid(false)
    .build();
  appsSheet.getRange(9, APP_COL.SOURCE, Math.max(1, appsSheet.getMaxRows() - 8), 1)
    .setDataValidation(sourceValidation);
  appsSheet.getRange(9, APP_COL.HIGHEST_STAGE, Math.max(1, appsSheet.getMaxRows() - 8), 1)
    .setDataValidation(stageValidation);
  appsSheet.getRange(9, APP_COL.OUTCOME, Math.max(1, appsSheet.getMaxRows() - 8), 1)
    .setDataValidation(outcomeValidation);
  repairApplicationFormulas_(appsSheet);

  eventsSheet.getRange(5, 1, 1, EVENT_HEADERS.length).setValues([[...EVENT_HEADERS]]);
  eventsSheet.getRange(5, 15)
    .copyTo(
      eventsSheet.getRange(5, 16, 1, EVENT_HEADERS.length - 15),
      SpreadsheetApp.CopyPasteType.PASTE_FORMAT,
      false
    );
  expandConditionalFormatRanges_(appsSheet);
  expandConditionalFormatRanges_(eventsSheet);
  if (reviewSheet) expandConditionalFormatRanges_(reviewSheet);
  properties.setProperty('SCHEMA_VERSION', JOB_TRACKER.SCHEMA_VERSION);
}

function repairApplicationFormulas_(appsSheet) {
  const rowCount = Math.max(0, appsSheet.getLastRow() - 8);
  if (!rowCount) return;
  const currentStatus = [];
  const engagement = [];
  const daysSinceActivity = [];
  const nextFollowUp = [];
  for (let index = 0; index < rowCount; index += 1) {
    currentStatus.push(['=IF(RC[-1]<>"Open",RC[-1],RC[-2])']);
    engagement.push(['=IF(RC[-2]<>"Open","Closed",IF(RC[1]="","Needs Review",IF(RC[2]<=13,"Active",IF(RC[2]<=20,"Follow-up Due",IF(RC[2]<=44,"Stale","Ghosted")))))']);
    daysSinceActivity.push(['=IF(RC[-1]="","",MAX(0,R3C2-RC[-1]))']);
    nextFollowUp.push(['=IF(AND(RC[-5]="Open",RC[-1]>=14,RC[-1]<45),RC[-2]+14,"")']);
  }
  appsSheet.getRange(9, APP_COL.CURRENT_STATUS, rowCount, 1).setFormulasR1C1(currentStatus);
  appsSheet.getRange(9, APP_COL.ENGAGEMENT, rowCount, 1).setFormulasR1C1(engagement);
  appsSheet.getRange(9, APP_COL.DAYS_SINCE_ACTIVITY, rowCount, 1).setFormulasR1C1(daysSinceActivity);
  appsSheet.getRange(9, APP_COL.NEXT_FOLLOW_UP, rowCount, 1).setFormulasR1C1(nextFollowUp);
  appsSheet.getRange(9, APP_COL.NEXT_FOLLOW_UP, rowCount, 1).setNumberFormat('mm/dd/yy');
}

function expandConditionalFormatRanges_(sheet) {
  const maxRows = sheet.getMaxRows();
  const rules = sheet.getConditionalFormatRules();
  let changed = false;
  const expanded = rules.map(rule => {
    const ranges = rule.getRanges().map(range => {
      const row = range.getRow();
      const intendedRows = maxRows - row + 1;
      if (range.getNumRows() !== intendedRows) changed = true;
      return sheet.getRange(row, range.getColumn(), intendedRows, range.getNumColumns());
    });
    return rule.copy().setRanges(ranges).build();
  });
  if (changed) sheet.setConditionalFormatRules(expanded);
}

/** One-time, idempotent schema upgrade for the rebuilt tracker. */
function upgradeJobTrackerDesign() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('Another tracker run is active.');
  try {
    const spreadsheet = SpreadsheetApp.openById(JOB_TRACKER.SPREADSHEET_ID);
    spreadsheet.setSpreadsheetTimeZone(JOB_TRACKER.TIME_ZONE);
    const appsSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.APPLICATIONS);
    const eventsSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.EVENTS);
    const reviewSheet = spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.REVIEW);
    ensureTrackerSchema_(appsSheet, eventsSheet, reviewSheet, true);

    const eventLastRow = eventsSheet.getLastRow();
    const eventRows = eventLastRow > 5
      ? eventsSheet.getRange(6, 1, eventLastRow - 5, EVENT_HEADERS.length).getValues()
      : [];
    const firstContactByApplication = new Map();
    eventRows.forEach((row, index) => {
      const messageId = String(row[0] || '');
      const applicationId = String(row[6] || '');
      let timestamp = validDate_(row[1]);
      if (messageId) {
        try {
          const gmailMessage = GmailApp.getMessageById(messageId);
          if (gmailMessage) timestamp = gmailMessage.getDate();
        } catch (error) {
          // Keep the migrated date when the source message is no longer available.
        }
      }
      if (timestamp) row[1] = timestamp;
      if (applicationId && timestamp) {
        const prior = firstContactByApplication.get(applicationId);
        if (!prior || timestamp < prior) firstContactByApplication.set(applicationId, timestamp);
      }
      if (!row[15]) row[15] = `Legacy rebuild decision: ${String(row[8] || 'reason unavailable')}`;
      if (!row[16]) row[16] = 'legacy';
      if (!row[17]) row[17] = 'legacy-rebuild';
      if (!row[18]) row[18] = 'initial-rebuild';
      if (!row[19]) row[19] = isStatusSignalEvent_(String(row[3] || '')) ? 'Yes' : 'No';
      if (!row[20]) row[20] = isEmployerActivityEvent_(String(row[2] || ''), String(row[3] || '')) ? 'Yes' : 'No';
      eventRows[index] = row;
    });
    if (eventRows.length) {
      eventsSheet.getRange(6, 1, eventRows.length, EVENT_HEADERS.length).setValues(eventRows);
      eventsSheet.getRange(6, 2, eventRows.length, 1).setNumberFormat('mm/dd/yy hh:mm');
      eventsSheet.getRange(6, 22, eventRows.length, 1).setNumberFormat('mm/dd/yy hh:mm');
    }

    const appLastRow = appsSheet.getLastRow();
    if (appLastRow > 8) {
      const appRows = appsSheet.getRange(9, 1, appLastRow - 8, APP_COL.OVERRIDE_FIELDS).getValues();
      const firstContactValues = [];
      const overrideValues = [];
      appRows.forEach(row => {
        const applicationId = String(row[0] || '');
        const firstContact = row[20] || firstContactByApplication.get(applicationId) || validDate_(row[1]) || validDate_(row[9]);
        const overrides = row[21] || (String(row[17] || '') === 'Manual entry preserved'
          ? 'Date Applied, Company, Role, Source'
          : '');
        firstContactValues.push([firstContact ? dateOnly_(firstContact) : '']);
        overrideValues.push([overrides]);
      });
      appsSheet.getRange(9, APP_COL.FIRST_CONTACT, appRows.length, 1).setValues(firstContactValues);
      appsSheet.getRange(9, APP_COL.OVERRIDE_FIELDS, appRows.length, 1).setValues(overrideValues);
      appsSheet.getRange(9, APP_COL.FIRST_CONTACT, appRows.length, 1).setNumberFormat('mm/dd/yy');
      repairApplicationFormulas_(appsSheet);
    }
    updateAutomationReadMe_(spreadsheet, true);
    PropertiesService.getScriptProperties().deleteProperty('IGNORED_MESSAGE_IDS');
    appendRunLog_(spreadsheet, {
      runId: Utilities.getUuid(),
      runType: 'Design upgrade',
      messagesExamined: eventRows.length,
      eventsWritten: 0,
      applicationsCreated: 0,
      applicationsUpdated: 0,
      reviewItemsCreated: 0,
      dismissed: 0,
      errors: [],
      coverageStart: eventRows.length ? validDate_(eventRows[0][1]) : null,
    }, new Date());
  } finally {
    lock.releaseLock();
  }
}

/** Human edits to automation-owned fields become explicit, durable overrides. */
function onEdit(e) {
  if (!e || !e.range) return;
  const range = e.range;
  const sheet = range.getSheet();
  if (sheet.getName() !== JOB_TRACKER.SHEETS.APPLICATIONS || range.getRow() < 9) return;
  // Editing only the Override Fields column itself is how you release a field back to automation.
  if (range.getColumn() === APP_COL.OVERRIDE_FIELDS && range.getLastColumn() === APP_COL.OVERRIDE_FIELDS) return;
  const fieldByColumn = {
    [APP_COL.DATE_APPLIED]: 'Date Applied',
    [APP_COL.COMPANY]: 'Company',
    [APP_COL.ROLE]: 'Role',
    [APP_COL.SOURCE]: 'Source',
    [APP_COL.HIGHEST_STAGE]: 'Highest Stage',
    [APP_COL.OUTCOME]: 'Outcome',
    [APP_COL.LAST_EMPLOYER_ACTIVITY]: 'Last Employer Activity',
    [APP_COL.FIRST_CONTACT]: 'First Contact',
  };
  const editedFields = [];
  for (let column = range.getColumn(); column <= range.getLastColumn(); column += 1) {
    if (fieldByColumn[column]) editedFields.push(fieldByColumn[column]);
  }
  if (!editedFields.length) return;
  for (let row = Math.max(9, range.getRow()); row <= range.getLastRow(); row += 1) {
    const overrideCell = sheet.getRange(row, APP_COL.OVERRIDE_FIELDS);
    const overrides = parseOverrideFields_(overrideCell.getValue());
    editedFields.forEach(field => overrides.add(field));
    overrideCell.setValue(Array.from(overrides).sort().join(', '));
  }
}

function shouldCreateApplication_(parsed) {
  if (!JOB_TRACKER.AUTO_CREATE_APPLICATIONS) return false;
  return isCreationCandidate_(parsed) &&
    parsed.eventType === 'Application Submitted' &&
    Boolean(parsed.role);
}

function buildReviewFlags_(parsed) {
  const flags = [];
  if (!parsed.role) flags.push('Missing role — confirm manually');
  if (!parsed.dateApplied) flags.push('Date applied unknown — confirm manually');
  return flags.join('; ');
}

function buildMissingFieldReason_(parsed) {
  const missing = [];
  if (!parsed.role) missing.push('role');
  if (!parsed.dateApplied) missing.push('date applied');
  return `Verified ${parsed.eventType.toLowerCase()} evidence; ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not present in the email.`;
}

function stageOrder_() {
  return {
    'Recruiter Contact': 1,
    Applied: 2,
    'Recruiter Screen': 3,
    Interview: 4,
    Assessment: 5,
    Offer: 6,
  };
}

function isStatusSignalEvent_(eventType) {
  return [
    'Application Submitted',
    'Recruiter Outreach',
    'Interview',
    'Assessment',
    'Offer',
    'Offer Withdrawn',
    'Rejection',
  ].includes(eventType);
}

function isEmployerActivityEvent_(direction, eventType) {
  return direction === 'Inbound' && !['Noise', 'User Reply'].includes(eventType);
}

function isKnownAtsSender_(sender) {
  const address = emailAddress_(sender).toLowerCase();
  return /(?:ashbyhq\.com|greenhouse\.io|greenhouse-mail\.io|lever\.co|icims\.com|myworkday\.com|workday\.com|jobvite\.com|smartrecruiters\.com|teamtailor\.com|recruiting\.examplehealthgroup\.com|gem\.com|rippling\.com|workablemail\.com|workable\.com|bamboohr\.com|paylocity\.com|ultipro\.com|ukg\.com|breezy\.hr|recruitee\.com|applytojob\.com|dover\.com|pinpointhq\.com|paycomonline\.net|oraclecloud\.com|taleo\.net|successfactors\.com|avature\.net)$/.test(address);
}

function existingApplicationIds_(ids, applicationById) {
  return new Set(Array.from(ids || []).filter(id => applicationById.has(id)));
}

function addMapSet_(map, key, value) {
  if (!key || !value) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

function parseOverrideFields_(value) {
  return new Set(
    String(value || '')
      .split(',')
      .map(field => cleanText_(field))
      .filter(Boolean)
  );
}

function canAutomateField_(application, fieldName) {
  return !(application.overrides || new Set()).has(fieldName);
}

function clearReviewFlag_(sheet, row, prefix) {
  const cell = sheet.getRange(row, APP_COL.REVIEW_FLAGS);
  const flags = String(cell.getValue() || '')
    .split(';')
    .map(flag => cleanText_(flag))
    .filter(flag => flag && !normalize_(flag).startsWith(normalize_(prefix)));
  cell.setValue(flags.join('; '));
}

function validDate_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  if (!value) return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

function daysApart_(left, right) {
  const a = validDate_(left);
  const b = validDate_(right);
  if (!a || !b) return Number.POSITIVE_INFINITY;
  return Math.abs(a.getTime() - b.getTime()) / 86400000;
}

function extractTenant_(sender) {
  const address = emailAddress_(sender).toLowerCase();
  if (/@talent\.icims\.com$/.test(address)) {
    return (address.split('@')[0].split('+')[0] || '').replace(/[^a-z0-9]/g, '');
  }
  const greenhouse = address.match(/@gh-mail\.([a-z0-9.-]+)$/);
  return greenhouse ? greenhouse[1].split('.')[0] : '';
}

function extractRequisition_(sender, subject, body) {
  const address = emailAddress_(sender).toLowerCase();
  const icims = address.match(/\+(?:email\+)?([a-z0-9]{2,12})-[a-z0-9]+@talent\.icims\.com$/i);
  if (icims) return icims[1];
  const text = `${subject}\n${String(body || '').slice(0, 2000)}`;
  const explicit = text.match(/\breq(?:uisition)?\.?(?:\s*(?:id|#|number|no\.?))?[:\s#-]*([a-z]{0,5}[-_]?\d[\da-z_-]{2,24})\b/i);
  return explicit ? explicit[1].toUpperCase() : '';
}

function extractCompany_(subject, sender, body, tenant) {
  if (tenant && JOB_TRACKER.TENANT_EMPLOYER[tenant]) return JOB_TRACKER.TENANT_EMPLOYER[tenant];
  const senderDomain = emailAddress_(sender).toLowerCase().split('@')[1] || '';
  if (JOB_TRACKER.DOMAIN_EMPLOYER[senderDomain]) return JOB_TRACKER.DOMAIN_EMPLOYER[senderDomain];
  const patterns = [
    /application (?:was )?sent to ([^\n.!]+)/i,
    /thank(?:s| you) for applying (?:to|with|at) ([^\n.!]+)/i,
    /thank you for your application to ([^\n.!]+)/i,
    /thank(?:s| you) for your interest in ([^\n.!]+)/i,
    /application (?:received|confirmation)(?: from| at| with)? ([^\n.!]+)/i,
    /your application (?:for [^\n.!]{1,100} )?(?:at|with|to) ([^\n.!]+)/i,
    /application with ([^\n.!]+)/i,
    /(?:role|position|opportunity) (?:at|with) ([^\n.!]+)/i,
    /(?:sincerely|best regards)[,:]?\s+([a-z0-9&.,' -]{2,80}?)\s+careers(?:\s|$)/i,
  ];
  const text = `${subject}\n${String(body || '').slice(0, 3000)}`;
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const candidate = match ? validateCompany_(match[1]) : '';
    if (candidate) return candidate;
  }

  const display = sender.replace(/<[^>]+>/g, '').replace(/["']/g, '').trim();
  if (/(?:hiring team|recruiting team|talent acquisition team|careers)$/i.test(display)) {
    return validateCompany_(display.replace(/(?: hiring team| recruiting team| talent acquisition team| careers)$/i, ''));
  }
  if (/\b(?:inc\.?|llc|ltd\.?|corp(?:oration)?|company|health|systems|technologies|partners|group)\b/i.test(display)) {
    return validateCompany_(display);
  }
  return '';
}

function validateCompany_(value) {
  const refined = refineCompany_(value);
  // Job-title phrases are not employers ("the Product Operations Manager position", "Req ID 2026-0412").
  if (/\b(?:position|role|opening|req|requisition|job id)\b/i.test(refined)) return '';
  const cleaned = refined
    .replace(/\s+(?:team)$/i, '')
    .replace(/[,:;!]+$/g, '')
    .trim();
  if (!cleaned) return '';
  const normalized = normalize_(cleaned);
  if (/^(our|this time|indeed|linkedin|apply4me|careerkit|your target company is in|your company|the company|alex candidate|no reply|noreply)$/.test(normalized)) return '';
  if (/^(?:your|we|you|this|that)\b/.test(normalized)) return '';
  if (/\b(?:your application|your resume|we received|will be reviewed|please do not reply)\b/.test(normalized)) return '';
  if (cleaned.length > 100 || /@|https?:/.test(cleaned)) return '';
  if (normalized.split(' ').length > 8) return '';
  return cleaned;
}

function extractRole_(subject, body) {
  const text = `${subject}\n${String(body || '').slice(0, 4000)}`;
  const end = '(?= position\\b| role\\b| opening\\b| job\\b| at | with | \\(|[.!]|\\n|$)';
  const patterns = [
    /thank(?:s| you) for applying for (?:the )?position of ([^\n.!]{3,140}?)(?:,?\s+\d{4,10})?\s+with\s+[^\n.!]{2,100}/i,
    /job application for (?:the )?([^\n.!]{3,100})(?:\n|$)/i,
    new RegExp(`applying for (?:the |our )?([^\\n.!]{3,100}?)${end}`, 'i'),
    /applying to (?:the |our )?([^\n.!]{3,100}?) (?:position|role|opening|job)\b/i,
    new RegExp(`application for (?:the |our )?([^\\n.!]{3,100}?)${end}`, 'i'),
    /interest in (?:the |our )?([^\n.!]{3,100}?) (?:opportunity|position|role|opening|job)\b/i,
    new RegExp(`applied for (?:the |our )?([^\\n.!]{3,100}?)${end}`, 'i'),
    /applied to (?:the |our )?([^\n.!]{3,100}?) (?:position|role|opening|job)\b/i,
    /\b(?:for|about|regarding) (?:the|our|your) ([^\n.!,]{3,80}?) (?:position|role|opening)\b/i,
    /(?:position|role|job title)[ \t]*:[ \t]*[•*\-]?[ \t]*([^\n.!]{3,100})/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const candidate = match ? validateRole_(match[1]) : '';
    if (candidate) return candidate;
  }
  return '';
}

function validateRole_(value) {
  const cleaned = cleanText_(value)
    .replace(/^[•*\-\s]+/, '')
    .replace(/\s+role$/i, '')
    .replace(/\s*\((?:req|requisition|job)[^)]*\)\s*$/i, '')
    .replace(/\s*[-–—]\s*\d{4,10}$/i, '')
    .replace(/\s+(?:thank you|please do not reply).*$/i, '')
    .trim();
  const normalized = normalize_(cleaned);
  if (!cleaned || cleaned.length > 160 || /^(?:at|with)\b/i.test(cleaned)) return '';
  if (/\b(?:your resume|will be reviewed|additional positions|we will contact|we ll be in touch|please do not reply|thank you for applying)\b/.test(normalized)) return '';
  // Sentence fragments are not titles: "is no longer available", "Honeycomb Our team is reviewing".
  if (/\b(?:we|our|you|your|is|are|was|were|has|have|been|will|no longer|reviewing|received|unfortunately|background|experience|interest)\b/.test(normalized)) return '';
  if (/[!?](?:\s|$)/.test(cleaned)) return '';
  return cleaned;
}

function detectSource_(sender, subject, body, direction) {
  const senderValue = normalize_(sender);
  const subjectValue = normalize_(subject);
  const bodyValue = normalize_(body.slice(0, 1000));
  const value = `${senderValue}\n${subjectValue}\n${bodyValue}`;
  if (direction === 'Outbound') return 'Recruiter Inbound';
  if (senderValue.includes('apply4me') || subjectValue.includes('apply4me') || /application (?:submitted|sent) (?:by|through|via) apply4me/.test(bodyValue)) return 'Apply4Me';
  if (senderValue.includes('linkedin') || /application (?:submitted|sent) (?:on|through|via) linkedin/.test(`${subjectValue}\n${bodyValue}`)) return 'LinkedIn';
  if (senderValue.includes('indeed') || /application (?:submitted|sent) (?:on|through|via) indeed/.test(`${subjectValue}\n${bodyValue}`)) return 'Indeed Apply';
  if (/(?:thank you|thanks) for applying|we (?:have )?received your (?:job )?application|application (?:has been |was )?(?:received|submitted)/.test(value)) return 'Direct / ATS';
  if (isKnownAtsSender_(sender)) return 'Direct / ATS';
  return 'Recruiter Inbound';
}

function stageForEvent_(eventType) {
  return ({
    'Recruiter Outreach': 'Recruiter Contact',
    'Application Submitted': 'Applied',
    Interview: 'Interview',
    Assessment: 'Assessment',
    Offer: 'Offer',
    'Offer Withdrawn': 'Offer',
    Rejection: 'Applied',
  })[eventType] || '';
}

/** Read-only regression suite. Run from the Apps Script editor after any change; it throws on the first failing batch. */
function runJobTrackerRegressionTests() {
  const run = (subject, sender, body) => analyzeText_(subject, sender, body);
  const eventOf = (subject, sender, body) => run(subject, sender, body).classification.eventType;
  const stageEvents = ['Interview', 'Assessment', 'Offer', 'Offer Withdrawn', 'Rejection'];
  const matchState = () => {
    const app = { id: 'APP-T1', company: 'Acme', role: 'Product Operations Manager', outcome: 'Open', dateApplied: new Date(), overrides: new Set() };
    return {
      applications: [app],
      applicationById: new Map([['APP-T1', app]]),
      evidenceToApplication: new Map(),
      threadToApplications: new Map([['T1', new Set(['APP-T1'])]]),
      tenantReqToApplications: new Map(),
      appSenders: new Map([['APP-T1', new Set(['no-reply@greenhouse.io', 'jane@acme.com'])]]),
    };
  };
  const matchOf = parsed => matchApplication_(Object.assign({
    messageId: 'test', threadId: 'T1', direction: 'Inbound', sender: 'Acme <no-reply@greenhouse.io>', emailDate: new Date(),
  }, parsed), matchState());
  const longFiller = 'Our hiring process is thorough and fair. '.repeat(400);


  const cases = [
    // --- Original suite (classifier 2026-10-21.1) ---
    [
      'Teladoc benefits message is noise',
      classifyEvent_('Adam, explore all your Teladoc Health benefits', 'Inbound').eventType,
      'Noise',
    ],
    [
      'StudySmarter advertisement is noise',
      classifyEvent_('Practise the interview before it counts CareerKit', 'Inbound').eventType,
      'Noise',
    ],
    [
      'Application confirmation is explicit',
      classifyEvent_('Thank you for applying to Tailspin. Your application has been received.', 'Inbound').eventType,
      'Application Submitted',
    ],
    [
      'Job application confirmation is explicit',
      classifyEvent_('We received your job application for Product Operations Manager - 11049.', 'Inbound').eventType,
      'Application Submitted',
    ],
    [
      'ATS confirmation is not mislabeled by a LinkedIn social link',
      detectSource_('Contoso Recruiting <no-reply@gem.com>', 'Thank you for applying to Contoso!', 'Follow us on LinkedIn, Instagram, and Facebook.', 'Inbound'),
      'Direct / ATS',
    ],
    [
      'Role is extracted from applying-for phrasing',
      extractRole_('Fabrikam | Application Received', 'Thank you for applying for the Product Operations Lead position at Fabrikam.'),
      'Product Operations Lead',
    ],
    [
      'Example Health Group role is extracted from Taleo phrasing',
      extractRole_('Manager, Intelligence Systems & AI - Remote-2394083 Opening at Example Health Group', 'Thank you for applying for the position of Manager, Intelligence Systems & AI - Remote, 2394083 with Example Health Group.'),
      'Manager, Intelligence Systems & AI - Remote',
    ],
    [
      'Trailing requisition is removed from a role',
      extractRole_('Your recent job application for Product Operations Manager - 11049', ''),
      'Product Operations Manager',
    ],
    [
      'Example Health Group domain resolves the employer',
      extractCompany_('', 'Talent Acquisition <careers@recruiting.examplehealthgroup.example>', '', ''),
      'Example Health Group',
    ],
    [
      'Fortive signature resolves the employer',
      extractCompany_('Your recent job application for Product Operations Manager - 11049', 'ejta.fa.sender@workflow.email.us-ashburn-1.ocs.oraclecloud.com', 'Sincerely, Fortive Careers Recruiting Team', ''),
      'Fortive',
    ],
    [
      'Fortive confirmation is a direct ATS submission',
      detectSource_('ejta.fa.sender@workflow.email.us-ashburn-1.ocs.oraclecloud.com', 'Your recent job application for Product Operations Manager - 11049', 'We received your job application. Sincerely, Fortive Careers', 'Inbound'),
      'Direct / ATS',
    ],
    [
      'Candidate account setup is noise',
      classifyEvent_('Set up a user name and password at Example Health Group', 'Inbound').eventType,
      'Noise',
    ],
    [
      'Explicit rejection wins over a later job-alert sentence',
      classifyEvent_('We have now filled the Staff Product Operations Specialist position. We will not be proceeding with your application. Sign up for job alerts.', 'Inbound').eventType,
      'Rejection',
    ],
    [
      'Self-authored mail is not a status signal',
      classifyEvent_('Interview availability', 'Outbound').statusSignal,
      false,
    ],
    ['Generic company is rejected', validateCompany_('your target company is in'), ''],
    ['Apply service is not an employer', validateCompany_('Apply4Me'), ''],
    [
      'Legitimate long employer names are retained',
      validateCompany_('Creative Financial Staffing International Group'),
      'Creative Financial Staffing International Group',
    ],
    [
      'Role prose is rejected',
      validateRole_('additional positions at Zscaler recently, your resume will be reviewed against those'),
      '',
    ],
    ['Offer remains a stage', stageForEvent_('Offer'), 'Offer'],

    // --- Boilerplate and hedged language must not create stage events (2026-11-15 review) ---
    [
      'Confirmation with anti-scam "job offer" footer stays a submission',
      eventOf('Thank you for applying to Acme', 'Acme Talent <no-reply@ashbyhq.com>', 'Hi Adam,\nThank you for applying to Acme.\nWe received your application for Product Operations Manager.\nNote: Acme will never ask for payment as part of a job offer.'),
      'Application Submitted',
    ],
    [
      'Confirmation saying a recruiter "will reach out to schedule an interview" stays a submission',
      eventOf('Application received', 'Acme Recruiting <no-reply@greenhouse.io>', 'Thank you for applying to Acme. If your background is a fit, a recruiter will reach out to schedule an interview.'),
      'Application Submitted',
    ],
    [
      'Confirmation mentioning a later skills assessment stays a submission',
      eventOf('Thanks for applying', 'Acme <no-reply@lever.co>', 'Thanks for applying to Acme. Some roles include a skills assessment later in the process.'),
      'Application Submitted',
    ],
    [
      'Visa-sponsorship boilerplate is not a rejection',
      eventOf('We received your application', 'Acme <no-reply@myworkday.com>', 'We have received your application for Staff AI Operations Lead. Please note that we are unable to offer visa sponsorship for this role.'),
      'Application Submitted',
    ],
    [
      'Visa-sponsorship boilerplate does not become the employer name',
      run('We received your application', 'Acme <no-reply@myworkday.com>', 'We have received your application for Staff AI Operations Lead. Please note that we are unable to offer visa sponsorship for this role.').company,
      '',
    ],
    [
      'Role is read from a sentence ending in a period',
      run('We received your application', 'Acme <no-reply@myworkday.com>', 'We have received your application for Staff AI Operations Lead. Please note that we are unable to offer visa sponsorship for this role.').role,
      'Staff AI Operations Lead',
    ],
    [
      'Conditional "if the position has been filled" is not a rejection',
      eventOf('Thank you for applying', 'Acme <careers@acme.com>', 'Thank you for applying. If the position has been filled, we will keep your resume on file for future roles.'),
      'Application Submitted',
    ],
    [
      'Conditional "if we are not moving forward" is not a rejection',
      eventOf('Your application', 'Acme <careers@acme.com>', 'Thanks for your application. If we are not moving forward, we will let you know by email.'),
      'Application Submitted',
    ],
    [
      '"Candidates who are not selected will be notified" is not a rejection',
      eventOf('Application received', 'Acme <no-reply@lever.co>', 'Thank you for applying. Candidates who are not selected will be notified by email.'),
      'Application Submitted',
    ],
    [
      '"After careful consideration of your qualifications, we will contact you" is not a rejection',
      eventOf('Application received', 'Acme <no-reply@lever.co>', 'Thank you for applying for the Product Operations Lead role at Acme. After careful consideration of your qualifications, a member of our team will contact you if there is a fit.'),
      'Application Submitted',
    ],
    [
      '"We do not make job offers over text" is not an offer',
      eventOf('Thanks for applying to Acme', 'Acme <no-reply@ashbyhq.com>', 'Thanks for applying to Acme! We review every application. We do not make job offers over text or chat.'),
      'Application Submitted',
    ],
    [
      'Job-alert style mail mentioning a case study is not a stage event',
      stageEvents.includes(eventOf('New roles at Acme', 'Acme Careers <talent@acme.com>', 'Senior Operations Manager position at Acme. Remote. The process includes a take-home case study.')),
      false,
    ],
    [
      'Discovery subject line is noise',
      eventOf('Your job alert for Product Operations Manager', 'Glassdoor Jobs <jobs@glassdoor.com>', 'Acme is hiring. Interview tips inside.'),
      'Noise',
    ],
    [
      'Talent-community note is not recruiter outreach',
      eventOf('Staying in touch', 'Acme <talent@acme.com>', 'We were impressed by your background and would like to connect about a future role at Acme.') !== 'Recruiter Outreach',
      true,
    ],

    // --- Real rejections the old phrase list missed ---
    [
      'Rejection: "decided to move forward with other candidates"',
      eventOf('Update on your application', 'Acme <no-reply@greenhouse.io>', 'Hi Adam, thank you for your interest in Acme. We have decided to move forward with other candidates whose experience more closely aligns with our needs.'),
      'Rejection',
    ],
    [
      'Rejection: "position is no longer available"',
      eventOf('Your application to Acme', 'Acme <no-reply@ashbyhq.com>', 'Thank you for applying. Unfortunately the position is no longer available.'),
      'Rejection',
    ],
    [
      'Rejection: "not selected"',
      eventOf('Your candidacy', 'Acme <no-reply@lever.co>', 'We appreciate your time. You were not selected for the Product Operations Lead role.'),
      'Rejection',
    ],
    [
      'Rejection with a trailing "if you would like feedback" clause',
      eventOf('Your application', 'Acme <no-reply@lever.co>', "Unfortunately, we will not be moving forward with your application, but if you'd like feedback just reply."),
      'Rejection',
    ],
    [
      'Rejection followed by an anti-scam footer stays a rejection',
      eventOf('Update', 'Acme <no-reply@greenhouse.io>', 'We regret to inform you that we will not be moving forward. Acme will never ask for payment as part of a job offer.'),
      'Rejection',
    ],
    [
      'Offer withdrawal is detected',
      eventOf('Update on your offer', 'Acme <hr@acme.com>', 'After review, we have decided to rescind the offer we extended last week.'),
      'Offer Withdrawn',
    ],

    // --- Real steps still detected ---
    [
      'Interview: invitation to a phone screen',
      eventOf('Next steps', 'Jane at Acme <jane@acme.com>', "Hi Adam, we'd like to schedule a 30-minute phone screen with our recruiter. Please share your availability for next week."),
      'Interview',
    ],
    [
      'Interview: confirmation',
      eventOf('Interview confirmed', 'Acme <no-reply@greenhouse.io>', 'Your interview has been scheduled for Tuesday at 2:00 PM.'),
      'Interview',
    ],
    [
      'Assessment: take-home request',
      eventOf('Next step', 'Acme <recruiting@acme.com>', 'Please complete the attached take-home exercise by Friday.'),
      'Assessment',
    ],
    [
      'Offer: explicit offer',
      eventOf('Offer', 'Acme <hr@acme.com>', 'We are pleased to extend you an offer for the Product Operations Lead role. Your offer letter is attached.'),
      'Offer',
    ],

    // --- Extraction keeps line breaks ---
    [
      'Employer stops at the end of its line',
      run('Thank you for applying', 'Honeycomb <no-reply@greenhouse.io>', 'Hi Adam,\nThank you for applying to Honeycomb\nOur team is reviewing your materials\nBest,\nRecruiting').company,
      'Honeycomb',
    ],
    [
      'Sentence fragment is not a role',
      run('Your application to Acme', 'Acme <no-reply@ashbyhq.com>', 'Thank you for applying. Unfortunately the position is no longer available.').role,
      '',
    ],
    [
      'Employer is trimmed from "role at" phrasing',
      validateCompany_('the Product Operations Lead role at Acme'),
      'Acme',
    ],

    // --- Matching ---
    ['Legal suffix is ignored', normalizeCompany_('Acme, Inc.') === normalizeCompany_('Acme'), true],
    ['Domain ending is ignored', normalizeCompany_('Honeycomb.io') === normalizeCompany_('Honeycomb'), true],
    [
      'Abbreviated title matches the full title',
      tokenSimilarity_('Sr. Product Ops Manager', 'Senior Product Operations Manager') >= 0.72,
      true,
    ],
    [
      'Location suffix does not block a match',
      tokenSimilarity_('Product Operations Manager - Remote', 'Product Operations Manager') >= 0.72,
      true,
    ],
    [
      'Different roles at one employer stay apart',
      tokenSimilarity_('Product Operations Manager', 'Senior Data Engineer') < 0.72,
      true,
    ],

    // --- Creation safety ---
    [
      'Auto-create is off by default',
      shouldCreateApplication_({ direction: 'Inbound', confidence: 'high', company: 'Acme', role: 'Lead', eventType: 'Application Submitted' }),
      JOB_TRACKER.AUTO_CREATE_APPLICATIONS,
    ],
    [
      'Recruiter outreach is never proposed as an application',
      isCreationCandidate_({ direction: 'Inbound', confidence: 'high', company: 'Acme', role: 'Lead', eventType: 'Recruiter Outreach' }),
      false,
    ],

    // --- Second review (2026-11-15.2): cases found by an independent test run ---
    [
      'Opening "If," is still conditional after commas',
      eventOf('Application received', 'Acme <no-reply@lever.co>', 'Thank you for applying to Acme. If, after review, we are not moving forward, we will let you know.'),
      'Application Submitted',
    ],
    [
      'Rejection survives a sponsorship clause in the same sentence',
      eventOf('Update', 'Acme <no-reply@lever.co>', 'Thank you for applying to Acme.\nAlthough we cannot offer visa sponsorship, we have decided to move forward with other candidates.'),
      'Rejection',
    ],
    [
      'Rejection after 12,000+ characters is still read',
      eventOf('Update', 'Acme <no-reply@lever.co>', `Thank you for applying to Acme.\n${longFiller}\nWe regret to inform you that we will not be moving forward.`),
      'Rejection',
    ],
    [
      'Same employer, different role on a linked thread goes to review',
      matchOf({ company: 'Acme', role: 'Payroll Analyst', eventType: 'Rejection' }).conflict,
      true,
    ],
    [
      'Same employer, same role on a linked thread still matches',
      Boolean(matchOf({ company: 'Acme', role: 'Product Ops Mgr - Remote', eventType: 'Rejection' }).application),
      true,
    ],
    [
      'Thread match with no employer named and a known employer sender still matches',
      Boolean(matchOf({ company: '', role: '', eventType: 'Rejection', sender: 'Jane Doe <jane@acme.com>' }).application),
      true,
    ],
    [
      'Thread match with no employer named and a shared ATS sender goes to review',
      matchOf({ company: '', role: '', eventType: 'Rejection', sender: 'Beta <no-reply@greenhouse.io>' }).conflict,
      true,
    ],
    [
      'Thread match with no employer named and a new sender goes to review',
      matchOf({ company: '', role: '', eventType: 'Rejection', sender: 'Notify <notify@otherats.com>' }).conflict,
      true,
    ],
    [
      'Sponsorship condition is not a rejection',
      eventOf('Application received', 'Acme <no-reply@lever.co>', 'Thank you for applying. If you require visa sponsorship, we will not be moving forward with your application.'),
      'Application Submitted',
    ],
    [
      'Sponsorship policy note is not a rejection',
      eventOf('Application received', 'Acme <no-reply@lever.co>', 'Thank you for applying. Please note: we will not be moving forward with candidates who require sponsorship.'),
      'Application Submitted',
    ],
    [
      '"Should you have any questions" does not hide a rejection',
      eventOf('Update', 'Acme <no-reply@lever.co>', 'Should you have any questions, please reply; we regret to inform you that the role has been filled.'),
      'Rejection',
    ],
    [
      'Rejection: "we cannot proceed"',
      eventOf('Update', 'Acme <no-reply@lever.co>', 'Unfortunately, we cannot proceed with your application.'),
      'Rejection',
    ],
    [
      'Quoted rejection inside a reply is ignored',
      eventOf('Re: Next steps', 'Jane <jane@acme.com>', 'Thanks Adam, see you Tuesday at 2.\n\nOn Mon, Nov 10, 2026 at 9:00 AM Acme <no-reply@acme.com> wrote:\n> We regret to inform you that we will not be moving forward.') !== 'Rejection',
      true,
    ],
    [
      'Oversized body fails closed to review',
      eventOf('Update', 'Acme <no-reply@lever.co>', 'x '.repeat(80000) + ' We regret to inform you.'),
      'Unresolved',
    ],
    [
      'A job title after "interest in" is not taken as the employer',
      run('Update on your application', 'Acme <acme@myworkday.com>', 'Dear Adam,\nThank you for your interest in the Product Operations Manager position. We have decided to pursue other candidates.').company,
      '',
    ],
    [
      'Process description in a confirmation is not an interview',
      eventOf('Thank you for applying', 'Acme <no-reply@ashbyhq.com>', 'Thank you for applying to Acme. Our process typically includes a 30-minute phone screen with a recruiter, a technical interview, and a final round with the team.'),
      'Application Submitted',
    ],
    [
      'Rejection wording inside a reschedule email stays an interview',
      eventOf('Interview update', 'Jane Doe <jane@acme.com>', 'Hi Adam,\nWe regret to inform you that the hiring manager is out sick, so we need to reschedule your interview. Please pick a time for later this week.'),
      'Interview',
    ],
    [
      '"Extend an offer to another candidate" is a rejection, not an offer',
      eventOf('Update on your candidacy', 'Jane Doe <jane@acme.com>', 'Hi Adam,\nThank you for taking the time to interview with us. After much deliberation, the team has decided to extend an offer to another candidate.'),
      'Rejection',
    ],
    [
      'Offer with a rescission clause stays an offer',
      eventOf('Your offer letter', 'Acme HR <hr@acme.com>', 'Hi Adam,\nWe are pleased to extend you an offer for the Product Operations Lead role. Your offer letter is attached.\nThis offer is contingent upon a background check, and Acme reserves the right to rescind this offer if the check is not satisfactory.'),
      'Offer',
    ],
    [
      '"Applications will be accepted until the position is filled" is not a rejection',
      eventOf('Thank you for applying to Acme', 'Acme Recruiting <no-reply@greenhouse.io>', 'Hi Adam,\nThank you for applying to Acme. We received your application for Product Operations Manager.\nApplications will be accepted until the position is filled.'),
      'Application Submitted',
    ],
    [
      'Hard-wrapped conditional stays conditional',
      eventOf('Application received', 'Acme <no-reply@greenhouse.io>', 'Thank you for applying to Acme. If, after reviewing your application, we are\nnot moving forward, we will let you know by email.'),
      'Application Submitted',
    ],
    [
      'Outlook-quoted history is ignored',
      eventOf('RE: Interview availability', 'Jane Doe <jane@acme.com>', 'Sounds good, talk Wednesday at 2!\n\nFrom: Alex Candidate <you@example.com>\nSent: Monday, November 10, 2026 9:02 AM\nTo: Jane Doe <jane@acme.com>\n\nHi Jane, unfortunately I will not be available Tuesday.') !== 'Rejection',
      true,
    ],
    ['Different specialties are different jobs', rolesCompatible_('Senior Software Engineer, Backend', 'Senior Software Engineer, Frontend'), false],
    ['Extra specialty word is a different job', rolesCompatible_('Product Manager', 'Product Marketing Manager'), false],
    ['Abbreviations and location are the same job', rolesCompatible_('Sr. Product Ops Mgr - Remote', 'Senior Product Operations Manager'), true],
    ['Senior and Staff are different jobs', rolesCompatible_('Senior Product Operations Manager', 'Staff Product Operations Manager'), false],
    ['A missing seniority word is a different job (fails closed)', rolesCompatible_('Senior Product Operations Manager', 'Product Operations Manager'), false],
    ['Level numbers are kept', rolesCompatible_('Product Manager II', 'Product Manager'), false],
    [
      'Same thread, Senior vs Staff title goes to review',
      matchOf({ company: 'Acme', role: 'Staff Product Operations Manager', eventType: 'Rejection' }).conflict,
      true,
    ],
    [
      'Same thread, different requisition goes to review',
      matchApplication_({ messageId: 'test', threadId: 'T1', direction: 'Inbound', sender: 'Jane <jane@acme.com>', emailDate: new Date(), company: 'Acme', role: '', requisitionId: 'R-2002', eventType: 'Rejection' },
        Object.assign(matchState(), { appRequisitions: new Map([['APP-T1', new Set(['R-1001'])]]) })).conflict,
      true,
    ],
    ['Requisition keeps its full ID', extractRequisition_('x@y.com', '', 'Requisition ID: 2026-0977'), '2026-0977'],
    ['Decisions are proposed, not written, by default', JOB_TRACKER.APPLICATION_DECISIONS, 'propose'],
    [
      'Rejection plan proposes Outcome = Rejected',
      planApplicationChanges_(
        { id: 'APP-T1', outcome: 'Open', highestStage: 'Applied', overrides: new Set(), dateApplied: new Date(), firstContact: new Date(), lastEmployerActivity: '', latestStatusAt: null, company: 'Acme', role: 'PM', source: 'Direct / ATS' },
        { eventType: 'Rejection', statusSignal: true, employerActivity: true, emailDate: new Date(), emailTimestamp: new Date(), company: 'Acme', role: '', confidence: 'high', source: '' }
      ).changes.filter(change => DECISION_FIELDS.includes(change.field)).map(change => `${change.field}=${change.value}`).join(','),
      'Outcome=Rejected',
    ],
  ];

  const failures = cases.filter(test => test[1] !== test[2]);
  if (failures.length) {
    throw new Error(failures.map(test => `${test[0]}: expected ${JSON.stringify(test[2])}, got ${JSON.stringify(test[1])}`).join(' | '));
  }
  const message = `${cases.length} regression tests passed.`;
  console.log(message);
  return message;
}

function tokenSimilarity_(left, right) {
  const a = roleTokens_(left);
  const b = roleTokens_(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  a.forEach(token => { if (b.has(token)) intersection += 1; });
  return intersection / Math.max(a.size, b.size);
}

function nextNumber_(ids) {
  return ids.reduce((max, id) => {
    const match = String(id || '').match(/(\d+)$/);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0) + 1;
}

function dateOnly_(date) {
  const parts = Utilities.formatDate(date, JOB_TRACKER.TIME_ZONE, 'yyyy-MM-dd').split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function emailAddress_(value) {
  const text = String(value || '');
  const angle = text.match(/<([^>]+)>/);
  if (angle) return angle[1];
  const plain = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+/i);
  return plain ? plain[0] : text;
}

function safePlainBody_(message) {
  try {
    return message.getPlainBody() || '';
  } catch (error) {
    return '';
  }
}

function cleanText_(value) {
  return String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalize_(value) {
  return cleanText_(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Handles one Gmail message end to end. Throws on failure so the caller can count retries. */
function processMessage_(message, runId, state, stats, appsSheet, eventsSheet, reviewSheet) {
  const messageId = message.getId();
  const parsed = parseMessage_(message, runId);
  const match = matchApplication_(parsed, state);
  let application = match.application;
  let matchStatus = 'Unmatched';
  let matchBasis = parsed.reason;
  const handoff = STATUS_SYNC_EVENT_TYPES.includes(parsed.eventType);

  if (parsed.eventType === 'Noise') {
    matchStatus = 'Dismissed';
    matchBasis = parsed.reason;
    stats.dismissed += 1;
  } else if (match.conflict) {
    parsed.reason = match.reason;
    if (addReviewItem_(reviewSheet, parsed, state, match.reason)) {
      stats.reviewItemsCreated += 1;
    }
    matchStatus = 'Conflict';
    matchBasis = match.reason;
  } else if (application) {
    matchStatus = 'Matched';
    matchBasis = match.matchBasis;
    parsed.applicationId = application.id;
    const writeDecisions = JOB_TRACKER.APPLICATION_DECISIONS === 'write';
    const plan = planApplicationChanges_(application, parsed);
    const toWrite = plan.changes.filter(change => writeDecisions || !DECISION_FIELDS.includes(change.field));
    const toPropose = writeDecisions ? [] : plan.changes.filter(change => DECISION_FIELDS.includes(change.field));
    if (applyPlannedChanges_(appsSheet, application, toWrite, writeDecisions ? plan.latestStatusAt : null)) {
      stats.applicationsUpdated += 1;
    }
    if (toPropose.length) {
      // Rejections, withdrawals, and submissions are handed to the Codex status sync ("Pending").
      // Interview, assessment, and offer stages are left for you ("Open").
      const reason = handoff
        ? `Proposed update from ${parsed.eventType.toLowerCase()} evidence; pending the Codex status sync.`
        : `Proposed update from ${parsed.eventType.toLowerCase()} evidence; decisions are proposed, not written.`;
      if (addReviewItem_(reviewSheet, parsed, state, reason, formatProposal_(application.id, toPropose), handoff ? 'Pending' : 'Open')) {
        stats.reviewItemsCreated += 1;
        stats.proposedUpdates += 1;
      }
      matchStatus = handoff ? 'Pending decision' : 'Matched (proposed)';
    }
  } else if (shouldCreateApplication_(parsed)) {
    application = createApplication_(appsSheet, parsed, state);
    parsed.applicationId = application.id;
    matchStatus = 'Created';
    matchBasis = `High-confidence ${parsed.eventType.toLowerCase()} evidence`;
    stats.applicationsCreated += 1;
    if (!parsed.role || !parsed.dateApplied) {
      parsed.reason = buildMissingFieldReason_(parsed);
      if (addReviewItem_(reviewSheet, parsed, state, parsed.reason)) {
        stats.reviewItemsCreated += 1;
      }
    }
  } else if (isCreationCandidate_(parsed)) {
    const pending = parsed.eventType === 'Application Submitted';
    const reason = buildProposedApplicationReason_(parsed);
    parsed.reason = reason;
    if (addReviewItem_(reviewSheet, parsed, state, reason, '', pending ? 'Pending' : 'Open')) {
      stats.reviewItemsCreated += 1;
      stats.proposedApplications += 1;
    }
    matchStatus = pending ? 'Pending application' : 'Proposed';
    matchBasis = reason;
  } else {
    if (addReviewItem_(reviewSheet, parsed, state, parsed.reason)) {
      stats.reviewItemsCreated += 1;
    }
    matchStatus = 'Unmatched';
    matchBasis = parsed.reason || 'No stable application identity';
  }

  appendEvent_(eventsSheet, parsed, matchStatus, matchBasis, runId);
  state.messageIds.add(messageId);
  if (state.eventRowByMessageId) {
    state.eventRowByMessageId.set(messageId, {
      row: eventsSheet.getLastRow(),
      eventType: parsed.eventType,
      applicationId: parsed.applicationId,
      matchStatus,
    });
  }
  if (parsed.applicationId) {
    addMapSet_(state.appSenders, parsed.applicationId, emailAddress_(parsed.sender).toLowerCase());
    if (parsed.requisitionId && state.appRequisitions) {
      addMapSet_(state.appRequisitions, parsed.applicationId, parsed.requisitionId);
    }
  }
  if (parsed.threadId && parsed.applicationId) {
    addMapSet_(state.threadToApplications, parsed.threadId, parsed.applicationId);
  }
  if (parsed.tenant && parsed.requisitionId && parsed.applicationId) {
    addMapSet_(
      state.tenantReqToApplications,
      `${parsed.tenant}|${parsed.requisitionId}`,
      parsed.applicationId
    );
  }
  stats.eventsWritten += 1;
}

/**
 * Pure text analysis shared by the live run and the regression tests.
 * Line breaks are kept so company and role patterns stop at the end of a line.
 * The whole body is classified (no cut-off); quoted reply and forwarded history are removed first.
 */
function analyzeText_(subjectValue, senderValue, rawBody, directionValue) {
  const subject = cleanText_(subjectValue);
  const sender = String(senderValue || '');
  const rawText = String(rawBody || '');
  const oversized = rawText.length > JOB_TRACKER.MAX_BODY_CHARS;
  const body = oversized ? cleanBody_(rawText.slice(0, 20000)) : stripQuotedReply_(cleanBody_(rawText));
  const direction = directionValue || (
    sender.toLowerCase().includes(JOB_TRACKER.USER_EMAIL.toLowerCase()) ? 'Outbound' : 'Inbound'
  );
  const contentBody = removeBoilerplate_(body);
  const tenant = extractTenant_(sender);
  const requisitionId = extractRequisition_(sender, subject, body);
  const classification = oversized
    ? eventClassification_(
      'Unresolved',
      `Body is ${rawText.length} characters (over ${JOB_TRACKER.MAX_BODY_CHARS}); not classified automatically.`,
      false,
      true
    )
    : classifyEvent_(`${subject}\n${body}`, direction, sender);
  const company = extractCompany_(subject, sender, contentBody, tenant);
  const extractedRole = extractRole_(subject, contentBody);
  let role = isPlausibleRole_(extractedRole) ? extractedRole : '';
  if (role && company && normalizeCompany_(role) === normalizeCompany_(company)) role = '';
  const source = detectSource_(sender, subject, body, direction);
  const confidence = determineConfidence_(classification.eventType, company, role, sender, tenant);
  return {
    subject,
    sender,
    body,
    // Normalized text used to spot other job titles from the same employer during matching.
    bodyKey: normalize_(`${subject} ${contentBody}`).slice(0, 20000),
    direction,
    tenant,
    requisitionId,
    classification,
    company,
    role,
    source,
    confidence,
  };
}

/** True when a decision phrase appears with no "if / unless / candidates who" earlier in its sentence. */
function findDecision_(units, patterns) {
  return units.some(unit => unit.clauses.some(clause => patterns.some(pattern => {
    const match = pattern.exec(clause.text);
    return Boolean(match) && !prefixHedged_(unit.sentence, clause.offset + match.index);
  })));
}

/** True when a step phrase appears in a sentence that is not hedged or conditional. */
function findStep_(units, patterns) {
  return units.some(unit => !sentenceHedged_(unit.sentence) &&
    unit.clauses.some(clause => patterns.some(pattern => pattern.test(clause.text))));
}

function sentenceHedged_(sentence) {
  const text = sentence.replace(BENIGN_IF_RE, ' ');
  return CONDITIONAL_RE.test(text) || FUTURE_HEDGE_RE.test(text);
}

function splitSentences_(text) {
  return String(text || '')
    .replace(/\r/g, '\n')
    .split(/\n+|(?<=[.!?])\s+/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
}

/** Lowercase, accent-free text that keeps apostrophes and clause punctuation for hedge checks. */
function lightNorm_(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[^a-z0-9,;:' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Keeps line structure: collapses spaces within a line, trims lines, limits blank lines. */
function cleanBody_(value) {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Drops boilerplate sentences (scam warnings, EEO, sponsorship, unsubscribe) while keeping line breaks. */
function removeBoilerplate_(body) {
  return String(body || '')
    .split('\n')
    .map(line => line
      .split(/(?<=[.!?])\s+/)
      .filter(sentence => !BOILERPLATE_RE.test(lightNorm_(sentence)))
      .join(' '))
    .join('\n');
}

/** Manual: re-applies headers, validation, formulas, and formats now. */
function forceTrackerSchemaRepair() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('Another tracker run is active.');
  try {
    const spreadsheet = SpreadsheetApp.openById(JOB_TRACKER.SPREADSHEET_ID);
    ensureTrackerSchema_(
      spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.APPLICATIONS),
      spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.EVENTS),
      spreadsheet.getSheetByName(JOB_TRACKER.SHEETS.REVIEW),
      true
    );
  } finally {
    lock.releaseLock();
  }
}

function isCreationCandidate_(parsed) {
  if (parsed.direction !== 'Inbound' || parsed.confidence !== 'high' || !parsed.company) return false;
  return [
    'Application Submitted',
    'Interview',
    'Assessment',
    'Offer',
    'Offer Withdrawn',
    'Rejection',
  ].includes(parsed.eventType);
}

function buildProposedApplicationReason_(parsed) {
  return `Proposed new application (auto-create is off): ${parsed.eventType} from ${parsed.company}` +
    `${parsed.role ? ` for ${parsed.role}` : ''}. No existing application matched.`;
}

/** Trims a captured employer phrase down to the employer name. */
function refineCompany_(value) {
  let text = cleanText_(value);
  const atMatch = text.match(/\b(?:role|position|opportunity|job|opening)\s+(?:at|with)\s+(.+)$/i);
  if (atMatch) text = atMatch[1];
  text = text
    .split(/\s+(?:for|regarding|about)\s+(?:the|a|an|our|your|this)\b/i)[0]
    .split(/,\s+(?:we|our|you|your|and|please|i|the|thank|thanks)\b/i)[0]
    .split(/\s+(?:we|we've|we'll|our|you|your|please)\s/i)[0]
    .replace(/^the\s+/i, '');
  return text.trim();
}

/** Company comparison key: ignores punctuation, legal suffixes, and domain endings (Acme, Inc. = Acme; Honeycomb.io = Honeycomb). */
function normalizeCompany_(value) {
  const tokens = normalize_(value).split(' ').filter(Boolean);
  while (tokens.length > 1 && COMPANY_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) tokens.pop();
  if (tokens.length > 1 && tokens[0] === 'the') tokens.shift();
  return tokens.join(' ');
}

/** Role comparison tokens: expands common abbreviations and drops filler, locations, and requisition numbers. */
function roleTokens_(value) {
  const tokens = new Set();
  normalize_(value).split(/\s+/).forEach(token => {
    if (!token || ROLE_IGNORED_TOKENS.has(token) || /^\d+$/.test(token)) return;
    String(ROLE_TOKEN_MAP[token] || token).split(' ').forEach(part => tokens.add(part));
  });
  return tokens;
}

function ensureRowCapacity_(sheet, row) {
  const maxRows = sheet.getMaxRows();
  if (row <= maxRows) return;
  sheet.insertRowsAfter(maxRows, Math.max(100, row - maxRows));
  expandConditionalFormatRanges_(sheet);
}

function checkProjectTimeZone_(stats) {
  try {
    const projectZone = Session.getScriptTimeZone();
    const now = new Date();
    if (projectZone && Utilities.formatDate(now, projectZone, 'Z') !== Utilities.formatDate(now, JOB_TRACKER.TIME_ZONE, 'Z')) {
      stats.warnings.push(`Apps Script project time zone is ${projectZone}; set it to ${JOB_TRACKER.TIME_ZONE} in Project Settings so email dates do not shift by a day.`);
    }
  } catch (error) {
    // Time-zone check is advisory only.
  }
}

function loadFailureCounts_() {
  try {
    return JSON.parse(PropertiesService.getScriptProperties().getProperty('MESSAGE_FAILURE_COUNTS') || '{}');
  } catch (error) {
    return {};
  }
}

function saveFailureCounts_(counts) {
  const entries = Object.entries(counts || {}).slice(-200);
  PropertiesService.getScriptProperties().setProperty('MESSAGE_FAILURE_COUNTS', JSON.stringify(Object.fromEntries(entries)));
}

/**
 * Counts a failed message. After MAX_MESSAGE_FAILURES, logs it as Failed and queues it for review
 * so it stops blocking the checkpoint. Returns true when the message was retired that way.
 */
function recordMessageFailure_(failureCounts, messageId, message, errorTextValue, runId, state, eventsSheet, reviewSheet) {
  const count = (Number(failureCounts[messageId]) || 0) + 1;
  failureCounts[messageId] = count;
  if (count < JOB_TRACKER.MAX_MESSAGE_FAILURES) return false;
  try {
    const stub = failedMessageStub_(message, messageId, runId, errorTextValue);
    addReviewItem_(reviewSheet, stub, state, stub.reason);
    appendEvent_(eventsSheet, stub, 'Failed', stub.reason, runId);
    state.messageIds.add(messageId);
    delete failureCounts[messageId];
    return true;
  } catch (error) {
    return false;
  }
}

function failedMessageStub_(message, messageId, runId, errorTextValue) {
  const safe = getter => {
    try {
      return getter();
    } catch (error) {
      return '';
    }
  };
  const timestamp = safe(() => message.getDate()) || new Date();
  return {
    messageId,
    threadId: safe(() => message.getThread().getId()),
    emailTimestamp: timestamp,
    emailDate: dateOnly_(timestamp),
    dateApplied: '',
    direction: 'Inbound',
    eventType: 'Unresolved',
    statusSignal: false,
    employerActivity: false,
    company: '',
    role: '',
    applicationId: '',
    sender: String(safe(() => message.getFrom()) || ''),
    subject: cleanText_(safe(() => message.getSubject())),
    gmailUrl: `https://mail.google.com/mail/u/0/#all/${messageId}`,
    tenant: '',
    requisitionId: '',
    source: '',
    confidence: 'low',
    classifierVersion: JOB_TRACKER.CLASSIFIER_VERSION,
    runId,
    reason: `Processing failed ${JOB_TRACKER.MAX_MESSAGE_FAILURES} times: ${errorTextValue}`.slice(0, 500),
  };
}

/** Emails you when a run has errors, stops early, has warnings, or proposes applications or updates. */
function notifyIfNeeded_(stats) {
  if (!JOB_TRACKER.NOTIFY_EMAIL) return;
  const errors = stats.errors || [];
  const warnings = stats.warnings || [];
  if (!errors.length && !stats.partial && !warnings.length && !stats.proposedApplications && !stats.proposedUpdates) return;
  const lines = [
    `Run ${String(stats.runId || '').slice(0, 8)} (${stats.runType || 'Daily live refresh'})`,
    '',
    stats.proposedApplications
      ? `${stats.proposedApplications} possible new application(s) are in Review Queue (type "Proposed application"). Confirmations are Pending for the Codex status sync, which creates them from Job Alerts Review.`
      : '',
    stats.proposedUpdates
      ? `${stats.proposedUpdates} proposed update(s) to existing applications are in Review Queue (type "Proposed update"). Rejections and withdrawals are marked Pending for the Codex status sync; interview, assessment, and offer stages are Open for you.`
      : '',
    stats.partial
      ? `Stopped early at the time limit${stats.remaining ? `; ${stats.remaining} message(s) left` : ''}. The rest will be processed next run, and the checkpoint was not advanced.`
      : '',
    ...errors.slice(0, 10).map(error => `Error: ${error}`),
    ...warnings.slice(0, 10).map(warning => `Warning: ${warning}`),
    '',
    `Examined ${stats.messagesExamined}; events ${stats.eventsWritten}; created ${stats.applicationsCreated}; updated ${stats.applicationsUpdated}; review items ${stats.reviewItemsCreated}; dismissed ${stats.dismissed}.`,
    `Tracker: https://docs.google.com/spreadsheets/d/${JOB_TRACKER.SPREADSHEET_ID}/edit`,
  ].filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== ''));
  const subject = errors.length
    ? 'Job tracker: run had errors'
    : stats.partial ? 'Job tracker: run stopped early' : 'Job tracker: needs your review';
  try {
    MailApp.sendEmail(JOB_TRACKER.NOTIFY_EMAIL, subject, lines.join('\n'));
  } catch (error) {
    console.error(`Job tracker notification failed: ${errorText_(error)}`);
  }
}

function errorText_(error) {
  return String(error && error.message ? error.message : error);
}

function buildCandidateQuery_(afterEpoch) {
  return [
    `after:${afterEpoch}`,
    '-in:spam',
    '-in:trash',
    '{',
    'subject:application',
    'subject:applied',
    'subject:applying',
    'subject:interview',
    'subject:candidacy',
    'subject:"next steps"',
    'subject:"phone screen"',
    'subject:assessment',
    'subject:offer',
    'subject:opportunity',
    'subject:availability',
    'subject:screen',
    'subject:recruiting',
    '"thank you for applying"',
    '"we received your job application"',
    '"regret to inform"',
    '"not moving forward"',
    '"other candidates"',
    '"no longer available"',
    '"been filled"',
    'from:ashbyhq.com',
    'from:greenhouse.io',
    'from:greenhouse-mail.io',
    'from:lever.co',
    'from:icims.com',
    'from:myworkday.com',
    'from:workday.com',
    'from:jobvite.com',
    'from:smartrecruiters.com',
    'from:teamtailor.com',
    'from:recruiting.examplehealthgroup.example',
    'from:gem.com',
    'from:rippling.com',
    'from:workablemail.com',
    'from:workable.com',
    'from:bamboohr.com',
    'from:paylocity.com',
    'from:ultipro.com',
    'from:ukg.com',
    'from:breezy.hr',
    'from:recruitee.com',
    'from:applytojob.com',
    'from:dover.com',
    'from:pinpointhq.com',
    'from:paycomonline.net',
    'from:oraclecloud.com',
    'from:taleo.net',
    'from:successfactors.com',
    'from:avature.net',
    'from:linkedin.com',
    'from:indeed.com',
    '}',
    '-from:jobalerts-noreply@linkedin.com',
    '-from:jobs-listings@linkedin.com',
    '-from:messages-noreply@linkedin.com',
    '-from:editors-noreply@linkedin.com',
    '-from:donotreply@match.indeed.com',
    '-from:alert@indeed.com',
    '-from:nurture.icims.com',
  ].join(' ');
}

/** Removes quoted reply and forwarded history (Gmail, Outlook, "Original Message", lines starting with ">"). */
function stripQuotedReply_(body) {
  let text = String(body || '');
  const markers = [
    /^on [^\n]{5,300}(?:\n[^\n]{0,120})?\swrote:\s*$/im,
    /^-{2,}\s*(?:original|forwarded) message\s*-{2,}\s*$/im,
    /^_{8,}\s*\nfrom:/im,
    /^from: [^\n]+\n(?:sent|date): [^\n]+/im,
    /^begin forwarded message:?\s*$/im,
  ];
  markers.forEach(marker => {
    const match = text.match(marker);
    if (match) text = text.slice(0, match.index);
  });
  return text
    .split('\n')
    .filter(line => !/^>/.test(line))
    .join('\n')
    .trim();
}

/**
 * Splits text into sentences (subject on its own, hard-wrapped body lines rejoined), then into
 * non-boilerplate clauses with their position in the sentence.
 */
function buildUnits_(text) {
  const value = String(text || '').replace(/\r/g, '\n');
  const newline = value.indexOf('\n');
  const subject = newline >= 0 ? value.slice(0, newline) : value;
  const body = newline >= 0 ? unwrapLines_(value.slice(newline + 1)) : '';
  return [subject, body]
    .flatMap(part => splitSentences_(part))
    .map(lightNorm_)
    .filter(Boolean)
    .map(sentence => {
      const clauses = [];
      const clausePattern = /[^,;:]+/g;
      let match = clausePattern.exec(sentence);
      while (match) {
        if (!BOILERPLATE_RE.test(match[0])) clauses.push({ text: match[0], offset: match.index });
        match = clausePattern.exec(sentence);
      }
      return { sentence, clauses };
    });
}

function anyClause_(units, pattern) {
  return units.some(unit => unit.clauses.some(clause => pattern.test(clause.text)));
}

/** Everything before the phrase in its sentence, so "If, after review, we are not..." stays conditional. */
function prefixHedged_(sentence, index) {
  const prefix = sentence.slice(0, index).replace(BENIGN_IF_RE, ' ');
  return CONDITIONAL_RE.test(prefix) || PREFIX_HEDGE_RE.test(prefix);
}

/** Works out what an event would change on an application, without writing anything. */
function planApplicationChanges_(application, parsed) {
  const changes = [];
  const incomingDate = parsed.emailDate;
  const incomingTimestamp = parsed.emailTimestamp;

  if (
    parsed.eventType === 'Application Submitted' &&
    !application.dateApplied &&
    canAutomateField_(application, 'Date Applied')
  ) {
    changes.push({ field: 'Date Applied', column: APP_COL.DATE_APPLIED, value: incomingDate, isDate: true, clearFlag: 'Date applied unknown' });
  }
  if ((!application.firstContact || incomingDate < application.firstContact) && canAutomateField_(application, 'First Contact')) {
    changes.push({ field: 'First Contact', column: APP_COL.FIRST_CONTACT, value: incomingDate, isDate: true });
  }
  if (
    parsed.employerActivity &&
    (!application.lastEmployerActivity || incomingDate > application.lastEmployerActivity) &&
    canAutomateField_(application, 'Last Employer Activity')
  ) {
    changes.push({ field: 'Last Employer Activity', column: APP_COL.LAST_EMPLOYER_ACTIVITY, value: incomingDate, isDate: true });
  }
  if (!application.company && parsed.company && parsed.confidence !== 'low' && canAutomateField_(application, 'Company')) {
    changes.push({ field: 'Company', column: APP_COL.COMPANY, value: parsed.company });
  }
  if (!application.role && parsed.role && parsed.confidence !== 'low' && canAutomateField_(application, 'Role')) {
    changes.push({ field: 'Role', column: APP_COL.ROLE, value: parsed.role, clearFlag: 'Missing role' });
  }
  if (!application.source && parsed.source && canAutomateField_(application, 'Source')) {
    changes.push({ field: 'Source', column: APP_COL.SOURCE, value: parsed.source });
  }

  const stage = stageForEvent_(parsed.eventType);
  if (stage && canAutomateField_(application, 'Highest Stage')) {
    const currentStage = String(application.highestStage || 'Recruiter Contact');
    const order = stageOrder_();
    if ((order[stage] || 0) > (order[currentStage] || 0)) {
      changes.push({ field: 'Highest Stage', column: APP_COL.HIGHEST_STAGE, value: stage });
    }
  }

  const isNewerStatus = parsed.statusSignal && (
    !application.latestStatusAt || incomingTimestamp > application.latestStatusAt
  );
  if (isNewerStatus && canAutomateField_(application, 'Outcome')) {
    let nextOutcome = application.outcome || 'Open';
    if (parsed.eventType === 'Rejection') nextOutcome = 'Rejected';
    if (parsed.eventType === 'Offer Withdrawn') nextOutcome = 'Offer Withdrawn';
    // Only an explicit renewed process reopens a closed application. Recruiter outreach does not.
    if (['Interview', 'Assessment', 'Offer'].includes(parsed.eventType) && nextOutcome !== 'Open') {
      nextOutcome = 'Open';
    }
    if (nextOutcome !== application.outcome) {
      changes.push({ field: 'Outcome', column: APP_COL.OUTCOME, value: nextOutcome });
    }
  }
  return { changes, latestStatusAt: isNewerStatus ? incomingTimestamp : null };
}

/** Writes planned changes to the sheet and the in-memory application. Returns true if anything changed. */
function applyPlannedChanges_(sheet, application, changes, latestStatusAt) {
  changes.forEach(change => {
    const cell = sheet.getRange(application.row, change.column);
    cell.setValue(change.value);
    if (change.isDate) cell.setNumberFormat('mm/dd/yy');
    if (change.clearFlag) clearReviewFlag_(sheet, application.row, change.clearFlag);
    application[APPLICATION_FIELD_KEYS[change.field]] = change.value;
  });
  if (latestStatusAt) application.latestStatusAt = latestStatusAt;
  return changes.length > 0;
}

/** "Proposed: APP-2026-001 | Outcome=Rejected | Highest Stage=Interview" (parsed back by resolveSatisfiedProposals_). */
function formatProposal_(applicationId, changes) {
  const parts = changes.map(change => {
    const value = change.value instanceof Date
      ? Utilities.formatDate(change.value, JOB_TRACKER.TIME_ZONE, 'yyyy-MM-dd')
      : String(change.value);
    return `${change.field}=${value}`;
  });
  return `Proposed: ${applicationId} | ${parts.join(' | ')}`;
}

/**
 * Settles open and pending proposals, using Applications and the Email Events row for the same
 * Gmail message ID. Codex handoff states on that row:
 *   Pending decision / Pending application  - written by this script; Codex has not acted yet.
 *   Applied by status sync                  - Codex verified the email and applied its decision.
 *   Needs review                            - Codex could not verify or uniquely match the email.
 * Outcomes for the Review Queue item:
 *   Resolved   - the application now shows the proposed decision (or the proposed application exists).
 *   Superseded - Codex applied a different decision; the proposal no longer applies.
 *   Open       - Codex flagged it for you.
 * When an item resolves while its event row still says Pending, the row is set to "Decision applied".
 * Returns the number of items settled.
 */
function resolveSatisfiedProposals_(reviewSheet, eventsSheet, state) {
  if (reviewSheet.getLastRow() <= 5) return 0;
  const rows = reviewSheet.getRange(6, 1, reviewSheet.getLastRow() - 5, 10).getValues();
  const order = stageOrder_();
  const events = state.eventRowByMessageId || new Map();
  let settled = 0;

  const setEventStatus = (event, status) => {
    if (!event || !eventsSheet) return;
    eventsSheet.getRange(event.row, 8).setValue(status);
    event.matchStatus = status;
  };

  rows.forEach((row, index) => {
    const type = String(row[1] || '');
    const status = String(row[9] || '');
    if (!['Proposed update', 'Proposed application'].includes(type)) return;
    if (!['Pending', 'Open'].includes(status)) return;
    const messageId = String(row[6] || '');
    const event = events.get(messageId);
    const eventStatus = event ? event.matchStatus : '';
    let outcome = '';

    if (type === 'Proposed update') {
      const match = String(row[8] || '').match(/^Proposed: (\S+) \| (.+)$/);
      const app = match ? state.applicationById.get(match[1]) : null;
      const satisfied = Boolean(app) && match[2].split(' | ').every(part => {
        const separator = part.indexOf('=');
        const field = part.slice(0, separator);
        const value = part.slice(separator + 1);
        if (field === 'Outcome') return String(app.outcome) === value;
        if (field === 'Highest Stage') return (order[app.highestStage] || 0) >= (order[value] || 0);
        if (field === 'Date Applied') return Boolean(validDate_(app.dateApplied));
        if (field === 'Company') return Boolean(app.company);
        if (field === 'Role') return Boolean(app.role);
        return true;
      });
      if (satisfied) outcome = 'Resolved';
    } else {
      const linkedId = event && event.applicationId && state.applicationById.has(event.applicationId)
        ? event.applicationId
        : state.evidenceToApplication.get(messageId);
      if (linkedId && state.applicationById.has(linkedId)) outcome = 'Resolved';
    }

    if (!outcome && eventStatus === 'Applied by status sync') outcome = 'Superseded';
    if (!outcome && eventStatus === 'Needs review' && status === 'Pending') outcome = 'Open';
    if (!outcome) return;

    reviewSheet.getRange(index + 6, 10).setValue(outcome);
    if (outcome === 'Resolved' && ['Pending decision', 'Pending application'].includes(eventStatus)) {
      setEventStatus(event, 'Decision applied');
    }
    settled += 1;
  });
  return settled;
}

/** Rejoins plain-text hard wraps: a line that does not end a sentence and is followed by a lowercase word. */
function unwrapLines_(text) {
  return String(text || '').replace(/([^.!?:;\n])[ \t]*\n[ \t]*(?=[a-z])/g, '$1 ');
}

/**
 * Two job titles refer to the same job when their words are identical after expanding abbreviations
 * (Sr. = Senior, Ops = Operations, Mgr = Manager) and ignoring location words and requisition numbers.
 * Seniority and level are kept: Senior != Staff, and "Product Manager II" != "Product Manager".
 * "Sr. Product Ops Manager - Remote" = "Senior Product Operations Manager";
 * "Senior Data Engineer" != "Senior Data Analyst"; "Product Manager" != "Product Marketing Manager".
 */
function rolesCompatible_(left, right) {
  const a = Array.from(roleTokens_(left));
  const b = Array.from(roleTokens_(right));
  if (!a.length || !b.length || a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every(token => bSet.has(token));
}

/** True when the normalized email text contains every core word of the title, in order. */
function mentionsRole_(bodyKey, role) {
  const text = ` ${String(bodyKey || '')} `;
  const core = normalize_(role).split(' ')
    .map(token => ROLE_TOKEN_MAP[token] || token)
    .join(' ')
    .split(' ')
    .filter(token => token && !ROLE_IGNORED_TOKENS.has(token) && !ROLE_LEVEL_TOKENS.has(token) && !/^\d+$/.test(token));
  if (!core.length) return false;
  const expanded = text.split(' ').map(token => ROLE_TOKEN_MAP[token] || token).join(' ');
  return expanded.includes(` ${core.join(' ')} `);
}

/* ---------------------------------------------------------------------------
 * Classifier phrase lists (2026-11-15.1).
 * All patterns run on lightNorm_ text: lowercase, accents removed, apostrophes kept,
 * other punctuation turned into spaces ("take-home" becomes "take home").
 * Keep these in sync with the Codex "Application status sync" prompt.
 * ------------------------------------------------------------------------- */

const NOISE_SENDER_RE = /(?:jobalerts-noreply|jobs-listings|messages-noreply|editors-noreply)@linkedin\.com|donotreply@match\.indeed\.com|alert@indeed\.com|@nurture\.icims\.com|noreply@glassdoor\.com|@ziprecruiter\.com/;

// Whole sentences that are footer or legal boilerplate. They never decide an event.
const BOILERPLATE_RE = /\b(?:scams?|fraud\w*|phishing|impersonat\w*|never (?:ask|request|require|charge|extend|make|send|offer)|will not (?:ask|request|charge)|payments?|wire transfers?|gift cards?|sponsor\w*|visas?|equal (?:employment )?opportunity|eeo|affirmative action|reasonable accommodations?|unsubscribe|privacy (?:policy|notice|statement)|do not reply|don't reply|no ?reply|all rights reserved|copyright|follow us|manage (?:your )?(?:email )?preferences|job alerts?|talent (?:community|network)|this (?:e ?mail|message) (?:was|is) (?:sent|intended|confidential))\b/;

// Subject lines of discovery/alert mail. Checked on the first line only.
const DISCOVERY_SUBJECT_RE = /^(?:your )?job alert|\bnew jobs? (?:for you|matching|in)\b|\bjobs? for you\b|\brecommended jobs?\b|\bjobs? (?:that )?match(?:es|ing)? your\b|\btop job picks\b|\b\d+ new jobs?\b|\bjobs you may be interested in\b/;

// Conditions and relative clauses that make a phrase hypothetical ("if we are not moving forward",
// "if, after review, we are not moving forward", "candidates who are not selected").
// Checked against everything before the phrase in its sentence, so commas cannot hide an opening "if".
// When in doubt this fails closed: the email is logged without changing the application.
const CONDITIONAL_RE = /\b(?:if|unless|whether|in the event|should (?:we|you|your|the|our|there)|once (?:we|our|the|your)|(?:candidates|applicants|those|anyone) (?:who|that|whose))\b/;

// Time, permission, and negation words before a decision phrase ("until the position is filled",
// "we may withdraw the offer", "this delay does not mean we are not moving forward").
const PREFIX_HEDGE_RE = /\b(?:until|once|when|whenever|as soon as|may|might|reserves? the right|right to|does not mean|doesn't mean|not because|no indication)\b/;

// Future or possible steps ("a recruiter will reach out to schedule", "some roles include").
const FUTURE_HEDGE_RE = /\b(?:will|may|might|would|could|can) (?:reach out|contact you|be in touch|get in touch|follow up|be contacting|be asked|be invited|be required)\b|\bwe'?ll be in touch\b|\bmay (?:include|require|involve)\b|\b(?:some|certain) (?:roles|positions|candidates)\b/;

// "if" phrases that do not make a sentence conditional ("let me know if none of these times work").
const BENIGN_IF_RE = /\bif (?:you have any (?:questions|concerns)|possible|that works|this works|none of (?:these|those|the)|needed|helpful|you need|you prefer|you'd prefer|convenient)\b|\bshould you have any (?:questions|concerns)\b/g;

const OFFER_WITHDRAWN_PATTERNS = Object.freeze([
  /\boffer (?:has been |was |is being )?(?:withdrawn|rescinded)\b/,
  /\b(?:withdraw|withdrawing|withdrew|rescind|rescinding|rescinded) (?:the |your |our |this )?(?:job |employment )?offer\b/,
]);

// An explicit decision about this candidacy. Always a rejection unless conditional.
const STRONG_REJECTION_PATTERNS = Object.freeze([
  /\b(?:decided|chosen|elected|opted) not to (?:move forward|proceed|pursue|progress|advance|continue)\b/,
  /\b(?:decided|chosen|elected|opted|made the decision|decision) to (?:move forward|proceed|go forward|continue|pursue|progress|go) with (?:other|another|a different|different|more qualified) (?:candidates?|applicants?|individuals?)\b/,
  /\b(?:move|moving|go|going|went|gone) (?:forward )?with (?:other|another|a different) (?:candidates?|applicants?)\b/,
  /\b(?:pursue|pursuing) other (?:candidates|applicants)\b/,
  /\bselected (?:another|a different|other) (?:candidates?|applicants?)\b/,
  /\b(?:extend(?:ed)?|made|make|accepted|offered) (?:an |the |our )?offer (?:to|with) (?:another|a different|other) (?:candidate|applicant)/,
  /\byou (?:were|are|have) not (?:been )?selected\b|\byour (?:application|candidacy|profile) (?:was|is|has) not (?:been )?selected\b|\bnot (?:been )?selected (?:for|to move forward|to proceed)\b/,
  /\bnot (?:be )?(?:moving|going to move) forward with (?:your|you)\b|\b(?:will not|won't|wont) be (?:moving forward|proceeding|progressing|advancing|continuing) with (?:your|you)\b/,
  /\b(?:unable to|not able to|cannot|can't|can not) (?:move forward|proceed) with (?:your|you)\b|\b(?:unable|not able) to offer you (?:the|this|a|an) (?:position|role|job|opportunity)\b/,
  /\b(?:position|role|requisition) (?:has been|was|has now been|is now|is) (?:filled|closed|cancell?ed|put on hold)\b/,
  /\b(?:have|has) (?:now )?filled (?:the|this|that|our) .{0,100}?(?:position|role|opening)\b/,
  /\b(?:position|role|job|opening|vacancy) is no longer (?:available|open|being filled)\b/,
  /\bno longer (?:considering|under consideration|moving forward|being considered|in consideration)\b/,
  /\b(?:go|going|gone) in a different direction\b/,
]);

// Rejection-like wording that also appears in scheduling mail ("we regret to inform you the hiring
// manager is out sick"). Counts only when the email has no clear interview, assessment, or offer step.
const WEAK_REJECTION_PATTERNS = Object.freeze([
  /\bregret to (?:inform|let you know|share|advise)\b/,
  /\bnot (?:be )?moving forward\b/,
  /\b(?:will not|won't|wont) be (?:moving forward|proceeding|progressing|advancing|continuing)\b/,
  /\bnot (?:be )?proceeding\b/,
  /\bmore closely (?:aligns?|aligned|matches|match|fits?|meets?)\b/,
]);

const OFFER_PATTERNS = Object.freeze([
  /\bpleased to (?:extend|offer|present)(?: you)?(?: (?:an|the|a))? (?:formal |verbal |written |conditional )?(?:offer|position|role)\b/,
  /\bextend(?:ing)? (?:to )?you (?:an?|the|our) (?:formal |verbal |written |conditional )?offer\b|\bextend(?:ing)? (?:an|our|the) (?:formal |verbal |written |conditional )?offer (?:to you|of employment to you)\b/,
  /\b(?:verbal|formal|written) offer (?:for|to join|of employment)\b/,
  /\b(?:we'd|we would|i'd|i would) like to offer you (?:the|a|this)\b/,
]);

// "Offer letter" counts only with employment context, so a conference "offer letter" is not a job offer.
const OFFER_LETTER_PATTERNS = Object.freeze([
  /\b(?:your|the attached|attached is your) offer letter\b|\boffer letter (?:is )?attached\b/,
  /\boffer of employment\b/,
]);
const EMPLOYMENT_CONTEXT_RE = /\b(?:start date|base (?:salary|pay)|salary|compensation|equity|stock options?|benefits|signing bonus|employment|job title|position|role|join (?:the|our) team)\b/;

const ASSESSMENT_PATTERNS = Object.freeze([
  /\b(?:complete|take|finish|submit|start) (?:the |an? |this |your |our )?(?:(?:attached|enclosed|following|linked|online|short|brief|technical|skills|coding|hackerrank|codility|testgorilla|codesignal|criteria|vervoe|karat) )*(?:assessment|skills test|take home|exercise|case study|work sample|challenge)\b/,
  /\b(?:assessment|skills test|take home|exercise|case study|work sample|challenge) (?:link|invitation|invite|is attached|attached|instructions|is due|deadline|is now available)\b/,
  /\binvit(?:e|ed|ing) you to (?:complete|take|start) (?:the |an? |this |your |our )?(?:(?:online|short|technical|skills|coding) )*(?:assessment|test|exercise|challenge|case study|take home)\b/,
]);

// Invitations and scheduling only. Descriptions of a process ("our process includes a phone screen
// and a final round") and signature links ("Book time with me") do not count.
const INTERVIEW_PATTERNS = Object.freeze([
  /\b(?:would|'d) (?:like|love) to (?:schedule|invite you|set up|arrange|book|move you forward)\b/,
  /\binvit(?:e|ing) you to (?:an? |the |our )?(?:interview|call|conversation|screen|phone screen|chat|meet|onsite|virtual|video)\b/,
  /\b(?:please|kindly|feel free to|go ahead and|next step is to|use (?:this|the|my) (?:link|calendar)(?: below)? to|(?:click|tap) (?:here|below|the link) to) (?:schedule|book|pick|choose|select|grab|reschedule) (?:a |an |your |the |some )?(?:time|slot|call|interview|screen|phone screen|conversation|chat|meeting)\b/,
  /\b(?:share|send|provide|let me know|let us know) (?:me |us )?(?:your |some )?availability\b/,
  /\bavailability for (?:a |an |the )?(?:call|interview|screen|phone screen|conversation|chat|meeting)\b/,
  /\byour interview (?:is|has been) (?:scheduled|confirmed|booked|set)\b|\binterview (?:confirmation|invitation|invite|is scheduled|has been scheduled)\b/,
  /\b(?:need|needs|have|had) to reschedule (?:your|the|our) (?:interview|call|screen|phone screen|meeting|conversation)\b/,
  /\b(?:selected|invited|advanc(?:e|ed|ing)|mov(?:e|ed|ing)) (?:you )?(?:to|for) (?:the )?(?:next|second|final|onsite|panel) (?:round|stage|step|interview)s?\b/,
  /\b(?:can|could) you (?:do|make|meet|join) (?:on )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/,
]);

const SUBMITTED_RE = /\bthank(?:s| you) for (?:applying|your application|submitting your application)\b|\bapplication (?:was |has been |is )?(?:received|submitted|sent|complete)\b|\breceived your (?:job )?application\b|\bapplication confirmation\b|\byour application (?:was|has been) sent to\b/;

const NOISE_PHRASE_RE = /home equity|heloc|benefits enrollment|explore all your .{0,60} benefits|security code|verification code|password reset|reset your password|set up (?:a )?user ?name and password|candidate account (?:setup|set up)|practi[cs]e the interview|recommended jobs?|new jobs for you|jobs? match(?:es|ing)?|and \d+ others are hiring|job alert|webinar|newsletter/;

const OUTREACH_RE = /reaching out.{0,80}(?:role|opportunit|position)|(?:would|'d) like to (?:speak|connect|discuss|chat)|interested in (?:speaking|connecting|chatting)|your (?:background|experience|profile).{0,80}(?:role|opportunit|position)/;

// Talent-community and "future roles" notes are not outreach about a live role.
const TALENT_COMMUNITY_RE = /talent (?:community|network|pool)|future (?:roles?|opportunit\w*|openings?|positions?)|keep (?:you|your (?:resume|information|profile|details)) (?:in mind|on file)|stay in touch|stay connected/;

const COMPANY_SUFFIX_TOKENS = new Set([
  'inc', 'incorporated', 'llc', 'l', 'c', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company',
  'plc', 'gmbh', 'lp', 'llp', 'sa', 'ag', 'holdings', 'io', 'ai', 'com', 'app', 'hq',
  'careers', 'recruiting', 'talent',
]);

const ROLE_TOKEN_MAP = Object.freeze({
  sr: 'senior',
  snr: 'senior',
  jr: 'junior',
  mgr: 'manager',
  mngr: 'manager',
  ops: 'operations',
  pgm: 'program',
  prog: 'program',
  dir: 'director',
  assoc: 'associate',
  tech: 'technical',
  sys: 'systems',
  admin: 'administrator',
  cx: 'customer experience',
  vp: 'vice president',
  tpm: 'technical program manager',
});

const ROLE_IGNORED_TOKENS = new Set([
  'a', 'an', 'and', 'at', 'for', 'in', 'of', 'on', 'the', 'to',
  'remote', 'hybrid', 'onsite', 'us', 'usa', 'united', 'states', 'north', 'america',
]);

// Fields whose changes are decisions. In 'propose' mode they go to Review Queue instead of the sheet.
const DECISION_FIELDS = Object.freeze(['Outcome', 'Highest Stage', 'Date Applied', 'Company', 'Role']);

const APPLICATION_FIELD_KEYS = Object.freeze({
  'Date Applied': 'dateApplied',
  'First Contact': 'firstContact',
  'Last Employer Activity': 'lastEmployerActivity',
  Company: 'company',
  Role: 'role',
  Source: 'source',
  'Highest Stage': 'highestStage',
  Outcome: 'outcome',
});

// Seniority and level words ignored only when spotting another job's title in an email body
// (wider net = more emails sent to review). Title matching itself keeps seniority.
const ROLE_LEVEL_TOKENS = new Set(['senior', 'junior', 'staff', 'principal', 'associate', 'entry', 'level', 'i', 'ii', 'iii', 'iv', 'v']);

// Event types the Codex status sync owns. Their proposals are marked Pending and handed to it.
const STATUS_SYNC_EVENT_TYPES = Object.freeze(['Rejection', 'Offer Withdrawn', 'Application Submitted']);
