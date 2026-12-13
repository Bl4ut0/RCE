# Automation Architecture

## Overview

All discovery and manual submission paths feed one n8n workflow and one `rce_reports` ledger. The queue coordinator chooses at most one active report and advances exactly one checkpoint at a time.

```mermaid
flowchart TD
  WCL[Warcraft Logs monitor] --> LEDGER[(rce_reports ledger)]
  FORM[Authenticated manual intake] --> LEDGER
  WATCH[Queue and recovery watchdog] --> PICK[Select queued or expired checkpoint]
  LEDGER --> PICK
  PICK --> CLA[CLA checkpoints]
  CLA --> CLACB[CLA callback]
  CLACB --> LEDGER
  PICK --> RPB[RPB checkpoints]
  RPB --> RPBCB[RPB callback]
  RPBCB --> LEDGER
  LEDGER --> DONE[Complete and deduplicated]
```

The workflow intentionally contains multiple trigger rows. They are separate entry points into the same coordinator, not separate report-processing systems.

## Trigger Paths

| Trigger | Default | Responsibility |
|---|---:|---|
| Queue and recovery watchdog | Every minute | Select queued work or retry an expired checkpoint lease. |
| Warcraft Logs monitor | Every five minutes | Discover reports and classify live, stabilizing, eligible, or completed work. |
| Authenticated intake webhook | On request | Queue a valid 16-character report code or return its existing state. |
| CLA callback | On Apps Script completion | Verify correlation and stage, then advance the ledger. |
| RPB callback | On Apps Script completion | Verify correlation and stage, then advance or complete the ledger. |

## Live-Log Detection

The monitor requests up to 80 guild reports from the previous seven days through the Warcraft Logs v2 client API. This keeps the fight-detail query below Warcraft Logs' GraphQL complexity ceiling. It calculates fight count, total combat duration, boss-kill and in-progress signals, report timestamps, whether the end timestamp changed between scans, and when changes were last observed.

A report normally needs at least one fight and 60 seconds of combat data. A successful boss kill also qualifies, allowing a short cleanup report to run even when its fight lasted less than 60 seconds.

A report observed live remains live or stabilizing until both:

- one hour has elapsed since the report's Warcraft Logs `startTime`; and
- no end-timestamp change has been observed for 15 minutes.

This minimum-duration guard prevents an ordinary early break between dungeons from making a live report eligible. Shorter live sessions wait until their one-hour mark, while sessions that run longer remain blocked until their end timestamp is stable and no fight is marked in progress.

A report that was never observed changing is treated as a completed upload after its end timestamp is at least 15 minutes old. It queues when it is at least one hour old, or immediately when it contains a boss kill. A trusted manual intake can still queue a genuinely finished short session earlier.

Warcraft Logs does not expose a report-level live-uploader flag. Its report `endTime` is the timestamp of the last contained event, so an idle period longer than the stability window after the one-hour minimum is inherently indistinguishable from a finished live upload. The monitor therefore treats an observed timestamp change as proof that the report was live, rather than treating mere recency as proof.

These values are embedded in the classifier Code node and can be adjusted after import.

## Checkpoint State Machine

```text
DISCOVERED / LIVE / STABILIZING
  -> QUEUED
  -> CLA_RUNNING: CLA_GEAR_ISSUES
  -> CLA_GEAR_LISTING
  -> CLA_CONSUMABLES
  -> CLA_DRUMS
  -> CLA_SHADOW_RESISTANCE
  -> CLA_EXPORT
  -> RPB_RUNNING: RPB_ALL_DATA
  -> RPB_EXPORT_ROLES
  -> COMPLETE
  [or terminal retry exhaustion / missing export callback -> FAILED]
```

Before dispatch, n8n conditionally records the stage, unique per-attempt correlation ID, heartbeat, attempt counters, and lease expiry. A matching successful callback advances the stage and rotates the token. Failed callbacks also consume their token, record a retry deadline, and return control to the watchdog. Duplicate, stale, and out-of-order callbacks return no items and perform no ledger writes.

## Recovery and Failure Isolation

Each dispatched checkpoint receives a ten-minute lease. No first-stage exception shortens it. If no valid callback arrives before expiry, the watchdog can retry a non-export checkpoint with a new token, subject to the retry limit (3 attempts). When retry attempts are exhausted or an export callback is missing, the report transitions to `FAILED`. This releases the active processing lane so subsequent queued reports continue processing rather than indefinitely deadlocking the queue and scanner. Completed checkpoints are not replayed.

Rate limits and sheet cooldowns record an absolute retry time plus a one-minute safety margin. The watchdog and scanner honor that deadline instead of repeatedly calling a blocked API. Scans are deferred while a report owns the processing lane; this avoids adding scanner traffic during sheet generation.

Apps Script also maintains a per-document lock. Repeating `setReportId` for the same report resumes the existing lock; a different report receives a busy response until the lock expires or is released.

## Serialization Boundary

The ledger and active-state guard are the shared serialization mechanism for CLA and RPB. Do not activate legacy monitor, intake, or queue workflows that write to the same sheets or ledger.

Checkpoint updates match the row ID, previous state, previous attempt token, and previous heartbeat in the database update filter. Only the claim returning the expected new token and stage can dispatch. This protects competing callback/watchdog updates for the selected report. It is not a lock against manual sheet runs, unrelated workflows, or other writers bypassing these conditions. Keep a single coordinator for each sheet pair; do not treat this as a distributed lock shared with arbitrary callers.
