// @ts-check
import { validAuthOrigin } from "../../utils/auth-request.js";
import {
  getSessionFromCookie,
  deleteSession,
  createClearSessionCookieHeader,
  createLegacyClearSessionCookieHeader,
} from "../../utils/auth.js";

/**
 * Logout API
 * POST /api/auth/logout —— 清会话并下发清除 Cookie。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  if (!validAuthOrigin(request)) {
    return Response.json({ success: false, message: '请求来源无效。' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }

  try {
    const sessionToken = getSessionFromCookie(request);
    if (sessionToken) {
      await deleteSession(sessionToken, env);
    }

    const headers = new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Set-Cookie": createClearSessionCookieHeader(),
    });
    headers.append("Set-Cookie", createLegacyClearSessionCookieHeader());

    return new Response(
      JSON.stringify({
        success: true,
        message: "已退出登录",
      }),
      { headers }
    );
  } catch {
    // Do not clear the existing cookie if the authoritative deletion failed.
    console.error("Logout session unavailable");
    return new Response(
      JSON.stringify({
        success: false,
        code: "SESSION_UNAVAILABLE",
        message: "暂时无法退出登录，请稍后重试。",
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      }
    );
  }
}
