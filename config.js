/**
 * Plugin Config schema (DSH 0.3.0-rc.3 / schemastery 3.20.x).
 *
 * Final v0.6 schema has exactly 30 top-level fields:
 *   27 non-deprecated + 3 deprecated (channels, cards, cardRecheckMs).
 * `categories` is one volatile object containing 12 category nodes
 * (11 enabled in 0.6, watchdog disabled). See docs/design/NOTIFICATIONS.md.
 */
import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_COMPLETE_TEMPLATE,
  DEFAULT_ERROR_TEMPLATE,
  DEFAULT_GOODBYE_TEMPLATE,
  DEFAULT_PERMISSION_TEMPLATE,
  DEFAULT_QUESTION_ITEM_TEMPLATE,
  DEFAULT_QUESTION_TEMPLATE,
  DEFAULT_QUESTION_TEMPLATE_MULTIPLE,
  DEFAULT_RETRY_TEMPLATE,
  DEFAULT_STALL_TEMPLATE,
  DEFAULT_STOP_ABORTED_TEMPLATE,
  DEFAULT_STOP_BLOCKED_TEMPLATE,
  DEFAULT_STOP_INTERRUPTED_TEMPLATE,
  DEFAULT_STOP_MAX_TOKENS_TEMPLATE,
} from './notify/templates.js'

const templates = {
  permission: DEFAULT_PERMISSION_TEMPLATE,
  question: DEFAULT_QUESTION_TEMPLATE,
  error: DEFAULT_ERROR_TEMPLATE,
  complete: DEFAULT_COMPLETE_TEMPLATE,
  'stop:blocked': DEFAULT_STOP_BLOCKED_TEMPLATE,
  'stop:max-tokens': DEFAULT_STOP_MAX_TOKENS_TEMPLATE,
  'stop:aborted': DEFAULT_STOP_ABORTED_TEMPLATE,
  'stop:interrupted': DEFAULT_STOP_INTERRUPTED_TEMPLATE,
  retry: DEFAULT_RETRY_TEMPLATE,
  stall: DEFAULT_STALL_TEMPLATE,
  goodbye: DEFAULT_GOODBYE_TEMPLATE,
}

const categoryNode = (template, extra = {}) => z.object({
  enabled: z.boolean().default(true),
  template: z.string().default(template),
  ...extra,
})

export const Config = z.object({
  // ---- deployment --------------------------------------------------------
  serverLabel: z.string().default('').description('群名前缀与文档根标签；空值取主机名首段'),
  docsRootName: z.string().default('').description('云文档根目录名；空值取 DSH-<serverLabel>'),
  dataDir: z.string().default('').description('插件数据目录；空值取 $DSH_HOME/lark-bridge'),
  cliPath: z.string().default('').description('lark-cli 可执行文件绝对路径；空则按来源链解析'),

  // ---- inbound -----------------------------------------------------------
  inboundMode: z.union(['mentions', 'all']).default('mentions').volatile().description('A=仅 @ 机器人；A+=群内全部消息'),
  allowedSenderIds: z.array(z.string()).default([]).volatile().description('允许驱动会话/回答的发送者 open_id 名单；空 = fail-closed'),
  allowPromptInjection: z.boolean().default(false).volatile().description('是否允许把飞书消息注入会话；需与非空名单同时满足'),
  consumeBotEvents: z.boolean().default(true).volatile().description('是否消费 bot 长连接事件；多机共享应用时必须关闭'),
  botOpenId: z.string().default('').description('机器人 open_id；空 = 运行时通过 lark-cli 解析'),
  botName: z.string().default('').description('机器人名称；空 = 运行时解析'),
  workspaceSync: z.boolean().default(true).volatile().description('启用工作区映射'),
  autoDiscover: z.boolean().default(true).volatile().description('已知工作区出站/CWD 懒发现；入站未知 chat 永不触发'),

  // ---- outbound ----------------------------------------------------------
  sendTimeoutMs: z.number().min(0).default(30000).volatile().description('单次 lark-cli 调用超时 ms'),
  webhookTimeoutMs: z.number().min(0).default(10000).volatile().description('单次 webhook 请求超时 ms'),
  webhookMaxRetries: z.number().min(0).default(2).volatile().description('webhook 可重试失败的重试次数；配额错误不重试'),
  webhookMinIntervalMs: z.number().min(0).default(220).volatile().description('webhook 发送最小间隔 ms'),

  // ---- notification behaviour --------------------------------------------
  includeSubagents: z.boolean().default(false).volatile().description('是否允许子代理会话的非停止类通知'),
  includeFinalAnswer: z.boolean().default(false).volatile().description('完成/停止类通知是否附最终回复文本；默认关闭'),
  finalAnswerMaxChars: z.number().min(0).default(6000).volatile().description('最终回复截断上限'),
  fallbackToLiveSession: z.boolean().default(true).volatile().description('入站省略目标时允许使用唯一活跃会话'),

  // ---- Q&A / approval ----------------------------------------------------
  answerQuestions: z.boolean().default(true).volatile().description('允许在飞书回答问题'),
  answerApprovals: z.boolean().default(false).volatile().description('允许在飞书批准授权；默认批准回 Web'),
  answerTimeoutMs: z.number().min(0).default(600000).volatile().description('等待飞书回答/授权的超时 ms；超时后群内提示并回退 DSH Web，随后 10 分钟内的迟到纯回复不再转发'),

  // ---- deprecated cards (kept, force ignored in 0.6) ---------------------
  cards: z.boolean().default(false).description('DEPRECATED: 0.6 不支持交互卡片，设为 true 只告警并忽略'),
  cardRecheckMs: z.number().min(0).default(600000).description('DEPRECATED: 0.6 无卡片回调可复查，忽略'),

  // ---- quota/diagnostics -------------------------------------------------
  budgetWarnCalls: z.number().min(0).default(50000).volatile().description('月计费调用告警阈值'),
  logMaxBytes: z.number().min(0).default(5242880).volatile().description('bridge.log 轮转上限；0=不写文件日志'),
  smokeTest: z.boolean().default(false).description('加载后向所有已配置绑定发送测试文本'),

  // ---- 12 notification categories (volatile as one object) ---------------
  categories: z.object({
    permission: categoryNode(templates.permission, {
      graceMs: z.number().min(0).default(500),
      debounceMs: z.number().min(0).default(3000),
    }).description('权限申请通知'),
    question: categoryNode(templates.question, {
      templateMultiple: z.string().default(DEFAULT_QUESTION_TEMPLATE_MULTIPLE),
      itemTemplate: z.string().default(DEFAULT_QUESTION_ITEM_TEMPLATE),
      graceMs: z.number().min(0).default(500),
      debounceMs: z.number().min(0).default(3000),
    }).description('提问通知'),
    error: categoryNode(templates.error, {
      debounceMs: z.number().min(0).default(3000),
      throttleMs: z.number().min(0).default(300000),
    }).description('错误致停通知'),
    complete: categoryNode(templates.complete, {
      idleGraceMs: z.number().min(0).default(5000),
      debounceMs: z.number().min(0).default(3000),
      throttleMs: z.number().min(0).default(1800000),
    }).description('任务完成通知'),
    'stop:blocked': categoryNode(templates['stop:blocked'], {
      debounceMs: z.number().min(0).default(3000),
      throttleMs: z.number().min(0).default(300000),
    }).description('目标阻塞通知'),
    'stop:max-tokens': categoryNode(templates['stop:max-tokens'], {
      debounceMs: z.number().min(0).default(3000),
      throttleMs: z.number().min(0).default(300000),
    }).description('输出令牌上限通知'),
    'stop:aborted': categoryNode(templates['stop:aborted'], {
      debounceMs: z.number().min(0).default(3000),
      throttleMs: z.number().min(0).default(300000),
    }).description('轮次中止通知（user/parent 抑制）'),
    'stop:interrupted': categoryNode(templates['stop:interrupted'], {
      debounceMs: z.number().min(0).default(3000),
      throttleMs: z.number().min(0).default(300000),
    }).description('异常中断轮次闭合通知'),
    retry: categoryNode(templates.retry, {
      retryThreshold: z.number().min(1).default(2),
      intervalMs: z.number().min(0).default(300000),
      debounceMs: z.number().min(0).default(3000),
    }).description('模型请求退避通知'),
    stall: categoryNode(templates.stall, {
      stallMs: z.number().min(0).default(600000),
      repeatMs: z.number().min(0).default(3600000),
      debounceMs: z.number().min(0).default(3000),
    }).description('无进展停滞通知'),
    goodbye: z.object({
      enabled: z.boolean().default(true),
      template: z.string().default(DEFAULT_GOODBYE_TEMPLATE),
    }).description('正常退出告别通知（仅整树卸载）'),
    watchdog: z.object({
      enabled: z.boolean().default(false),
    }).description('进程看门狗占位（0.6 禁用，0.7 定义）'),
  }).volatile().description('通知类别配置（12 节点，0.6 启用 11）'),

  // ---- deprecated legacy channels (kept for one release) -----------------
  channels: z.array(z.object({
    chatId: z.string().required(),
    name: z.string().default('channel'),
    cwdPrefixes: z.array(z.string()).default([]),
    groupName: z.string().default(''),
    workspaceId: z.string().default(''),
    credentialKey: z.string().default(''),
    webhookUrl: z.string().role('secret').default(''),
    webhookSecret: z.string().role('secret').default(''),
  })).default([]).description('DEPRECATED: 迁移保留路由字段与 credentialKey；新配置不得写明文 webhook'),
})

/** Deep-clone a plain value (JSON-safe config). */
export function clonePlain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * Schemastery volatile fields parse to references exposing `.get()`.
 * Unwrap one field from a live config object or a plain object.
 */
export function readConfigField(config, key) {
  const raw = config?.[key]
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
    try { return raw.get() } catch { return undefined }
  }
  return raw
}

/** Unwrap all top-level fields to a fresh plain object (for reads/tests). */
export function readConfig(config) {
  const output = {}
  if (config === null || typeof config !== 'object') return output
  for (const key of Object.keys(config)) output[key] = readConfigField(config, key)
  return output
}

/** Read one category node from the live config. */
export function categoryConfig(config, id) {
  const categories = readConfigField(config, 'categories')
  const node = categories?.[id]
  return node !== null && typeof node === 'object' ? node : undefined
}

/** Unwrap Config defaults from any config-like object (tests/inspection helper). */
export function resolveConfigDefaults(input = {}) {
  return readConfig(Config(input))
}
