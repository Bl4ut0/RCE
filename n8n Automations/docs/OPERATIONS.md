# Operations and Recovery

## Normal Operation

After activation, the workflow is autonomous: the monitor checks every five minutes (deferring API calls during active processing or cooldown), the watchdog checks the queue every minute, eligible logs enter `QUEUED`, one report advances through CLA and RPB, callbacks advance checkpoints, and completed report codes remain deduplicated.

Manual intake is optional. It feeds the same ledger and never creates a separate processing lane.

## State Reference

| State | Meaning |
|---|---|
| `DISCOVERED` | Report exists but does not yet have enough combat data. |
| `LIVE` | The report appears to be actively changing. |
| `STABILIZING` | The report has combat data but is waiting for its stability window. |
| `QUEUED` | Eligible and waiting behind any active report. |
| `CLA_RUNNING` | A CLA checkpoint owns the lane. |
| `RPB_RUNNING` | An RPB checkpoint owns the lane. |
| `COMPLETE` | Both exports completed; future discovery/intake is deduplicated. |
| `FAILED` | Checkpoint retry limit reached (3 attempts) or terminal error. Lane is released so queued work continues. |

## Timeout Recovery and Failure Isolation

When a non-export stage exceeds its full ten-minute lease, the watchdog selects the expired row, preserves the report and stage, creates a new attempt correlation token, and conditionally claims the row before dispatch. There is no early first-RPB-stage recovery. A competing callback or watchdog that has already changed the token/heartbeat makes that claim fail, so it cannot dispatch.

Successful callbacks advance immediately. Failed callbacks consume their attempt token and record `RCE_RETRY` JSON in `last_error`: `kind`, `notBefore`, and the original message. Transient errors back off for 5, then 10 minutes.

If a stage reaches its 3-attempt limit or encounters a non-retryable error, the report transitions to `FAILED` with the terminal reason recorded in `last_error`. **Transitioning to `FAILED` releases the processing lane**, ensuring a single broken report does not permanently deadlock the queue or block the Warcraft Logs scanner from running subsequent raids.

`COOLDOWN` is an in-flight watchdog output state; the report retains its current `CLA_RUNNING` or `RPB_RUNNING` checkpoint while awaiting the cooldown window. Scanner-originated 429s use a separate `WCL_API_COOLDOWN` ledger control row. The scanner and dispatcher both honor it. Do not submit that control row as a report.

If an export callback disappears, recovery sets `FAILED` with an ambiguous-export notice so an operator can verify Discord before replaying. Expired or malformed missing lease data does not grant permission to start overlapping work.

Do not manually reset a row while its Apps Script execution is still running. First confirm the Apps Script execution has ended or exceeded its platform limit.

## Fully Automated Self-Healing

The entire pipeline is designed to run autonomously inside n8n without any manual CLI intervention:
1. **Automatic Timeout Retries**: If Apps Script or Google Sheets times out or drops a callback, the 1-minute watchdog automatically detects the expired lease and retries the stage (up to 3 attempts).
2. **Automatic Rate-Limit Backoff**: If Warcraft Logs or Sheets returns HTTP 429, the workflow pauses automatically for the exact required duration and resumes on its own.
3. **Automatic Deadlock Prevention**: If a report fails permanently or exhausts all 3 retries, it transitions to `FAILED` and n8n automatically proceeds to the next queued raid log. It will never freeze the queue or scanner.
4. **Portal Re-submission**: If a user wants to retry a report that previously failed, they simply enter the report code into the **Web Portal**. n8n accepts it fresh and processes it automatically.

## Optional Developer Utility (`manage-queue.mjs`)

For developers or maintainers who wish to inspect the ledger directly via the n8n REST API without opening the n8n UI:

```bash
# Inspect all ledger rows with status, attempts, and errors
npm run queue
```

## Duplicate Reports

Rows in `QUEUED`, `CLA_RUNNING`, `RPB_RUNNING`, or `COMPLETE` are protected from duplicate manual intake. The monitor also ignores completed report codes. Reports in `FAILED` state may be re-submitted manually through the portal or re-queued via `manage-queue.mjs`.

Do not delete completed rows merely to reduce table size unless an external archive retains the report codes; the completed ledger is the deduplication history.

## Legacy Workflow Cleanup

Only one unified RCE coordinator should be active for a sheet pair. Archive older standalone queue, scanner, or intake workflows after migration. Keeping inactive exports for rollback is safe.

## Recommended Alerts

Add alerts for repeated stage attempts, unexpectedly old leases, Warcraft Logs OAuth failures, Apps Script busy responses, callback validation errors, and a queue that remains non-empty without progress.
