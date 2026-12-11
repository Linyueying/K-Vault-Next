<script setup lang="ts">
defineProps<{ files: boolean }>();

const tabs = [
  { href: '/', label: '首页', path: 'M3 10 12 3l9 7v10H3z M9 20v-7h6v7' },
  { href: '/?view=files', label: '文件', path: 'M3 7V5h6l2 3h10v11H3z' },
  { href: '/admin/system', label: '设置', path: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4' }
];
</script>

<template>
  <nav id="workbench-dock" class="wb-dock" aria-label="主导航">
    <a v-for="(tab, index) in tabs" :key="tab.href" :href="tab.href"
      :aria-current="index === (files ? 1 : 0) ? 'page' : undefined">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <path :d="tab.path" />
      </svg>
      <span>{{ tab.label }}</span>
    </a>
  </nav>
</template>
