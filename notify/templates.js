/**
 * Default notification templates (v14 NOTIFICATIONS.md).
 * Keep these strings byte-for-byte aligned with docs/design/NOTIFICATIONS.md §2.1.
 */

export const DEFAULT_PERMISSION_TEMPLATE = '🔔 DSH 权限申请\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n工具: {tool}\n原因: {reason}\n→ {webUrl}'
export const DEFAULT_QUESTION_TEMPLATE = '❓ DSH 正在等待你的回答\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n{header}\n{question}\nOptions: {options}\n→ {webUrl}'
export const DEFAULT_QUESTION_TEMPLATE_MULTIPLE = '❓ DSH 正在等待你的回答\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n\n{questions}\n→ {webUrl}'
export const DEFAULT_QUESTION_ITEM_TEMPLATE = '{number}. {header}\n   {question}\n   Options: {options}'
export const DEFAULT_ERROR_TEMPLATE = '⚠️ DSH 会话出错停止\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n错误: [{errorLabel}]\n详情: {errorMessage}\n→ {webUrl}'
export const DEFAULT_COMPLETE_TEMPLATE = '✅ DSH 任务完成\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n轮次: {turn}\n→ {webUrl}'
export const DEFAULT_STOP_BLOCKED_TEMPLATE = '🚫 DSH 目标阻塞\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n原因: {reason}\n→ {webUrl}'
export const DEFAULT_STOP_MAX_TOKENS_TEMPLATE = '✂️ DSH 输出达到令牌上限\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n轮次: {turn}\n→ {webUrl}'
export const DEFAULT_STOP_ABORTED_TEMPLATE = '🛑 DSH 轮次被中止\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n原因: {cancelCause}\n→ {webUrl}'
export const DEFAULT_STOP_INTERRUPTED_TEMPLATE = '⚠️ DSH 异常中断的轮次已闭合\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n轮次: {turn}\n→ {webUrl}'
export const DEFAULT_RETRY_TEMPLATE = '🔁 DSH 正在重试模型请求\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n重试: {retry}{maxRetriesLabel}\n退避: {delaySec}s\n错误: [{errorLabel}]\n详情: {errorMessage}\n→ {webUrl}'
export const DEFAULT_STALL_TEMPLATE = '⏳ DSH 长时间无进展\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n停滞: {stalledMin} 分钟\n→ {webUrl}'
export const DEFAULT_GOODBYE_TEMPLATE = '👋 DSH 已正常退出\n时间: {time}'

export const CATEGORY_KEYS = Object.freeze([
  'permission', 'question', 'error', 'complete',
  'stop:blocked', 'stop:max-tokens', 'stop:aborted', 'stop:interrupted',
  'retry', 'stall', 'goodbye', 'watchdog',
])

export const DEFAULT_TEMPLATES = Object.freeze({
  'permission': DEFAULT_PERMISSION_TEMPLATE,
  'question': DEFAULT_QUESTION_TEMPLATE,
  'error': DEFAULT_ERROR_TEMPLATE,
  'complete': DEFAULT_COMPLETE_TEMPLATE,
  'stop:blocked': DEFAULT_STOP_BLOCKED_TEMPLATE,
  'stop:max-tokens': DEFAULT_STOP_MAX_TOKENS_TEMPLATE,
  'stop:aborted': DEFAULT_STOP_ABORTED_TEMPLATE,
  'stop:interrupted': DEFAULT_STOP_INTERRUPTED_TEMPLATE,
  'retry': DEFAULT_RETRY_TEMPLATE,
  'stall': DEFAULT_STALL_TEMPLATE,
  'goodbye': DEFAULT_GOODBYE_TEMPLATE,
})
