// @ts-check

/**
 * 必应每日壁纸（代理 cn.bing.com 的 HPImageArchive，返回 5 张壁纸信息）。
 * @param {any} context - Pages Functions 上下文（未使用）
 * @returns {Promise<Response>} {status, message, data} JSON（data 为必应 images 数组）
 */
export async function onRequest(context) {
    // Contents of context object
    const {
      request, // same as existing Worker API
      env, // same as existing Worker API
      params, // if filename includes [id] or [[path]]
      waitUntil, // same as ctx.waitUntil in existing Worker API
      next, // used for middleware or to fetch assets
      data, // arbitrary space for passing data between middlewares
    } = context;
    const res = await fetch(`https://cn.bing.com/HPImageArchive.aspx?format=js&idx=0&n=5`);
    const bing_data = await res.json();
    const return_data={
        "status":true,
        "message":"操作成功",
        "data": bing_data.images
    }
    const info = JSON.stringify(return_data);
    return new Response(info);

  }
