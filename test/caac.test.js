import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { validateManifest, liveSpec, loadManifests } from '../src/manifest.js';
import { GitHub, validateState } from '../src/api.js';
import { inspect, apply, adopt } from '../src/sync.js';
import { main } from '../src/cli.js';

const spec = { name: 'Triage', prompt: 'Review the issue.\n', enabled: false, require_actor_write_permission: true, tools: ['github/issue_read'], triggers: { issue_opened: { query: 'is:open', write_scope: 'trigger', allow_copilot_triggers: false } } };
const doc = () => ({ apiVersion: 'caac.github.com/v1', key: 'triage', spec: structuredClone(spec) });
const manifests = value => new Map([['triage', value]]);
const copy = value => structuredClone(value);
const remote = (id, value) => ({ id, type: 'shared', ...copy(value) });

class Fake {
  constructor(state = { version: 1, bindings: {} }, resources = {}) {
    this.state = copy(state);
    this.resources = copy(resources);
    this.revision = 1;
    this.requests = [];
  }
  async readState() { return { state: copy(this.state), sha: String(this.revision) }; }
  async writeState(branch, sha, state) {
    if (sha !== String(this.revision)) throw new Error('stale state');
    this.state = copy(state);
    this.revision++;
  }
  async automation(id) {
    this.requests.push(`get ${id}`);
    if (!this.resources[id]) throw new Error('not found');
    return copy(this.resources[id]);
  }
  async create(value) {
    this.requests.push('create');
    this.resources['id-1'] = remote('id-1', value);
    if (this.failCreate) throw new Error('uncertain create');
    return copy(this.resources['id-1']);
  }
  async update(id, value) {
    this.requests.push(`update ${id}`);
    this.resources[id] = remote(id, value);
    if (this.failUpdate) throw new Error('uncertain update');
    return copy(this.resources[id]);
  }
}

test('validation rejects unknown fields, missing enablement, duplicate keys and duplicate YAML', async () => {
  const invalid = doc(); invalid.spec.model = 'x';
  assert.throws(() => validateManifest(invalid), /unsupported field model/);
  const missing = doc(); delete missing.spec.enabled;
  assert.throws(() => validateManifest(missing), /enabled/);
  for (const [field, value] of [['require_actor_write_permission', false], ['require_actor_write_permission', undefined]]) {
    const invalidControl = doc(); invalidControl.spec[field] = value;
    assert.throws(() => validateManifest(invalidControl), /require_actor_write_permission/);
  }
  for (const [field, value] of [['write_scope', 'repository'], ['write_scope', undefined], ['allow_copilot_triggers', true], ['allow_copilot_triggers', undefined]]) {
    const invalidControl = doc(); invalidControl.spec.triggers.issue_opened[field] = value;
    assert.throws(() => validateManifest(invalidControl), new RegExp(field));
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'caac-'));
  try {
    await writeFile(path.join(dir, 'a.yml'), YAML.stringify(doc()));
    await writeFile(path.join(dir, 'b.yml'), YAML.stringify(doc()));
    await assert.rejects(loadManifests(dir), /duplicate key/);
    await writeFile(path.join(dir, 'b.yml'), 'key: a\nkey: b\n');
    await assert.rejects(loadManifests(dir), /invalid YAML/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('normalizes only documented false default and fails closed on unknown live controls', () => {
  const item = remote('one', spec);
  delete item.triggers.issue_opened.allow_copilot_triggers;
  assert.deepEqual(liveSpec(item), spec);
  delete item.triggers.issue_opened.write_scope;
  assert.throws(() => liveSpec(item), /write_scope/);
  item.triggers.issue_opened.write_scope = 'trigger';
  delete item.require_actor_write_permission;
  assert.throws(() => liveSpec(item), /require_actor_write_permission/);
  item.require_actor_write_permission = true;
  delete item.tools;
  assert.throws(() => liveSpec(item), /tools/);
  item.tools = spec.tools;
  item.triggers.issue_labeled = {};
  assert.throws(() => liveSpec(item), /unsupported field issue_labeled/);
});

test('weaker live controls are drift conflicts and block writes', async () => {
  for (const [field, weaken] of [
    ['require_actor_write_permission', r => { r.require_actor_write_permission = false; }],
    ['triggers.issue_opened.write_scope', r => { r.triggers.issue_opened.write_scope = 'repository'; }],
    ['triggers.issue_opened.allow_copilot_triggers', r => { r.triggers.issue_opened.allow_copilot_triggers = true; }]
  ]) {
    const item = remote('one', spec); weaken(item);
    const api = new Fake({ version: 1, bindings: { triage: { id: 'one', lastApplied: spec } } }, { one: item });
    const [result] = await inspect(api, manifests(spec), api.state);
    assert.equal(result.kind, 'conflict');
    assert.deepEqual(result.fields, [field]);
    await assert.rejects(apply(api, 'state', manifests(spec)), /conflicts/);
    assert.ok(!api.requests.some(request => request.startsWith('update')));
  }
});

test('legacy baselines without verified controls are rejected', () => {
  const legacy = copy(spec);
  delete legacy.require_actor_write_permission;
  assert.throws(() => validateState({ version: 1, bindings: { triage: { id: 'one', lastApplied: legacy } } }), /require_actor_write_permission/);
});

test('creation, desired edit, live drift and removal are distinct', async () => {
  const api = new Fake();
  assert.equal((await inspect(api, manifests(spec), api.state))[0].kind, 'create');
  await apply(api, 'state', manifests(spec));
  assert.deepEqual(api.state.bindings.triage, { id: 'id-1', lastApplied: spec });
  assert.equal((await inspect(api, manifests(spec), api.state))[0].kind, 'unchanged');
  const edited = { ...spec, name: 'New name' };
  assert.equal((await inspect(api, manifests(edited), api.state))[0].kind, 'update');
  await apply(api, 'state', manifests(edited));
  api.resources['id-1'].name = 'Externally changed';
  const [conflict] = await inspect(api, manifests({ ...edited, prompt: 'new prompt' }), api.state);
  assert.equal(conflict.kind, 'conflict');
  assert.deepEqual(conflict.fields, ['name']);
  assert.deepEqual(conflict.desiredFields, ['prompt']);
  await assert.rejects(apply(api, 'state', manifests(edited)), /conflicts/);
  assert.equal((await inspect(api, new Map(), api.state))[0].kind, 'orphan');
  await assert.rejects(apply(api, 'state', new Map()), /conflicts/);
  assert.ok(api.resources['id-1']);
});

test('uncertain creates and updates stay pending until explicit ID-based reconciliation', async () => {
  const api = new Fake(); api.failCreate = true;
  await assert.rejects(apply(api, 'state', manifests(spec)), /uncertain create/);
  assert.deepEqual(api.state.bindings.triage, { pending: 'create' });
  await assert.rejects(apply(api, 'state', manifests(spec)), /conflicts/);
  assert.equal(api.requests.filter(x => x === 'create').length, 1);
  await assert.rejects(adopt(api, 'state', manifests({ ...spec, name: 'Mismatch' }), 'triage', 'id-1'), /does not exactly match/);
  await adopt(api, 'state', manifests(spec), 'triage', 'id-1');
  const changed = { ...spec, name: 'New name' };
  api.failUpdate = true;
  await assert.rejects(apply(api, 'state', manifests(changed)), /uncertain update/);
  assert.equal(api.state.bindings.triage.pending, 'update');
  await assert.rejects(adopt(api, 'state', manifests(changed), 'triage', 'different'), /different ID/);
  await adopt(api, 'state', manifests(changed), 'triage', 'id-1');
  assert.deepEqual(api.state.bindings.triage.lastApplied, changed);
});

test('stale state and drift immediately before write prevent mutation', async () => {
  const state = { version: 1, bindings: { triage: { id: 'one', lastApplied: spec } } };
  const api = new Fake(state, { one: remote('one', spec) });
  const original = api.readState.bind(api);
  let reads = 0;
  api.readState = async () => { if (++reads === 2) api.revision++; return original(); };
  await assert.rejects(apply(api, 'state', manifests({ ...spec, name: 'changed' })), /state changed concurrently/);
  assert.ok(!api.requests.some(x => x.startsWith('update')));
  const api2 = new Fake(state, { one: remote('one', spec) });
  const get = api2.automation.bind(api2); let gets = 0;
  api2.automation = async id => { if (++gets === 2) api2.resources[id].enabled = true; return get(id); };
  await assert.rejects(apply(api2, 'state', manifests({ ...spec, name: 'changed' })), /live drift before update/);
  assert.ok(!api2.requests.some(x => x.startsWith('update')));
});

test('HTTP contract uses shared type, preview headers and SHA-protected state writes', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return new Response(JSON.stringify({ id: 'one' }), { status: 201, headers: { 'content-type': 'application/json' } });
  };
  try {
    const api = new GitHub('owner/repo', 'test-token');
    await api.create(spec);
    await api.update('one', spec);
    await api.writeState('caac-state', 'old-sha', { version: 1, bindings: {} });
    assert.equal(calls[0].url, 'https://api.github.com/agents/repos/owner/repo/automations');
    assert.equal(calls[0].opts.headers['x-github-api-version'], '2026-03-10');
    assert.equal(JSON.parse(calls[0].opts.body).type, 'shared');
    for (const call of calls.slice(0, 2)) {
      const body = JSON.parse(call.opts.body);
      assert.equal(body.enabled, false);
      assert.equal(body.require_actor_write_permission, true);
      assert.equal(body.triggers.issue_opened.write_scope, 'trigger');
      assert.equal(body.triggers.issue_opened.allow_copilot_triggers, false);
    }
    assert.equal(calls[1].opts.method, 'PATCH');
    assert.equal(JSON.parse(calls[2].opts.body).sha, 'old-sha');
    globalThis.fetch = async () => { throw new Error('secret transport detail'); };
    await assert.rejects(api.create(spec), error => /uncertain/.test(error.message) && !error.message.includes('secret'));
  } finally { globalThis.fetch = original; }
});

test('plan reports changed field names, never prompt contents', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'caac-plan-'));
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const oldToken = process.env.GH_TOKEN;
  const outputs = [];
  const baseline = copy(spec);
  const desired = { ...copy(spec), prompt: 'sensitive desired prompt\n', name: 'New name' };
  try {
    await writeFile(path.join(dir, 'triage.yml'), YAML.stringify({ ...doc(), spec: desired }));
    process.env.GH_TOKEN = 'test-token';
    console.log = line => outputs.push(line);
    globalThis.fetch = async url => url.includes('/contents/')
      ? Response.json({ sha: '1', encoding: 'base64', content: Buffer.from(JSON.stringify({ version: 1, bindings: { triage: { id: 'one', lastApplied: baseline } } })).toString('base64') })
      : Response.json(remote('one', baseline));
    await main(['plan', '--dir', dir, '--repository', 'owner/repo']);
    assert.match(outputs.join('\n'), /fields: name, prompt/);
    assert.doesNotMatch(outputs.join('\n'), /sensitive desired prompt|Review the issue|test-token/);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    if (oldToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  }
});

test('real API adapter persists the pending marker and verifies a created resource', async () => {
  const original = globalThis.fetch;
  let state = { version: 1, bindings: {} };
  let version = 1;
  let resource;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const body = opts.body && JSON.parse(opts.body);
    calls.push(`${opts.method} ${url}`);
    if (url.includes('/contents/.caac/state.json')) {
      if (opts.method === 'GET') return Response.json({ sha: String(version), encoding: 'base64', content: Buffer.from(JSON.stringify(state)).toString('base64') });
      assert.equal(body.sha, String(version));
      state = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      version++;
      return Response.json({ content: { sha: String(version) } });
    }
    if (opts.method === 'POST') {
      assert.equal(state.bindings.triage.pending, 'create');
      assert.equal(body.type, 'shared');
      resource = { id: 'one', ...body };
      return Response.json(resource, { status: 201 });
    }
    if (opts.method === 'GET' && url.endsWith('/automations/one')) return Response.json(resource);
    throw new Error('unexpected request');
  };
  try {
    const api = new GitHub('owner/repo', 'test-token');
    await apply(api, 'caac-state', manifests(spec));
    assert.deepEqual(state.bindings.triage, { id: 'one', lastApplied: spec });
    assert.equal((await inspect(api, manifests(spec), (await api.readState('caac-state')).state))[0].kind, 'unchanged');
    assert.equal(calls.filter(call => call.startsWith('POST')).length, 1);
  } finally { globalThis.fetch = original; }
});

test('composite action actually invokes offline CLI', async () => {
  const action = YAML.parse(await readFile('action.yml', 'utf8'));
  const script = action.runs.steps.find(step => step.name === 'Run CAaC').run;
  const dir = await mkdtemp(path.join(tmpdir(), 'caac-action-'));
  try {
    await writeFile(path.join(dir, 'triage.yml'), YAML.stringify(doc()));
    const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTION_PATH: process.cwd(), CAAC_COMMAND: 'validate', CAAC_DIRECTORY: dir, GH_TOKEN: '' } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Validated 1 manifest/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('starter workflow keeps App credentials on protected manual apply only', async () => {
  const workflow = YAML.parse(await readFile('examples/consumer-workflow.yml', 'utf8'));
  const { validate, apply: applyJob } = workflow.jobs;
  assert.equal(validate.if, "github.event_name == 'pull_request'");
  assert.ok(validate.steps.every(step => !JSON.stringify(step).includes('secrets.')));
  assert.equal(applyJob.if, "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'");
  assert.equal(applyJob.environment, 'caac-trusted');
  assert.equal(applyJob.concurrency['cancel-in-progress'], false);
  assert.equal(applyJob.steps.at(-1).with.command, 'apply');
  assert.ok(applyJob.steps.some(step => step.with?.['private-key'] === '${{ secrets.CAAC_APP_PRIVATE_KEY }}'));
});
