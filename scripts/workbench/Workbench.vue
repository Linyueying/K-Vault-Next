<script setup lang="ts">
import { ref } from 'vue';
import HomeView from './HomeView.vue';
import WorkbenchNav from './WorkbenchNav.vue';
import { useWorkbench } from './useWorkbench';

const host = ref<HTMLElement | null>(null);
const { route, status } = useWorkbench(host);
</script>

<template>
  <header class="wb-top">
    <div class="wb-top-inner">
      <a class="wb-brand" href="/">
        <img src="/assets/img/logo-64.png" alt="" width="27" height="27">
        <span data-brand-name>K-Vault-Next</span>
      </a>
      <a class="wb-btn wb-quiet" href="/workbench-home.html">旧首页</a>
    </div>
  </header>
  <p v-if="status" id="workbench-status" class="wb-loading" role="status">
    {{ status.text }}
    <a v-if="status.link" :href="status.link.href" data-wb-navigation="external">{{ status.link.text }}</a>
    <template v-if="status.guest"> · <a href="/upload.html">前往原上传台</a></template>
  </p>
  <HomeView v-show="!route.files" />
  <div id="workbench-panels" ref="host"></div>
  <WorkbenchNav :files="route.files" />
</template>
