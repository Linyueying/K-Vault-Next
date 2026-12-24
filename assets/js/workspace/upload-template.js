// @ts-check
// Original upload.html body, with the shell navigation and duplicate IDs removed.
export const uploadTemplate = `<div id="upload-workspace-app">
      <section v-if="workspaceSessionExpired" class="card panel" role="status">
        <h1 class="panel__title">请重新验证上传身份</h1>
        <p>原账户的队列和历史不会在访客界面显示，已发送的请求仍以存储回执为准。</p>
        <a class="btn" :href="loginUrl" target="_blank" rel="noopener">在新标签页登录</a>
      </section>
      <section v-else-if="workspaceAccessUnknown" class="card panel" role="status">
        <h1 class="panel__title">暂时无法验证上传权限</h1>
        <p>已发送的任务仍以存储回执为准。确认身份前不会开放新的上传。</p>
        <button type="button" class="btn" :disabled="authChecking" @click="checkAuth">重新检查</button>
      </section>
      <template v-else>
      <div class="ambient-glow" aria-hidden="true">
        <div class="ambient-orb orb-1"></div>
        <div class="ambient-orb orb-2"></div>
      </div>
      <div class="upload-content">
      <transition name="drop">
        <div class="guest-banner" v-if="!transferRetryId && !authChecking && guestUploadConfig && !guestBlocked">
          <span><i class="fas fa-circle-info" aria-hidden="true"></i>
            访客上传每日最多 {{ guestUploadConfig.maxDailyUploads }} 次
          </span>
          <a v-if="authRequired" :href="loginUrl">登录账户</a>
        </div>
      </transition>

      <main :class="{ 'transfer-retry': transferRetryId }">
        <template v-if="transferRetryId">
          <section class="card panel" aria-labelledby="ws-upload-transfer-retry-title">
            <div class="panel__head">
              <h1 class="panel__title" id="ws-upload-transfer-retry-title">重试传输</h1>
              <a class="btn btn--sm" href="/admin/transfers" target="_blank" rel="noopener">在新标签页查看传输</a>
            </div>
            <p v-if="authChecking" role="status">正在检查上传权限…</p>
            <p v-else-if="!transferRecordsAllowed" role="status">
              {{ uploadAccessMessage || '需要登录后台账户。' }}
              <a v-if="authRequired" :href="loginUrl">登录</a>
            </p>
            <p v-else-if="!transferRetryRecord" role="status">此浏览器找不到这条传输记录。</p>
            <template v-else>
              <p class="transfer-retry__name">{{ transferRetryRecord.name }}</p>
              <p>{{ formatSize(transferRetryRecord.size) }} · {{ storageLabel(transferRetryRecord.mode) }} · {{ transferRetryRecord.folderPath || '根目录' }}</p>
              <p v-if="transferRetryRecord.status === 'success'" role="status">文件已上传成功。</p>
              <p v-else-if="transferRetryRecord.outcomeUnknown" role="status">保存结果待确认。请先核对目标目录，不要重复上传。</p>
              <template v-else-if="!retryQueue.length">
                <p>请选择原文件。仍有效的分片会话会跳过已确认的分片。</p>
                <button type="button" class="btn btn--primary" :disabled="transferRetryChecking || guestBlocked" @click="$refs.transferRetryInput.click()">
                  {{ transferRetryChecking ? '正在校验文件…' : '选择原文件并重试' }}
                </button>
                <input type="file" hidden ref="transferRetryInput" @change="selectTransferRetryFile" />
              </template>
              <p v-if="transferRetryError" role="alert">{{ transferRetryError }}</p>
            </template>
          </section>
          <upload-queue :files="retryQueue" :ui="queueUi" :actions="queueActions"
            :expanded-names="expandedTaskNames" @toggle-name="toggleNameExpanded"></upload-queue>
        </template>
        <template v-else>
        <section class="card upload-zone kv-transfer-drop"
          @click="!guestBlocked && triggerUpload()"
          @dragenter.prevent="onDragEnter" @dragover.prevent="onDragOver"
          @dragleave.prevent="onDragLeave" @drop.prevent="onDrop"
          :class="{ dragover: isDragging && !guestBlocked, 'is-settling': nodeResolving, 'is-blocked': guestBlocked }">
          <div class="upload-zone__icon kv-transfer-drop__icon" aria-hidden="true"><i class="fas fa-cloud-arrow-up" :class="{ 'is-settling': nodeResolving }"></i></div>
          <h2 class="upload-zone__title kv-transfer-drop__title">{{ uploadAccessMessage || uploadNodeMessage || uploadDestinationMessage || '上传文件' }}</h2>
          <a v-if="guestBlocked && authRequired && storageState !== 'error'" class="btn btn--primary upload-zone__cta" :href="loginUrl">去登录</a>
          <p v-else-if="guestBlocked && uploadAccessMessage === '访客上传已关闭'" class="upload-zone__sub kv-transfer-drop__hint">请联系站点管理员开启访客上传。</p>
          <button v-else-if="guestBlocked" class="btn upload-zone__cta" type="button" :disabled="authChecking" @click.stop="checkAuth">重新检查</button>
          <button v-else-if="uploadNodeMessage" class="btn upload-zone__cta" type="button" @click.stop="openDrawer('storage')">查看存储节点</button>
          <template v-else>
            <p class="upload-zone__sub kv-transfer-drop__hint">支持拖拽文件或粘贴剪贴板中的文件。</p>
            <button class="btn btn--primary upload-zone__cta" type="button" :disabled="authChecking || Boolean(uploadDestinationMessage)" @click.stop="triggerUpload">
              <i class="fas fa-folder-open" aria-hidden="true"></i> 选择文件
            </button>
            <p v-if="authChecking" class="upload-zone__sub kv-transfer-drop__hint" role="status">正在检查权限和存储设置…</p>
            <div v-else-if="!uploadDestinationMessage" class="upload-destination">
              <span class="upload-destination__folder" :title="folderPath">目录 <strong>{{ folderPath || '根目录' }}</strong></span>
              <span>
                节点 <strong>{{ storageLabel(storageMode) }}</strong> · 单文件上限 {{ currentUploadLimitLabel }}
              </span>
              <span v-if="overflowFallbackActive">
                超限自动回落 <strong>{{ storageLabel(overflowFallbackMode) }}</strong>（{{ formatSize(effectiveUploadLimit(overflowFallbackMode)) }}）
              </span>
            </div>
          </template>
          <p v-if="uploadDestinationMessage" class="upload-zone__sub">
            <button type="button" class="btn" @click.stop="fetchUploadFolders(true)" :disabled="uploadFoldersLoading">重新确认目录</button>
            <button v-if="isAuthenticated" type="button" class="btn" @click.stop="selectUploadFolder('')">选择根目录</button>
          </p>
          <input type="file" hidden ref="fileInput" multiple @change="handleFileSelect" />
        </section>

        <div class="quick-actions">
          <a v-if="isAuthenticated" :href="workspaceFileHref()" class="btn"><svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/></svg><span>我的文件</span></a>
          <a href="/show" class="btn"><svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="5" y="3" width="16" height="15" rx="2"/><circle cx="10" cy="8" r="1.5"/><path d="m5 15 4-4 3 3 3-3 6 5M3 7v13a1 1 0 0 0 1 1h13"/></svg><span>Show</span></a>
          <button v-if="!guestBlocked" class="btn" :class="{ 'is-url-active': urlActiveCount > 0 || showUrlInput }" @click="showUrlInput = !showUrlInput" :aria-expanded="showUrlInput" aria-controls="ws-upload-url-transfer">
            <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 17H7a5 5 0 0 1 0-10h2m6 0h2a5 5 0 0 1 0 10h-2m-7-5h8"/></svg>
            <span>URL 转存</span>
            <span v-if="urlActiveCount > 0" class="url-btn-badge">{{ urlActiveCount }}</span>
          </button>
          <button class="btn" @click="openAirdrop" :class="{ 'is-airdrop': airdropCapability.enabled }">
            <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m22 2-7 20-4-9-9-4Zm-11 11L22 2"/></svg><span>隔空投送</span>
          </button>
        </div>

        <!-- URL 转存工作台 -->
        <transition name="drop">
          <section class="card url-transfer" id="ws-upload-url-transfer" v-if="showUrlInput" aria-label="URL 转存工作台">
            <div class="url-studio__head">
              <div class="kv-segment" role="group" aria-label="转存模式">
                <button type="button" class="kv-segment__item" :class="{ 'is-active': !urlBatchMode }" :aria-pressed="!urlBatchMode" @click="urlBatchMode = false">
                  <i class="fas fa-link" aria-hidden="true"></i>
                  <span>单条直链</span>
                </button>
                <button type="button" class="kv-segment__item" :class="{ 'is-active': urlBatchMode }" :aria-pressed="urlBatchMode" @click="urlBatchMode = true">
                  <i class="fas fa-layer-group" aria-hidden="true"></i>
                  <span>批量导入</span>
                  <span v-if="urlBatchParsed.length > 0" class="url-mode-count">{{ urlBatchParsed.length }}</span>
                </button>
              </div>
              <div class="url-studio__meta">
                <span class="url-studio__hint" :title="urlTransferLimitHint">{{ urlTransferLimitHint }}</span>
                <button type="button" class="url-adv-toggle" :class="{ 'is-open': urlShowAdvanced }" :aria-expanded="urlShowAdvanced" @click="urlShowAdvanced = !urlShowAdvanced">
                  <i class="fas fa-sliders" aria-hidden="true"></i>
                  <span>高级</span>
                </button>
              </div>
            </div>

            <!-- 单条输入模式 -->
            <template v-if="!urlBatchMode">
              <form class="url-bar" @submit.prevent="uploadFromUrl">
                <i class="fas fa-link" aria-hidden="true"></i>
                <input type="url" inputmode="url" v-model="urlToUpload" @input="onUrlInputChange" @paste="onUrlSinglePaste" aria-label="源文件 URL" placeholder="粘贴文件直链（多行自动批量）" required />
                <div class="url-bar__tools">
                  <button type="button" class="url-bar__tool" @click="pasteUrlFromClipboard" title="从剪贴板粘贴链接" aria-label="从剪贴板粘贴链接">
                    <i class="fas fa-file-import" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="url-bar__probe" @click="probeUrl" :disabled="urlProbing || !urlToUpload.trim()" title="预检文件大小、文件名与目标节点">
                    <i :class="urlProbing ? 'fas fa-spinner fa-spin' : 'fas fa-magnifying-glass'" aria-hidden="true"></i>
                    <span>{{ urlProbing ? '预检中' : '预检' }}</span>
                  </button>
                </div>
                <button type="submit" class="btn btn--primary" :disabled="!urlToUpload.trim()">
                  <i class="fas fa-download" aria-hidden="true"></i>
                  <span>开始转存</span>
                </button>
              </form>

              <!-- 预检结果卡片 -->
              <div v-if="urlProbeError" class="url-probe is-error" role="status">
                <div class="url-probe__main">
                  <span class="url-probe__icon"><i class="fas fa-triangle-exclamation" aria-hidden="true"></i></span>
                  <span class="url-probe__errtext">{{ urlProbeError }}</span>
                </div>
                <button type="button" class="url-probe__close" @click="urlProbeError = ''" aria-label="关闭提示">
                  <i class="fas fa-xmark" aria-hidden="true"></i>
                </button>
              </div>
              <div v-else-if="urlProbeResult" class="url-probe" :class="{ 'is-warn': urlProbeResult.exceedsLimit }" role="status">
                <div class="url-probe__main">
                  <span class="url-probe__icon"><i :class="getFileIcon(urlProbeResult.fileName, urlProbeResult.contentType)" aria-hidden="true"></i></span>
                  <div class="url-probe__body">
                    <div class="url-probe__title" :title="urlProbeResult.fileName">{{ urlProbeResult.fileName }}</div>
                    <div class="url-probe__tags">
                      <span class="url-pill">{{ urlProbeResult.size ? formatSize(urlProbeResult.size) : '大小未知' }}</span>
                      <span class="url-pill url-pill--primary">{{ storageLabel(urlProbeResult.storage) }}</span>
                      <span v-if="urlProbeResult.rangeChunked" class="url-pill url-pill--info"><i class="fas fa-boxes-stacked" aria-hidden="true"></i> Range 分片 · {{ urlProbeResult.totalChunks }}×{{ formatSize(urlProbeResult.chunkSize) }}</span>
                      <span v-if="urlProbeResult.acceptRanges" class="url-pill url-pill--success"><i class="fas fa-bolt" aria-hidden="true"></i> 断点续传</span>
                      <span v-if="urlProbeResult.host" class="url-pill">{{ urlProbeResult.host }}</span>
                    </div>
                    <p v-if="urlProbeResult.exceedsLimit" class="url-probe__warn">{{ urlProbeResult.limitReason }}</p>
                  </div>
                </div>
                <div class="url-probe__ops">
                  <button v-if="!urlProbeResult.exceedsLimit" type="button" class="url-probe__go" @click="uploadFromUrl">
                    <i class="fas fa-arrow-right" aria-hidden="true"></i><span>立即转存</span>
                  </button>
                  <button type="button" class="url-probe__close" @click="urlProbeResult = null" aria-label="关闭预检结果">
                    <i class="fas fa-xmark" aria-hidden="true"></i>
                  </button>
                </div>
              </div>
            </template>

            <!-- 批量导入模式 -->
            <div v-else class="url-batch">
              <textarea class="url-batch__input" v-model="urlBatchText" rows="4" aria-label="批量文件 URL" placeholder="每行粘贴一个 HTTP/HTTPS 文件直链，最多 20 条（自动去重 · 2 路并发加速）"></textarea>
              <div class="url-batch__foot">
                <span class="url-batch__stat">已识别 <strong>{{ urlBatchParsed.length }}</strong> 条有效链接</span>
                <div class="url-batch__actions">
                  <button type="button" class="url-mini-btn" @click="pasteUrlFromClipboard">
                    <i class="fas fa-file-import" aria-hidden="true"></i><span>粘贴</span>
                  </button>
                  <button type="button" class="url-mini-btn" v-if="urlBatchText" @click="urlBatchText = ''">
                    <span>清空</span>
                  </button>
                  <button type="button" class="btn btn--primary" :disabled="!urlBatchParsed.length" @click="uploadBatchUrls">
                    <i class="fas fa-download" aria-hidden="true"></i>
                    <span>批量转存 ({{ urlBatchParsed.length }})</span>
                  </button>
                </div>
              </div>
            </div>

            <!-- 高级选项（自定义文件名 / 防盗链 Referer） -->
            <transition name="drop">
              <div class="url-advanced" v-if="urlShowAdvanced">
                <label class="url-adv-field" v-if="!urlBatchMode">
                  <span class="url-adv-field__label">自定义文件名（可选）</span>
                  <input type="text" class="url-adv-field__input" v-model="urlCustomFileName" placeholder="留空自动从响应头或链接识别" maxlength="180" />
                </label>
                <label class="url-adv-field">
                  <span class="url-adv-field__label">自定义 Referer（解决防盗链 403）</span>
                  <input type="url" class="url-adv-field__input" v-model="urlReferer" placeholder="例如 https://www.pixiv.net/（默认自动尝试同源）" />
                </label>
              </div>
            </transition>

            <!-- URL 转存任务队列 -->
            <div class="url-queue" v-if="urlTasks.length > 0">
              <div class="url-queue__head">
                <div class="url-queue__summary">
                  <span class="url-queue__title"><i class="fas fa-list-check" aria-hidden="true"></i> 转存任务</span>
                  <span v-if="urlActiveCount > 0" class="url-pill url-pill--primary">进行中 {{ urlActiveCount }}</span>
                  <span v-if="urlDoneCount > 0" class="url-pill url-pill--success">完成 {{ urlDoneCount }}</span>
                  <span v-if="urlFailedCount > 0" class="url-pill url-pill--danger">未完成 {{ urlFailedCount }}</span>
                </div>
                <div class="url-queue__actions">
                  <button v-if="urlRetryableFailedCount > 0" type="button" class="url-mini-btn" @click="retryAllFailedUrlTasks">
                    <i class="fas fa-rotate-right" aria-hidden="true"></i><span>重试失败</span>
                  </button>
                  <button v-if="urlActiveCount > 0" type="button" class="url-mini-btn url-mini-btn--danger" @click="cancelAllUrlTasks">
                    <i class="fas fa-ban" aria-hidden="true"></i><span>全部取消</span>
                  </button>
                  <button v-if="urlDoneCount > 0 || urlFailedCount > 0" type="button" class="url-mini-btn" @click="clearFinishedUrlTasks">
                    <span>清理已结束</span>
                  </button>
                </div>
              </div>

              <div class="url-queue__list">
                <div class="url-task kv-transfer-card" v-for="task in urlTasks" :key="task.id" :class="'is-' + task.phase">
                  <div class="url-task__top">
                    <span class="url-task__icon kv-transfer-card__icon" aria-hidden="true">
                      <i :class="getFileIcon(task.fileName, task.probeMeta?.contentType)"></i>
                    </span>
                    <div class="url-task__info kv-transfer-card__body">
                      <div class="url-task__title-row">
                        <span class="url-task__name kv-transfer-card__name" :title="task.fileName">{{ task.fileName }}</span>
                      </div>
                      <div class="url-task__sub">
                        <strong role="status">
                          <i v-if="task.phase === 'done'" class="fas fa-circle-check" aria-hidden="true"></i>
                          <i v-else-if="task.phase === 'failed'" class="fas fa-circle-exclamation" aria-hidden="true"></i>
                          <i v-else-if="task.phase === 'canceled'" class="fas fa-ban" aria-hidden="true"></i>
                          <i v-else-if="task.phase === 'paused'" class="fas fa-hourglass-half" aria-hidden="true"></i>
                          <i v-else-if="task.phase === 'queued'" class="fas fa-clock" aria-hidden="true"></i>
                          {{ urlTaskPhaseLabel(task) }}
                        </strong>
                        <span v-if="task.storage" class="url-pill url-pill--primary">{{ storageLabel(task.storage) }}</span>
                        <span v-if="task.rangeChunked" class="url-pill url-pill--info">Range 分片</span>
                        <span v-if="task.telegramChunked && task.phase === 'done'" class="url-task__chunkhint" title="已按 18 MB 切片直传 Telegram">· 虚拟分片</span>
                        <span v-if="task.acceptRanges && task.phase !== 'done' && task.phase !== 'failed' && task.phase !== 'canceled'" class="url-task__cap">可断点续传</span>
                      </div>
                      <div v-if="task.host" class="url-task__host" :title="task.host">{{ task.host }}</div>
                    </div>
                    <div class="url-task__ops">
                      <template v-if="task.phase === 'done'">
                        <button type="button" class="url-op-btn url-op-btn--primary" @click="copyUrlTaskResult(task)" title="复制直链" aria-label="复制直链">
                          <i class="fas fa-copy" aria-hidden="true"></i>
                        </button>
                        <a class="url-op-btn" :href="task.resultUrl" target="_blank" rel="noopener" title="新窗口打开" aria-label="新窗口打开">
                          <i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i>
                        </a>
                        <button type="button" class="url-op-btn" @click="removeUrlTask(task)" title="移除记录" aria-label="移除记录">
                          <i class="fas fa-xmark" aria-hidden="true"></i>
                        </button>
                      </template>
                      <template v-else-if="task.phase === 'paused'">
                        <button type="button" class="url-op-btn url-op-btn--primary" @click="resumeUrlTask(task)" title="继续断点转存" aria-label="继续断点转存">
                          <i class="fas fa-arrow-right" aria-hidden="true"></i>
                        </button>
                        <button type="button" class="url-op-btn url-op-btn--danger" @click="cancelUrlTask(task)" title="取消并清理分片" aria-label="取消并清理分片">
                          <i class="fas fa-xmark" aria-hidden="true"></i>
                        </button>
                      </template>
                      <template v-else-if="task.phase === 'failed' || task.phase === 'canceled'">
                        <button v-if="!task.outcomeUnknown || task.uploadId" :disabled="task.cancelPending" type="button" class="url-op-btn url-op-btn--primary" @click="retryUrlTask(task)" :title="task.outcomeUnknown ? '核对原任务' : '重试转存'" :aria-label="task.outcomeUnknown ? '核对原任务' : '重试转存'">
                          <i class="fas fa-rotate-right" aria-hidden="true"></i>
                        </button>
                        <button type="button" class="url-op-btn" @click="removeUrlTask(task)" title="移除任务" aria-label="移除任务">
                          <i class="fas fa-xmark" aria-hidden="true"></i>
                        </button>
                      </template>
                      <template v-else>
                        <button v-if="task.rangeChunked && (task.phase === 'transferring' || task.phase === 'resuming')" type="button" class="url-op-btn" @click="pauseUrlTask(task)" title="暂停并保留断点" aria-label="暂停并保留断点">
                          <i class="fas fa-hourglass-half" aria-hidden="true"></i>
                        </button>
                        <button type="button" class="url-op-btn url-op-btn--danger" @click="cancelUrlTask(task)" title="取消转存" aria-label="取消转存">
                          <i class="fas fa-xmark" aria-hidden="true"></i>
                        </button>
                      </template>
                    </div>
                  </div>

                  <!-- 四阶段流水线可视化步骤条 -->
                  <div v-if="task.phase !== 'canceled'" class="url-steps" aria-hidden="true">
                    <span class="url-step" :class="{ 'is-done': urlTaskStepIndex(task) > 1 || task.phase === 'done', 'is-current': urlTaskStepIndex(task) === 1 && task.phase !== 'failed', 'is-fail': urlTaskStepIndex(task) === 1 && task.phase === 'failed' }">连接</span>
                    <span class="url-step" :class="{ 'is-done': urlTaskStepIndex(task) > 2 || task.phase === 'done', 'is-current': urlTaskStepIndex(task) === 2 && task.phase !== 'failed', 'is-fail': urlTaskStepIndex(task) === 2 && task.phase === 'failed' }">读取</span>
                    <span class="url-step" :class="{ 'is-done': urlTaskStepIndex(task) > 3 || task.phase === 'done', 'is-current': urlTaskStepIndex(task) === 3 && task.phase !== 'failed', 'is-fail': urlTaskStepIndex(task) === 3 && task.phase === 'failed' }">保存</span>
                    <span class="url-step" :class="{ 'is-done': task.phase === 'done', 'is-current': task.phase === 'finalizing', 'is-fail': urlTaskStepIndex(task) === 4 && task.phase === 'failed' }">完成</span>
                  </div>

                  <!-- 流光渐变进度条 -->
                  <div v-if="task.phase !== 'failed' && task.phase !== 'canceled'" class="url-progress">
                    <div class="url-progress__track kv-transfer-progress" role="progressbar" aria-label="转存进度" :aria-valuenow="urlTaskPercent(task)">
                      <div class="url-progress__fill"
                        :class="{ 'is-indeterminate': urlTaskPercent(task) === null && task.phase !== 'queued' && task.phase !== 'paused', 'is-saving': task.phase === 'saving' || task.phase === 'finalizing', 'is-done': task.phase === 'done', 'is-queued': task.phase === 'queued', 'is-paused': task.phase === 'paused' }"
                        :style="urlTaskPercent(task) !== null ? { width: urlTaskPercent(task) + '%' } : null"></div>
                    </div>
                  </div>

                  <!-- 实时遥测栏 / 暂停说明 / 失败说明 -->
                  <p v-if="task.phase === 'failed' || task.phase === 'canceled'" class="url-task__error">{{ task.message }}</p>
                  <template v-else>
                    <p v-if="task.phase === 'paused' && task.message" class="url-task__notice">{{ task.message }}</p>
                    <div class="url-task__meta">
                      <span class="url-task__bytes">
                        {{ formatSize(task.receivedBytes) }}<template v-if="task.totalBytes"> / {{ formatSize(task.totalBytes) }}</template>
                        <template v-if="task.chunkIndex > 0"> · 分片 {{ task.chunkIndex }}<template v-if="task.totalChunks">/{{ task.totalChunks }}</template></template>
                      </span>
                      <span class="url-task__telemetry">
                        <span v-if="task.speedBps > 0 && (task.phase === 'transferring' || task.phase === 'resuming')" class="url-task__speed">{{ formatTransferSpeed(task.speedBps) }}</span>
                        <span v-if="task.etaSeconds > 0 && task.phase === 'transferring'">剩余 {{ formatTransferEta(task.etaSeconds) }}</span>
                        <span v-if="task.startedAt">{{ urlTaskElapsedText(task) }}</span>
                        <strong v-if="urlTaskPercent(task) !== null">{{ urlTaskPercent(task) }}%</strong>
                      </span>
                    </div>
                  </template>
                </div>
              </div>
            </div>
          </section>
        </transition>

        <p v-if="transferRecordsAllowed && (uploadingFiles.length || urlTasks.length)" class="kv-transfer-card__detail">
          <a href="/admin/transfers" target="_blank" rel="noopener">在新标签页查看全部传输</a>。上传期间请保留本页，暂停和继续仍在本页操作。
        </p>

<!-- 上传队列 —— 独立组件（见 index.js 的 uploadQueueComponent）。
     队列是整页里变化最频繁的部分（进度每秒都在动），单独成组件之后它的更新
     不再带着上传区 / 抽屉 / 历史 / dock / 交付面板一起重新生成 vnode。
     注意这里只传 files 的引用：父组件一旦读取队列元素的内容，
     这份「高频变化」就会重新变成父组件的依赖。 -->
<upload-queue :files="uploadingFiles" :ui="queueUi" :actions="queueActions"
  :expanded-names="expandedTaskNames" @toggle-name="toggleNameExpanded"></upload-queue>
        <section v-if="rejectedUploads.length" class="card panel upload-rejections" aria-labelledby="ws-upload-upload-rejections-title">
          <div class="panel__head">
            <h2 class="panel__title" id="ws-upload-upload-rejections-title" role="status">{{ rejectedUploads.length }} 个文件未上传</h2>
            <button type="button" class="text-btn" @click="rejectedUploads = []">清除记录</button>
          </div>
          <p>文件大小超出当前节点或访客的上限。可在上传设置中查看节点，或缩小文件后重新选择。</p>
          <ul>
            <li v-for="(entry, index) in rejectedUploads" :key="index">
              <strong>{{ entry.name }}</strong>
              <span>{{ formatSize(entry.size) }} · {{ storageLabel(entry.targetMode) }} · 限 {{ formatSize(entry.maxBytes) }}</span>
            </li>
          </ul>
        </section>

        <!-- 交付结果 -->
        <transition name="collapse">
        <div class="collapse" v-if="uploadedFiles.length > 0">
        <div class="collapse__inner">
        <section class="card panel">
          <div class="panel__head">
            <span class="panel__title">
              <i class="fas fa-circle-check" style="color: var(--c-success);"></i>
              <span>上传结果</span>
              <span class="badge">{{ uploadedFiles.length }}</span>
            </span>
            <div class="result-actions">
              <a v-if="!resultSelectMode && uploadedFiles.length === 1 && resultFileLocation(uploadedFiles[0])"
                class="text-btn text-btn--strong" :href="resultFileLocation(uploadedFiles[0])" target="_blank" rel="noopener"
                title="在新标签页查看，不中断上传">在文件管理中查看</a>
              <a v-else-if="!resultSelectMode && resultFolderLocation()" class="text-btn text-btn--strong"
                :href="resultFolderLocation()" target="_blank" rel="noopener" title="在新标签页打开，不中断上传">打开目标文件夹</a>
              <button class="text-btn result-actions__secondary" :class="{ 'text-btn--danger': !resultSelectMode, armed: !resultSelectMode && clearArmed }"
                @click="resultSelectMode ? selectAll() : handleClearResults()">
                {{ resultSelectMode ? (isAllSelected ? '全不选' : '全选') : (clearArmed ? '确认清空' : '清空') }}
              </button>
              <button class="text-btn text-btn--strong" @click="toggleSelectMode">{{ resultSelectMode ? '完成' : '选择' }}</button>
            </div>
          </div>

          <!-- 交付结果列表：超过 QUEUE_LEAN_LIMIT 行的处理方式见下方双路注释。 -->
          <!-- 双路：短列表用 transition-group（有进出场/位移动画）；超过阈值换成
               普通 <div>，省掉 FLIP 的每子节点 getBoundingClientRect 与全量重渲染。
               详见 index.js 里 resultLean / resultListWrap 的注释。 -->
          <component :is="resultListWrap" class="list list--card" :class="{ 'list--lean': resultLean, 'is-selecting': resultSelectMode }" :name="resultLean ? undefined : 'list'" :tag="resultLean ? undefined : 'div'">
            <div class="row" :class="{ 'is-selected': resultSelectMode && file.selected, 'menu-open': resultMenuFor === file }"
              v-for="(file, index) in uploadedFiles" :key="getCleanFileUrl(file) || file.name || index" tabindex="0" :data-ql-key="getCleanFileUrl(file)" @click="onResultRowTap(file, $event.currentTarget)"
              @keydown.enter.self.prevent="onResultRowTap(file, $event.currentTarget)">
              <div class="row__media">
                <span class="row__thumb">
                  <img v-if="isImageFile(getDisplayName(file)) && !file._imgError" :src="getThumbUrl(file)" alt="" loading="lazy" decoding="async" @error="handleThumbError($event, file)" />
                  <i v-else :class="getFileIcon(getDisplayName(file), file.type)" aria-hidden="true"></i>
                </span>
                <button type="button" role="checkbox" class="row__pick" :inert="!resultSelectMode" :aria-hidden="!resultSelectMode"
                  :aria-label="getDisplayName(file)" :aria-checked="Boolean(file.selected)" @click.stop="onResultRowTap(file)">
                  <span class="check" :class="{ on: file.selected }" aria-hidden="true"><i class="fas fa-check"></i></span>
                </button>
              </div>
              <div class="row__main">
                <div class="row__title" :title="getDisplayName(file)">{{ getDisplayName(file) }}</div>
                <div class="row__sub">
                  <span v-if="file.size">{{ formatSize(file.size) }}</span>
                  <span v-if="file.chunked" class="row__chunkhint" :title="\`已按 \${formatSize(file.chunkSize)} 切片为 \${file.totalChunks} 片直传 Telegram\`">· 虚拟分片</span>
                  <span v-if="hasShare(file)" class="share-badge"><i class="fas fa-link"></i> 已分享</span>
                </div>
              </div>
              <div class="row__controls">
                <div class="row__actions" :inert="resultSelectMode" :aria-hidden="resultSelectMode">
                  <button class="btn btn--ghost btn--sm" @click.stop="copyLink(file)"><i class="fas fa-copy" aria-hidden="true"></i><span>复制{{ linkFormat === 'url' ? '直链' : currentFormatLabel }}</span></button>
                  <button v-if="isAuthenticated" class="btn btn--ghost btn--sm" @click.stop="menuAct(openShareDialog(file))"><i class="fas fa-share-nodes" aria-hidden="true"></i><span>{{ hasShare(file) ? '管理分享' : '创建分享' }}</span></button>
                  <button type="button" class="result-more" aria-haspopup="menu" title="更多操作"
                    :aria-label="getDisplayName(file) + '的更多操作'" :aria-expanded="resultMenuFor === file" :aria-controls="resultMenuFor === file ? 'ws-upload-upload-file-actions' : undefined"
                    @click.stop="toggleFileMenu(index, $event.currentTarget)" @keydown.down.stop.prevent="toggleFileMenu(index, $event.currentTarget)">
                    <i class="fas fa-ellipsis" aria-hidden="true"></i>
                  </button>
                  <div v-if="resultMenuFor === file" id="ws-upload-upload-file-actions" class="result-file-menu kv-command-surface" role="menu" :aria-label="getDisplayName(file) + '的操作'" @click.stop @keydown="resultMenuKey" @focusout="resultMenuBlur">
                    <button type="button" role="menuitem" tabindex="-1" class="kv-command-item" @click="runResultMenuAction('preview', file)">
                      <span>预览</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"/></svg>
                    </button>
                    <button type="button" role="menuitem" tabindex="-1" class="kv-command-item" @click="runResultMenuAction('download', file)">
                      <span>下载</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>
                    </button>
                    <a v-if="uploadedFiles.length > 1 && resultFileLocation(file)" role="menuitem" tabindex="-1"
                      class="kv-command-item" :href="resultFileLocation(file)" target="_blank" rel="noopener">
                      <span>在文件管理中查看</span>
                    </a>
                    <button v-if="hasShare(file)" type="button" role="menuitem" tabindex="-1" class="kv-command-item result-menu-share" @click="runResultMenuAction('copy', file)">
                      <span>复制分享短链</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 17H7A5 5 0 0 1 7 7h2M15 7h2a5 5 0 1 1 0 10h-2M8 12h8"/></svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>

          </component>

          <transition name="result-batch">
            <div class="result-batch" v-if="resultSelectMode">
            <div class="result-batch__inner">
            <div class="selection-bar glass" :class="{ 'selection-bar--empty': selectedCount === 0 }">
              <span class="selection-bar__info"><i class="fas fa-check-circle"></i> 已选 <span class="selection-bar__count">{{ selectedCount }}</span> 项</span>
              <div class="selection-bar__actions">
                <button class="btn btn--sm" @click="downloadSelected" :disabled="selectedCount === 0" title="逐个下载所选文件"><i class="fas fa-download"></i> 下载</button>
                <button v-if="isAuthenticated" class="btn btn--sm" @click="shareSelected" :disabled="selectedCount === 0" title="把所选文件合成一个分享链接"><i class="fas fa-share-nodes"></i> 分享</button>
                <button class="btn btn--sm" @click="copyBatchLinks" :disabled="selectedCount === 0" :title="\`按「\${currentFormatLabel}」格式复制所选文件的直链\`"><i class="fas fa-copy"></i> 复制链接</button>
                <button class="btn btn--sm" @click="moveSelectedToFolder" :disabled="selectedCount === 0 || !isAuthenticated || resultBatchBusy" :title="isAuthenticated ? '把所选文件移动到其它目录' : '需要登录后才能移动云端文件'"><i class="fas fa-folder-tree"></i> 移动到</button>
                <button class="btn btn--sm btn--danger" @click="deleteSelected" :disabled="selectedCount === 0 || !isAuthenticated || resultBatchBusy" :title="isAuthenticated ? '将所选文件移入回收站' : '需要登录后才能删除云端文件'"><i class="fas fa-trash-can"></i> 删除</button>
              </div>
            </div>
            </div>
            </div>
          </transition>
        </section>
        </div>
        </div>
        </transition>
        </template>
      </main>

      <!-- 底部 Dock：复用后台的产品导航，只保留上传台入口 -->
      <nav v-if="!transferRetryId" class="dock kv-bottom-dock" aria-label="上传台导航"
           ref="dockEl"
           :class="{ 'is-dragging': dockDragActive }"
           :style="{ '--dock-pos': dockDragActive ? dockDrag.pos : dockIndicatorIndex }"
           @keydown="onDockNavKey"
           @pointerdown="onDockPointerDown"
           @pointermove="onDockPointerMove"
           @pointerup="onDockPointerUp"
           @pointercancel="onDockPointerCancel">
        <!-- 滑动指示器：独立绝对定位层，位于按钮之下 -->
        <span class="dock__indicator" aria-hidden="true"></span>

        <button type="button" class="dock__btn" data-dock-slot="0" :class="{ active: !showDrawer }" :aria-current="!showDrawer ? 'page' : null" @click="onDockClick(0, () => (showDrawer = false))">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 13v8M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2M8 17l4-4 4 4"/></svg><span>上传</span>
        </button>
        <button type="button" class="dock__btn" data-dock-slot="1" aria-haspopup="dialog" :aria-current="showDrawer && dockIndicatorIndex === 1 ? 'true' : null" @click="onDockClick(1, () => openDrawer('storage'))" :class="{ active: showDrawer && dockIndicatorIndex === 1 }">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M3 6h5m4 0h9M3 12h9m4 0h5M3 18h3m4 0h11"/><circle cx="10" cy="6" r="2"/><circle cx="14" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg><span>上传设置</span>
        </button>
        <button type="button" class="dock__btn" data-dock-slot="2" aria-haspopup="dialog" :aria-current="showDrawer && dockIndicatorIndex === 2 ? 'true' : null" @click="onDockClick(2, () => openDrawer('history'))" :class="{ active: showDrawer && activeDrawerTab === 'history' }">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><span>本地历史</span>
        </button>
        <button type="button" class="dock__btn" data-dock-slot="3" aria-haspopup="dialog" :aria-current="showDrawer && dockIndicatorIndex === 3 ? 'true' : null" @click="onDockClick(3, () => openDrawer('menu'))" :class="{ active: showDrawer && activeDrawerTab === 'menu' }">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/></svg><span>更多功能</span>
        </button>
      </nav>

      <!-- 抽屉 -->
      <transition name="sheet">
      <div class="modal-mask modal-mask--bottom" v-if="showDrawer" @click.self="closeDrawer">
        <div class="modal modal--sheet" ref="drawerSheet" role="dialog" aria-modal="true" aria-label="上传台菜单" tabindex="-1"
             @touchstart.passive="onDrawerTouchStart" @touchmove.passive="onDrawerTouchMove"
             @touchend="onDrawerTouchEnd" @touchcancel="onDrawerTouchCancel"
             @keydown.left.self="stepDrawerTab(-1)" @keydown.right.self="stepDrawerTab(1)" @keydown.esc.stop="closeDrawer">
          <div class="modal__handle"></div>

          <div class="drawer-header">
            <div class="drawer-tabs">
              <button v-for="tab in drawerTabs" :key="tab.key" class="drawer-tab" :class="{ active: activeDrawerTab === tab.key }" :aria-pressed="activeDrawerTab === tab.key" @click="switchDrawerTab(tab.key)">
                <i :class="tab.icon" aria-hidden="true"></i><span>{{ tab.label }}</span>
              </button>
            </div>
            <button type="button" class="btn btn--ghost btn--icon" aria-label="关闭抽屉" @click="closeDrawer"><i class="fas fa-xmark" aria-hidden="true"></i></button>
          </div>

          <!-- 抽屉页签转场：方向感知的非线性滑动（前进 / 后退） -->
          <transition :name="'pane-' + drawerNavDir" mode="out-in">
          <!-- Tab 1: 存储节点 -->
          <div v-if="activeDrawerTab === 'storage'" key="storage" class="drawer-pane"
               :class="{ 'drawer-pane--dragging': drawerPaneDragging }" :style="drawerPaneStyle">
            <p v-if="authChecking" role="status">正在读取存储节点…</p>
            <div v-else-if="storageState === 'error'" role="alert">{{ uploadAccessMessage }} <button type="button" class="btn btn--sm" @click="checkAuth">重试</button></div>
            <p v-else-if="guestBlocked" role="status">{{ uploadAccessMessage }}</p>
            <template v-else>
            <div class="summary">
              <span class="summary__label">当前存储单文件上限</span>
              <transition name="label" mode="out-in">
                <span class="summary__value" :key="uploadLimitKey">{{ currentUploadLimitLabel }}</span>
              </transition>
            </div>

            <div class="settings-group">
              <div class="settings-group__header">存储节点</div>
              <div class="settings-list">
                <button class="settings-row" :class="{ selected: storageMode === 'telegram', locked: !isStorageAvailable('telegram') }"
                  :disabled="!isStorageAvailable('telegram')" @click="setStorageMode('telegram')">
                  <span class="settings-row__icon ico--blue"><i class="fab fa-telegram"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">Telegram 频道</span>
                    <span class="settings-row__sub" v-if="isStorageAvailable('telegram')">≤20MB 直传 · 最大 {{ formatSize(effectiveUploadLimit('telegram')) }}</span>
                    <span class="unconfigured" v-else>未配置</span>
                  </span>
                  <span class="settings-row__check" v-if="storageMode === 'telegram'"><i class="fas fa-check"></i></span>
                </button>

                <template v-if="selectableStorageNodeOptions.length">
                  <button class="settings-row" v-for="opt in selectableStorageNodeOptions" :key="opt.value"
                    :class="{ selected: storageMode === opt.value, locked: !isStorageAvailable(opt.value) }"
                    :disabled="!isStorageAvailable(opt.value)"
                    @click="isStorageAvailable(opt.value) && setStorageMode(opt.value)">
                    <span class="settings-row__icon" :style="{ '--icon-bg': opt.color + '22', '--icon-fg': opt.color }"><i :class="opt.icon"></i></span>
                    <span class="settings-row__text">
                      <span class="settings-row__title">{{ opt.label }}</span>
                      <span class="settings-row__sub" v-if="isStorageAvailable(opt.value)">{{ opt.desc }}</span>
                      <span class="unconfigured" v-else>未配置</span>
                    </span>
                    <span class="settings-row__check" v-if="storageMode === opt.value"><i class="fas fa-check"></i></span>
                  </button>
                </template>
              </div>
            </div>

            <div class="settings-group" v-if="!isGuest">
              <div class="settings-group__header">上传</div>
              <div class="settings-list">
                <div class="settings-row settings-row--static" v-if="hasAnyOtherStorage">
                  <span class="settings-row__icon ico--sky"><i class="fas fa-shuffle"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">超限自动回落 <span class="row-tag" v-if="overflowFallbackActive">ON</span></span>
                    <span class="settings-row__sub" v-if="overflowFallbackActive">超过 {{ currentUploadLimitLabel }} 自动切换至 {{ storageLabel(overflowFallbackMode) }}（上限 {{ formatSize(effectiveUploadLimit(overflowFallbackMode)) }}）</span>
                    <span class="settings-row__sub" v-else-if="overflowFallback">当前节点已是最大容量上限，无需回落</span>
                    <span class="settings-row__sub" v-else>文件超出当前节点上限时直接拦截，不自动切换</span>
                  </span>
                  <label class="switch" title="开启后，当文件超出当前存储节点单文件上限时，自动切换至已配置的更大容量节点">
                    <input type="checkbox" :checked="overflowFallback" @change="setOverflowFallback($event.target.checked)" />
                    <span class="switch__track"></span><span class="switch__thumb"></span>
                  </label>
                </div>

                <div class="settings-row settings-row--static">
                  <span class="settings-row__icon ico--violet"><i class="fas fa-bolt"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">并行上传 <span class="row-tag" v-if="isParallelActive()">ON</span></span>
                    <span class="settings-row__sub">{{ isParallelActive() ? '大文件 2 路并发；Telegram 受自身限流逐条发送' : '关闭时逐个上传，网络不稳时更稳妥' }}</span>
                  </span>
                  <label class="switch" title="开启后大文件最多 2 路并发（受 Cloudflare 单实例 128MB 内存与后端并发配额限制）">
                    <input type="checkbox" :checked="parallelUpload" @change="setParallelUpload($event.target.checked)" />
                    <span class="switch__track"></span><span class="switch__thumb"></span>
                  </label>
                </div>
              </div>
              <div class="settings-group__footer">
                开启并行上传后大文件按 2 路并发；开启超限自动回落可在文件超出主节点上限时自动兜底到更大容量节点。
              </div>
            </div>

            </template>
          </div>

          <!-- Tab 2: 上传目录 -->
          <div v-else-if="activeDrawerTab === 'folder'" key="folder" class="drawer-pane"
               :class="{ 'drawer-pane--dragging': drawerPaneDragging }" :style="drawerPaneStyle">
            <div class="folder-current">
              <div class="folder-current__main">
                <div class="folder-current__label"><i class="fas fa-location-dot"></i><span>当前上传目录</span></div>
                <div class="breadcrumb">
                  <span class="breadcrumb__item" @click="selectUploadFolder('')"><i class="fas fa-house" style="font-size: 0.72rem;"></i><span>根目录</span></span>
                  <template v-for="(seg, i) in folderPathSegments" :key="'seg-' + i">
                    <i class="fas fa-chevron-right breadcrumb__sep"></i>
                    <span class="breadcrumb__item" :class="{ 'breadcrumb__item--current': i === folderPathSegments.length - 1 }"
                      @click="i !== folderPathSegments.length - 1 && selectUploadFolder(folderPathUpTo(i))">{{ seg }}</span>
                  </template>
                </div>
              </div>
              <!-- 同步状态点：黄=同步中 / 绿=已同步 / 红=失败；无动作时隐藏。
                   点击查看「延迟为何不可避免」。放在目录同步按钮旁，语义即「目录与云端的同步」 -->
              <button class="sync-dot-btn" type="button" :class="{ 'is-idle': syncState === 'idle' }"
                      @click="showSyncExplain" :title="syncDotTitle" aria-label="同步状态">
                <span class="sync-dot" :class="syncDotClass"></span>
              </button>
              <button class="btn btn--ghost btn--icon" @click="fetchUploadFolders(true)" title="从云端同步目录"><i class="fas fa-rotate" :class="{ 'fa-spin': uploadFoldersLoading }"></i></button>
            </div>

            <transition name="rise" mode="out-in">
            <button class="folder-new-trigger" v-if="!showUploadFolderCreator" @click="openUploadFolderCreator" :disabled="isGuest">
              <i class="fas fa-folder-plus"></i><span>新建目录</span>
            </button>

            <div class="folder-new" v-else>
              <div class="folder-new__head">
                <span class="folder-new__title"><i class="fas fa-folder-plus"></i><span>新建目录</span></span>
                <button class="btn btn--ghost btn--icon" @click="cancelUploadFolderCreator" title="取消"><i class="fas fa-xmark"></i></button>
              </div>
              <input ref="newFolderInput" type="text" class="input" v-model="newUploadFolderPath" placeholder="输入目录名，支持 a/b 多级" @keyup.enter="createUploadFolder" />
              <div class="folder-new__hint">将创建在「{{ folderPath || '根目录' }}」下；用 / 分隔可一次创建多级。</div>
              <div class="folder-new__actions">
                <span class="grow"></span>
                <button class="btn btn--sm" @click="cancelUploadFolderCreator">取消</button>
                <button class="btn btn--sm btn--primary" @click="createUploadFolder" :disabled="uploadFolderCreating">
                  <i :class="uploadFolderCreating ? 'fas fa-spinner fa-spin' : 'fas fa-check'"></i>
                  {{ uploadFolderCreating ? '创建中' : '创建' }}
                </button>
              </div>
            </div>
            </transition>

            <div class="section-label">
              <i class="fas fa-sitemap"></i>
              <span>云端目录结构</span>
              <span class="count" v-if="uploadFoldersFetched">{{ uploadFolderOptions.length }} 个目录</span>
            </div>

            <div class="tree-panel">
              <div class="tree-row" :class="{ active: !folderPath }" style="padding-left: 10px;">
                <span class="tree-row__arrow empty"></span>
                <i class="fas fa-house tree-row__icon" style="color: var(--primary);"></i>
                <span class="tree-row__name" @click="selectUploadFolder('')">根目录</span>
                <div class="tree-row__actions">
                  <button class="btn btn--ghost btn--icon btn--sm" @click="handleShareFolder({ path: '', name: '根目录', fileCount: 0 })" title="分享根目录（未归类文件）"><i class="fas fa-share-nodes"></i></button>
                </div>
              </div>

              <folder-node v-for="node in uploadFolderTree.children" :key="node.path" :node="node" :depth="1"
                :current-path="folderPath" :expanded="expandedFolders"
                @select="selectUploadFolder" @toggle="toggleFolderExpand"
                @rename="handleRenameFolder" @delete="handleDeleteFolder" @share="handleShareFolder"></folder-node>

              <transition name="fade" mode="out-in">
              <div class="tree-empty" role="status" v-if="!uploadFoldersFetched && !uploadFoldersError" key="loading">
                <i class="fas fa-spinner fa-spin"></i><span>正在读取目录结构...</span>
              </div>
              <div class="tree-empty" v-else-if="uploadFoldersError" key="error" role="alert">
                <span>{{ uploadFoldersError }}</span><button type="button" class="btn btn--sm" @click="fetchUploadFolders(true)">重试</button>
              </div>
              <div class="tree-empty" v-else-if="uploadFoldersFetched && !uploadFolderTree.children.length" key="empty">
                <i class="fas fa-folder-open"></i><span>暂无子目录，可在上方直接输入路径或新建</span>
              </div>
              </transition>
            </div>
          </div>

          <!-- Tab 3: 本地历史 -->
          <div v-else-if="activeDrawerTab === 'history'" key="history" class="drawer-pane"
               :class="{ 'drawer-pane--dragging': drawerPaneDragging }" :style="drawerPaneStyle">
            <div class="hist-stats">
              <span class="hist-stats__item"><i class="fas fa-clock-rotate-left"></i><span><strong>{{ historyStats.count }}</strong> 条</span></span>
              <span class="hist-stats__item"><i class="fas fa-database"></i><span><strong>{{ formatSize(historyStats.totalSize) }}</strong></span></span>
              <span class="hist-stats__item"><i class="fas fa-filter"></i><span>显示 <strong>{{ historySorted.length }}</strong></span></span>
            </div>

            <div class="hist-toolbar">
              <div class="hist-search">
                <i class="fas fa-magnifying-glass"></i>
                <input type="text" v-model="historySearch" placeholder="搜索文件名或链接..." />
                <i class="fas fa-circle-xmark hist-search__clear" v-if="historySearch" @click="historySearch = ''"></i>
              </div>
              <button class="btn btn--sm" :class="{ 'btn--primary': historyOptionsOpen }" @click="historyOptionsOpen = !historyOptionsOpen">
                <i class="fas fa-sliders"></i><span>筛选</span>
                <i class="fas fa-chevron-down" :style="{ transform: historyOptionsOpen ? 'rotate(180deg)' : 'none', fontSize: '0.55rem', transition: 'transform 0.34s var(--ease-spring)' }"></i>
              </button>
            </div>

            <p class="history-scope">
              仅显示此浏览器的上传记录。
              <a v-if="isAuthenticated" :href="workspaceFileHref()">查看云端文件</a>
            </p>
            <transition name="rise">
            <div class="hist-options" v-if="historyOptionsOpen">
              <div class="hist-options__row">
                <label>排序</label>
                <span class="kv-choice"><select class="select" v-product-choice aria-label="历史排序" v-model="historySort">
                  <option value="time-desc">最新优先</option>
                  <option value="time-asc">最早优先</option>
                  <option value="name-asc">名称 A → Z</option>
                  <option value="size-desc">体积由大到小</option>
                </select></span>
              </div>
              <div class="hist-options__row">
                <label>视图</label>
                <div class="kv-segment" role="group" aria-label="历史视图">
                  <button type="button" class="kv-segment__item" :aria-pressed="historyView === 'grid'" @click="historyView = 'grid'" title="网格视图"><i class="fas fa-grip"></i></button>
                  <button type="button" class="kv-segment__item" :aria-pressed="historyView === 'list'" @click="historyView = 'list'" title="列表视图"><i class="fas fa-list"></i></button>
                </div>
              </div>
            </div>
            </transition>

            <div class="type-tabs kv-segment kv-segment--scroll" role="group" aria-label="按文件类型筛选">
              <button type="button" class="kv-segment__item" v-for="tab in historyTypeTabs" :key="tab.value" :aria-pressed="historyTypeFilter === tab.value" @click="historyTypeFilter = tab.value">
                {{ tab.label }} ({{ historyTypeCounts[tab.value] }})
              </button>
            </div>

            <transition name="collapse">
            <div class="collapse" v-if="historySelectedCount > 0">
            <div class="collapse__inner">
            <div class="selection-bar glass">
              <span class="selection-bar__info"><i class="fas fa-check-circle"></i> 已选 {{ historySelectedCount }}</span>
              <div class="selection-bar__actions">
                <button class="btn btn--sm" @click="downloadHistorySelected" title="逐个下载所选文件"><i class="fas fa-download"></i> 下载</button>
                <button class="btn btn--sm" @click="copyHistorySelected" :title="\`按「\${currentFormatLabel}」格式复制所选文件的直链\`"><i class="fas fa-copy"></i> 复制链接</button>
                <button class="btn btn--sm" @click="addHistorySelectedToResults" title="把所选记录加回交付结果"><i class="fas fa-plus"></i> 加入结果</button>
                <button class="btn btn--sm" @click="moveHistorySelectedToFolder" :disabled="!isAuthenticated || historyBatchBusy" :title="isAuthenticated ? '把所选文件移动到其它目录' : '需要登录后才能移动云端文件'"><i class="fas fa-folder-tree"></i> 移动到</button>
                <button class="btn btn--sm btn--danger" @click="deleteHistorySelected" :disabled="!isAuthenticated || historyBatchBusy" :title="isAuthenticated ? '将所选文件移入回收站' : '需要登录后才能删除云端文件'"><i class="fas fa-trash"></i> 删除</button>
              </div>
            </div>
            </div>
            </div>
            </transition>

            <transition name="fade">
            <div class="hist-toolbar hist-toolbar--wrap" v-if="historySorted.length">
              <button class="btn btn--sm" @click="toggleHistorySelectAll">
                <i :class="historyAllSelected ? 'fas fa-check-double' : 'fas fa-check'"></i>
                {{ historyAllSelected ? '取消全选' : '全选' }}
              </button>
              <button class="btn btn--sm" @click="exportHistory"><i class="fas fa-file-export"></i> 导出</button>
              <button class="btn btn--sm" @click="cleanupExpiredHistory" :disabled="!uploadHistory.length || historyCleanupRunning">
                <i :class="historyCleanupRunning ? 'fas fa-spinner fa-spin' : 'fas fa-magnifying-glass-chart'"></i>
                {{ historyCleanupRunning ? \`检查 \${historyCleanupProgress.checked}/\${historyCleanupProgress.total}\` : '清理失效' }}
              </button>
              <span class="grow"></span>
              <button class="btn btn--sm btn--danger" @click="clearHistory" :disabled="!uploadHistory.length"><i class="fas fa-broom"></i> 清空</button>
            </div>
            </transition>

            <transition name="fade" mode="out-in">
            <div v-if="historySorted.length" key="list">
              <div class="hist-group" v-for="(group, gIdx) in historyGroups" :key="'group-' + gIdx">
                <div class="hist-group__label" v-if="group.label">
                  <i class="fas fa-calendar-day"></i><span>{{ group.label }}</span>
                </div>

                <component :is="historyListWrap" class="hist-grid" v-if="historyView === 'grid'" :name="historyLean ? undefined : 'list'" :tag="historyLean ? undefined : 'div'">
                  <div class="hist-card" v-for="item in group.items" :key="item.id" :class="{ 'is-selected': item.selected }" tabindex="0" :data-ql-key="getCleanFileUrl(item)" @click="historyPreview(item, $event.currentTarget)"
                       @keydown.enter.self.prevent="historyPreview(item, $event.currentTarget)">
                    <input type="checkbox" class="hist-card__check" v-model="item.selected" @click.stop />
                    <div class="hist-card__thumb">
                      <img v-if="isImageFile(getDisplayName(item)) && !item._imgError" :src="getThumbUrl(item)" @error="handleThumbError($event, item)" />
                      <i v-else :class="getFileIcon(getDisplayName(item), item.type)" aria-hidden="true"></i>
                    </div>
                    <div class="hist-card__name" :title="getDisplayName(item)">{{ getDisplayName(item) }}</div>
                    <div class="hist-card__actions">
                      <button class="btn btn--ghost btn--icon btn--sm" :class="{ 'share-active': hasShare(item) }" @click.stop="openShareDialog(item)" :title="hasShare(item) ? '管理分享' : '分享这个文件'">
                        <i class="fas fa-share-nodes"></i>
                      </button>
                    </div>
                    <div class="hist-card__foot">
                      <button class="btn btn--ghost" @click.stop="historyCopyLink(item)" title="复制直链"><i class="fas fa-copy"></i></button>
                      <button class="btn btn--ghost" v-if="hasShare(item)" @click.stop="copyShareLink(item)" title="复制分享短链"><i class="fas fa-link"></i></button>
                      <button class="btn btn--ghost" :disabled="isDownloading(item)" @click.stop="historyDownload(item)" title="下载">
                        <i :class="isDownloading(item) ? 'fas fa-spinner fa-spin' : 'fas fa-download'"></i>
                      </button>
                      <button class="btn btn--ghost btn--danger" @click.stop="historyDelete(item)" title="仅从本地历史移除（云端文件保留）"><i class="fas fa-xmark"></i></button>
                    </div>
                  </div>
                </component>

                <component :is="historyListWrap" class="list" v-else :name="historyLean ? undefined : 'list'" :tag="historyLean ? undefined : 'div'">
                  <div class="row hist-row" v-for="item in group.items" :key="item.id" :class="{ 'is-selected': item.selected }">
                    <input type="checkbox" v-model="item.selected" style="accent-color: var(--primary); cursor: pointer; flex-shrink: 0;" />
                    <div class="row__thumb" tabindex="0" :data-ql-key="getCleanFileUrl(item)" @click="historyPreview(item, $event.currentTarget)"
                       @keydown.enter.self.prevent="historyPreview(item, $event.currentTarget)">
                      <img v-if="isImageFile(getDisplayName(item)) && !item._imgError" :src="getThumbUrl(item)" @error="handleThumbError($event, item)" />
                      <i v-else :class="getFileIcon(getDisplayName(item), item.type)" aria-hidden="true"></i>
                    </div>
                    <div class="row__main">
                      <div class="row__title" :title="getDisplayName(item)">{{ getDisplayName(item) }}</div>
                      <div class="row__sub">
                        <span>{{ formatSize(item.size) }}</span>
                        <span>{{ formatHistoryTime(item.uploadTime) }}</span>
                        <span v-if="item.storageMode">{{ storageLabel(item.storageMode) }}</span>
                        <span v-if="item.folderPath">/{{ item.folderPath }}</span>
                        <span class="badge badge--success" v-if="hasShare(item)"><i class="fas fa-share-nodes"></i>{{ shareBadgeText(item) }}</span>
                      </div>
                    </div>
                    <div class="row__actions">
                      <button class="btn btn--ghost btn--icon" @click="historyCopyLink(item)" title="复制直链"><i class="fas fa-copy"></i></button>
                      <button class="btn btn--ghost btn--icon" :class="{ 'share-active': hasShare(item) }" @click="openShareDialog(item)" :title="hasShare(item) ? '管理分享' : '分享这个文件'"><i class="fas fa-share-nodes"></i></button>
                      <button class="btn btn--ghost btn--icon" v-if="hasShare(item)" @click="copyShareLink(item)" title="复制分享短链"><i class="fas fa-link"></i></button>
                      <button class="btn btn--ghost btn--icon" @click="historyPreview(item, $event.currentTarget.closest('.hist-row'))" title="预览"><i class="fas fa-eye"></i></button>
                      <button class="btn btn--ghost btn--icon" :disabled="isDownloading(item)" @click="historyDownload(item)" title="下载">
                        <i :class="isDownloading(item) ? 'fas fa-spinner fa-spin' : 'fas fa-download'"></i>
                      </button>
                      <button class="btn btn--ghost btn--icon btn--danger" @click="historyDelete(item)" title="仅从本地历史移除（云端文件保留）"><i class="fas fa-xmark"></i></button>
                    </div>
                  </div>
                </component>
              </div>
            </div>

            <div class="empty-state empty-state--sm" v-else key="empty">
              <i class="fas fa-clock-rotate-left"></i>
              <span v-if="uploadHistory.length">没有匹配的历史记录，试试调整搜索关键词或筛选条件</span>
              <span v-else>暂无本地上传历史，上传文件后将自动记录在此</span>
            </div>
            </transition>
          </div>

          <!-- Tab 4: 系统导航 -->
          <div v-else key="menu" class="drawer-pane"
               :class="{ 'drawer-pane--dragging': drawerPaneDragging }" :style="drawerPaneStyle">
            <div class="settings-group" v-if="!isGuest">
              <div class="settings-group__header">扩展工具</div>
              <div class="settings-list">
                <a href="/show" class="settings-row">
                  <span class="settings-row__icon ico--violet"><i class="fas fa-images"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">Show</span>
                    <span class="settings-row__sub">浏览已发布的照片和视频</span>
                  </span>
                  <span class="settings-row__go"><i class="fas fa-chevron-right"></i></span>
                </a>
                <a href="./vault.html" class="settings-row">
                  <span class="settings-row__icon ico--sky"><i class="fas fa-shield-halved"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">密码库</span>
                    <span class="settings-row__sub">本地加密保存登录、银行卡与身份信息</span>
                  </span>
                  <span class="settings-row__go"><i class="fas fa-chevron-right"></i></span>
                </a>
                <a :href="workspaceFileHref()" class="settings-row">
                  <span class="settings-row__icon ico--sky"><i class="fas fa-sliders"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">管理后台</span>
                    <span class="settings-row__sub">存储节点、账户与全局配置</span>
                  </span>
                  <span class="settings-row__go"><i class="fas fa-chevron-right"></i></span>
                </a>
                <a href="./webdav.html" class="settings-row">
                  <span class="settings-row__icon ico--blue"><i class="fas fa-hard-drive"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">WebDAV 服务</span>
                    <span class="settings-row__sub">用系统文件管理器挂载云端目录</span>
                  </span>
                  <span class="settings-row__go"><i class="fas fa-chevron-right"></i></span>
                </a>
              </div>
            </div>

            <div class="settings-group">
              <div class="settings-group__header">偏好</div>
              <div class="settings-list">
                <button class="settings-row" @click="toggleLiquidTheme">
                  <span class="settings-row__icon ico--violet"><i :class="currentTheme === 'dark' ? 'fas fa-sun' : 'fas fa-moon'"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">外观主题</span>
                    <span class="settings-row__sub">当前：{{ currentTheme === 'dark' ? '深色' : '浅蓝' }}</span>
                  </span>
                  <span class="settings-row__go"><i class="fas fa-chevron-right"></i></span>
                </button>
                <button class="settings-row settings-row--danger" v-if="isAuthenticated" @click="handleLogout">
                  <span class="settings-row__icon"><i class="fas fa-arrow-right-from-bracket"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">退出登录</span>
                    <span class="settings-row__sub">清除本机登录状态</span>
                  </span>
                </button>
              </div>
            </div>

            <div class="settings-group">
              <div class="settings-list">
                <div class="settings-row" role="button" tabindex="0"
                  :class="{ 'row-is-open': devOptionsExpanded }"
                  @click="toggleDevOptions()" @keydown.enter.prevent="toggleDevOptions()">
                  <span class="settings-row__icon ico--sky"><i class="fas fa-code"></i></span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">开发者选项</span>
                    <span class="settings-row__sub">{{ liveEngine ? '灵动引擎运行中' : '已切换到低性能模式' }}</span>
                  </span>
                  <button class="row-expand-btn" :class="{ active: devOptionsExpanded }"
                    @click.stop="toggleDevOptions()"
                    :title="devOptionsExpanded ? '收起开发者选项' : '展开开发者选项'"
                    :aria-expanded="devOptionsExpanded ? 'true' : 'false'">
                    <i class="fas fa-chevron-down"></i>
                  </button>
                </div>

                <transition name="rowExpand">
                  <div class="row-expand" v-if="devOptionsExpanded">
                    <div class="settings-group">
                      <div class="settings-group__header">渲染引擎</div>
                      <div class="settings-list settings-list--nested">
                        <div class="settings-row settings-row--static">
                          <span class="settings-row__icon ico--violet"><i class="fas fa-wand-magic-sparkles"></i></span>
                          <span class="settings-row__text">
                            <span class="settings-row__title">灵动引擎 <span class="row-tag" v-if="liveEngine">ON</span></span>
                            <span class="settings-row__sub">{{ liveEngine ? '毛玻璃与全部动态效果' : '已停用：模糊与动画全部关闭' }}</span>
                          </span>
                          <!-- 用 click.prevent + 受控 checked：确认框被取消时，开关不会因为
                               原生 checkbox 已翻转而与 liveEngine 脱节 -->
                          <label class="switch" title="关闭后将移除全部毛玻璃模糊并停止所有动画">
                            <input type="checkbox" :checked="liveEngine" @click.prevent="setLiveEngine(!liveEngine)" />
                            <span class="switch__track"></span><span class="switch__thumb"></span>
                          </label>
                        </div>
                      </div>
                      <div class="settings-group__footer">
                        关闭后立即停用毛玻璃模糊、页面过渡与列表动画，可明显提升低端设备的流畅度与续航；设置会记住，可随时回来重新开启。
                      </div>
                    </div>
                  </div>
                </transition>
              </div>
            </div>
          </div>
          </transition>
        </div>
      </div>
      </transition>

      <!-- 虚拟分片正式上线公告（首次进入上传台展示一次） -->
      <transition name="dialog">
      <div class="modal-mask modal-mask--center" v-if="chunkLaunchModalVisible" @click.self="closeChunkLaunchModal">
        <div class="modal modal--dialog chunk-launch" role="dialog" aria-modal="true" aria-labelledby="ws-upload-chunk-launch-title">
          <div class="chunk-launch__head">
            <span class="chunk-launch__badge"><i class="fas fa-bolt" aria-hidden="true"></i> 正式上线</span>
            <button type="button" class="btn btn--ghost btn--icon" @click="closeChunkLaunchModal" title="关闭" aria-label="关闭">
              <i class="fas fa-xmark" aria-hidden="true"></i>
            </button>
          </div>

          <h2 class="chunk-launch__title" id="ws-upload-chunk-launch-title">虚拟分片正式上线</h2>
          <p class="chunk-launch__lead">
            Telegram 通道不再受单文件 20 MB 限制：超出部分会自动切成 18 MB 分片直接送进频道，
            单文件最高支持 <strong>{{ formatSize(effectiveUploadLimit('telegram')) }}</strong>，全程不经过中转服务器。
          </p>

          <ul class="chunk-launch__list">
            <li>
              <i class="fas fa-layer-group" aria-hidden="true"></i>
              <span><strong>自动切片</strong>20 MB 以内照常直传，超过自动分片，不需要任何设置。</span>
            </li>
            <li>
              <i class="fas fa-rotate-right" aria-hidden="true"></i>
              <span><strong>断点续传</strong>网络中断或刷新页面后，已确认的分片会被直接跳过。</span>
            </li>
            <li>
              <i class="fas fa-water" aria-hidden="true"></i>
              <span><strong>流式播放</strong>下载时逐片拼接输出，视频可以直接拖动进度条，支持 Range 续传。</span>
            </li>
            <li>
              <i class="fas fa-broom" aria-hidden="true"></i>
              <span><strong>自动清理</strong>删除文件或取消上传时，频道内对应的分片消息会一并清除。</span>
            </li>
          </ul>

          <p class="chunk-launch__note">
            超大文件（&gt;400 MB）建议使用站内下载或支持 Range 的多线程下载器，弱网下会更稳。
          </p>

          <div class="chunk-launch__foot">
            <button type="button" class="btn btn--primary" @click="closeChunkLaunchModal">开始上传</button>
          </div>
        </div>
      </div>
      </transition>

      <!-- 隔空投送（Beta）
           独立组件，实现在 assets/js/airdrop.js。放在这里与其余弹层并列，
           遮罩层级、dialog 过渡、点击遮罩关闭等行为全部沿用同一套实现。 -->
      <airdrop-panel
        :visible="airdropVisible"
        :is-guest="!isAuthenticated"
        :capability="airdropCapability"
        :default-node="storageMode"
        :base-url="baseURL"
        @close="closeAirdrop"
        @toast="pushAirdropToast"
        @request-open="openAirdrop"
      ></airdrop-panel>

      <!-- 分享弹窗 -->
      <transition name="dialog">
      <div class="modal-mask modal-mask--center" v-if="shareDialogVisible" @click.self="closeShareDialog">
        <div class="modal modal--dialog">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px;">
            <div style="display: flex; align-items: center; gap: 9px; font-size: 0.98rem; font-weight: 800;">
              <i class="fas fa-share-nodes" style="color: var(--primary);"></i>
              <span>{{ shareDialogTitle }}</span>
            </div>
            <button class="btn btn--ghost btn--icon" @click="closeShareDialog" title="关闭"><i class="fas fa-xmark"></i></button>
          </div>

          <div class="summary" style="display: block; font-size: var(--fs-sm); font-weight: 600; color: var(--text-sub); word-break: break-all;">
            {{ shareDialogItemsLabel }}
          </div>

          <transition name="rise" mode="out-in">
          <div class="share-result" v-if="shareDialogResult" key="result">
            <div class="share-result__head"><i class="fas fa-circle-check"></i><span>{{ shareDialogCreated ? '分享链接已生成' : '分享设置已生效' }}</span></div>
            <!-- 回显存下来的标题 / 说明：让用户确认"我填的就是这个"，
                 而不是等到打开分享页才发现打错字。 -->
            <div class="share-result__title" v-if="shareDialogResult.title">{{ shareDialogResult.title }}</div>
            <div class="share-result__desc" v-if="shareDialogResult.description">{{ shareDialogResult.description }}</div>
            <div class="share-result__url">
              <code>{{ shareDialogResult.url }}</code>
              <button class="btn btn--ghost btn--icon" @click="copyShareDialogUrl" title="复制链接"><i class="fas fa-copy"></i></button>
            </div>
            <!-- 二维码：手机上"给旁边的人扫一下"比"复制一串链接再发过去"快得多。
                 由 vendor/qrcode.js 纯前端生成，不依赖任何外部服务。 -->
            <div class="share-result__qr" v-if="shareDialogQr" v-html="shareDialogQr" @click="copyShareDialogUrl" title="点击复制链接"></div>
            <div class="share-result__tags">
              <span class="share-tag" v-if="shareDialogResult.passwordProtected"><i class="fas fa-lock"></i> 密码保护</span>
              <span class="share-tag" v-if="shareDialogResult.expiresAt">有效期至 {{ new Date(shareDialogResult.expiresAt).toLocaleString('zh-CN') }}</span>
              <span class="share-tag share-tag--muted" v-if="!shareDialogResult.passwordProtected && !shareDialogResult.expiresAt">公开 · 永久</span>
            </div>
            <div class="share-result__hint" v-if="isShareDialogBundle">访问者打开链接会看到这 {{ (shareDialogResult && shareDialogResult.bundleCount) || shareDialogItems.length }} 个文件的清单，可逐个预览或下载。</div>
            <div class="share-result__hint" v-else>访问者打开链接会先看到分享页，可以选择预览或下载。</div>
            <div class="share-result__hint share-result__hint--live" v-if="shareDialogResult && shareDialogResult.live">
              <i class="fas fa-arrows-rotate"></i> 这是<b>实时文件夹分享</b>：之后往该目录上传或删除文件，分享页会自动同步最新内容，无需重新生成链接。
            </div>

            <!-- 逐项结果汇总：部分文件失效时明确列出，不静默丢弃 -->
            <div class="share-result__warn" v-if="shareDialogResult.bundleMissing > 0">
              <i class="fas fa-triangle-exclamation"></i>
              <span>有 {{ shareDialogResult.bundleMissing }} 个文件已失效，未加入合集{{ shareDialogResult.bundleMissingNames.length ? '：' + shareDialogResult.bundleMissingNames.join('、') : '' }}</span>
            </div>
          </div>

          <div class="share-fields" v-else key="fields">
            <!-- 标题 / 说明：三种形态（单文件 / 多选 / 目录）都可用。
                 以前分享页只能显示"系统给的名字"，分享者想解释一句
                 "这是未压缩原图"都无处可写。 -->
            <div class="field">
              <label>分享标题<span class="field__opt">选填</span></label>
              <input class="input" type="text" v-model="shareDialogForm.title" :placeholder="shareTitlePlaceholder" maxlength="200" />
            </div>

            <div class="field">
              <label>分享说明<span class="field__opt">选填</span></label>
              <textarea class="textarea" rows="2" v-model="shareDialogForm.description"
                :placeholder="shareDescriptionPlaceholder" maxlength="2000"></textarea>
            </div>

            <div class="field">
              <label>自定义短链</label>
              <div style="display: flex; gap: 6px; align-items: center;">
                <span class="mono" style="font-size: 0.76rem; color: var(--text-muted); flex: none;">/s/</span>
                <input class="input" type="text" v-model="shareDialogForm.slug"
                  :disabled="shareDialogMode === 'manage' && !shareDialogForm.keepSlug"
                  :placeholder="shareSlugPlaceholder" maxlength="64"
                  @input="shareDialogForm.slug = shareDialogForm.slug.toLowerCase().replace(/[^a-z0-9_-]/g, '')" />
              </div>
              <label class="share-keep" v-if="shareDialogMode === 'manage' && shareDialogCurrentSlug">
                <input type="checkbox" v-model="shareDialogForm.keepSlug" />
                保留当前短链（不勾选则改为下方新短链，留空即取消自定义）
              </label>
              <div style="font-size: var(--fs-xs); color: var(--text-muted); margin-top: 4px;">
                只能包含小写字母、数字、下划线与短横线。留空则由系统自动生成。
              </div>
            </div>

            <div class="share-fields__row">
              <div class="field">
                <label>有效期</label>
                <select class="select" v-model.number="shareDialogForm.expiresIn">
                  <option :value="0">{{ shareDialogMode === 'manage' ? '保持不变' : '永久有效' }}</option>
                  <option :value="3600">1 小时</option>
                  <option :value="86400">1 天</option>
                  <option :value="604800">7 天</option>
                  <option :value="2592000">30 天</option>
                  <option :value="31536000">365 天</option>
                </select>
              </div>
            </div>

            <div class="field">
              <label>访问密码</label>
              <div style="display: flex; gap: 6px; align-items: center;">
                <input class="input" :type="shareDialogShowPassword ? 'text' : 'password'" v-model="shareDialogForm.password" autocomplete="new-password"
                  :disabled="shareDialogMode === 'manage' && !shareDialogForm.keepPassword" :placeholder="sharePasswordPlaceholder" />
                <button class="btn btn--ghost btn--icon" type="button" @click="shareDialogShowPassword = !shareDialogShowPassword" :title="shareDialogShowPassword ? '隐藏' : '显示'">
                  <i :class="shareDialogShowPassword ? 'fas fa-eye-slash' : 'fas fa-eye'"></i>
                </button>
              </div>
              <label class="share-keep" v-if="shareDialogMode === 'manage' && shareDialogItem && shareDialogItem.shareProtected">
                <input type="checkbox" v-model="shareDialogForm.keepPassword" />
                保留当前密码（不勾选则改为下方新密码，留空即清除密码）
              </label>
            </div>

            <label class="share-keep" v-if="shareDialogFolder" style="margin-top: 2px;">
              <input type="checkbox" v-model="shareDialogFolder.includeSubfolders" />
              同时包含子目录中的文件
            </label>

            <div class="share-hint"><i class="fas fa-circle-info"></i><span>{{ shareDialogExpiryHint }}</span></div>
            <div class="share-error" v-if="shareDialogError"><i class="fas fa-triangle-exclamation"></i><span>{{ shareDialogError }}</span></div>
          </div>
          </transition>

          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <!-- 取消分享对三种形态都可用：合集与目录此前只能建不能撤，
                 链接一旦发出去就收不回来了。 -->
            <button class="btn btn--danger" v-if="shareDialogMode === 'manage'" :disabled="shareDialogRevoking || shareDialogBusy" @click="isShareDialogBundle ? revokeBundleShare() : revokeShare()">
              <i :class="shareDialogRevoking ? 'fas fa-circle-notch fa-spin' : 'fas fa-ban'"></i>
              <span>{{ shareDialogRevoking ? '处理中…' : '取消分享' }}</span>
            </button>
            <span class="grow"></span>
            <button class="btn" v-if="shareDialogResult" @click="editShareAgain"><i class="fas fa-pen"></i><span>继续修改</span></button>
            <button class="btn" :disabled="shareDialogBusy" @click="closeShareDialog"><span>{{ shareDialogResult ? '完成' : '取消' }}</span></button>
            <button class="btn btn--primary" v-if="!shareDialogResult" :disabled="shareDialogBusy" @click="submitShareDialog">
              <i :class="shareDialogBusy ? 'fas fa-circle-notch fa-spin' : 'fas fa-share-nodes'"></i>
              <span>{{ shareDialogBusy ? '提交中…' : (shareDialogMode === 'manage' ? '保存修改' : '生成分享链接') }}</span>
            </button>
          </div>
        </div>
      </div>
      </transition>

      <!-- 下载进度 -->
      <transition name="pop">
      <div class="download-panel kv-transfer-card kv-transfer-card--raised" v-if="downloadProgress.active">
        <span class="kv-transfer-card__icon" aria-hidden="true"><i class="fas fa-download"></i></span>
        <div class="kv-transfer-card__body">
          <div class="kv-transfer-card__name">{{ downloadProgress.fileName || '下载中' }}</div>
          <div class="kv-transfer-card__meta">
            <span>{{ formatSize(downloadProgress.loaded) }} / {{ downloadProgress.total > 0 ? formatSize(downloadProgress.total) : '未知大小' }}</span>
            <span class="kv-transfer-card__status kv-transfer-card__status--info">{{ downloadProgress.total > 0 ? Math.round((downloadProgress.loaded / downloadProgress.total) * 100) + '%' : '下载中' }}</span>
            <span class="kv-transfer-card__detail--speed" v-if="downloadProgress.speed">{{ downloadProgress.speed }}</span>
          </div>
          <div class="progress kv-transfer-progress" role="progressbar" aria-label="下载进度" :aria-valuenow="downloadProgress.total > 0 ? Math.round((downloadProgress.loaded / downloadProgress.total) * 100) : null">
            <div class="progress__val" :style="{ transform: 'scaleX(' + (downloadProgress.total > 0 ? (downloadProgress.loaded / downloadProgress.total) : 0) + ')' }"></div>
          </div>
          <div v-if="downloadProgress.cancel" class="kv-transfer-card__actions">
            <button class="btn btn--ghost btn--sm" type="button" @click="downloadProgress.cancel()">取消</button>
          </div>
        </div>
      </div>
      </transition>

      <!-- 统一自定义对话框（替代原生 alert / confirm / prompt） -->
      <transition name="dialog">
        <div class="modal-mask modal-mask--center" v-if="dlg.visible" @click.self="dlgDismiss">
          <div class="modal modal--dialog dlg" :class="dlg.tone ? 'dlg--' + dlg.tone : ''"
            role="alertdialog" aria-modal="true" :aria-label="dlg.title" @click.stop
            @keydown.esc.prevent="dlgDismiss">
            <div class="dlg__head">
              <div class="dlg__icon"><i :class="dlg.icon"></i></div>
              <div class="dlg__heading">
                <span class="dlg__sub" v-if="dlg.subtitle">{{ dlg.subtitle }}</span>
                <h3 class="dlg__title">{{ dlg.title }}</h3>
              </div>
              <button class="btn btn--ghost btn--icon btn--sm" v-if="dlg.closable" @click="dlgDismiss" title="关闭 (Esc)">
                <i class="fas fa-xmark"></i>
              </button>
            </div>

            <div class="dlg__body">
              <p class="dlg__text" v-if="dlg.message">{{ dlg.message }}</p>

              <div v-if="dlg.mode === 'copy'" class="dlg__field">
                <label for="ws-upload-uni-dlg-copy">链接内容</label>
                <textarea id="ws-upload-uni-dlg-copy" ref="dlgInput" class="dlg__input copy-fallback" :value="dlg.value"
                  rows="4" readonly spellcheck="false"></textarea>
              </div>
              <div class="dlg__field" v-else-if="dlg.mode === 'prompt'">
                <label for="ws-upload-uni-dlg-input">{{ dlg.label }}</label>
                <input id="ws-upload-uni-dlg-input" ref="dlgInput" class="dlg__input" type="text"
                  v-model="dlg.value" :placeholder="dlg.placeholder" :maxlength="dlg.maxlength || null"
                  autocomplete="off" spellcheck="false"
                  @keyup.enter="dlgConfirm" @keydown.esc.prevent="dlgDismiss" />
                <span class="dlg__hint" v-if="dlg.hint">{{ dlg.hint }}</span>
                <span class="dlg__error" v-if="dlg.error"><i class="fas fa-circle-exclamation"></i>{{ dlg.error }}</span>
              </div>
            </div>

            <div class="dlg__actions" :class="{ 'dlg__actions--split': dlg.note }">
              <span class="dlg__hint" v-if="dlg.note" style="flex: 1; min-width: 120px;">{{ dlg.note }}</span>
              <div class="dlg__group">
                <button class="btn" v-if="dlg.showCancel" @click="dlgDismiss">{{ dlg.cancelText }}</button>
                <button class="btn" ref="dlgConfirmBtn"
                  :class="dlg.tone === 'danger' ? 'btn--danger-solid' : 'btn--primary'"
                  @click="dlgConfirm">
                  <i :class="dlg.confirmIcon" v-if="dlg.confirmIcon"></i>
                  <span>{{ dlg.confirmText }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </transition>
      </div>
      </template>
    </div>`;
