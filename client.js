/* dsh-lark-bridge Client half — pure JS, rendered in plugins.bundle.config. */
window.__ModuleLoader__.load({
  id: 'dsh-lark-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const CATEGORY_LABELS = {
      permission: '权限申请',
      question: '等待提问',
      error: '出错停止',
      complete: '任务完成',
      'stop:blocked': '目标阻塞',
      'stop:max-tokens': '令牌上限',
      'stop:aborted': '轮次中止',
      'stop:interrupted': '异常中断闭合',
      retry: '模型重试',
      stall: '无进展停滞',
      goodbye: '正常退出告别',
      watchdog: '进程看门狗（0.7）',
    }

    const TEXT = {
      zh: {
        title: '飞书桥接',
        subtitle: '行为参数经 Config 保存；每个绑定群的自定义机器人 webhook URL/secret 只能在此处写入 credentials，不回显。',
        refresh: '刷新',
        save: '保存行为参数',
        saved: '已保存',
        loading: '加载中…',
        noBindings: '暂无绑定。请先在 DSH 建立工作区映射，或运行 dsh-feishu route。',
        behavior: '行为与通知',
        bindings: '群 webhook 凭据',
        advanced: '模板与阈值',
        migration: '迁移状态',
        failClosed: '安全 fail-closed：未验证的 includeFinalAnswer / answerApprovals / allowPromptInjection 已由运行时强制关闭',
        cli: 'lark-cli',
        inboundMode: '入站模式',
        mentions: 'A：仅 @ 机器人（推荐）',
        all: 'A+：群内全部消息（必须配非空名单）',
        allowedSenderIds: '允许驱动会话的发送者 open_id（每行一个；空 = fail-closed）',
        allowPromptInjection: '允许从飞书注入会话（需非空名单）',
        includeFinalAnswer: '完成/停止通知附最终回复',
        answerQuestions: '允许在飞书回答问题',
        answerApprovals: '允许在飞书批准授权（默认回 Web）',
        includeSubagents: '允许子代理会话的非停止类通知',
        consumeBotEvents: '消费 bot 长连接事件',
        webhookConfigured: '已配置',
        notConfigured: '未配置',
        readonly: '不可写',
        shadowed: '被 channel 遮蔽，实际发送使用 channel 凭据',
        set: '保存',
        test: '测试',
        clear: '清除',
        url: 'Webhook URL（write-only）',
        secret: '签名 Secret（可选，write-only）',
        savedWebhook: '已保存（明文已清除）',
        cleared: '已清除',
        tested: '测试发送成功',
        testFailed: '测试发送失败',
        workspace: '工作区',
        channel: 'channel（deprecated）',
        effective: '生效',
        notEffective: '未生效',
      },
      en: {
        title: 'Feishu bridge',
        subtitle: 'Behavior is saved through Config. Each binding group webhook URL/secret is write-only and stored in credentials.',
        refresh: 'Refresh',
        save: 'Save behavior',
        saved: 'Saved',
        loading: 'Loading…',
        noBindings: 'No bindings yet. Create a workspace mapping or run dsh-feishu route first.',
        behavior: 'Behavior & notifications',
        bindings: 'Group webhook credentials',
        advanced: 'Templates & thresholds',
        migration: 'Migration status',
        failClosed: 'Security fail-closed: unverified includeFinalAnswer / answerApprovals / allowPromptInjection are forced off at runtime',
        cli: 'lark-cli',
        inboundMode: 'Inbound mode',
        mentions: 'A: mentions only (recommended)',
        all: 'A+: all group messages (requires non-empty allowlist)',
        allowedSenderIds: 'Allowed sender open_ids (one per line; empty = fail-closed)',
        allowPromptInjection: 'Allow Feishu messages to inject sessions (needs non-empty allowlist)',
        includeFinalAnswer: 'Include final answer in complete/stop notifications',
        answerQuestions: 'Allow answering questions from Feishu',
        answerApprovals: 'Allow approvals from Feishu (default: Web)',
        includeSubagents: 'Allow non-stop notifications for subagent sessions',
        consumeBotEvents: 'Consume bot event stream',
        webhookConfigured: 'configured',
        notConfigured: 'not configured',
        readonly: 'not writable',
        shadowed: 'shadowed by channel; actual delivery uses the channel credential',
        set: 'Save',
        test: 'Test',
        clear: 'Clear',
        url: 'Webhook URL (write-only)',
        secret: 'Signing secret (optional, write-only)',
        savedWebhook: 'Saved (plaintext cleared)',
        cleared: 'Cleared',
        tested: 'Test delivered',
        testFailed: 'Test delivery failed',
        workspace: 'workspace',
        channel: 'channel (deprecated)',
        effective: 'effective',
        notEffective: 'not effective',
      },
    }

    const inputStyle = {
      width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.4))',
      background: 'var(--dsw-alias-bg-primary, transparent)', color: 'inherit', font: 'inherit',
    }
    const cardStyle = {
      border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.3))',
      borderRadius: 8, padding: 12, marginBottom: 12,
      background: 'var(--dsw-alias-bg-secondary, transparent)',
    }
    const buttonStyle = {
      padding: '5px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.45))',
      background: 'var(--dsw-alias-bg-primary, transparent)', color: 'inherit', cursor: 'pointer', font: 'inherit',
    }
    const rowStyle = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' }

    function langOf(ctx) {
      try {
        const active = ctx.locale?.getSnapshot?.()?.active
        if (typeof active === 'string' && active.toLowerCase().startsWith('en')) return 'en'
      } catch {}
      return 'zh'
    }

    function unwrap(result) {
      if (result !== null && typeof result === 'object' && result.ok === false && result.error !== undefined) {
        throw new Error(result.error.message || result.error.code || 'request failed')
      }
      if (result !== null && typeof result === 'object' && 'ok' in result && 'value' in result) return result.value
      return result
    }

    function BindingCard({ binding, t, onMessage, rpc }) {
      const [url, setUrl] = useState('')
      const [secret, setSecret] = useState('')
      const [busy, setBusy] = useState('')
      const disabled = busy !== ''
      const ref = binding.binding
      const configured = binding.credential?.configured === true
      const writable = binding.credential?.writable === true
      const kindLabel = ref.kind === 'workspace' ? t.workspace : t.channel
      const call = async (method, payload, label, successText = t.saved) => {
        if (busy !== '') return
        setBusy(label)
        try {
          const result = await rpc(method, payload)
          onMessage('ok', `${label}: ${successText}`)
          setUrl('')
          setSecret('')
          return result
        } catch (error) {
          onMessage('error', `${label}: ${error.message || error}`)
        } finally {
          setBusy('')
        }
      }
      const save = () => call('setWebhook', { binding: ref, url: url.trim(), secret }, t.set, t.savedWebhook)
      const test = async () => {
        if (busy !== '') return
        setBusy(t.test)
        try {
          const result = await rpc('testWebhook', { binding: ref })
          if (result && result.ok === true) onMessage('ok', t.tested)
          else onMessage('error', `${t.testFailed}${result?.code ? ` (${result.code})` : ''}`)
        } catch (error) {
          onMessage('error', `${t.testFailed}: ${error.message || error}`)
        } finally {
          setBusy('')
        }
      }
      const clear = () => call('clearWebhook', { binding: ref }, t.clear, t.cleared)
      return h('div', { style: { ...cardStyle, marginBottom: 8 } },
        h('div', { style: rowStyle },
          h('strong', null, binding.label || ref.id || ref.chatId),
          h('code', null, kindLabel),
          h('span', { style: { opacity: 0.75 } }, ref.kind === 'workspace' ? ref.id : ref.chatId),
          h('span', null, configured ? t.webhookConfigured : t.notConfigured),
          configured && !writable ? h('span', { style: { opacity: 0.75 } }, `(${t.readonly})`) : null,
          binding.effective === false ? h('span', { style: { opacity: 0.8 } }, `⚠ ${t.shadowed}`) : null,
        ),
        h('div', { style: rowStyle },
          h('input', { style: { ...inputStyle, flex: '2 1 260px' }, type: 'password', autoComplete: 'off', placeholder: t.url, value: url, onChange: e => setUrl(e.target.value), disabled }),
          h('input', { style: { ...inputStyle, flex: '1 1 160px' }, type: 'password', autoComplete: 'off', placeholder: t.secret, value: secret, onChange: e => setSecret(e.target.value), disabled }),
        ),
        h('div', { style: rowStyle },
          h('button', { style: buttonStyle, onClick: save, disabled: disabled || url.trim() === '' }, t.set),
          h('button', { style: buttonStyle, onClick: test, disabled: disabled }, t.test),
          h('button', { style: buttonStyle, onClick: clear, disabled: disabled }, t.clear),
          binding.effective === false ? h('span', { style: { fontSize: 12, opacity: 0.8 } }, `effective: false · shadowedBy: ${binding.shadowedBy?.kind}:${binding.shadowedBy?.chatId ?? binding.shadowedBy?.id ?? ''}`) : null,
        ),
      )
    }

    function Panel({ ctx, t, rpc }) {
      const [state, setState] = useState(undefined)
      const [loading, setLoading] = useState(true)
      const [loadError, setLoadError] = useState('')
      const [message, setMessage] = useState(undefined)
      const [form, setForm] = useState(undefined)
      const [busy, setBusy] = useState(false)
      const [openTemplates, setOpenTemplates] = useState({})

      const load = useCallback(async () => {
        setLoading(true)
        setLoadError('')
        try {
          const panel = await rpc('getPanelState', {})
          setState(panel)
          const c = panel.config || {}
          setForm({
            inboundMode: c.inboundMode === 'all' ? 'all' : 'mentions',
            allowedSenderIds: Array.isArray(c.allowedSenderIds) ? c.allowedSenderIds.join('\n') : '',
            allowPromptInjection: c.allowPromptInjection === true,
            includeFinalAnswer: c.includeFinalAnswer === true,
            answerQuestions: c.answerQuestions === true,
            answerApprovals: c.answerApprovals === true,
            includeSubagents: c.includeSubagents === true,
            consumeBotEvents: c.consumeBotEvents !== false,
            categories: JSON.parse(JSON.stringify(c.categories || {})),
          })
        } catch (error) {
          setLoadError(error?.message || String(error))
        } finally {
          setLoading(false)
        }
      }, [rpc])

      useEffect(() => { void load() }, [load])

      const setField = (key, value) => setForm(prev => ({ ...prev, [key]: value }))
      const setCategory = (id, patch) => setForm(prev => ({
        ...prev,
        categories: { ...prev.categories, [id]: { ...(prev.categories[id] || {}), ...patch } },
      }))

      const saveBehavior = async () => {
        if (busy || form === undefined) return
        setBusy(true)
        setMessage(undefined)
        try {
          const c = state.config || {}
          const original = {
            inboundMode: c.inboundMode === 'all' ? 'all' : 'mentions',
            allowedSenderIds: Array.isArray(c.allowedSenderIds) ? c.allowedSenderIds : [],
            allowPromptInjection: c.allowPromptInjection === true,
            includeFinalAnswer: c.includeFinalAnswer === true,
            answerQuestions: c.answerQuestions === true,
            answerApprovals: c.answerApprovals === true,
            includeSubagents: c.includeSubagents === true,
            consumeBotEvents: c.consumeBotEvents !== false,
            categories: c.categories || {},
          }
          const next = {
            inboundMode: form.inboundMode,
            allowedSenderIds: form.allowedSenderIds.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean),
            allowPromptInjection: form.allowPromptInjection === true,
            includeFinalAnswer: form.includeFinalAnswer === true,
            answerQuestions: form.answerQuestions === true,
            answerApprovals: form.answerApprovals === true,
            includeSubagents: form.includeSubagents === true,
            consumeBotEvents: form.consumeBotEvents === true,
            categories: form.categories,
          }
          const patch = {}
          for (const key of Object.keys(next)) {
            if (JSON.stringify(next[key]) !== JSON.stringify(original[key])) patch[key] = next[key]
          }
          if (Object.keys(patch).length === 0) {
            setMessage({ kind: 'ok', text: t.saved })
            return
          }
          await rpc('updateConfig', { patch })
          setMessage({ kind: 'ok', text: t.saved })
          await load()
        } catch (error) {
          setMessage({ kind: 'error', text: error?.message || String(error) })
        } finally {
          setBusy(false)
        }
      }

      const onBindingMessage = useCallback((kind, text) => {
        setMessage({ kind, text })
        void load()
      }, [load])

      if (loading && state === undefined) return h('div', { style: { padding: 12 } }, t.loading)
      if (loadError !== '' && state === undefined) {
        return h('div', { style: { padding: 12 } },
          h('div', null, `${t.title}: ${loadError}`),
          h('button', { style: buttonStyle, onClick: () => void load() }, t.refresh),
        )
      }
      const migration = state?.migration || {}
      const migrationNeedsNotice = migration.present === true && (migration.phase !== 'done' || migration.captureMissing === true || migration.overrideUnknown === true)
      const config = state?.config || {}
      const categories = form?.categories || {}
      return h('div', { style: { padding: 12, lineHeight: 1.5 } },
        h('div', { style: rowStyle },
          h('h2', { style: { margin: 0, fontSize: 18 } }, t.title),
          h('button', { style: buttonStyle, onClick: () => void load(), disabled: loading }, t.refresh),
        ),
        h('p', { style: { margin: '4px 0 12px', opacity: 0.8 } }, t.subtitle),
        message !== undefined ? h('div', {
          role: 'status',
          style: { ...cardStyle, borderColor: message.kind === 'error' ? 'var(--dsw-alias-status-error, currentColor)' : 'var(--dsw-alias-border-primary, rgba(128,128,128,.3))' },
        }, message.text) : null,
        migrationNeedsNotice ? h('div', { style: cardStyle },
          h('strong', null, `${t.migration}: ${migration.phase}`),
          h('div', null, `captureMissing=${migration.captureMissing === true} · overrideUnknown=${migration.overrideUnknown === true}`),
          migration.securityFailClosed === true ? h('div', null, t.failClosed) : null,
          h('div', { style: { fontFamily: 'monospace', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, JSON.stringify(migration.keys || {})),
          Array.isArray(migration.residualPlaintext) && migration.residualPlaintext.length > 0
            ? h('div', null, `residual plaintext paths: ${migration.residualPlaintext.join(', ')}`) : null,
        ) : null,
        h('div', { style: cardStyle },
          h('h3', { style: { marginTop: 0, fontSize: 15 } }, t.behavior),
          h('div', { style: rowStyle },
            h('span', null, `${t.inboundMode}:`),
            h('select', { style: { ...inputStyle, width: 'auto' }, value: form?.inboundMode || 'mentions', onChange: e => setField('inboundMode', e.target.value) },
              h('option', { value: 'mentions' }, t.mentions),
              h('option', { value: 'all' }, t.all),
            ),
          ),
          h('label', { style: { display: 'block', marginTop: 8 } }, t.allowedSenderIds),
          h('textarea', { style: { ...inputStyle, minHeight: 64, fontFamily: 'monospace' }, value: form?.allowedSenderIds ?? '', onChange: e => setField('allowedSenderIds', e.target.value) }),
          [
            ['allowPromptInjection', t.allowPromptInjection],
            ['includeFinalAnswer', t.includeFinalAnswer],
            ['answerQuestions', t.answerQuestions],
            ['answerApprovals', t.answerApprovals],
            ['includeSubagents', t.includeSubagents],
            ['consumeBotEvents', t.consumeBotEvents],
          ].map(([key, label]) => h('label', { key, style: { ...rowStyle, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: form?.[key] === true, onChange: e => setField(key, e.target.checked) }),
            h('span', null, label),
          )),
        ),
        h('div', { style: cardStyle },
          h('h3', { style: { marginTop: 0, fontSize: 15 } }, t.advanced),
          Object.entries(CATEGORY_LABELS).map(([id, label]) => {
            const node = categories[id] || {}
            const locked = id === 'watchdog'
            const open = openTemplates[id] === true
            return h('div', { key: id, style: { padding: '6px 0', borderTop: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.2))' } },
              h('div', { style: rowStyle },
                h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 220 } },
                  h('input', { type: 'checkbox', disabled: locked, checked: locked ? false : node.enabled !== false, onChange: e => setCategory(id, { enabled: e.target.checked }) }),
                  h('span', null, `${label} (${id})`),
                ),
                !locked && typeof node.template === 'string'
                  ? h('button', { style: buttonStyle, onClick: () => setOpenTemplates(prev => ({ ...prev, [id]: !open })) }, open ? '−' : '+')
                  : null,
              ),
              !locked && open && typeof node.template === 'string' ? h('textarea', {
                style: { ...inputStyle, minHeight: 84, fontFamily: 'monospace', marginTop: 4 },
                value: node.template,
                onChange: e => setCategory(id, { template: e.target.value }),
                'aria-label': `${id} template`,
              }) : null,
            )
          }),
        ),
        h('div', { style: rowStyle },
          h('button', { style: buttonStyle, onClick: () => void saveBehavior(), disabled: busy || form === undefined }, t.save),
        ),
        h('div', { style: cardStyle },
          h('h3', { style: { marginTop: 0, fontSize: 15 } }, t.bindings),
          (state?.bindings || []).length === 0 ? h('div', null, t.noBindings) : null,
          (state?.bindings || []).map(binding => h(BindingCard, {
            key: `${binding.binding?.kind}:${binding.binding?.id ?? binding.binding?.chatId}`,
            binding, t, onMessage: onBindingMessage, rpc,
          })),
        ),
        h('div', { style: { ...cardStyle, fontSize: 12, opacity: 0.85 } },
          h('div', null, `${t.cli}: ${state?.cli?.configured ? `${state.cli.source} (${state.cli.path || ''})` : 'unavailable'}`),
          h('div', null, `serverLabel: ${config.serverLabel || '(hostname)'} · dataDir: ${config.dataDir || '(default)'}`),
          h('div', null, `capabilities: configWritable=${state?.capabilities?.configWritable === true} credentialsWritable=${state?.capabilities?.credentialsWritable === true}`),
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        const lang = langOf(ctx)
        const t = TEXT[lang] || TEXT.zh
        const rpc = async (method, payload) => {
          if (ctx.connection?.rpc?.call === undefined) throw new Error('connection rpc unavailable')
          const result = await ctx.connection.rpc.call('/lark-bridge', method, payload, new AbortController().signal)
          return unwrap(result)
        }
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register(
          { name: 'plugins.bundle.config', key: 'dsh-lark-bridge' },
          props => h(Panel, { ctx, t, rpc }),
        ))
      },
    }
  },
})
