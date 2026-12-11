// @ts-check
/* 递归目录树沿用后台 .folder-tree-* 样式，向上透传选择、操作及拖放事件，不持有业务状态。
   模板必须保留单根 <div>，以供嵌套的 tree-children 过渡使用。 */

/**
 * 管理端目录树节点（admin.html 的 folder-node 用；admin-files.js 的
 * folderTreeRoot 按 {name, path, depth, fileCount, children} 构造）。
 * @typedef {{path: string, name: string, children?: AdminFolderNodeData[], fileCount?: number, depth?: number}} AdminFolderNodeData
 */

/**
 * folder-node 组件实例（Vue 运行时注入 this；computed / methods 各自用
 * JSDoc 的 this 类型注解指明实例类型，见下方各方法）。
 * @typedef {{
 *   node: AdminFolderNodeData,
 *   depth: number,
 *   currentPath: string,
 *   expanded: Record<string, unknown>,
 *   dragTarget: string|null,
 *   hasChildren: boolean,
 *   isExpanded: boolean,
 *   isActive: boolean,
 *   isDropTarget: boolean,
 *   $emit: (event: string, ...args: any[]) => void
 * }} AdminFolderNodeInstance
 */

/**
 * folder-node 组件对象（props / computed / methods / template）。
 * @typedef {{
 *   name: string,
 *   props: Record<string, any>,
 *   computed: Record<string, any>,
 *   methods: Record<string, any>,
 *   template: string
 * }} AdminFolderNodeComponent
 */

(/** @type {Window & {KVaultAdminFolderNode?: AdminFolderNodeComponent}} */ (window)).KVaultAdminFolderNode = {
  name: 'folder-node',
  props: {
    node:        { type: Object, required: true },
    depth:       { type: Number, default: 0 },
    currentPath: { type: String, default: '' },
    expanded:    { type: Object, default: () => ({}) },
    dragTarget:  { type: String, default: null },
  },
  computed: {
    /** @this {AdminFolderNodeInstance} */
    hasChildren() { return !!(this.node.children && this.node.children.length); },
    /** @this {AdminFolderNodeInstance} */
    isExpanded()  { return !!this.expanded[this.node.path]; },
    /** @this {AdminFolderNodeInstance} */
    isActive()    { return this.node.path === this.currentPath; },
    /** @this {AdminFolderNodeInstance} */
    isDropTarget() { return this.dragTarget === this.node.path; },
  },
  methods: {
    /** @this {AdminFolderNodeInstance} */
    onSelect() { this.$emit('select', this.node.path); },
    /**
     * @this {AdminFolderNodeInstance}
     * @param {MouseEvent} e - 点击事件
     */
    onToggle(e) {
      e.stopPropagation();
      if (!this.hasChildren) return;
      this.$emit('toggle', this.node.path);
    },
    /**
     * @this {AdminFolderNodeInstance}
     * @param {MouseEvent} e - 点击事件
     */
    onRename(e) { e.stopPropagation(); this.$emit('rename', this.node); },
    /**
     * @this {AdminFolderNodeInstance}
     * @param {MouseEvent} e - 点击事件
     */
    onMove(e)   { e.stopPropagation(); this.$emit('move', this.node); },
    /**
     * @this {AdminFolderNodeInstance}
     * @param {MouseEvent} e - 点击事件
     */
    onDelete(e) { e.stopPropagation(); this.$emit('delete', this.node); },
    /**
     * @this {AdminFolderNodeInstance}
     * @param {MouseEvent} e - 点击事件
     */
    onShare(e)  { e.stopPropagation(); this.$emit('share', this.node); },
    /** @this {AdminFolderNodeInstance} */
    onDragOver()  { this.$emit('dragover-node', this.node.path); },
    /** @this {AdminFolderNodeInstance} */
    onDragLeave() { this.$emit('dragleave-node'); },
    /**
     * @this {AdminFolderNodeInstance}
     * @param {DragEvent} e - 放置事件
     */
    onDrop(e)     { e.preventDefault(); this.$emit('drop-node', this.node.path, e); },
  },
  template: `
    <div>
      <div class="folder-tree-row"
           :class="{ active: isActive, 'drop-target': isDropTarget }"
           :style="{ paddingLeft: (10 + depth * 16) + 'px' }"
           @click="onSelect"
           @dragover.prevent="onDragOver"
           @dragleave="onDragLeave"
           @drop.prevent="onDrop">
        <span class="folder-tree-arrow" :class="{ empty: !hasChildren }" @click="onToggle">
          <i v-if="hasChildren" class="fas fa-chevron-right"
             :style="{ transform: isExpanded ? 'rotate(90deg)' : 'none' }"></i>
        </span>
        <i class="fas folder-tree-icon"
           :class="(hasChildren && isExpanded) ? 'fa-folder-open' : 'fa-folder'"></i>
        <span class="folder-tree-name" :title="node.path">{{ node.name }}</span>
        <transition name="count">
          <span class="folder-tree-count" v-if="node.fileCount">{{ node.fileCount }}</span>
        </transition>
        <div class="folder-tree-acts">
          <button class="folder-tree-act" @click="onShare" title="分享此目录"><i class="fas fa-share-nodes"></i></button>
          <button class="folder-tree-act" @click="onMove" title="移动目录"><i class="fas fa-folder-tree"></i></button>
          <button class="folder-tree-act" @click="onRename" title="重命名"><i class="fas fa-pen"></i></button>
          <button class="folder-tree-act danger" @click="onDelete" title="删除目录"><i class="fas fa-trash"></i></button>
        </div>
      </div>

      <transition name="tree-children">
        <div class="tree-children" v-if="hasChildren && isExpanded">
          <div>
            <folder-node v-for="child in node.children" :key="child.path"
                         :node="child" :depth="depth + 1"
                         :current-path="currentPath" :expanded="expanded"
                         :drag-target="dragTarget"
                         @select="$emit('select', $event)"
                         @toggle="$emit('toggle', $event)"
                         @rename="$emit('rename', $event)"
                         @move="$emit('move', $event)"
                         @delete="$emit('delete', $event)"
                         @share="$emit('share', $event)"
                         @dragover-node="$emit('dragover-node', $event)"
                         @dragleave-node="$emit('dragleave-node')"
                         @drop-node="(p, ev) => $emit('drop-node', p, ev)"></folder-node>
          </div>
        </div>
      </transition>
    </div>
  `,
};
