// @ts-check

/** @returns {HTMLElement} */
export function createHome() {
  const home=document.createElement('main');
  home.className='wb-home-entry';
  home.innerHTML=`<section class="wb-start">
    <p class="wb-start-eyebrow">个人存储空间</p>
    <h1>我的云盘</h1>
    <p>在当前目录上传，或到文件列表下载已有文件。</p>
    <div class="wb-start-links">
      <a class="wb-btn wb-primary" href="/?view=files&amp;upload=1">上传文件</a>
      <a class="wb-btn wb-quiet" href="/?view=files">浏览并下载</a>
    </div>
  </section>`;
  return home;
}
