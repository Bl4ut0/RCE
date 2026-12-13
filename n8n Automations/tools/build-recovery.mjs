import fs from 'node:fs';
import path from 'node:path';
import { automationRoot, readJson } from './lib.mjs';
import { selectorCode, callbackCode, scanGateCode } from './recovery-code.mjs';

// Mechanical generation of embedded Code-node text in the public import artifact.
const file = path.join(automationRoot, 'workflows/rce-unified.template.json');
const workflow = readJson(file);
const node = name => {
  const found = workflow.nodes.find(n => n.name === name);
  if (!found) throw new Error('Missing node: ' + name);
  return found;
};
node('Select New or Expired Checkpoint').parameters.jsCode = selectorCode;
for (const project of ['CLA', 'RPB']) {
  const callback = node('Validate and Advance ' + project + ' Checkpoint');
  callback.parameters.jsCode = callbackCode(project);
  callback.alwaysOutputData = false;
}
const keep = node('Keep Only Ledger Columns');
keep.parameters.jsCode = "const r=$input.first().json;\nconst keys=['report_code','state','stage','processing_started_at','attempt_count','stage_attempt_count','correlation_id','execution_id','heartbeat_at','lease_expires_at','callback_received_at','completed_at','last_error','_expected_id','_expected_state','_expected_correlation','_expected_heartbeat'];\nconst clean={};\nfor(const key of keys)clean[key]=r[key]??null;\nreturn[{json:clean}];";
const save = node('Save Checkpoint');
save.alwaysOutputData = false;
save.parameters.matchType = 'allConditions';
save.parameters.filters.conditions = [
  { keyName: 'id', condition: 'eq', keyValue: '={{ $json._expected_id }}' },
  { keyName: 'state', condition: 'eq', keyValue: '={{ $json._expected_state }}' },
  { keyName: 'correlation_id', condition: "={{ $json._expected_correlation == null ? 'isEmpty' : 'eq' }}", keyValue: "={{ $json._expected_correlation ?? '' }}" },
  { keyName: 'heartbeat_at', condition: "={{ $json._expected_heartbeat == null ? 'isEmpty' : 'eq' }}", keyValue: "={{ $json._expected_heartbeat ?? '' }}" },
];
save.parameters.columns.mappingMode = 'defineBelow';
save.parameters.columns.value = Object.fromEntries(save.parameters.columns.schema.map(c => [c.id, '={{ $json.' + c.id + ' ?? null }}']));
const dispatch = node('Prepare Checkpoint Dispatch');
if (!dispatch.parameters.jsCode.includes('const claimed=')) dispatch.parameters.jsCode = dispatch.parameters.jsCode.replace('const r=$input.first().json;', "const r=$input.first().json;\nconst claimed=$('Keep Only Ledger Columns').item.json;\nif(r.correlation_id!==claimed.correlation_id||r.stage!==claimed.stage)return[];");
dispatch.parameters.jsCode = dispatch.parameters.jsCode.replace("const callbackMustStop=", "const callbackMustStop=r.state==='FAILED'||lastError.startsWith('RCE_RETRY ')||");
// Idempotent regeneration.
dispatch.parameters.jsCode = dispatch.parameters.jsCode.replaceAll("lastError.startsWith('RCE_RETRY ')||lastError.startsWith('RCE_RETRY ')||", "lastError.startsWith('RCE_RETRY ')||");
dispatch.parameters.jsCode = dispatch.parameters.jsCode.replaceAll("r.state==='FAILED'||r.state==='FAILED'||", "r.state==='FAILED'||");

if (!workflow.nodes.some(n => n.name === 'Scanner Cooldown Gate')) workflow.nodes.push({
  id: 'rce-scanner-cooldown-gate', name: 'Scanner Cooldown Gate', type: 'n8n-nodes-base.code', typeVersion: 2,
  position: [350, 1280], alwaysOutputData: false,
  parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: scanGateCode },
});
node('Scanner Cooldown Gate').parameters.jsCode = scanGateCode;
const connect = (from, to) => { workflow.connections[from] = { main: [[{ node: to, type: 'main', index: 0 }]] }; };
connect('Monitor Warcraft Logs Every Five Minutes', 'Load Ledger for Warcraft Logs Monitor');
connect('Load Ledger for Warcraft Logs Monitor', 'Scanner Cooldown Gate');
connect('Scanner Cooldown Gate', 'Fetch Guild Reports from Warcraft Logs');
connect('Fetch Guild Reports from Warcraft Logs', 'Classify Live, Complete, and Eligible Reports');
node('Load Ledger for Warcraft Logs Monitor').position = [180, 1280];
node('Fetch Guild Reports from Warcraft Logs').position = [550, 1280];
const classifier = node('Classify Live, Complete, and Eligible Reports');
classifier.alwaysOutputData = false;
let code = classifier.parameters.jsCode;
code = code.replace('const ledgerRows = $input.all()', "const ledgerRows = $('Load Ledger for Warcraft Logs Monitor').all()");
code = code.replace("if (prior.state==='COMPLETE') continue;", 'if (protectedStates.has(prior.state)) continue;');
if (!code.includes('// Persist scanner cooldown')) {
  const line = "if ((response.statusCode || 200) >= 400) throw new Error('Warcraft Logs HTTP ' + response.statusCode);";
  if (!code.includes(line)) throw new Error('Classifier response check changed; review before generation.');
  code = code.replace(line, `// Persist scanner cooldown in the existing ledger, never into a report row.
if (response.statusCode === 429) {
  const now = Date.now(), headers = response.headers || {};
  const raw = headers['retry-after'] || headers['Retry-After'];
  const seconds = Number(raw);
  const until = Math.max(now + 60000, Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : Date.parse(raw) || now + 3600000) + 60000;
  const notBefore = new Date(until).toISOString();
  return [{json:{report_code:'WCL_API_COOLDOWN',state:'COOLDOWN',eligible_at:notBefore,last_seen_at:new Date(now).toISOString(),
    last_error:'RCE_RETRY '+JSON.stringify({kind:'rate',notBefore,message:'Warcraft Logs HTTP 429; scanner paused.'})}}];
}
${line}`);
}
classifier.parameters.jsCode = code;
fs.writeFileSync(file, JSON.stringify(workflow, null, 2) + '\n');
console.log('Generated recovery guards, conditional claims, and scanner cooldown gate.');
