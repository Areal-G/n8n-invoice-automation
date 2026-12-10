// Runs an n8n Code node's JavaScript outside n8n, with fake $input, $(), $env, $execution and this.helpers.
// The code comes from the built workflow JSON, so the tests check exactly what n8n runs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

export function loadWorkflow(file) {
  return JSON.parse(readFileSync(join(root, 'workflows', file), 'utf8'));
}

export const DEFAULT_CONFIG = {
  model: 'claude-sonnet-5-5',
  autoApproveLimit: 5000,
  allowedCurrencies: 'USD,EUR,GBP,CAD',
  matchThreshold: 0.35,
  priceTolerancePct: 10,
  maxInvoiceAgeDays: 180,
  qboExpenseAccountId: '7',
  qboTaxAccountId: '31',
  slackWebhookUrl: 'http://mock/slack/ap-approvals',
  slackEscalationWebhookUrl: 'http://mock/slack/ap-escalations',
  remindAfterSeconds: 14400,
  maxReminders: 2,
  today: '2026-12-10',
};

// items: a list of json objects, or { json, binary } objects when the test needs binary data.
// binaries: { [propertyName]: Buffer } served by this.helpers.getBinaryDataBuffer.
export async function runCodeNode(workflow, nodeName, input, { nodes = {}, env = {}, config = {}, execution = {}, binaries = {} } = {}) {
  const n = workflow.nodes.find((x) => x.name === nodeName);
  if (!n) throw new Error(`no node named ${nodeName}`);
  const wrap = (list) => list.map((x) => (x && x.json ? x : { json: x }));
  const items = wrap(input);
  const $input = { all: () => items, first: () => items[0] };
  const $ = (name) => {
    const list = name === 'Config' && !nodes.Config ? [{ ...DEFAULT_CONFIG, ...config }] : nodes[name];
    if (!list) throw new Error(`test did not give data for node "${name}"`);
    const w = wrap(list);
    return { all: () => w, first: () => w[0], item: w[0] };
  };
  const $execution = { id: '42', resumeUrl: 'http://n8n.test/webhook-waiting/42?signature=abc', ...execution };
  const helpers = {
    getBinaryDataBuffer: async (_index, key) => {
      if (!binaries[key]) throw new Error(`no binary "${key}"`);
      return binaries[key];
    },
  };
  const fn = new AsyncFunction('$input', '$', '$env', '$execution', n.parameters.jsCode);
  const out = await fn.call({ helpers }, $input, $, env, $execution);
  return out.map((i) => i.json);
}
