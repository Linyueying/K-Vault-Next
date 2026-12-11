// @ts-check
import template from './dock-template.js';
const vault = () => /** @type {any} */ (window).KVault;
/** Single visible tab bar, including when an admin section is waiting for authentication. */
export default {
  name:'WorkspaceDock', template, props:{position:{type:Number,default:0}},
  data() { return {dragPos:null}; },
  methods:{
    onKey(event) { vault().focusBottomDock(event); },
    startDrag(event) {
      if (event.button !== 0 || !event.isPrimary) return;
      this._pointer = {id:event.pointerId, x:event.clientX, y:event.clientY, locked:false};
    },
    moveDrag(event) {
      const p = this._pointer;
      if (!p || p.id !== event.pointerId) return;
      const dx = event.clientX - p.x, dy = event.clientY - p.y;
      if (!p.locked) {
        if (Math.max(Math.abs(dx),Math.abs(dy)) < 6) return;
        if (Math.abs(dx) < Math.abs(dy)*1.2) { this.cancelDrag(); return; }
        p.locked = true;
        this.$refs.dock.setPointerCapture?.(p.id);
      }
      const bounds = vault().measureBottomDock(this.$refs.dock);
      if (bounds?.step) this.dragPos = Math.max(0,Math.min(2,this.position+dx/bounds.step));
    },
    endDrag(event) {
      if (this._pointer?.id !== event.pointerId) return;
      const next = this.dragPos;
      this.cancelDrag();
      if (next === null) return;
      this._suppress = true;
      clearTimeout(this._reset); this._reset = setTimeout(() => { this._suppress = false; },350);
      this.$refs.dock.querySelector('[data-dock-slot="'+Math.round(next)+'"]')?.click();
    },
    cancelDrag() { this._pointer = null; this.dragPos = null; },
    suppressDragClick(event) { if (this._suppress && event.detail) { event.preventDefault(); event.stopPropagation(); } },
  },
};
