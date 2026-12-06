import { visitorRequest, errorResponse } from '../utils/collect.js';
export async function onRequest(context) {
  try { return await visitorRequest(context); } catch (error) { return errorResponse(error); }
}
