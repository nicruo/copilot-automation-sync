import { loadManifests } from './manifest.js';
import { GitHub } from './api.js';
import { inspect, apply, adopt } from './sync.js';

export async function main(args) {
  const command = args.shift();
  const options = {};
  while (args.length) {
    const flag = args.shift();
    if (!['--dir', '--repository', '--state-branch', '--key', '--id'].includes(flag) || !args.length || args[0].startsWith('--') || options[flag] !== undefined) throw new Error(`invalid option: ${flag}`);
    options[flag] = args.shift();
  }
  if (!['validate', 'plan', 'drift', 'apply', 'import'].includes(command)) throw new Error('usage: caac validate|plan|drift|apply|import [--dir PATH] [--repository OWNER/REPO] [--state-branch BRANCH] [--key KEY --id ID]');
  const allowed = command === 'validate' ? ['--dir'] : command === 'import' ? ['--dir', '--repository', '--state-branch', '--key', '--id'] : ['--dir', '--repository', '--state-branch'];
  for (const flag of Object.keys(options)) if (!allowed.includes(flag)) throw new Error(`${flag} is not valid for ${command}`);
  const manifests = await loadManifests(options['--dir'] || '.github/copilot-automations');
  if (command === 'validate') { console.log(`Validated ${manifests.size} manifest(s).`); return; }
  const api = new GitHub(options['--repository'] || process.env.GITHUB_REPOSITORY || '', process.env.GH_TOKEN);
  const branch = options['--state-branch'] || 'caac-state';
  if (command === 'import') {
    if (!options['--key'] || !options['--id']) throw new Error('import requires --key and --id');
    await adopt(api, branch, manifests, options['--key'], options['--id']);
    console.log(`Imported ${options['--key']}.`);
    return;
  }
  const actions = command === 'apply' ? await apply(api, branch, manifests) : await inspect(api, manifests, (await api.readState(branch)).state);
  for (const action of actions) console.log(`${action.key}: ${action.kind}${action.reason ? ` (${action.reason})` : ''}${action.fields?.length ? ` fields: ${action.fields.join(', ')}` : ''}${action.desiredFields?.length ? ` desired fields: ${action.desiredFields.join(', ')}` : ''}`);
  if (actions.some(a => ['conflict', 'orphan'].includes(a.kind)) || (command === 'drift' && actions.some(a => a.kind !== 'unchanged'))) process.exitCode = 1;
}
