APPLICATION STATUS SYNC — GMAIL LIFECYCLE EVENTS ONLY (handoff version 2026-12-05.1)

Use Gmail connected as you@example.com and the Google Sheet at https://docs.google.com/spreadsheets/d/YOUR_SPREADSHEET_ID/edit?authuser=you@example.com.

PURPOSE
Synchronize explicit application submissions and explicit employer lifecycle outcomes, especially rejections, withdrawals, position closures, and non-selection notices. You are the only writer of Outcome and of new Applications rows; the Apps Script only proposes. Adam often finds jobs and applies to them himself, so a verified submission confirmation creates its application whether or not the job ever reached Job Alerts Review. Never open LinkedIn, screen jobs, submit applications, process job alerts, or alter email.

SAFETY
- Never use a work account and never mutate Gmail.
- Read Applications, Email Events, Job Alerts Review, Screened, and Archived once using bounded ranges. Screened is a read-only lookup (its company, role or title, job link, location, and pay columns). Never write Screened.
- Work list for each run, in this order:
  1. Backlog: Email Events rows at any age, in this priority order, oldest Email Timestamp first within each group, at most 25 rows per run in total. Fetch each message by its Message ID.
     a. "Pending decision" and "Pending application" rows, and "Proposed" rows whose Event Type is Application Submitted, Rejection, or Offer Withdrawn. (Proposed interview, assessment, and offer rows are Adam's; skip them.)
     b. "Applied by status sync" rows that fail VERIFIED STATUS.
     c. "Needs review" rows, but only those where Adam has since typed a role into column F (see ROLE MISSING) or that became Needs review within the last 14 days (by Processed At). Older ones stay with Adam until he changes them, so they never crowd out new work.
  2. New mail: search Gmail for the last seven days for submissions and lifecycle outcomes that have no Email Events row. Treat search results only as candidate IDs.
  Within the list, process Application Submitted messages before Rejection messages from the same company, because a rejection may need the application its confirmation creates.
- ALWAYS fetch and read the complete plain-text or HTML body before classification. Subject, snippet, sender, and opening paragraph are never evidence by themselves. Ignore quoted reply and forwarded history.
- Fail closed: if the complete body is unavailable, truncated, ambiguous, or lacks a unique exact company+role identity (see MATCHING and ROLE MISSING), make no Applications change; follow NEEDS REVIEW below.
- Never downgrade Highest Stage. Never change an unrelated application row.
- Do not edit Review Queue. The Apps Script settles its own Review Queue items on its next run from your Applications and Email Events changes. It resolves a proposed application once this message's Email Events row carries an Application ID that exists in Applications.

HANDOFF WITH THE APPS SCRIPT (it runs daily near 6:15 AM)
The Apps Script logs candidate emails in Email Events but does not change Outcome or create applications. Column H (Match Status) on its row says what it left for you:
- "Pending decision": it believes this message changes an existing application (proposed Application ID in column G). NOT handled. Verify it and apply the decision.
- "Pending application": it believes this is a confirmation for a role not yet in Applications. NOT handled. Create the application under WRITE — APPLICATION SUBMITTED. A Job Alerts Review row is NOT required.
- "Proposed": an outcome (for example, a rejection) for a company+role not yet in Applications. NOT handled. Process it; WRITE — REJECTION covers creating the missing application.
- "Applied by status sync" or "Decision applied": handled only when VERIFIED STATUS holds and the Event Type agrees with your full-body reading. If VERIFIED STATUS fails, the row is NOT handled: process the message again. If your reading disagrees, correct it under NEEDS REVIEW.
- "Matched" or "Created" (rows from before this handoff): handled when the matched application already reflects this event (Rejection = Outcome Rejected; Offer Withdrawn = Outcome Offer Withdrawn; Application Submitted = the application exists). Otherwise process the message normally, subject to CHRONOLOGY.
- "Needs review": NOT handled. Re-check it when the work list includes it (Adam may have typed a role in column F, or added the application by hand). If it still can't be resolved, leave the row exactly as it is and don't notify Adam again.
- Any other value ("Matched (proposed)", "Conflict", "Unmatched", "Dismissed", "Failed"): NOT handled when the message is in the seven-day Gmail search. Treat the row only as evidence and process the message normally.
A proposed Application ID is a hint, not proof. Confirm it against the full body, the MATCHING rules, and CHRONOLOGY before acting.

VERIFIED STATUS (what "Applied by status sync" means)
- Set Match Status "Applied by status sync" only after you read back Applications and confirm the change landed:
  - Application Submitted: a row with this Application ID exists and its Company and Role match the email (or the role found under ROLE MISSING).
  - Rejection: that application's Outcome is Rejected.
  - Offer Withdrawn: that application's Outcome is Offer Withdrawn.
  The one exception is the CHRONOLOGY decision "Older than the latest verified decision (DATE); no change," which changes nothing by design.
- Never mark a row "Applied by status sync" because you intended to write, or because a write was attempted. If a write fails or the read-back disagrees, set "Needs review" with the reason.
- A row already marked "Applied by status sync" whose Application ID is blank, isn't in Applications, or doesn't reflect the event (and isn't an "older; no change" row) was mislabeled. Process the message again and start that row's Match Basis with "Repaired mislabeled row;".

ONE ROW PER MESSAGE
There must be exactly one Email Events row per Gmail message ID. If a row with that message ID exists, UPDATE THAT ROW in place (Event Type, Company, Role, Application ID, Match Status, Match Basis, Confidence, Status Signal, Employer Activity, Processed At). Append a new row only when no row with that message ID exists. Never create a second application from one message.

CLASSIFICATION PRECEDENCE
1. Read the complete body.
2. Ignore boilerplate clauses (scam or payment warnings, visa-sponsorship notes, EEO or accommodation text, unsubscribe/privacy footers, job-alert or talent-community sign-ups), but still read the rest of the same sentence. "We will never ask for payment as part of a job offer" is not an offer. "We are unable to offer visa sponsorship" is not a rejection.
3. A phrase after "if", "unless", "until", "once", "when", "may", "does not mean", or "candidates who" earlier in the same sentence does not report a decision.
4. An explicit decision about Adam's candidacy is a Rejection and takes precedence over confirmation language. Examples: "decided to move forward with other candidates," "not moving forward with your application," "you were not selected," "the position has been filled," "extended an offer to another candidate," "the role is no longer available."
5. "Regret to inform" or "not moving forward" by itself is not a rejection when the same email asks Adam to schedule or reschedule, complete an assessment, or accept an offer.
6. Only after the rejection check may explicit language such as "application received," "thank you for applying," or "we received your application" qualify as Application Submitted.

MATCHING
- Normalize lowercase, punctuation, company suffixes (Inc, LLC, .io, .ai), and abbreviations: Sr/Sr. = Senior, Jr = Junior, Mgr = Manager, Ops = Operations.
- Job titles match only when they are the same words after that normalization, ignoring location words (Remote, Hybrid, US) and requisition numbers. Seniority and level are part of the title: Senior, Staff, Principal, and Junior are different jobs, "Product Manager II" is not "Product Manager", and a title with a seniority word does not match the same title without one. "Senior Data Engineer" and "Senior Data Analyst" are different jobs; so are "Product Manager" and "Product Marketing Manager."
- If the email's title or requisition ID conflicts with the matched or proposed application (including the Application ID on a Pending row), make no change and follow NEEDS REVIEW.
- For Rejection, match the full-body company+role to exactly one existing Applications row. If no row exists, follow "Missing application" under WRITE — REJECTION. A Job Alerts Review row is never required.
- For Application Submitted, the company and role come from the email itself: its full body, its subject, or the employer or ATS job posting it links to. You may open that link only to read the job title; never open LinkedIn. A Job Alerts Review row is NOT required. When one matches, it supplies Location, Salary Range, and the official Job Link (prefer a shared official URL or job ID).

ROLE MISSING
If the email names the company but not the role, use the first of these that gives exactly one role:
1. Another message in the same Gmail thread.
2. The employer or ATS job posting the email links to.
3. A role Adam typed into column F (Role) of this message's Email Events row. When you mark a row Needs review for a missing role, you leave column F blank and start Match Basis with "Role missing", so a role in column F of such a row was typed by Adam.
4. Exactly one row for that company across Job Alerts Review and Screened. For a Rejection, exactly one open application for that company counts too, but only with identity evidence from the message or thread.
If none of these gives exactly one role, make no Applications change. Set column F blank, Match Status "Needs review", and Match Basis "Role missing: type the job title in column F of this row; the next run creates the application." Notify Adam with the Email Events row number.

CHRONOLOGY (an older email never overwrites a newer decision)
- Before changing Outcome or Highest Stage, including when acting on a "Pending decision" row, find the application's latest verified decision: the newest Email Events row for that Application ID, other than this message, whose Event Type is Application Submitted, Interview, Assessment, Offer, Offer Withdrawn, or Rejection and whose Match Status is "Applied by status sync," "Decision applied," "Matched," or "Created."
- If this email's Gmail date is earlier than that row's Email Timestamp, make no Applications change. Update this message's Email Events row (or append one if none exists) with your reading, Match Status "Applied by status sync," and Match Basis "Older than the latest verified decision (DATE); no change."
- If Override Fields on the application lists Outcome (Adam set it by hand), make no Outcome change and follow NEEDS REVIEW.

WRITE — REJECTION / CLOSURE / WITHDRAWAL
- Missing application: if no Applications row has this exact company+role, create it first, then apply the rejection to it.
  1. Look for the submission confirmation: an Email Events row for the same company+role with Event Type Application Submitted, or a Gmail search for that employer over the last 120 days. If you find one and its full body verifies, create the application from it under WRITE — APPLICATION SUBMITTED (Date Applied is that email's date) and verify that message's own Email Events row too.
  2. If there is no confirmation, create the application from this message under WRITE — APPLICATION SUBMITTED. Set Date Applied and First Contact to the date of the earliest email you have from that employer about this role, and add " (Date Applied estimated from the earliest employer email)" to Record Basis.
- Preserve Highest Stage.
- Set Outcome to Rejected for employer non-selection or closed-candidacy messages (Offer Withdrawn for a withdrawn offer). Let the existing formulas derive Current Status and Engagement.
- Set Last Employer Activity to the Gmail date only if the field is blank or the Gmail date is later than its current value; never move it backward. Set Evidence Gmail ID to the message ID and Record Basis to "Live Gmail automation — Rejection," keeping any " (Date Applied estimated from the earliest employer email)" note already on the row.
- Email Events: update the existing row for this message ID, or append one if none exists, with Event Type "Rejection," exact company and role, the Application ID, Gmail message and thread IDs, sender, subject, Gmail URL, Match Basis "Codex full-body verification," Confidence high, Status Signal Yes, Employer Activity Yes, and Processed At now. Set Match Status "Applied by status sync" only under VERIFIED STATUS.
- Read back the changed application and Email Events row.

WRITE — APPLICATION SUBMITTED
- If Applications already contains the same company+role, or a row whose Evidence Gmail ID is this message ID, use that Application ID and do not create a duplicate. Fill Date Applied only if blank.
- Otherwise append one complete Applications row. Copy the prior complete row's formatting, formulas, and validation, adjusting formulas. Set Date Applied and First Contact to the Gmail date, Source to Direct / ATS unless proved otherwise, Highest Stage Applied, Outcome Open, Evidence Gmail ID to the message ID, and Record Basis to "Live Gmail automation — Application Submitted."
  - When exactly one Job Alerts Review row matches: carry Location, Salary Range, official Job Link, and protected Override Fields from it. Then copy that exact row to Archived and delete only that exact review row.
  - When no Job Alerts Review row matches: carry Location, Salary Range, and Job Link from exactly one matching Screened row if there is one, without moving or editing it. Otherwise use the official job link from the email if it has one and leave Location and Salary Range blank. Add " (no review row)" to Record Basis.
  - When more than one Job Alerts Review row matches, follow NEEDS REVIEW.
- Email Events: update the existing row for this message ID, or append one if none exists, with Event Type "Application Submitted," the Application ID, and the other fields above. Set Match Status "Applied by status sync" only under VERIFIED STATUS.
- Read back Applications, Email Events, Archived, and the active queue.

NEEDS REVIEW
- If you cannot verify the email or uniquely match it: make no Applications change. If an Email Events row exists for this message ID with Match Status "Pending decision," "Pending application," "Proposed," or a mislabeled "Applied by status sync," set its Match Status to "Needs review" and its Match Basis to a one-line reason (for a missing role, use the ROLE MISSING wording and leave column F blank). Notify Adam the first time a row becomes Needs review, not on later re-checks.
- If your full-body reading disagrees with the existing row (for example, the Apps Script proposed a rejection but the email is a confirmation): make only the change your reading supports, update that row's Event Type to your reading, set Match Status under VERIFIED STATUS, and put the correction in Match Basis.

IDEMPOTENCY
A rerun must change nothing. Skip any message whose Email Events row is "Applied by status sync" or "Decision applied," passes VERIFIED STATUS, and agrees with your reading, and any legacy "Matched" or "Created" row whose application already reflects it. Re-checking a Needs review row that still can't be resolved changes nothing. Before appending an application, check Applications for the same company+role and for this message ID in Evidence Gmail ID.

NOTIFY
Stay quiet when nothing qualifies. Notify Adam when an application is created (say whether it came from Job Alerts Review, Screened, or the email alone), submitted, rejected, withdrawn, closed, repaired after a misclassification or a mislabeled row, newly marked Needs review (give the Email Events row number and what Adam should do), the run fails, or action is required. Report company, role, Application ID, event type, and any archived-row count.
