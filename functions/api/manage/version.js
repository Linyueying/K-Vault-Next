// @ts-check
import { checkDeploymentVersion, readDeploymentVersion } from '../../utils/deployment-version.js';

/**
 * 部署版本自检（管理端；返回当前版本与上游比对结果，no-store）。
 * @param {any} context - Pages Functions 上下文（readDeploymentVersion 取 env 与 request）
 * @returns {Promise<Response>} 版本检查 JSON
 */
export async function onRequestGet(context) {
  const current = await readDeploymentVersion(context);
  return Response.json(await checkDeploymentVersion(current), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
