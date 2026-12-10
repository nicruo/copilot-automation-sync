import { changedFields, equal, liveSpec } from './manifest.js';

export async function inspect(api, manifests, state) {
  const actions = [];
  for (const [key, spec] of manifests) {
    const binding = state.bindings[key];
    if (!binding) { actions.push({ key, kind: 'create', spec, fields: changedFields(null, spec) }); continue; }
    if (binding.pending) { actions.push({ key, kind: 'conflict', reason: `unresolved ${binding.pending} write` }); continue; }
    const remote = await api.automation(binding.id);
    if (remote.id !== binding.id) throw new Error(`${key}: remote ID mismatch`);
    const live = liveSpec(remote);
    if (!equal(live, binding.lastApplied)) actions.push({ key, kind: 'conflict', reason: 'live drift from last applied state', fields: changedFields(binding.lastApplied, live), desiredFields: changedFields(binding.lastApplied, spec) });
    else if (!equal(spec, binding.lastApplied)) actions.push({ key, kind: 'update', spec, id: binding.id, fields: changedFields(binding.lastApplied, spec) });
    else actions.push({ key, kind: 'unchanged' });
  }
  for (const key of Object.keys(state.bindings).sort()) {
    if (!manifests.has(key)) actions.push({ key, kind: 'orphan', reason: 'manifest removed; remote not deleted' });
  }
  return actions;
}

async function save(api, branch, state, sha) {
  await api.writeState(branch, sha, state);
  const next = await api.readState(branch);
  if (!equal(next.state, state)) throw new Error('state changed concurrently after write; stop and reconcile');
  return next.sha;
}

export async function apply(api, branch, manifests) {
  let { state, sha } = await api.readState(branch);
  const actions = await inspect(api, manifests, state);
  if (actions.some(a => a.kind === 'conflict' || a.kind === 'orphan')) throw new Error('plan contains conflicts or removed manifests; no changes made');
  for (const action of actions) {
    if (!['create', 'update'].includes(action.kind)) continue;
    const current = await api.readState(branch);
    if (current.sha !== sha || !equal(current.state, state)) throw new Error('state changed concurrently; no further changes made');
    if (action.kind === 'update') {
      const remote = await api.automation(action.id);
      if (remote.id !== action.id) throw new Error(`${action.key}: remote ID mismatch`);
      const live = liveSpec(remote);
      if (!equal(live, state.bindings[action.key].lastApplied)) throw new Error(`${action.key}: live drift before update`);
    }
    state.bindings[action.key] = action.kind === 'create'
      ? { pending: 'create' }
      : { ...state.bindings[action.key], pending: 'update' };
    sha = await save(api, branch, state, sha);
    const result = action.kind === 'create' ? await api.create(action.spec) : await api.update(action.id, action.spec);
    if (typeof result.id !== 'string' || !result.id || (action.id && action.id !== result.id)) throw new Error(`${action.key}: write response has invalid ID; reconcile pending operation`);
    if (action.kind === 'create') {
      state.bindings[action.key].id = result.id;
      sha = await save(api, branch, state, sha);
    }
    const remote = await api.automation(result.id);
    if (remote.id !== result.id) throw new Error(`${action.key}: remote ID mismatch after write`);
    const live = liveSpec(remote);
    if (!equal(live, action.spec)) throw new Error(`${action.key}: live result differs from desired; reconcile pending operation`);
    state.bindings[action.key] = { id: result.id, lastApplied: live };
    sha = await save(api, branch, state, sha);
  }
  return actions;
}

export async function adopt(api, branch, manifests, key, id) {
  const spec = manifests.get(key);
  if (!spec) throw new Error(`manifest not found: ${key}`);
  const { state, sha } = await api.readState(branch);
  const prior = state.bindings[key];
  if (prior && !prior.pending) throw new Error(`${key}: already bound`);
  if (prior?.id && prior.id !== id) throw new Error(`${key}: pending binding has a different ID`);
  if (Object.entries(state.bindings).some(([k, b]) => k !== key && b.id === id)) throw new Error('remote ID is already bound');
  const remote = await api.automation(id);
  if (remote.id !== id) throw new Error(`${key}: remote ID mismatch`);
  const live = liveSpec(remote);
  if (!equal(live, spec)) throw new Error(`${key}: remote does not exactly match manifest; no adoption performed`);
  state.bindings[key] = { id, lastApplied: live };
  await save(api, branch, state, sha);
}
