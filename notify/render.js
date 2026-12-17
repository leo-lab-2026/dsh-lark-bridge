/** Template rendering for notifications (ported from v0.3 render.ts). */

/**
 * @typedef {{ label: string, description?: string }} RenderOption
 * @typedef {Record<string, string | number | undefined | null>} RenderVars
 */

export const WORKSPACE_DROP_RULE = Object.freeze({
  workspace: ['', '工作区:', '工作区：', '项目:', '项目：', 'Workspace:', 'Project:'],
  workspaceTitle: ['', '工作区:', '工作区：', '项目:', '项目：', 'Workspace:', 'Project:'],
})

function isEmptyOptionsLine(line, vars) {
  if (!line.includes('{options}')) return false
  const value = vars.options
  if (value !== undefined && value !== null && value !== '') return false
  const staticText = line.replace(/\{[A-Za-z0-9_]+\}/g, '').trim()
  return staticText === '' || staticText === 'Options:' || staticText === 'Options'
}

function isDroppedVarLine(line, vars, rules) {
  const placeholders = line.match(/\{[A-Za-z0-9_]+\}/g) ?? []
  if (placeholders.length === 0) return false
  const names = [...new Set(placeholders.map(token => token.slice(1, -1)))]
  if (names.length !== 1) return false
  const name = names[0]
  const prefixes = rules[name]
  if (prefixes === undefined) return false
  const value = vars[name]
  if (value !== undefined && value !== null && value !== '') return false
  const staticText = line.replace(/\{[A-Za-z0-9_]+\}/g, '').trim()
  return prefixes.includes(staticText)
}

/**
 * Replace `{var}` placeholders. Unknown placeholders become empty strings.
 * @param {string} template
 * @param {RenderVars} vars
 * @param {{ dropEmptyOptionsLine?: boolean, dropEmptyVarLine?: Record<string, readonly string[]> }} [options]
 * @returns {string}
 */
export function renderTemplate(template, vars, options = {}) {
  const lines = String(template ?? '').split('\n')
  const output = []
  let blankRun = 0
  for (const raw of lines) {
    if (options.dropEmptyOptionsLine === true && isEmptyOptionsLine(raw, vars)) continue
    if (options.dropEmptyVarLine !== undefined && isDroppedVarLine(raw, vars, options.dropEmptyVarLine)) continue
    let line = raw
    for (const [name, value] of Object.entries(vars)) {
      const text = value === undefined || value === null ? '' : String(value)
      line = line.replaceAll(`{${name}}`, text)
    }
    // Unknown placeholders are removed only after known variables were substituted.
    line = line.replace(/\{[A-Za-z0-9_]+\}/g, '').trimEnd()
    if (line.trim() === '') {
      blankRun += 1
      if (blankRun > 1) continue
    } else {
      blankRun = 0
    }
    output.push(line)
  }
  return output.join('\n').trimEnd()
}

/**
 * @param {readonly RenderOption[] | undefined} options
 * @returns {string}
 */
export function renderOptions(options) {
  if (options === undefined || options.length === 0) return ''
  return options
    .map(option => `  · ${option.label}${option.description !== undefined && option.description !== '' ? ` — ${option.description}` : ''}`)
    .join('\n')
}
