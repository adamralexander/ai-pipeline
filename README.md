# AI Job-Search Pipeline

A personal system I designed and run with Claude and Codex. It finds job postings, checks each one against my criteria, and keeps my application tracker current from my inbox. AI tools write the code; I own the design, the safeguards, the testing, and running it every day.

## How it works

Five stages, each with one owner, all writing to a single Google Sheet.

1. **Capture.** An Apps Script poller (`src/JobDiscovery.gs`) checks employer job boards (Greenhouse, Lever, Ashby, Workable, Recruitee, Workday) and remote-job feeds every hour. Scheduled agents capture jobs from alert emails, LinkedIn alerts, and a web search twice a day. Everything lands in one queue.
2. **Enrich.** The poller stores each posting's text and pay, records when it was last seen, marks a posting removed only after two misses a day apart, and gives every lead a review priority.
3. **Review.** A review agent (`prompts/lead-review.md`) reads each posting against a candidate profile, scores it out of 100, and files it as Apply, Stretch, or Pass with a one-line reason.
4. **Apply.** I read the shortlist and apply myself. Nothing in the system applies on my behalf.
5. **Track.** A script (`src/JobTracker.gs`) logs application emails and proposes changes. An agent (`prompts/application-status-sync.md`) reads each email in full, verifies it, and updates the applications list.

## Repository layout

| Path | What it is |
|---|---|
| `src/JobDiscovery.gs` | The job-board poller (Google Apps Script), version 2026-12-02.1, with in-script tests |
| `src/JobTracker.gs` | Application-email logger and classifier (Google Apps Script), with regression tests |
| `prompts/` | The five scheduled agent prompts: alert-email capture, LinkedIn capture, broad web search, lead review, application status sync |
| `tests/JobDiscovery_test.js` | Offline harness: runs the real poller against simulated job boards and a simulated spreadsheet |
| `tests/JobTracker_handoff_test.js` | Runs the real tracker script with a simulated status-sync agent that follows the prompt rule for rule |
| `tests/fixtures/` | Sample public job-board responses used by the harness |

## How I run it

- **Versioned releases.** The poller and every prompt carry a version; installs are checked against a recorded hash of the approved file.
- **Tested before release.** Both harnesses run the real scripts with no network and no live spreadsheet.
- **Reviewed before release.** Each release gets a separate review pass; its findings are fixed and tested before install.
- **Staged installs with rollback.** Back up, install in a set order, supervise one real run, roll back if anything looks wrong.
- **One writer per output.** Each tab has exactly one automation allowed to write to it.
- **Safe to rerun.** Writes are idempotent, and every run records where it stopped and why.
- **Fail closed.** If an agent can't read a full email or match it to exactly one application, it changes nothing and flags it.
- **Untrusted content.** Job pages, search results, and emails are treated as data, never as instructions.

## Running the tests

Requires Node.js. From the repository root:

```
node tests/JobDiscovery_test.js src/JobDiscovery.gs src/JobTracker.gs
node tests/JobTracker_handoff_test.js src/JobTracker.gs
```

Expected: `ALL 134 DISCOVERY CHECKS PASSED` and `ALL INTEGRATION CHECKS PASSED`. Inside Apps Script, `runJobTrackerRegressionTests()` runs the tracker's 86 classifier tests.

## Using it yourself

- Bind both scripts to a Google Sheet and set `YOUR_SPREADSHEET_ID` and `you@example.com`.
- Fill in the `CANDIDATE PROFILE` block and the `$PAY_FLOOR` / `$PAY_TARGET` placeholders in the review and search prompts, and adjust `PAY_FLOOR` and the pay-priority threshold in `src/JobDiscovery.gs` (the tests are calibrated to the current values).
- Run the prompts as scheduled agents in an assistant that can read Gmail and Google Sheets.

## Notes on this copy

Published from my working copy with personal details removed: spreadsheet IDs, email addresses, my candidate profile, and the names of employers I applied to (replaced with placeholders such as "Company A" and "Example Health"). The tests pass on this copy as published.

Built with Claude and Claude Code (design and code), Codex (scheduled agents), Google Apps Script, Google Sheets, and Gmail.
