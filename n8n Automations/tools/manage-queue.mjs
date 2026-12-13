import { automationRoot, n8nRequest, parseArgs, readJson, resolveFromRoot, validateConfig } from './lib.mjs';

const args = parseArgs(process.argv.slice(2));
const configPath = resolveFromRoot(args.config, 'config.local.json');
let config;

try {
  config = validateConfig(readJson(configPath), { requireTableId: true });
} catch (error) {
  // Without a usable config.local.json, both environment variables are required
  const n8nBaseUrl = process.env.N8N_BASE_URL;
  const dataTableId = process.env.DATA_TABLE_ID;
  if (!n8nBaseUrl || !dataTableId) {
    console.error(`Error: ${error.message}\nFix config.local.json, or set N8N_BASE_URL and DATA_TABLE_ID.`);
    process.exit(1);
  }
  config = { n8nBaseUrl, dataTableId, dataTableName: 'rce_reports' };
}

async function listRows() {
  const result = await n8nRequest(config, `/data-tables/${encodeURIComponent(config.dataTableId)}/rows?limit=50`);
  const rows = result.data || [];
  console.log(`\n--- RCE Reports Ledger (${rows.length} rows) ---`);
  console.table(rows.map(r => ({
    id: r.id,
    code: r.report_code,
    source: r.source,
    state: r.state,
    stage: r.stage,
    attempts: r.stage_attempt_count,
    last_error: (r.last_error || '').slice(0, 45),
    updatedAt: r.updatedAt,
  })));
}

async function updateRow(code, data) {
  const result = await n8nRequest(config, `/data-tables/${encodeURIComponent(config.dataTableId)}/rows/update`, {
    method: 'PATCH',
    body: {
      filter: {
        filters: [{ columnName: 'report_code', condition: 'eq', value: code }]
      },
      data
    }
  });
  return result;
}

async function failReport(code) {
  if (!code) throw new Error('Specify report code: node tools/manage-queue.mjs fail <reportCode>');
  console.log(`Setting report ${code} to FAILED...`);
  await updateRow(code, {
    state: 'FAILED',
    lease_expires_at: null,
    last_error: `Manual operator override: marked as FAILED at ${new Date().toISOString()}`
  });
  console.log(`Report ${code} marked as FAILED. Queue unblocked.`);
}

async function retryReport(code) {
  if (!code) throw new Error('Specify report code: node tools/manage-queue.mjs retry <reportCode>');
  console.log(`Re-queueing report ${code}...`);
  await updateRow(code, {
    state: 'QUEUED',
    stage: 'QUEUED',
    stage_attempt_count: 0,
    attempt_count: 0,
    correlation_id: null,
    heartbeat_at: new Date().toISOString(),
    lease_expires_at: null,
    last_error: ''
  });
  console.log(`Report ${code} reset to QUEUED. Watchdog will dispatch on next tick.`);
}

async function main() {
  const sub = process.argv[2];
  if (!sub || sub === 'list') {
    await listRows();
  } else if (sub === 'fail') {
    await failReport(process.argv[3]);
    await listRows();
  } else if (sub === 'retry') {
    await retryReport(process.argv[3]);
    await listRows();
  } else {
    console.log(`Usage:
  node tools/manage-queue.mjs [list]
  node tools/manage-queue.mjs fail <reportCode>
  node tools/manage-queue.mjs retry <reportCode>
`);
  }
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
