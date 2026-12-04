import { verifyWorkspaceUrl } from '../../extension/scanner-bridge/channel.js';

const fields = new Set(['version', 'workspace', 'client', 'resource', 'profile', 'minutes']);

export function productionProfile(input, workspace) {
  if (!input || input.version !== 1 || Object.keys(input).some(key => !fields.has(key))) {
    throw new Error('Выберите приватный профиль MyWorkspace версии 1.');
  }

  const url = verifyWorkspaceUrl(input.workspace);
  if (url.href !== workspace.href) throw new Error('Профиль подготовлен для другого рабочего адреса.');
  const client = String(input.client ?? '').trim();
  let resource = String(input.resource ?? '').trim();
  if (resource.includes('://')) {
    const link = new URL(resource);
    if (link.origin !== 'https://docs.google.com') throw new Error('Укажите ссылку на книгу Google Sheets.');
    resource = /^\/spreadsheets\/d\/([\w-]+)(?:\/|$)/.exec(link.pathname)?.[1] ?? '';
  }
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client)) throw new Error('Проверьте OAuth Client ID в приватном профиле.');
  if (!/^[\w-]{8,200}$/.test(resource)) throw new Error('Проверьте книгу Google Sheets в приватном профиле.');
  if (!['data-center', 'beltanee'].includes(input.profile)) throw new Error('Выберите поддерживаемую схему источника.');
  const minutes = input.minutes ?? 5;
  if (!Number.isInteger(minutes) || minutes < 2 || minutes > 60) throw new Error('Интервал обновления должен быть от 2 до 60 минут.');
  return { version: 1, workspace: url.href, client, resource, profile: input.profile, minutes };
}
