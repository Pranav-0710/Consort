// `consort unpair <project>`: deletes a project's credential from this computer and disconnects.
import { isId } from '@consort/protocol';

import { deleteCredential, parseProjectUrl } from '../connection/credentials.js';
import { callDaemon } from '../ipc/client.js';
import { dataDir as defaultDataDir } from '../store/paths.js';

export async function runUnpair(
  project: string | undefined,
  options: { readonly dataDir?: string } = {},
): Promise<number> {
  const id = isId('project', project) ? project : parseProjectUrl(project ?? '')?.projectId;
  if (id === undefined) {
    console.error('Usage: consort unpair <project-url or project ID>');
    return 2;
  }
  const dir = options.dataDir ?? defaultDataDir();
  let deleted: boolean;
  try {
    deleted = deleteCredential(dir, id);
  } catch {
    console.error('consort unpair: the credential could not be deleted.');
    return 1;
  }
  if (!deleted) {
    console.error(`consort unpair: this computer is not paired with ${id}.`);
    return 1;
  }
  await callDaemon('reload', null, { dataDir: dir, deadlineMs: 20_000 });
  console.log(`Deleted the credential for ${id} from this computer.`);
  console.log(
    'The coordinator still accepts it until you or an admin revokes it. The web app has no button for that yet (#31).',
  );
  return 0;
}
