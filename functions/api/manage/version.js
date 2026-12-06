import { checkDeploymentVersion, readDeploymentVersion } from '../../utils/deployment-version.js';

export async function onRequestGet(context) {
  const current = await readDeploymentVersion(context);
  return Response.json(await checkDeploymentVersion(current), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
