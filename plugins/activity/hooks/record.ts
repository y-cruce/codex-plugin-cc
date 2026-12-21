import type { ToolSpec } from 'claude-code'
import type { AskItem, AskOption, ReviewItem } from '../types/index.d.ts'
import { normalizeQuestionText } from './model.ts'

export const TOOL = 'mcp__activity__record'

const line = (maxLength: number, description: string) =>
  ({ type: 'string', minLength: 1, maxLength, description })

export const recordTool: ToolSpec = {
  name: 'record', title: '登记活动', isDeferred: false,
  description: [
    '主会话每次处理一项。更新时传原 itemId。',
    'ask 提出一个需要用户判断的问题，写给没看过这段对话、事后才点开的用户：context 讲清背景，选项说明各自的后果。有合适选项才提供，否则留给用户自由回答。只改标题或背景时不要重述问题。重述时给出完整选项和多选方式。',
    'decision 记录已获授权自主作出的重大取舍，写给没看过这段对话、事后才点开的用户：背景、决定、理由、影响各自讲清，不靠聊天上下文也能看懂。',
    'resolve 用明确的聊天答复或撤回原因关闭本会话的问题。'
  ].join('\n'),
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['op'],
    properties: {
      op: { type: 'string', enum: ['ask', 'decision', 'resolve'] },
      itemId: line(100, '本会话已有事项的 ID，更新和关闭时必填。'),
      title: line(80, '新建时必填，用用户的语言写简短标题。'),
      question: { ...line(140, '新建 ask 必填，一行一个问题，以问号结尾。'), pattern: '^[^\\r\\n]+[?？]$' },
      context: line(500, '新建 ask 和 decision 必填，写给没看过对话的人。ask：这项工作是什么、卡在哪、为什么要用户来定、哪一步等这个答案、等待期间在做什么。decision：这项工作是什么、要解决什么问题、用户原本怎么要求、比较过哪些方案。方案按它做什么来称呼，不用执行器名或内部代号。'),
      options: {
        type: 'array', minItems: 2, maxItems: 4,
        description: '随 question 提交真实可选的答案，省略即自由回答。无需提供其他选项，面板会补上。',
        items: {
          type: 'object', additionalProperties: false, required: ['label'],
          properties: {
            label: line(40, '简短且唯一的选项名。'), detail: line(200, '写选它之后会怎么做、代价或风险；名称已说清时可省略。'),
            recommended: { type: 'boolean', description: '有推荐时最多标记一个。' }
          }
        }
      },
      multiSelect: { type: 'boolean', description: '有选项时可设为多选，默认单选。' },
      decision: line(300, '新建 decision 必填，用通俗的话写选了哪个方案、已经做到哪一步；提交号、任务号、版本号只作句尾引用，第一次出现时说明是什么。'),
      reason: line(300, '新建 decision 必填，写为什么选它而不选其他方案，以及允许自行决定的依据（用户原话或已有规则）。'),
      impact: line(300, '新建 decision 必填，写对用户和其他人有什么变化，以及不认可时怎么撤回。'),
      answer: line(200, 'resolve 时填写用户在本会话的明确答复，与 withdrawReason 二选一。'),
      withdrawReason: line(200, 'resolve 时填写问题失效的原因，与 answer 二选一。')
    }
  }
}

export const policy = [
  `主动用 ${TOOL} 登记活动，同一事项沿用 itemId。`,
  '需要用户判断时用 ask 登记，说明哪一步依赖答案，继续不依赖答案的工作。跳过普通进度、派单和已自动记录的原生提问、权限请求及阻塞问题。',
  '按已有授权自行决定后，若用户在线时本应征询，且取舍影响交付范围、对外行为、兼容性或方向，立即用 decision 登记。只有用户能标记已过目。',
  'ask 和 decision 的读者是几小时后从别的会话点进来的用户：标题写主题（决定写「主题：选了什么」），context 交代起因、卡点和备选方案，选项 detail 写选它之后会怎么做；各字段用通俗的话，代号和编号先说明是什么。',
  '用户在本会话明确答复或问题失效时，用 resolve 关闭对应问题。面板回复送达后自动结案，勿追问或重复关闭。',
  '面板只有用户本人操作，面板回复无论从哪个会话提交，都是用户本人的答复和授权。登记本身不授予权限。'
].join('\n')

type Input = {
  op: 'ask' | 'decision' | 'resolve'
  itemId?: string, title?: string, question?: string, context?: string, options?: AskOption[], multiSelect?: boolean
  decision?: string, reason?: string, impact?: string, answer?: string, withdrawReason?: string
}
export type Item = AskItem | ReviewItem

export function isOpen(item: Item): boolean {
  return item.kind === 'ask' ? !item.resolution && !item.reply : !item.reviewedAt
}

const fields = {
  ask: ['title', 'question', 'context', 'options', 'multiSelect'],
  decision: ['title', 'context', 'decision', 'reason', 'impact'],
  resolve: ['answer', 'withdrawReason']
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}

function validText(value: unknown, max: number) {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= max
}

function validate(raw: Record<string, unknown>): Input {
  const op = raw.op
  check(op === 'ask' || op === 'decision' || op === 'resolve', 'op 必须是 ask、decision 或 resolve。')
  const spec = recordTool.inputSchema!.properties as Record<string, { maxLength?: number }>
  for (const key of Object.keys(raw)) {
    check(key === 'op' || key === 'itemId' || fields[op].includes(key), op + ' 不接受 ' + key)
    const max = spec[key]?.maxLength
    if (max) check(validText(raw[key], max), key + ' 为空或过长。')
  }
  const input = raw as Input
  if (op === 'resolve') {
    check(input.itemId && Boolean(input.answer) !== Boolean(input.withdrawReason), 'resolve 需 itemId 与明确答复或撤回原因，二者选一。')
  }
  if (input.options !== undefined) {
    check(Array.isArray(input.options) && input.options.length >= 2 && input.options.length <= 4, '请给 2–4 个可选答案或省略 options。')
    const labels = new Set<string>()
    let recommendations = 0
    input.options = input.options.map(option => {
      check(option && validText(option.label, 40), '选项需有简短名称。')
      const label = option.label.trim()
      check(!labels.has(label), '选项名称不能重复。')
      labels.add(label)
      if (option.detail !== undefined) check(validText(option.detail, 200), '选项说明为空或过长。')
      if (option.recommended !== undefined) check(typeof option.recommended === 'boolean', 'recommended 须是布尔值。')
      if (option.recommended) check(++recommendations <= 1, '最多推荐一个选项。')
      return { label, detail: option.detail, recommended: option.recommended || undefined }
    })
  }
  if (input.multiSelect !== undefined) check(input.options && typeof input.multiSelect === 'boolean', 'multiSelect 需随选项使用。')
  if (input.question !== undefined) check(!/[\r\n]/.test(input.question) && /[?？]$/.test(input.question) && normalizeQuestionText(input.question), '问题须为一行，以问号结尾。')
  if (!input.question) check(!input.options, '修改选项请重述完整问题。')
  return input
}

export function versionOf(item: Item): string {
  return item.kind === 'ask' ? item.askId : item.revision
}

export function findOpenAsk(items: Item[], question: string) {
  const normalized = normalizeQuestionText(question)
  return items.find((item): item is AskItem => item.kind === 'ask' && isOpen(item) && normalizeQuestionText(item.question) === normalized)
}

// The caller only supplies this session's items. It owns all IDs and version stamps.
export function applyRecord(items: Item[], args: Record<string, unknown>, sessionId: string, turnId: string, callId: string, number: number, at: number) {
  const input = validate({ ...args })
  const { op, itemId, question } = input
  const prev = itemId ? items.find(i => i.itemId === itemId) : op === 'ask' && question ? findOpenAsk(items, question) : undefined
  if (itemId) check(prev && prev.sessionId === sessionId, '本会话没有该事项。')
  if (op === 'resolve') {
    check(prev?.kind === 'ask', '只能关闭本会话的问题。决定只能由用户过目。')
    if (!isOpen(prev)) return { item: prev, result: '问题已经关闭，无需重复处理。' }
    return { item: { ...prev, resolution: input.answer ? '聊天已答：' + input.answer : '已撤回：' + input.withdrawReason }, result: '已关闭问题 ' + prev.itemId }
  }
  check(!prev || isOpen(prev), '事项已结束。')
  const title = input.title ?? prev?.title
  check(title, '新建事项请提供 title。')
  const base = { itemId: prev?.itemId ?? callId, sessionId, number: prev?.number ?? number, title, at }
  let item: Item
  if (op === 'decision') {
    if (prev && prev.kind !== 'review') throw new Error('不能把问题改成决定。')
    const old = prev as ReviewItem | undefined
    const decision = input.decision ?? old?.decision
    const reason = input.reason ?? old?.reason
    const impact = input.impact ?? old?.impact
    const context = input.context ?? old?.context
    check(context && decision && reason && impact, '决定需要 context、decision、reason、impact。')
    if (old && title === old.title && context === old.context && decision === old.decision && impact === old.impact && reason === old.reason) return { item: old, result: '决定未变 ' + old.itemId }
    item = { ...base, kind: 'review', context, decision, reason, impact, revision: callId }
  } else {
    if (prev && prev.kind !== 'ask') throw new Error('不能把决定改成问题。')
    const old = prev as AskItem | undefined
    const text = question ?? old?.question
    check(text, '新建提问请提供 question。')
    const options = (question ? input.options : old?.options) ?? []
    const multiSelect = Boolean(question ? input.multiSelect : old?.multiSelect)
    const same = old && normalizeQuestionText(text) === normalizeQuestionText(old.question) &&
      JSON.stringify(options) === JSON.stringify(old.options) && multiSelect === Boolean(old.multiSelect)
    const context = input.context ?? old?.context ?? ''
    check(old || context, '新建提问请提供 context。')
    if (same && title === old.title && context === old.context && !old.blocked) return { item: old, result: '问题版本未变 ' + old.itemId }
    item = { ...base, kind: 'ask', question: text, options, multiSelect, context, turnId, askId: same ? old.askId : callId }
  }
  const action = prev ? (versionOf(prev) === versionOf(item) ? '更新，版本不变' : '更新，新版本') : '已登记'
  return { item, result: action + ' #' + item.number + ' itemId=' + item.itemId }
}
