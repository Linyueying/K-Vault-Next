// @ts-check
export default `<nav class="dock kv-bottom-dock" aria-label="主导航" data-workspace-dock ref="dock" :style="{'--dock-pos': dragPos ?? position}" :class="{'is-dragging': dragPos !== null}" @keydown="onKey" @pointerdown="startDrag" @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="cancelDrag" @click.capture="suppressDragClick">
    <span class="dock__indicator" aria-hidden="true"></span>
    <a class="dock__btn" href="/" data-dock-slot="0" draggable="false" :class="{active:position===0}" :aria-current="position===0 ? 'page' : null">
      <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2z"/></svg><span>首页</span>
    </a>
    <a class="dock__btn" href="/admin/files" data-dock-slot="1" draggable="false" :class="{active:position===1}" :aria-current="position===1 ? 'page' : null">
      <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg><span>文件</span>
    </a>
    <a class="dock__btn" href="/admin/system" data-dock-slot="2" draggable="false" :class="{active:position===2}" :aria-current="position===2 ? 'page' : null">
      <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M3 6h5m4 0h9M3 12h9m4 0h5M3 18h3m4 0h11"/><circle cx="10" cy="6" r="2"/><circle cx="14" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg><span>设置</span>
    </a>
  </nav>`;
