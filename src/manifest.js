import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function keys(value, allowed, where) {
  if (!isObject(value)) throw new Error(`${where} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${where}: unsupported field ${key}`);
}
function string(value, where) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${where} must be a non-empty string`);
}

function normalizeSpec(s, where, restrictive) {
  keys(s, ['name', 'prompt', 'enabled', 'require_actor_write_permission', 'tools', 'triggers'], where);
  string(s.name, `${where}.name`);
  string(s.prompt, `${where}.prompt`);
  if (typeof s.enabled !== 'boolean') throw new Error(`${where}.enabled must be a boolean`);
  if (typeof s.require_actor_write_permission !== 'boolean' || (restrictive && s.require_actor_write_permission !== true)) throw new Error(`${where}.require_actor_write_permission must be ${restrictive ? 'true' : 'a boolean'}`);
  if (!Array.isArray(s.tools) || !s.tools.length || s.tools.some(x => typeof x !== 'string' || !x.trim()) || new Set(s.tools).size !== s.tools.length) throw new Error(`${where}.tools must be a non-empty array of unique tool names`);
  keys(s.triggers, ['issue_opened'], `${where}.triggers`);
  const trigger = s.triggers.issue_opened;
  keys(trigger, ['query', 'write_scope', 'allow_copilot_triggers'], `${where}.triggers.issue_opened`);
  string(trigger.query, `${where}.triggers.issue_opened.query`);
  if (!['trigger', 'repository'].includes(trigger.write_scope) || (restrictive && trigger.write_scope !== 'trigger')) throw new Error(`${where}.triggers.issue_opened.write_scope must be ${restrictive ? 'trigger' : 'trigger or repository'}`);
  if (typeof trigger.allow_copilot_triggers !== 'boolean' || (restrictive && trigger.allow_copilot_triggers !== false)) throw new Error(`${where}.triggers.issue_opened.allow_copilot_triggers must be ${restrictive ? 'false' : 'a boolean'}`);
  return { name: s.name, prompt: s.prompt, enabled: s.enabled, require_actor_write_permission: s.require_actor_write_permission, tools: [...s.tools].sort(), triggers: { issue_opened: { query: trigger.query, write_scope: trigger.write_scope, allow_copilot_triggers: trigger.allow_copilot_triggers } } };
}

export function validateManifest(doc, source = 'manifest') {
  keys(doc, ['apiVersion', 'key', 'spec'], source);
  if (doc.apiVersion !== 'caac.github.com/v1') throw new Error(`${source}: unsupported apiVersion`);
  if (typeof doc.key !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(doc.key)) throw new Error(`${source}: key must be lowercase kebab-case`);
  return { key: doc.key, spec: normalizeSpec(doc.spec, `${source}.spec`, true) };
}

export async function loadManifests(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') throw new Error(`manifest directory not found: ${dir}`); throw error; }
  const files = entries.filter(e => e.isFile() && /\.ya?ml$/i.test(e.name)).map(e => e.name).sort();
  const result = new Map();
  for (const file of files) {
    let doc;
    try { doc = YAML.parse(await readFile(path.join(dir, file), 'utf8'), { uniqueKeys: true }); }
    catch { throw new Error(`${file}: invalid YAML`); }
    const item = validateManifest(doc, file);
    if (result.has(item.key)) throw new Error(`duplicate key: ${item.key}`);
    result.set(item.key, item.spec);
  }
  return result;
}

export function liveSpec(remote) {
  if (!isObject(remote) || remote.type !== 'shared' || typeof remote.id !== 'string' || !remote.id) throw new Error('remote automation is not an identifiable shared automation');
  const triggers = remote.triggers;
  keys(triggers, ['issue_opened'], 'remote triggers');
  const trigger = triggers.issue_opened;
  keys(trigger, ['query', 'write_scope', 'allow_copilot_triggers'], 'remote issue_opened trigger');
  return normalizeSpec({ name: remote.name, prompt: remote.prompt, enabled: remote.enabled, require_actor_write_permission: remote.require_actor_write_permission, tools: remote.tools, triggers: { issue_opened: { query: trigger.query, write_scope: trigger.write_scope, allow_copilot_triggers: trigger.allow_copilot_triggers === undefined ? false : trigger.allow_copilot_triggers } } }, 'remote', false);
}

export const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const managedFields = [
  ['name', s => s.name],
  ['prompt', s => s.prompt],
  ['enabled', s => s.enabled],
  ['require_actor_write_permission', s => s.require_actor_write_permission],
  ['tools', s => s.tools],
  ['triggers.issue_opened.query', s => s.triggers.issue_opened.query],
  ['triggers.issue_opened.write_scope', s => s.triggers.issue_opened.write_scope],
  ['triggers.issue_opened.allow_copilot_triggers', s => s.triggers.issue_opened.allow_copilot_triggers]
];

export function changedFields(a, b) {
  return managedFields.filter(([, get]) => !a || !b || !equal(get(a), get(b))).map(([name]) => name);
}
