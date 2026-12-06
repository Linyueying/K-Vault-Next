import { managerRequest, errorResponse } from '../../utils/collect.js';
export async function onRequest(context) {
  try { return await managerRequest(context); } catch (error) { return errorResponse(error); }
}
