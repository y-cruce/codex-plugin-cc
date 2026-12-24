import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from '../plugins/activity/hooks/register.ts'
import { applyRecord, isOpen, policy, TOOL } from '../plugins/activity/hooks/record.ts'
import { newSession, emptyState, mergeInbox, put, finishTurn } from '../plugins/activity/hooks/activity.ts'
import { deriveInbox, openDetail, closeDetail, clearReadEntries } from '../plugins/activity/hooks/model.ts'
import { deliver, retry, submit } from '../plugins/activity/hooks/store.ts'

const question = '保留旧接口吗？'
const ask = { op: 'ask', title: '兼容性', question, context: '删旧接口前要定', options: [{label:'保留', recommended:true}, {label:'移除'}] }
const decision = { op:'decision', title:'兼容期', context:'旧接口还有调用方', decision:'保留两周', reason:'按已有迁移约定', impact:'推迟移除日期' }
const { context: _, ...noContext } = decision
const record = (items, input, callId = 'v1') => applyRecord(items, input, 'A', 't1', callId, 1, 10).item

test('同题保留 ID，问题和选项变化才变更版本，模型不能代替用户过目', () => {
  const first = record([], ask)
  for (const input of [{itemId:'v1', context:'新背景'}, {...ask, question:' 保留旧接口吗?' }]) {
    const same = record([first], {op:'ask', ...input}, 'v2')
    assert.equal(same.itemId, first.itemId)
    assert.equal(same.askId, first.askId)
    assert.deepEqual(same.options, first.options)
  }
  const updated = record([first], {op:'ask', itemId:'v1', question}, 'v2')
  assert.equal(updated.askId,'v2')
  assert.deepEqual(updated.options,[])
  assert.equal(record([first], {...ask, multiSelect:true}, 'v3').askId,'v3')
  for (const arg of [{answer:'保留'}, {withdrawReason:'已取消'}]) {
    assert.equal(isOpen(record([updated], {op:'resolve', itemId:'v1', ...arg})),false)
  }
  const review = record([], decision, 'd1')
  for (const wrong of [
    {op:'resolve', itemId:'d1', answer:'好'}, {op:'resolve', itemId:'v1'}, {op:'resolve', itemId:'v1', answer:'好', withdrawReason:'取消'},
    {op:'resolve', itemId:'找不到', answer:'好'}, {op:'ask',itemId:'v1', options:ask.options},
    {...ask,question:'问\n题？'}, {...ask,question:'问'.repeat(140)+'？'},
    {...ask,options:[...ask.options,{label:'再等',recommended:true}]}, {...decision,reason:''}, noContext, {op:'ask',title:'缺背景',question:'缺背景吗？'}
  ]) assert.throws(()=>record([first,review], wrong))
  assert.equal(record([],{op:'ask',title:'边界',context:'边界',question:'问'.repeat(139)+'？'}).options.length,0)
})

function host() {
  const state = new Map(), version = new Map(), submitted = []
  return {
    submitted, state,
    store: {
      async get(k, opts) {
        const value=structuredClone(state.get(k))
        return opts?.isVersioned ? {value,version:version.get(k)??0}: value
      },
      async set(k,v,opts) {
        const n=version.get(k)??0
        if (opts && opts.ifVersion!==n) return {isSet:false}
        state.set(k,structuredClone(v)); version.set(k,n+1)
        return {isSet:true}
      },
      async delete(k) { state.delete(k); version.delete(k) },
      async keys() {return [...state.keys()]}
    },
    session:{id:async()=>'A',root:async()=>'/demo',surfaces:async()=>['desktop'],info:async()=>({})},
    process:{run:async()=>({exitCode:2})}, command:{register:async()=>{}}, clock:{every(){}},
    tool:{register:async()=>{}}, ui:{invalidate(){},toast(){},log(){}},
    prompt:{submit:async prompt => { submitted.push(prompt); return {text:prompt.text} }},
  }
}

test('Desktop 预热后绑定正式目录、名称和来源，重载修正已存记录且不改轮次', async () => {
  const $ = host()
  const start = async name => {
    const { register } = await import('../plugins/activity/hooks/register.ts?' + name)
    const hooks = new Map()
    register((event, match, fn) => hooks.set(event, fn ?? match))
    const fire = (event, e = {}) => hooks.get(event)($, e, async value => value)
    await fire('session.start')
    return fire
  }
  $.session.root = async () => '/home/u/.claude/spares/spare-123'
  $.session.surfaces = async () => []
  const fire = await start('spare')
  const session = () => $.state.get('s:A').session
  assert.equal(session().surface, 'cli')
  $.session.surfaces = async () => ['desktop']
  const info = { title: '问题修复', cwd: '/workspace/order-space', token: 'demo' }
  $.process.run = async () => ({exitCode: 0, stdout: JSON.stringify(info)})
  const expected = ['order-space', info.cwd, info.title, 'desktop']
  const identity = () => [session().projectName, session().projectRoot, session().title, session().surface]
  const e = { text: '核对进度', turnId: 't1' }
  await fire('session.append', {door: 'prompt', origin: {kind: 'composer'}, message: {type: 'user'}})
  await fire('turn.start', e)
  assert.equal(session().turnsTotal, 0)
  await fire('turn.complete', {...e, reason: 'answer', answer: '核对完成'})
  assert.deepEqual(identity(), expected)
  const original = structuredClone(session().turns)
  Object.assign(session(), {projectName: 'spare-123', projectRoot: await $.session.root(), title: 'A', surface: 'cli'})
  await start('resume')
  assert.deepEqual(identity(), expected)
  assert.deepEqual(session().turns, original)

  // An inactive spare can only be repaired by another session opening Activity.
  const old = newSession('B', await $.session.root(), 'B', false, 2)
  finishTurn(old, {turnId: 'old', reason: 'answer', answer: '已核对'}, {}, false, 0, Date.now(), {prompt: '检查结果'})
  await $.store.set('s:B', old)
  $.ui.open = async () => ({isPlaced: true})
  $.process.run = async argv => ({exitCode: 0, stdout: JSON.stringify(
    argv.at(-1) === 'B' ? {...info, title:'另一个会话', cwd:'/workspace/other'} : info)})
  const viewer = await start('viewer')
  await viewer('command.run', {command: 'activity'})
  const repaired = $.state.get('s:B').session
  assert.deepEqual([repaired.projectName, repaired.title, repaired.surface], ['other', '另一个会话', 'desktop'])
  assert.deepEqual(repaired.turns, old.session.turns)
  assert.deepEqual(identity(), expected)
})

test('打开会话在目标 Desktop 延续原详情和列表位置，同会话与普通切换不重开', async () => {
  const $ = host()
  const source = newSession('B', '/demo', '目标', true, 1)
  put(source, applyRecord([], decision, 'B', 't1', 'd', 2, Date.now()).item)
  finishTurn(source, {turnId:'t1', reason:'answer', answer:'另有结果'}, {}, false, 0, Date.now(), {prompt:'进度'})
  await $.store.set('s:B', source)
  const opened = [], jumps = [], buttons = new Map()
  $.process.run = async args => {
    if (args.includes('--click')) jumps.push(args.at(-1))
    return {exitCode:0, stdout:JSON.stringify({title:args.at(-1), token:args.at(-1)})}
  }
  $.ui.open = async pane => { opened.push(pane.id); return {isPlaced:true} }
  $.ui.scroll = async () => {}
  $.ui.resolve = () => ({Box: p=>p, Text: p=>p, Button: p=>{ buttons.set(p.key,p.onPress); return p }})
  async function session(id) {
    const { register } = await import('../plugins/activity/hooks/register.ts?jump-' + id)
    const hooks = new Map()
    const api = {...$, session:{...$.session, id:async()=>id}}
    register((name, match, fn) => hooks.set(match.component || name, fn ?? match))
    const fire = (name, e={}) => hooks.get(name)?.(api, e, async v=>v)
    await fire('session.start')
    const press = async key => {
      buttons.clear()
      await fire('Pane', {props:{}})
      assert.ok(buttons.has(key), key)
      await buttons.get(key)()
    }
    return {fire,press}
  }
  const a = await session('A'), b = await session('B')
  await a.press('act_tab_review')
  await a.fire('ui.scroll', {origin:{kind:'person'},offset:12})
  await a.press('act_row_review:d')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok($.state.get('s:B').items.find(i => i.itemId === 'd').reviewedAt, '打开决定即算过目')
  assert.match(JSON.stringify(await a.fire('Pane', {props:{}})), /保留两周/, '过目后仍显示决定内容')
  await a.fire('ui.scroll', {origin:{kind:'person'},offset:4})
  await a.press('act_open_session_review:d')
  const marks = structuredClone($.state.get('marks'))
  const attach = () => b.fire('session.attach', {surface:'desktop'})
  await attach()
  assert.deepEqual(opened,['activity'])
  assert.equal((await b.fire('ui.scroll', {origin:{kind:'plugin'}})).offset,4)
  await b.press('act_open_session_review:d')
  assert.deepEqual(jumps,['B'])
  await b.press('act_detail_back')
  assert.equal((await b.fire('ui.scroll', {origin:{kind:'plugin'}})).offset,12)
  await b.press('act_row_review:d')
  assert.ok(!buttons.has('act_row_turn:B'), '返回待过目筛选')
  await attach()
  assert.deepEqual(opened,['activity'])
  assert.deepEqual($.state.get('marks'),marks)
  assert.equal($.submitted.length,0)

  const bridge = $.process.run
  $.process.run = args => args.includes('--click') ? {exitCode:1} : bridge(args)
  await a.press('act_open_session_review:d')
  await attach()
  assert.deepEqual(opened,['activity'], '跳转失败后手动进入目标会话不会抢回面板')
})

test('Desktop 首次提交只生成草稿并聚焦发送，确认后正文和事项说明分开发送', async () => {
  const $ = host()
  const source = newSession('A','/demo','点验',true,1)
  put(source,record([], {op:'ask',title:'布局',context:'改版',question:'选哪种布局？'}))
  await $.store.set('s:A', source)
  const {register} = await import('../plugins/activity/hooks/register.ts?draft')
  const hooks = new Map(), buttons = new Map()
  let input, focus, tick
  $.clock.every = (_, fn) => { tick = fn }
  const notes = []
  register((name, match, fn) => hooks.set(match.component || name, fn ?? match))
  const fire = (name,e={}) => hooks.get(name)($,e,async v=>v)
  const draw = async () => fire('Pane', {surface:'desktop',props:{}})
  $.ui.scroll = async () => {}
  $.ui.focus = async p=>{ focus=p }
  $.ui.resolve = () => ({Box:p=>p, Text:p=>p, Input:p=>input=p, Button:p=>{ buttons.set(p.key,p); return p }})
  $.session.append = async ({message}) => { notes.push(message.content[0].text); return {} }
  $.prompt.submit = async p => {
    $.submitted.push(p)
    await fire('session.append',{door:'prompt',origin:{kind:'plugin',name:'activity',asUser:p.asUser},
      message:{type:'user',content:[{type:'text',text:p.text}]}})
    return {text:p.text}
  }
  await fire('session.start')
  await draw()
  buttons.get('act_row_ask:v1').onPress()
  await draw()
  buttons.get('act_free_reply_ask:v1').onPress()
  await draw()
  input.onSubmit('紧凑列表')
  assert.equal($.submitted.length,0)
  assert.deepEqual(focus,{requestId:'activity',key:'act_draft_send_ask:v1'})
  await draw()
  const send = buttons.get(focus.key)
  assert.equal(send.label,'发送 ↵')
  await send.onPress()
  await new Promise(setImmediate)
  for (const step of ['发送中', '已回复']) {
    const page = JSON.stringify(await draw())
    for (const text of [step, '改版', '选哪种布局？', '你的回复：紧凑列表']) assert.ok(page.includes(text), step + ' 缺少 ' + text)
    tick()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  assert.equal($.submitted.length,1)
  const [reply] = $.submitted
  assert.equal(reply.text,'紧凑列表')
  assert.equal(reply.asUser,true)
  assert.equal(notes.length,1)
  assert.match(notes[0],/#1.*选哪种布局/)
  assert.equal($.state.get('s:A').items[0].reply.answer,reply.text)
})

test('另一个问题的回复、无关回合与等待结束不撤待答；拒收可重试，过期和已结算版本不再投递', async () => {
  const $ = host()
  const d = newSession('A','/demo','样例',true,1)
  put(d,record([],ask))
  const completed = id => ({reason:'answer',turnId:id,answer:'本轮结束'})
  finishTurn(d,completed('t1'),{blocked:true,ask:question},true,2,15)
  assert.equal(d.items.length,1)
  finishTurn(d,completed('t2'),{blocked:true,ask:'什么颜色？',actions:[{label:'蓝'},{action:'command',label:'打开'}]},false,3,16)
  finishTurn(d,completed('t3'),{},false,4,17)
  const second=d.items[0]
  assert.deepEqual(second.options,[{label:'蓝'}])
  await $.store.set('s:A',d)
  const get = () => $.state.get('s:A')
  const reply = () => [...$.state].find(([k])=>k.startsWith('reply:'))?.[1]
  await submit($,'B',second,'t2','蓝','option')
  await assert.rejects(submit($,'A', second,'t2','绿','draft'),/已有回复/)
  const pending = reply()
  await deliver($,pending)
  await deliver($,pending)
  assert.equal($.submitted.length,1)
  assert.equal($.submitted[0].wait,false)
  assert.equal($.submitted[0].consent,undefined)
  assert.equal($.submitted[0].text,`蓝\n回复 #${second.number}「什么颜色？」`)
  assert.equal(deriveInbox(mergeInbox(emptyState(),[get()],{},[],false,18)).counts.todo,1)
  assert.equal(record(get().items,{op:'resolve',itemId:second.itemId,answer:'蓝'}),get().items[0])
  const first = get().items[1]
  await submit($,'B',first,'v1','保留','option')
  const next=record(get().items,{op:'ask',itemId:'v1',question:'移除旧接口吗？'},'v2')
  put(get(),next)
  await deliver($,reply())
  assert.equal($.submitted.length,1)
  assert.equal(reply(),undefined)
  assert.equal(get().items[0].supersededReplies[0].answer,'保留')
  const accept=$.prompt.submit
  $.prompt.submit=async()=>({drop:'未送达'})
  await submit($,'A',next,'v2','稍后','draft')
  await new Promise(setImmediate)
  assert.equal(reply().deliveryStatus,'pending_retry')
  assert.equal(isOpen(get().items[0]),true)
  let resume
  $.prompt.submit = prompt => new Promise(resolve => { resume = () => resolve(accept(prompt)) })
  await retry($,'A',{...next,reply:reply()})
  assert.equal(reply().deliveryStatus,'sending')
  assert.equal(isOpen(get().items[0]),true)
  resume()
  await new Promise(setImmediate)
  assert.equal(reply(),undefined)
  assert.equal($.submitted.at(-1).asUser,true)
  assert.equal($.submitted.at(-1).text,'稍后')
  assert.equal(isOpen(get().items[0]),false)
})

test('面板只列近三天的对话和失败回合，未结事项不受限', () => {
  const DAY = 86400_000, now = 10 * DAY
  const d = newSession('A','/demo','样例',true,1)
  put(d,record([],ask))
  const finish = (turnId, reason, at) => finishTurn(d,{turnId,reason,answer:'完成'},{},false,2,at,{prompt:'检查'})
  const keys = () => deriveInbox(mergeInbox(emptyState(),[d],{},[],false,now)).allEntries.map(i => i.key).sort()
  finish('t1','answer',now - 4 * DAY)
  finish('t2','error',now - 4 * DAY)
  assert.deepEqual(keys(),['ask:v1'])
  finish('t3','answer',now - 2 * DAY)
  finish('t4','error',now - 2 * DAY)
  assert.deepEqual(keys(),['ask:v1','failed:t4','turn:A'])
  assert.equal(mergeInbox(emptyState(),[d],{},[],false,now).sessions.A.turnsTotal,1)
})

test('本会话正忙时面板回复插进当前轮，不等回合结束', async () => {
  const $ = host()
  $.session.info = async () => ({ state: { status: 'busy' } })
  const d = newSession('A','/demo','样例',true,1)
  put(d,record([],ask))
  await $.store.set('s:A',d)
  await submit($,'A',d.items[0],'v1','保留','option')
  await new Promise(setImmediate)
  const [reply] = $.submitted
  assert.equal(reply.wait,false)
  assert.equal(reply.consent,undefined)
  assert.equal(reply.asUser,undefined)
  assert.match(reply.text,/^保留\n回复 #1/)
})

test('Desktop 消息右键静默打开活动，输入框上方保留其他插件的内容', async () => {
  const {register} = await import('../plugins/activity/hooks/register.ts?menu')
  const hooks = new Map(), $ = host(), opened = []
  register((name, match, fn) => hooks.set(match.component || name, fn ?? match))
  $.ui.resolve = () => ({Button:p=>p,Box:p=>p})
  $.ui.open = async p=>{ opened.push(p) }
  const source = newSession('A','/demo','点验',true,1)
  put(source,record([],ask))
  await $.store.set('s:A',source)
  await hooks.get('session.start')($,{},async e=>e)
  const desktop = {surface:'desktop',props:{}}
  const other = {plugin:'heads-up'}
  assert.equal(await hooks.get('AbovePrompt')($,desktop,()=>other),other)
  assert.ok(!hooks.has('AbovePromptList'))
  const menu = hooks.get('ContextMenu')($,desktop)
  assert.equal(menu.label,'活动 · 1 待处理')
  await menu.onPress()
  assert.deepEqual(opened.map(p=>[p.id,p.focus]),[['activity',true]])
  assert.equal($.submitted.length,0)
})

test('用户发言留一轮，插件唤起的新答复覆盖原结果，同一轮只算一条未读，工作回合单计', async t => {
  const { register } = await import('../plugins/activity/hooks/register.ts?rounds')
  let seq = 0
  t.mock.method(Date, 'now', () => 100000 + 100 * seq)
  const $ = host(), hooks = new Map()
  register((name, match, fn) => hooks.set(name + (match.tool ?? ''), fn ?? match))
  const fire = (name, e = {}) => hooks.get(name)($, e, async x => x)
  await fire('session.start')
  const ledger = () => $.state.get('s:A')
  const read = (state = emptyState()) => mergeInbox(state, [ledger()], state.marks, [], false, Date.now())
  const unread = state => deriveInbox(state).allEntries.filter(entry => !entry.read).length
  const person = { kind: 'composer' }
  const codex = { kind: 'plugin', name: 'codex' }
  async function run(origin, text, answer, tool, reason = 'answer') {
    const turnId = 't' + (++seq)
    await fire('prompt.submit', { origin, text })
    await fire('session.append', { door: 'prompt', origin, message: { type: 'user', content: [{type: 'text', text}] } })
    await fire('turn.start', { turnId, text })
    if (tool) await fire('tool.call', typeof tool === 'string' ? { tool } : tool)
    await fire('turn.complete', { turnId, reason, answer })
  }
  await run({kind:'task-notification'}, '启动通知', '已加载')
  assert.equal(ledger().times.length, 0)
  await run(person, '如何核对日报？', '开始检查', 'Read')
  const first = ledger().times[0]
  let seen = closeDetail(openDetail(read(), 'turn:A', first))
  const cleared = clearReadEntries(seen, first)
  await run(codex, '普通通知', '')
  assert.equal(unread(read(seen)), 0)
  assert.equal(deriveInbox(read(cleared)).counts.all, 0)
  await run(codex, 'job=a · director.notified: 正在检查', '正在核对数据', 'Read')
  assert.equal(ledger().work, 2)
  assert.deepEqual(ledger().times, [Date.now()])
  const progress = read(seen)
  assert.equal(unread(progress), 1)
  assert.equal(unread(read(cleared)), 1)
  assert.equal(progress.sessions.A.turns[0].title, '如何核对日报？')
  assert.equal(progress.sessions.A.turns[0].summary, '正在核对数据')
  await run({kind:'channel', server:'plugin:codex:director'}, '收到结果', '两列日期一致',
    {tool:'mcp__ccd_turn__wrap_up', recap:'核对日报'})
  const updated = read(seen)
  assert.equal(updated.sessions.A.turnsTotal, 1)
  assert.equal(updated.sessions.A.turnsUnread, 1)
  assert.equal(updated.sessions.A.turns[0].turnId, 't2')
  assert.equal(updated.sessions.A.turns[0].summary, '两列日期一致')
  seen = closeDetail(openDetail(updated, 'turn:A', Date.now()))
  assert.equal(unread(seen), 0)
  await run({kind:'plugin',name:'other'}, '无特殊标记', '又检查了第二行')
  assert.equal(read(seen).sessions.A.turnsUnread, 1)
  assert.equal(ledger().session.turns[0].summary, '又检查了第二行')
  await fire('turn.complete', {turnId: 't' + seq, reason: 'answer', answer: '同一事件重放'})
  assert.equal(ledger().session.turns[0].summary, '又检查了第二行')
  await run({kind:'bridge'}, '请按线路汇总', '按线路共 3 条')
  await run(codex, '进度', '回合出错', null, 'error')
  assert.equal(ledger().failures.length, 1)
  assert.equal(ledger().times.length, 2)
  assert.equal(ledger().session.turns[0].title, '请按线路汇总')
  await run(person, '只派发差异核查', '', 'mcp__codex__dispatch')
  assert.equal(ledger().times.length, 2)
  const requestId = ledger().lastTurn
  await run(codex, '任务回报', '没有差异')
  assert.equal(ledger().times.length, 3)
  assert.equal(ledger().session.turns[0].turnId, requestId)
  assert.equal(ledger().session.turns[0].title, '只派发差异核查')
  assert.equal(ledger().session.turns[1].summary, '按线路共 3 条')
})

test('实际注册的钩子只向主会话开放工具，合并定期提醒，压缩仅成功后恢复全部未结 ID',async()=>{
  const $=host(), hooks=new Map()
  register((name,match,fn)=>{
    hooks.set(name+(match.tool??''),fn??match)
  })
  const call=(name,e={},next=async x=>x)=>hooks.get(name)($,e,next)
  const user = {text:'继续',origin:{kind:'composer'}}
  await call('session.start')
  const original={sections:[{id:'system',scope:'shared',text:'原有规则'}]}
  const compose=(tools,traits=[])=>call('prompt.compose',{tools,traits},async()=>original)
  assert.deepEqual((await compose([TOOL])).sections,[...original.sections,{id:'activity:policy',scope:'session',text:policy}])
  assert.equal(await compose([]),original)
  assert.equal(await compose([TOOL],['teammate']),original)
  assert.equal((await call('tool.offer'+TOOL,{agentId:'child'})).isOffered,false)
  assert.ok((await call('tool.call'+TOOL,{agentId:'child',...ask})).deny)
  for(let i=0;i<6;i++){
    const arg={...ask,question:'问题'+i+'？',tool:TOOL,tool_use_id:'id'+i}
    assert.ok((await call('tool.call'+TOOL,arg)).result)
  }
  const seq=$.state.get('sequence')
  await call('tool.call'+TOOL,{...ask,question:'问题1？',tool:TOOL,tool_use_id:'duplicate'})
  assert.equal($.state.get('sequence'),seq)
  await call('tool.call',{tool:'Bash',description:'删除临时目录',command:'rm -rf .tmp/x'},async e=>{
    await call('session.state',{status:'waiting',waitingFor:'permission prompt'})
    return e
  })
  assert.equal($.state.get('s:A').session.waiting.summary,'等待权限确认：Bash')
  assert.equal($.state.get('s:A').session.waiting.detail,'删除临时目录\nrm -rf .tmp/x\n请到原会话处理。')
  await call('session.state',{status:'idle'})
  assert.equal($.state.get('s:A').session.waiting,null)
  assert.equal($.state.get('s:A').items.filter(isOpen).length,6)
  const count=out=>out.context?.[0]?.match(/id[0-5] #/g)?.length
  const first=await call('prompt.submit',user)
  assert.equal(count(first),5)
  assert.match(first.context[0],/id5 #[^\n]*问题5？/)
  assert.match(first.context[0],/id1 #[^\n]*问题1？/)
  assert.equal((await call('prompt.submit',user)).context,undefined)
  const turn=async (id,tool,opts={})=>{
    await call('turn.start',{turnId:id,...opts})
    await call('tool.call',{tool,...opts})
    await call('turn.complete',{turnId:id,reason:'answer',answer:'好',...opts})
  }
  await turn('child','Read',{agentId:'x'})
  await turn('status','mcp__codex__status')
  await turn('notification','mcp__ccd_turn__wrap_up')
  for(let i=0;i<4;i++) await turn('work'+i,'Read')
  assert.equal((await call('prompt.submit',user)).context,undefined)
  await turn('work4','Edit')
  await call('tool.call'+TOOL,{tool:TOOL,op:'resolve',itemId:'id4',answer:'明确回答'})
  const reminder=await call('prompt.submit',user)
  assert.equal(reminder.context.length,1)
  assert.match(reminder.context[0],/请补登/)
  assert.doesNotMatch(reminder.context[0],/id4 #/)
  assert.equal((await call('prompt.submit',user)).context,undefined)
  await call('tool.call'+TOOL,{tool:TOOL,tool_use_id:'id6',...decision})
  const compact=(trigger,reply,agentId)=>call('session.compact',{trigger,agentId},async()=>reply)
  for(const [trigger,out,child] of [['precompute',{messages:[]}],['manual',{skip:'跳过'}],['auto',{messages:[]},'child']]) {
    assert.equal(await compact(trigger,out,child),out)
  }
  const result=await compact('manual',{messages:[]})
  assert.equal(result.messages.length,1)
  assert.equal(result.messages[0].text.match(/id\d #/g).length,6)
  assert.doesNotMatch(result.messages[0].text,/id4 #/)
  assert.equal((await call('prompt.submit',user)).context,undefined)
})
