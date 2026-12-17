// Cross-platform fake lark-cli used by CLI tests. The CLI is spawned with
// LARK_CLI_PATH=<node executable> and cwd=<stubDir>, where extensionless files
// `docs`, `im`, `drive`, `auth` simply require this module; Node executes the
// matching file as the CLI command's entry point. State is JSON via LARK_STUB_STATE.
const fs = require('node:fs')
const path = require('node:path')

const argv = process.argv.slice(2)
const statePath = process.env.LARK_STUB_STATE
let state = {}
if (statePath && fs.existsSync(statePath)) {
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch { state = {} }
}
if (process.env.LARK_STUB_LOG) {
  try {
    fs.appendFileSync(process.env.LARK_STUB_LOG, `${JSON.stringify({ command: path.basename(process.argv[1] || ''), argv })}\n`)
  } catch {}
}

function option(flag, fallback = '') {
  const index = argv.indexOf(flag)
  if (index < 0) return fallback
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? fallback : value
}

function finish(payload, progress = []) {
  for (const line of progress) process.stdout.write(`${line}\n`)
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const command = path.basename(process.argv[1] || argv[0] || '')
const sub = argv[0] || ''

function handle(stdin = '') {
  if (command === 'docs' && sub === '+create') {
    if (argv.includes('--dry-run')) {
      finish({ ok: true, dry_run: true, data: { api: [{ method: 'POST', url: '/open-apis/docx/v1/documents' }] } })
      return
    }
    if (state.docsFail === true) {
      finish({ ok: false, error: { type: 'api', message: 'stub docs failure' } })
      return
    }
    finish({
      ok: true,
      data: { document: { document_id: state.docToken || 'dox_stub_1', url: state.docUrl || 'https://stub.feishu.cn/docx/dox_stub_1' } },
    }, ['[docx] creating native document...'])
    return
  }
  if (command === 'drive' && sub === 'files' && argv[1] === 'list') {
    const token = option('--folder-token', '')
    const files = token !== '' ? ((state.folders || {})[token] || []) : (state.rootFiles || [])
    finish({ ok: true, data: { files } }, token === '' ? [] : ['[page 1] fetching...'])
    return
  }
  if (command === 'im' && sub === '+chat-search') {
    const query = option('--query', '')
    const chats = (state.chats || []).filter(chat => typeof chat.name === 'string' && (query === '' || chat.name.includes(query)))
    finish({ ok: true, data: { chats } })
    return
  }
  if (command === 'auth' && sub === 'status') {
    finish({ appId: state.appId || 'cli_stub', identities: { user: { openId: state.userOpenId || 'ou_stub' }, bot: { status: 'ready' } } })
    return
  }
  finish({ ok: false, error: { message: `stub lark-cli: unsupported args ${argv.join(' ')}` } })
}

if (command === 'docs' && sub === '+create' && !argv.includes('--dry-run')) {
  let stdin = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => { stdin += chunk })
  process.stdin.on('end', () => handle(stdin))
  process.stdin.on('error', () => handle(stdin))
} else {
  handle('')
}
