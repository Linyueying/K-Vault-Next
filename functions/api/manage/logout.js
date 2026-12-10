// @ts-check

/**
 * 管理端退出（清除认证 cookie 并返回 401，浏览器随后重新弹 Basic 认证）。
 * @param {any} context - Pages Functions 上下文（未使用）
 * @returns {Promise<Response>} 401 响应（带 Set-Cookie 清除与 WWW-Authenticate）
 */
export async function onRequest(context) {
    // 清除认证 cookie 并返回 401
    return new Response('Logged out.', { 
      status: 401,
      headers: {
        'Set-Cookie': 'auth=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict',
        'WWW-Authenticate': 'Basic realm="K-Vault Admin"'
      }
    });
  }
