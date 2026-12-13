# RCE n8n Automation

This directory contains the reusable automation layer for Combat Log Analytics (CLA) and Role Performance Breakdown (RPB). It monitors a Warcraft Logs guild, queues eligible reports, and processes one report at a time through CLA and then RPB.

The committed package contains no production URLs, guild identifiers, spreadsheet identifiers, n8n object IDs, credentials, OAuth secrets, private portal code, or hosting/deployment scripts. Every installation supplies its own configuration.

## What Is Included

| Path | Purpose |
|---|---|
| `workflows/rce-unified.template.json` | Scrubbed 38-node n8n workflow import template. |
| `schema/rce_reports.json` | Required n8n Data Table schema. |
| `config.example.json` | Non-secret configuration template used to replace workflow placeholders. |
| `tools/configure-workflow.mjs` | Produces a configured JSON file for import through the n8n UI. |
| `tools/import-workflow.mjs` | Optional REST import/update helper. It does not deploy n8n or any website. |
| `tools/manage-queue.mjs` | Operations CLI to inspect the ledger, fail stuck reports, or re-queue work. |
| `tools/scrub-workflow-export.mjs` | Maintainer utility for converting an n8n export into a public template. |
| `tools/validate-public-package.mjs` | Checks the public automation package for common personal or deployment-specific values. |
| `Shared_Config.gs` | Shared Apps Script authentication and callback helpers. |
| `CLA_Patch_n8n.gs` | Checkpoint-capable CLA Web App adapter. |
| `RPB_Patch_n8n.gs` | Checkpoint-capable RPB Web App adapter. |
| `Shared_DiscordWebhook.gs` | Optional sheet-side Discord proxy helper. |

## What Is Not Included

- OAuth client secrets or bot credentials
- Warcraft Logs API credentials
- Google Sheet copies or IDs
- Apps Script deployment URLs
- Discord guild, role, channel, or webhook IDs
- n8n API keys, credential IDs, project IDs, workflow IDs, or Data Table IDs
- A private portal implementation
- FTP, hosting, server, or domain deployment scripts

A deployment-neutral OAuth portal example is available in [`../Portal Template/`](../Portal%20Template/). It contains no installation-specific configuration or deployment tooling.

## Processing Contract

Every input enters the same ledger and dispatcher. The execution order is fixed:

1. CLA gear issues
2. CLA gear listing/breakdown
3. CLA consumables
4. CLA drums
5. CLA shadow resistance
6. CLA export
7. RPB report data
8. RPB role export

Only the sheet-side export routines post the final Discord messages. n8n owns discovery, deduplication, ordering, retries, and recovery.

Report ID setup runs once at the start of CLA and once at the start of RPB, not before each page. Each action owns a ten-minute recovery deadline. A normal callback advances immediately; the deadline only controls recovery when a callback is missing. A running first RPB action is never retried after two minutes.

Each action attempt has a unique correlation token. Callback and watchdog writes conditionally match the previous row ID, state, token, and heartbeat. A losing claim returns no rows and cannot dispatch; stale or duplicate callbacks perform no writes. Transient failures back off for 5, then 10 minutes, with a three-attempt limit. When retries are exhausted, the report transitions to `FAILED` and releases the lane so subsequent queued reports continue processing. Rate-limit responses honor the reported retry delay plus a one-minute margin. Scanner requests pause while a report is processing or a shared cooldown is active.

An export with a missing callback is marked `FAILED` for inspection instead of blindly posting a second time. This workflow cannot provide exactly-once external exports without sheet-side idempotency. It also cannot exclude a user manually running the sheet outside n8n.

Maintainers can regenerate embedded recovery code with `node "n8n Automations/tools/build-recovery.mjs"`. Run both `tools/test-package.mjs` and `tools/test-recovery.mjs`, then the public-package scrub check before importing changes. No Apps Script redeployment or new ledger columns are needed for these recovery guards.

## Start Here

1. Configure Google Sheets and Apps Script deployments for CLA and RPB using [`docs/AUTOMATION_SETUP.md`](docs/AUTOMATION_SETUP.md).
2. Create the `rce_reports` n8n Data Table using [`schema/rce_reports.json`](schema/rce_reports.json).
3. Copy [`config.example.json`](config.example.json) to `config.local.json` and fill in your installation identifiers.
4. Run `npm run configure` to generate `dist/rce-unified.json` for import into n8n.
5. Review [`docs/OPERATIONS.md`](docs/OPERATIONS.md) for normal operation, timeout recovery, and queue management commands (`npm run queue`).
