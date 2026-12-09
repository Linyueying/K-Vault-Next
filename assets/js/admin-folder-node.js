/* 递归目录树沿用后台 .folder-tree-* 样式，向上透传选择、操作及拖放事件，不持有业务状态。
   模板必须保留单根 <div>，以供嵌套的 tree-children 过渡使用。 */
window.KVaultAdminFolderNode = {
  name: 'folder-node',
  props: {
    node:        { type: Object, required: true },
    depth:       { type: Number, default: 0 },
    currentPath: { type: String, default: '' },
    expanded:    { type: Object, default: () => ({}) },
    dragTarget:  { type: String, default: null },
  },
  computed: {
    hasChildren() { return !!(this.node.children && this.node.children.length); },
    isExpanded()  { return !!this.expanded[this.node.path]; },
    isActive()    { return this.node.path === this.currentPath; },
    isDropTarget() { return this.dragTarget === this.node.path; },
  },
  methods: {
    onSelect() { this.$emit('select', this.node.path); },
    onToggle(e) {
      e.stopPropagation();
      if (!this.hasChildren) return;
      this.$emit('toggle', this.node.path);
    },
    onRename(e) { e.stopPropagation(); this.$emit('rename', this.node); },
    onMove(e)   { e.stopPropagation(); this.$emit('move', this.node); },
    onDelete(e) { e.stopPropagation(); this.$emit('delete', this.node); },
    onShare(e)  { e.stopPropagation(); this.$emit('share', this.node); },
    onDragOver()  { this.$emit('dragover-node', this.node.path); },
    onDragLeave() { this.$emit('dragleave-node'); },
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
