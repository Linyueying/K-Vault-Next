// @ts-check
;(function () {
  "use strict";
  /* ===== 递归目录树组件 ===== */
  /**
   * 目录树节点（upload.html 的 folder-node 用；index.js 的 uploadFolderTree
   * 按 {name, path, children, fileCount} 构造，见 index.js 的建树逻辑）。
   * @typedef {{path: string, name: string, children?: FolderNodeData[], fileCount?: number}} FolderNodeData
   */

  /**
   * folder-node 组件实例（Vue 运行时注入 this；computed / methods 各自用
   * JSDoc 的 this 类型注解指明实例类型，见下方各方法）。
   * @typedef {{
   *   node: FolderNodeData,
   *   depth: number,
   *   currentPath: string,
   *   expanded: Record<string, unknown>,
   *   hasChildren: boolean,
   *   isExpanded: boolean,
   *   $emit: (event: string, ...args: any[]) => void
   * }} FolderNodeInstance
   */

  const folderNodeComponent = {
    name: "folder-node",
    props: {
      node: { type: Object, required: true },
      depth: { type: Number, default: 0 },
      currentPath: { type: String, default: "" },
      expanded: { type: Object, default: () => ({}) },
    },
    computed: {
      /** @this {FolderNodeInstance} */
      hasChildren() { return !!(this.node.children && this.node.children.length); },
      /** @this {FolderNodeInstance} */
      isExpanded() { return !!this.expanded[this.node.path]; },
    },
    methods: {
      /** @this {FolderNodeInstance} */
      onSelect() { this.$emit("select", this.node.path); },
      /** @this {FolderNodeInstance} */
      onToggle(e) { e.stopPropagation(); if (!this.hasChildren) return; this.$emit("toggle", this.node.path); },
      /** @this {FolderNodeInstance} */
      onRename(e) { e.stopPropagation(); this.$emit("rename", this.node); },
      /** @this {FolderNodeInstance} */
      onDelete(e) { e.stopPropagation(); this.$emit("delete", this.node); },
      /** @this {FolderNodeInstance} */
      onShare(e) { e.stopPropagation(); this.$emit("share", this.node); }
    },
    template: `
      <div>
        <div class="tree-row" :class="{ active: node.path === currentPath }"
          :style="{ paddingLeft: (10 + depth * 18) + 'px' }" @click="onSelect">
          <span class="tree-row__arrow" :class="{ empty: !hasChildren }" @click="onToggle">
            <i v-if="hasChildren" class="fas fa-chevron-right"
              :style="{ transform: !isExpanded ? 'none' : 'rotate(90deg)' }"></i>
          </span>
          <i class="fas tree-row__icon" :class="hasChildren && isExpanded ? 'fa-folder-open' : 'fa-folder'"></i>
          <span class="tree-row__name">{{ node.name }}</span>
          <!-- L2：这里原本包一层 <transition name="count">。folder-node 是递归组件，
               每个目录节点一个 —— 目录一深就是上百个 Transition 实例。
               改由 .tree-row__count 自身的 animation: countIn 承担进场。
               （注意 index.html 里 selection-bar__count 仍在用 name="count"，
                共享层的 .count-* 类因此保留不动。） -->
          <span class="tree-row__count" v-if="node.fileCount > 0">{{ node.fileCount }} 文件</span>
          <div class="tree-row__actions">
            <button class="btn btn--ghost btn--icon btn--sm" @click="onShare" title="分享此目录"><i class="fas fa-share-nodes"></i></button>
            <button class="btn btn--ghost btn--icon btn--sm" @click="onRename" title="重命名"><i class="fas fa-pen"></i></button>
            <button class="btn btn--ghost btn--icon btn--sm" @click="onDelete" title="删除"><i class="fas fa-trash"></i></button>
          </div>
        </div>
        <transition name="tree-children">
          <div class="tree-children" v-if="hasChildren && isExpanded">
            <div>
              <folder-node v-for="child in node.children" :key="child.path" :node="child" :depth="depth + 1"
                :current-path="currentPath" :expanded="expanded"
                @select="$emit('select', $event)" @toggle="$emit('toggle', $event)"
                @rename="$emit('rename', $event)" @delete="$emit('delete', $event)"
                @share="$emit('share', $event)"></folder-node>
            </div>
          </div>
        </transition>
      </div>
    `,
  };

  (/** @type {Window & {KVaultUploadFolderComponents?: Record<string, object>}} */ (window)).KVaultUploadFolderComponents = { "folder-node": folderNodeComponent };
})();
