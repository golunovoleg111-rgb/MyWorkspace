import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { LOCAL_WORKSPACE, verifyWorkspaceUrl } from '../extension/scanner-bridge/channel.js';
import { productionProfile } from '../src/unified/workspace-profile.js';

const input = createInterface({ input: process.stdin, output: process.stdout });
try {
  const workspace = verifyWorkspaceUrl(await input.question(`Рабочий URL [${LOCAL_WORKSPACE}]: `) || LOCAL_WORKSPACE);
  const client = await input.question('OAuth Client ID приложения Google: ');
  const resource = await input.question('Ссылка на закрытую книгу Google: ');
  const profile = await input.question('Схема (beltanee/data-center) [beltanee]: ') || 'beltanee';
  const config = productionProfile({ version: 1, workspace: workspace.href, client, resource, profile }, workspace);
  const file = join(homedir(), 'MyWorkspace.private-profile.json');
  await writeFile(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`Профиль сохранён в ${file}. Передавайте файл только коллегам с разрешением на доступ к книге.`);
} catch (error) {
  console.error(error.code === 'EEXIST' ? 'Профиль уже существует. Переместите старый файл перед созданием нового.' : error.message);
  process.exitCode = 1;
} finally {
  input.close();
}
