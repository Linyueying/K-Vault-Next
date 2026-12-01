import { inferStorageType } from './file-list.js';
import { createS3Client } from './s3client.js';
import { deleteDiscordMessage } from './discord.js';
import { deleteGitHubFile } from './github.js';
import { deleteHuggingFaceFile } from './huggingface.js';
import { deleteWebDAVFile } from './webdav.js';

function objectLocator(storage, key, metadata) {
  switch (storage) {
    case 'r2': return metadata.r2Key || (key.startsWith('r2:') ? key.slice(3) : '');
    case 's3': return metadata.s3Key || (key.startsWith('s3:') ? key.slice(3) : '');
    case 'discord': return metadata.discordMessageId ? `${metadata.discordChannelId || ''}:${metadata.discordMessageId}` : '';
    case 'github': return metadata.githubStorageKey || (key.startsWith('github:') ? key.slice(7) : '');
    case 'huggingface': return metadata.hfPath || (key.startsWith('hf:') ? key.slice(3) : '');
    case 'webdav': return metadata.webdavPath || metadata.path || (key.startsWith('webdav:') ? key.slice(7) : '');
    default: return '';
  }
}

export function isTelegramStorage(storage) {
  return storage === 'telegram' || storage === 'kv';
}

export function storageReferences(key, metadata, storage = inferStorageType(key, metadata)) {
  const location = objectLocator(storage, key, metadata);
  return location ? [storage + ':' + location] : [];
}

export async function purgeTrashFile(env, storage, metadata, {
  key = '', protectedObjects = new Set(),
} = {}) {
  if (isTelegramStorage(storage)) return;
  const location = objectLocator(storage, key, metadata);
  if (location && protectedObjects.has(storage + ':' + location)) return;

  switch (storage) {
    case 'r2':
      if (!env.R2_BUCKET || !location) break;
      await env.R2_BUCKET.delete(location);
      return;
    case 's3':
      if (!location) break;
      await createS3Client(env).deleteObject(location);
      return;
    case 'discord':
      if (metadata.discordChannelId && metadata.discordMessageId &&
          await deleteDiscordMessage(metadata.discordChannelId, metadata.discordMessageId, env, { missingIsSuccess: true })) return;
      break;
    case 'github':
      if (location && await deleteGitHubFile(location, metadata, env)) return;
      break;
    case 'huggingface':
      if (location && await deleteHuggingFaceFile(location, env)) return;
      break;
    case 'webdav':
      if (location && await deleteWebDAVFile(location, env)) return;
      break;
  }
  throw new Error('存储节点未确认删除。项目仍保留在回收站，可重试。');
}
