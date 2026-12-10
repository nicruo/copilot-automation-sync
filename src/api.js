export class GitHub {
  constructor(repository, token, base = 'https://api.github.com') {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('repository must be OWNER/REPO');
    if (!token) throw new Error('GH_TOKEN is required');
    this.repo = repository.split('/').map(encodeURIComponent).join('/');
    this.token = token;
    this.base = base.replace(/\/$/, '');
  }
  async request(method, route, body) {
    let response;
    try {
      response = await fetch(`${this.base}${route}`, { method, redirect: 'error', headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch {
      throw new Error(`${method} ${route.split('?')[0]}: network failure; ${method === 'GET' ? 'read failed' : 'write outcome is uncertain'}`);
    }
    if (!response.ok) throw new Error(`${method} ${route.split('?')[0]}: HTTP ${response.status}${method === 'GET' ? '' : '; write outcome may be uncertain'}`);
    try { return await response.json(); } catch { throw new Error(`${method} ${route.split('?')[0]}: invalid response${method === 'GET' ? '' : '; write outcome is uncertain'}`); }
  }
  automation(id) { return this.request('GET', `/agents/repos/${this.repo}/automations/${encodeURIComponent(id)}`); }
  create(spec) { return this.request('POST', `/agents/repos/${this.repo}/automations`, { ...spec, type: 'shared' }); }
  update(id, spec) { return this.request('PATCH', `/agents/repos/${this.repo}/automations/${encodeURIComponent(id)}`, spec); }
  async readState(branch) {
    const data = await this.request('GET', `/repos/${this.repo}/contents/.caac/state.json?ref=${encodeURIComponent(branch)}`);
    if (typeof data.sha !== 'string' || data.encoding !== 'base64' || typeof data.content !== 'string') throw new Error('invalid state file response');
    let state;
    try { state = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')); } catch { throw new Error('invalid state JSON'); }
    validateState(state);
    return { state, sha: data.sha };
  }
  writeState(branch, sha, state) {
    validateState(state);
    return this.request('PUT', `/repos/${this.repo}/contents/.caac/state.json`, { message: 'Update CAaC state', branch, sha, content: Buffer.from(JSON.stringify(state, null, 2) + '\n').toString('base64') });
  }
}

export function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.version !== 1 || !state.bindings || typeof state.bindings !== 'object' || Array.isArray(state.bindings) || Object.keys(state).some(k => !['version', 'bindings'].includes(k))) throw new Error('invalid state structure');
  const ids = new Set();
  for (const [key, binding] of Object.entries(state.bindings)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || !binding || typeof binding !== 'object' || Array.isArray(binding) || Object.keys(binding).some(k => !['id', 'lastApplied', 'pending'].includes(k))) throw new Error(`invalid state binding: ${key}`);
    if (binding.id !== undefined && (typeof binding.id !== 'string' || !binding.id || ids.has(binding.id))) throw new Error(`invalid or duplicate remote ID: ${key}`);
    if (binding.id) ids.add(binding.id);
    if (binding.pending !== undefined && !['create', 'update'].includes(binding.pending)) throw new Error(`invalid pending operation: ${key}`);
    if (!binding.id && binding.pending !== 'create') throw new Error(`missing remote ID: ${key}`);
    if (binding.id && !binding.lastApplied && binding.pending !== 'create') throw new Error(`missing baseline: ${key}`);
    if (binding.lastApplied) {
      const { spec } = validateStateSpec(binding.lastApplied);
      binding.lastApplied = spec;
    }
  }
}

import { validateManifest } from './manifest.js';
function validateStateSpec(spec) { return validateManifest({ apiVersion: 'caac.github.com/v1', key: 'state', spec }, 'state'); }
