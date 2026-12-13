import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  approvalNoticeSummary,
  formatApprovalNotice,
  parseLlmDecision,
  patchPermissionIconSource,
} from '../lib/index.js'

// Keep the on-load icon patch hermetic: point PATH at a fake `npm` whose
// `root -g` resolves to a throwaway directory, so the patch skips quietly
// instead of touching an installed DSH bundle.
const fakeBin = mkdtempSync(join(tmpdir(), 'dsh-ar-test-bin-'))
writeFileSync(join(fakeBin, 'npm'), `#!/bin/sh\necho "${join(fakeBin, 'no-global-root')}"\n`)
chmodSync(join(fakeBin, 'npm'), 0o755)
const originalPath = process.env.PATH
process.env.PATH = `${fakeBin}:${originalPath ?? ''}`

after(() => {
  process.env.PATH = originalPath
  rmSync(fakeBin, { recursive: true, force: true })
})

const baseConfig = {
  presetName: 'auto-review',
  llmProvider: '',
  llmModel: '',
  maxContextMessages: 12,
  autoApproveWorkspaceWrite: true,
  autoApproveDangerFullAccess: true,
  autoApproveUserConfirmed: true,
  askOnAmbiguous: true,
  rejectCritical: true,
  useLlm: false,
  timeoutMs: 10000,
  blocklist: [],
  blocklistMode: 'reject',
  extraInstructions: '',
}

function harness(overrides = {}) {
  const config = { ...baseConfig, ...overrides }
  let handler
  const ctx = {
    logger: { warn() {} },
    on(event, fn) {
      if (event === 'approval/request') handler = fn
    },
    permissionPresets: { current: () => config.presetName },
    llm: { stream() { throw new Error('llm disabled in tests') } },
  }
  apply(ctx, config)
  assert.ok(handler, 'approval/request handler must be registered')
  return { config, handler }
}

function fakeRequest({ args = {}, toolName = 'bash', reason = '', callId = 'call-1', recentUserText = '' } = {}) {
  const messages = []
  if (recentUserText) {
    messages.push({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: recentUserText }] })
  }
  messages.push({
    role: 'assistant',
    content: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
  })
  const injected = []
  return {
    toolName,
    callId,
    reason,
    injected,
    agent: {
      session: {
        deriveMessages: () => messages,
        requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }),
      },
      inject: (message) => injected.push(message),
    },
  }
}

const askForUser = async () => 'ask'
const bodyOf = (message) => message.content.map((block) => block.text ?? '').join('\n')

test('formatApprovalNotice renders multi-line detail', () => {
  const text = formatApprovalNotice({
    outcome: 'denied',
    risk: 'critical',
    authorization: 'unknown',
    toolName: 'bash',
    mode: 'danger-full-access',
    basis: 'critical rule: recursive-delete-root; no explicit user confirmation',
    request: 'clean the tmp dir',
    command: 'rm -rf /tmp/x',
  })
  const lines = text.split('\n')
  assert.equal(lines[0], 'Automatic approval review denied (risk: critical, authorization: unknown)')
  assert.ok(lines.includes('tool: bash'))
  assert.ok(lines.includes('mode: danger-full-access'))
  assert.ok(lines.includes('basis: critical rule: recursive-delete-root; no explicit user confirmation'))
  assert.ok(lines.includes('request: clean the tmp dir'))
  assert.ok(lines.includes('command: rm -rf /tmp/x'))
})

test('approvalNoticeSummary stays on one line', () => {
  const summary = approvalNoticeSummary({
    outcome: 'approved',
    risk: 'low',
    authorization: 'user-confirmed',
    toolName: 'bash',
    mode: 'workspace-write',
    basis: 'auto-approve: workspace-write escalation without a high-risk rule',
    command: 'npm test',
  })
  assert.ok(!summary.includes('\n'))
  assert.match(summary, /approved\(low\)/)
  assert.match(summary, /bash/)
  assert.match(summary, /workspace-write/)
  assert.match(summary, /npm test/)
})

test('parseLlmDecision keeps a bounded single-line reason', () => {
  const decision = parseLlmDecision('```json\n{"action":"reject","reason":"writes outside workspace\\nrm data"}\n```')
  assert.deepEqual(decision, { action: 'reject', reason: 'writes outside workspace rm data' })
  assert.equal(parseLlmDecision('not json'), null)
})

test('workspace-write fast path injects a structured notice', async () => {
  const { handler } = harness()
  const req = fakeRequest({
    args: { command: 'npm test' },
    reason: 'escalate sandbox to workspace-write: run tests',
    recentUserText: 'please run the tests',
  })
  const outcome = await handler(req, askForUser)
  assert.equal(outcome, 'allowed-once')
  assert.equal(req.injected.length, 1)
  const message = req.injected[0]
  assert.equal(message.source.kind, 'dsh-auto-reviewer')
  assert.equal(message.source.form, 'notice')
  assert.equal(typeof message.source.summary, 'string')
  assert.ok(message.source.summary.length > 0 && message.source.summary.length <= 120)
  const body = bodyOf(message)
  assert.ok(body.includes('approved (risk: low, authorization: user-confirmed)'))
  assert.ok(body.includes('tool: bash'))
  assert.ok(body.includes('mode: workspace-write'))
  assert.ok(body.includes('basis: auto-approve: workspace-write escalation without a high-risk rule'))
  assert.ok(body.includes('command: npm test'))
})

test('critical rule denial names the matched rule', async () => {
  const { handler } = harness()
  const req = fakeRequest({
    args: { command: 'rm -rf /' },
    reason: 'escalate sandbox to danger-full-access: free disk space',
  })
  const outcome = await handler(req, askForUser)
  assert.equal(outcome, 'rejected')
  const body = bodyOf(req.injected[0])
  assert.ok(body.includes('denied (risk: critical, authorization: unknown)'))
  assert.ok(body.includes('basis: critical rule: recursive-delete-root; no explicit user confirmation'))
  assert.ok(body.includes('command: rm -rf /'))
})

test('blocklist rejection reports the configured rule', async () => {
  const { handler } = harness({ blocklist: ['secret-token'] })
  const req = fakeRequest({
    args: { command: 'cat secret-token' },
    reason: 'escalate sandbox to workspace-write: inspect file',
  })
  const outcome = await handler(req, askForUser)
  assert.equal(outcome, 'rejected')
  assert.ok(bodyOf(req.injected[0]).includes('basis: blocklist rule #1: secret-token'))
})

test('ambiguous fallback still asks the user without a notice', async () => {
  const { handler } = harness({ useLlm: false, askOnAmbiguous: true })
  const req = fakeRequest({
    args: { command: 'sudo ls' },
    reason: 'escalate sandbox to workspace-write: list files',
  })
  const outcome = await handler(req, askForUser)
  assert.equal(outcome, 'ask')
  assert.equal(req.injected.length, 0)
})

test('patchPermissionIconSource adapts to the dsh 0.2 picker bundle', () => {
  const modern = [
    '\t\tconst permissionGlyphs = new Map([',
    '\t\t\t["read-only", (0, react_jsx_runtime.jsx)(primitives.PermissionIconReadOnlyRegular, {})],',
    '\t\t\t[FULL_ACCESS_PRESET, (0, react_jsx_runtime.jsx)(primitives.PermissionIconFullAccessRegular, {})]',
    '\t\t]);',
    '\t\tfunction permissionGlyph(value) {',
    '\t\t\treturn permissionGlyphs.get(value);',
    '\t\t}',
  ].join('\n')
  const patched = patchPermissionIconSource(modern)
  assert.match(patched, /\["auto-review", \(0, react_jsx_runtime\.jsxs\)\("svg", \{/)
  assert.match(patched, /d: "M6\.59624/)
  assert.ok(patched.includes('FULL_ACCESS_PRESET, (0, react_jsx_runtime.jsx)(primitives.PermissionIconFullAccessRegular, {})],'))
  assert.equal(patchPermissionIconSource(patched), patched)
  assert.throws(() => patchPermissionIconSource('const nothing = true;'), /icon anchor not found/)
})

test('patchPermissionIconSource reuses the dsh 0.3 Auto review icon pair', () => {
  const modern = [
    'const permissionGlyphs=new Map([[`read-only`,{menu:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.PermissionIconReadOnlyRegular,{}),trigger:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.PermissionIconReadOnlyMedium,{})}],[AUTO_REVIEW_PRESET,{menu:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.PermissionIconAutoReviewRegular,{}),trigger:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.PermissionIconAutoReviewMedium,{})}]]);',
    'function permissionGlyph(value,surface){return permissionGlyphs.get(value)?.[surface]}',
  ].join('\n')
  const patched = patchPermissionIconSource(modern)
  assert.match(
    patched,
    /\["auto-review", \{menu: \(0, react_jsx_runtime\.jsx\)\(_deepseek_ai_dsh_client_ui_primitives_client\.PermissionIconAutoReviewRegular, \{\}\), trigger: \(0, react_jsx_runtime\.jsx\)\(_deepseek_ai_dsh_client_ui_primitives_client\.PermissionIconAutoReviewMedium, \{\}\)\}\]/,
  )
  assert.ok(patched.includes('[AUTO_REVIEW_PRESET,{menu:'))
  assert.equal(patchPermissionIconSource(patched), patched)
})

test('patchPermissionIconSource keeps the legacy conversation bundle working', () => {
  const legacy = [
    'const glyphs = {',
    '\t"read-only": (0, react_jsx_runtime.jsx)("svg", { d: "M9.10094 9.8114V11.5H7.59888V9.8114H9.10094Z", })',
    '};',
  ].join('\n')
  const patched = patchPermissionIconSource(legacy)
  assert.ok(patched.includes('"auto-review": (0, react_jsx_runtime.jsxs)("svg", {'))
  assert.ok(patched.includes('d: shieldOutline,'))
  assert.equal(patchPermissionIconSource(patched), patched)
})
