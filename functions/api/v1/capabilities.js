// @ts-check
import { STORAGE_MODES } from '../../utils/storage-capabilities.js';
import { isUploadBackendConfigured } from '../../utils/upload-capabilities.js';
import { MAX_IN_MEMORY_ASSEMBLY, MAX_V1_IMPORT_BYTES } from '../../utils/chunk-limits.js';
import { MAX_UPLOAD_FORM_BYTES } from '../../utils/upload-body.js';
import { apiSuccess } from '../../utils/api-v1.js';

/**
 * GET /api/v1/capabilities (requirement #5) — public, no Bearer required.
 * Reports only storage backends that are actually configured on this
 * deployment, so agents can pick a target without probing.
 */

const API_VERSION = 'v1';
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif', 'image/bmp', 'image/x-icon'];

/**
 * 实际已配置的上传后端（STORAGE_MODES 中在当前部署上配好凭据/绑定的子集）。
 * @param {any} env - Pages 环境
 * @returns {string[]}
 */
export function detectConfiguredStorages(env) {
  return STORAGE_MODES.filter(mode => isUploadBackendConfigured(mode, env));
}

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet(context) {
  const { env } = context;
  const storages = detectConfiguredStorages(env);

  return apiSuccess({
    data: {
      apiVersion: API_VERSION,
      upload: storages.length > 0,
      importFromUrl: true,
      maxUploadSize: MAX_IN_MEMORY_ASSEMBLY,
      maxUploadFormBytes: MAX_UPLOAD_FORM_BYTES,
      maxImportSize: MAX_V1_IMPORT_BYTES,
      storages,
      imageTypes: IMAGE_TYPES,
    },
  });
}
