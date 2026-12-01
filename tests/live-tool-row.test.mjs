import assert from 'node:assert/strict';
import { describe, test, tier, fixture, row, resultRow, world, textOf, hint, rowsOf, terminalOutput } from './fixtures/live-tool-row.mjs';
import { followOf } from '../plugins/codex/hooks/live-tool-row/command.ts';
import { refresh } from '../plugins/codex/hooks/live-tool-row/register.ts';
import { terminalOf, cellWidth, duration, elapsed, shortPath, tailLimit, tokens, waiting } from '../plugins/codex/hooks/live-tool-row/format.ts';
import { clip, liveTree, PANE_USER_PREFIX, statusText } from '../plugins/codex/hooks/live-tool-row/view.ts';
import { markdown } from '../plugins/codex/hooks/live-tool-row/markdown.ts';
import { paneBody } from '../plugins/codex/hooks/task-pane/pane.ts';

import { normalizeCodexEvent as normalizeJobEvent } from "../plugins/codex/scripts/lib/executors/codex-event-adapter.mjs";
import { createLiveView, applyJobEvent } from "../plugins/codex/scripts/lib/job-event-model.mjs";

tier('user');
describe('live ToolUse row', () => {
  test('keeps each queued director message on one compact row below the active trace', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.thinkingSince = data.startedAt;
    data.tail = [{ seq: '1', at: data.startedAt, type: 'message.completed', text: 'assistant: Current answer' }];
    const first = `Queued first\n${'完整正文'.repeat(350)}`;
    const fromPane = `${PANE_USER_PREFIX}\nQueued from pane`;
    data.queuedPrompts = [{ seq: '2', text: first }, { seq: '3', text: 'Queued second' }, { seq: '4', text: fromPane }];
    for (const maxTail of [undefined, 200]) {
      const tree = liveTree($.ui.resolve(row()), data, 80, Date.parse(data.startedAt), 48, undefined, maxTail);
      const text = textOf(tree);
      const rows = rowsOf(tree);
      const queued = rows.filter(node => /^◆ ↓ (?:Director|User) message · queued/.test(textOf(node)));
      assert.equal(queued.length, 3);
      assert.deepEqual(rows.slice(-3), queued, 'queue entries have no blank rows between them');
      for (const node of queued) {
        assert.equal(node.type, 'Text');
        assert.equal(node.props.wrap, 'truncate-end');
        assert.doesNotMatch(textOf(node), /[\r\n]/);
        assert.ok(cellWidth(textOf(node)) <= 78);
      }
      assert.ok(textOf(queued[0]).endsWith('…'));
      assert.ok(textOf(queued[1]).endsWith('Queued second'));
      assert.equal(textOf(queued[2]), '◆ ↓ User message · queued: Queued from pane');
      assert.equal(data.queuedPrompts[0].text, first, 'the complete message remains available when execution starts');
      assert.equal(data.queuedPrompts[2].text, fromPane);
      assert.ok(text.indexOf('Current answer') < text.indexOf('Thinking'));
      assert.ok(text.indexOf('Thinking') < text.indexOf('Queued first'));
      assert.ok(text.indexOf('Queued first') < text.indexOf('Queued second'));
      assert.ok(text.indexOf('Queued second') < text.indexOf('Queued from pane'));
      assert.equal((text.match(/◆ ↓ Director message · queued/g) ?? []).length, 2);
      assert.doesNotMatch(text, /From user via tasks pane/);
    }
  });
  test('shows context compaction once in the trace and in the prompt hint until it ends', ($, on) => {
    world($, on);
    const data = fixture();
    data.compactingSince = data.startedAt;
    data.thinkingSince = data.startedAt;
    const now = Date.parse(data.startedAt) + 180000;
    const ui = { ...$.ui.resolve(row()), Button: props => ({ type: 'Button', props, children: props.children ?? [props.label] }) };
    const draw = result => textOf(liveTree(ui, data, 160, now, 48, result));
    assert.match(draw(), /● Compacting context · 3m…/);
    assert.doesNotMatch(draw(), /Thinking|no progress/);
    assert.match(statusText([data], now), /Compacting context 3m/);
    const pane = () => textOf(paneBody(ui, [data], 160, 30, now, null, () => {}));
    assert.match(pane(), /1 fixture task[\s\S]* · running/);
    assert.equal((draw().match(/Compacting context/g) ?? []).length, 1);
    assert.equal((pane().match(/Compacting context/g) ?? []).length, 1);
    data.label = 'context-heavy task '.repeat(8);
    const taskLine = paneBody(ui, [data], 60, 30, now, null, () => {}).children[1].children[0];
    assert.ok(cellWidth(textOf(taskLine)) <= 58, 'reserves terminal cells for the state label');
    data.label = 'fixture task';
    assert.doesNotMatch(draw({ kind: 'DONE' }), /Compacting context/);
    data.status = 'completed'; data.endedAt = data.startedAt;
    assert.doesNotMatch(pane(), /Compacting context/);
    data.status = 'running'; data.endedAt = null; data.compactingSince = null;
    assert.doesNotMatch(draw(), /Compacting context/);
    assert.doesNotMatch(statusText([data], now), /Compacting context/);
    assert.match(pane(), /1 fixture task[\s\S]* · running/);
  });
  test('distinguishes director replies from executor notifications in inline and full traces', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    const answer = 'color: Blue\nKeep the existing theme.';
    const notification = 'Read-only SQL is ready.\n' + 'Complete notification text. '.repeat(20);
    data.tail = [
      { type: 'question.resolved', text: 'director → answer delivered request=1', answer },
      { type: 'director.notified', text: `notify_director: ${notification}` },
      { type: 'message.completed', text: 'assistant: Ordinary executor message.' },
    ].map((event, index) => ({ ...event, seq: String(index + 1), at: data.startedAt }));
    const controlText = `${'补充背景核对🙂'.repeat(50)}\n完整结尾 orderFreightCost`;
    const userText = '请先只跑这两个单测\n不要提交';
    for (const [seq, interrupt, message] of [
      ['4', false, controlText],
      ['5', true, controlText],
      ['6', false, `${PANE_USER_PREFIX}\n${userText}`],
      ['7', true, `${PANE_USER_PREFIX}\n${userText}`],
    ]) {
      const control = normalizeJobEvent({ method: 'companion/control-message', params: {
        threadId: 'thread-1', turnId: 'turn-1', message, interrupt, status: 'accepted',
      } }, { id: data.jobId, streamId: 'stream-1' });
      control.seq = seq;
      applyJobEvent(data, control);
    }
    for (const maxTail of [undefined, 200]) {
      const nodes = rowsOf(liveTree($.ui.resolve(row()), data, 40, 0, 48, undefined, maxTail));
      for (const [title, body, indent, color] of [
        ['◆ ↓ Director reply', answer, 0, 'cyan'],
        ['◇ ↑ Executor notification', notification, 0, 'cyan'],
        ['◆ ↓ Director steer', controlText, 0, 'cyan'],
        ['◆ ↓ Director interrupt', controlText, 0, 'cyan'],
        ['◆ ↓ User steer', userText, 0, 'cyan'],
        ['◆ ↓ User interrupt', userText, 0, 'cyan'],
      ]) {
        const block = nodes.find(node => textOf(node).startsWith(title));
        assert.ok(block, title);
        assert.equal(block.props.paddingLeft, indent);
        assert.equal(block.props.width, 38);
        assert.equal(block.children[0].props.color, color);
        assert.equal(block.children[0].props.wrap, 'wrap');
        const content = block.children[1];
        assert.equal(content.props.paddingLeft, 2);
        assert.equal(content.children[0].props.color, color);
        assert.equal(content.children[0].props.wrap, 'wrap');
        assert.equal(textOf(content), body);
      }
      assert.ok(nodes.some(node => textOf(node) === '› Ordinary executor message.'));
      assert.doesNotMatch(textOf(nodes.find(node => textOf(node).startsWith('◆ ↓ Director steer'))), /director → steer:/);
    }
  });
  test('renders agy pending steer in the footer and moves steer/queue into the trace with labels', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.tail = [{ seq: '1', at: data.startedAt, type: 'message.completed', text: 'assistant: Old reply' }];
    data.queuedPrompts = [{ seq: '2', id: 'm-1', mode: 'steer', text: 'Next steer' }];
    const pendingText = textOf(liveTree($.ui.resolve(row()), data, 100, Date.parse(data.startedAt), 48, undefined, 200));
    assert.match(pendingText, /◆ ↓ Director steer · 等 agy 当前步骤结束: Next steer/);
    assert.ok(pendingText.indexOf('Old reply') < pendingText.indexOf('Next steer'));

    data.queuedPrompts = [];
    data.tail.push({ seq: '3', at: data.startedAt, type: 'control.message.updated', text: 'director → steer: Next steer' });
    data.tail.push({ seq: '4', at: data.startedAt, type: 'message.completed', text: 'assistant: New reply' });
    data.rounds = [
      { jobId: data.jobId, sessionId: null, prompt: 'First round', executorTurnIds: [], firstSeq: '1', lastSeq: '4',
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: true }, result: null, status: 'completed', startedAt: data.startedAt, endedAt: data.startedAt },
      { jobId: 'job-2', sessionId: null, prompt: 'Queued round', queued: true, executorTurnIds: [], firstSeq: '5', lastSeq: '5',
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: true }, result: null, status: 'running', startedAt: data.startedAt, endedAt: null }
    ];
    const traceText = textOf(liveTree($.ui.resolve(row()), data, 100, Date.parse(data.startedAt), 48, undefined, 200));
    assert.match(traceText, /◆ ↓ Director steer/);
    assert.match(traceText, /◆ ↓ Director queue/);
    assert.ok(traceText.indexOf('Old reply') < traceText.indexOf('◆ ↓ Director steer'));
    assert.ok(traceText.indexOf('◆ ↓ Director steer') < traceText.indexOf('New reply'));
    assert.ok(traceText.indexOf('New reply') < traceText.indexOf('◆ ↓ Director queue'));
  });
  test('renders cached rows while a final read hangs, without render I/O', async ($, on) => {
    const { state, clock } = world($, on);
    await $.ui.render(row()); await clock.settle();
    const read = Promise.withResolvers();
    const originalRead = $.fs.read;
    const originalCwd = $.session.cwd;
    const originalNow = $.clock.now;
    let inRender = true;
    $.fs.read = () => { assert.equal(inRender, false); return read.promise; };
    $.session.cwd = () => { assert.equal(inRender, false); return originalCwd(); };
    $.clock.now = () => { assert.equal(inRender, false); return originalNow(); };
    const done = row('node /tools/codex-companion.mjs observe follow task-abc123-xyz789', { isRunning: false, output: terminalOutput('DONE') });
    const first = await $.ui.render(done);
    inRender = false;
    await clock.settle();
    inRender = true;
    let timer;
    try {
      const second = await Promise.race([$.ui.render(done), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('render joined the pending final read')), 1000);
      })]);
      assert.equal(textOf(second), textOf(first));
    } finally {
      clearTimeout(timer);
      inRender = false;
      read.resolve(JSON.stringify({ ...fixture(), label: 'final snapshot' }));
      $.fs.read = originalRead;
      $.session.cwd = originalCwd;
      $.clock.now = originalNow;
    }
    await clock.settle();
    assert.match(textOf(await $.ui.render(done)), /final snapshot/);
  });
  test('temporary read failures stay in debug and retry final cards even without a new mtime', async ($, on) => {
    const { state, clock } = world($, on);
    state.text = '{broken';
    const done = row(undefined, { isRunning: false, output: terminalOutput('DONE') });
    await $.ui.render(done); await clock.settle();
    assert.doesNotMatch(textOf(await $.ui.render(done)), /unavailable|JSON|broken/);
    assert.ok(state.logs.length);
    assert.ok(state.logs.every(log => log.to === 'debug'));
    state.text = JSON.stringify({ ...fixture(), label: 'recovered final card' });
    await clock.advance(2000);
    assert.match(textOf(await $.ui.render(done)), /recovered final card/);
    assert.equal(clock.timers.size, 0);
  });
  test('keeps completed follow groups expanded and stops polling', async ($, on) => {
    const { clock, state } = world($, on);
    const seen = [];
    on('ui.render', { component: 'ToolGroup' }, (_, e) => {
      seen.push(e);
      return { type: 'Text', children: [e.props.isExpanded ? 'expanded' : 'collapsed'] };
    });
    const group = { component: 'ToolGroup', surface: 'terminal', requestId: 'group-1', props: {
      calls: [row().props, row(undefined, { tool: 'Read', tool_use_id: 'read-1' }).props], isActive: true, isExpanded: false,
    } };
    assert.equal(textOf(await $.ui.render(group)), 'expanded');
    assert.equal(seen[0].props.calls, group.props.calls);
    assert.equal(group.props.isExpanded, false);
    await $.ui.render(row());
    await clock.settle();
    const done = { ...group, props: { ...group.props, calls: group.props.calls.map(call => ({ ...call, isRunning: false })) } };
    assert.equal(textOf(await $.ui.render(done)), 'expanded');
    assert.equal(seen.at(-1).props.isExpanded, true);
    const stats = state.stats;
    await clock.advance(2000);
    assert.equal(clock.timers.size, 0);
    assert.equal(state.stats, stats);
    for (const props of [{ calls: [] }, { calls: [row('sleep 30').props] }, { calls: [row(undefined, { tool: 'Read' }).props] }, { isExpanded: true, calls: [] }]) {
      const input = { ...group, props: { ...group.props, ...props } };
      await $.ui.render(input);
      assert.equal(seen.at(-1), input);
    }
    await $.ui.render({ ...group, props: { ...group.props, calls: [{ ...row().props, tool_use_id: undefined }] } });
    assert.equal(seen.at(-1).props.isExpanded, true);
  });
  test('recognizes worker/direct follow and literal quoted or escaped paths', async ($, on) => {
    const { state } = world($, on);
    assert.equal(followOf('bash ~/.claude/codex-worker.sh follow task-abc123-xyz789').worker, true);
    // The worker script is `dispatch.sh` now and `codex-worker.sh` in an older
    // installed skill; a row drawn from either is the same row.
    assert.equal(followOf('bash ~/.claude/skills/code-director/scripts/dispatch.sh follow task-abc123-xyz789').worker, true);
    assert.equal(followOf('node "/a b/codex-companion.mjs" observe follow task-abc123-xyz789 --cwd="/work space"').cwd, '/work space');
    assert.equal(followOf('node /a\\ b/codex-companion.mjs observe follow task-abc123-xyz789').script, '/a b/codex-companion.mjs');
    assert.equal(followOf('node /a/codex-companion.mjs observe follow task-abc123-xyz789; echo --cwd /wrong').cwd, undefined);
    for (const command of [undefined, 'ls', 'observe status task-abc123-xyz789', 'node /x/codex-companion.mjs observe follow task-BAD-id']) assert.equal(followOf(command), null);
    for (const props of [{ tool: 'Read' }, { isRunning: false, isErrored: true }, { input: null }, { input: { command: 'sleep 3' } }]) {
      assert.equal(textOf(await $.ui.render(row(undefined, props))), 'native Bash row');
    }
    assert.equal(state.runs.length, 0);
  });
  test('resolves view-path once, shares jobs, and reads only changed mtime', async ($, on) => {
    const { clock, state } = world($, on);
    await $.ui.render(row());
    await clock.settle();
    assert.match(textOf(await $.ui.render(row())), /Codex · fixture task/);
    await $.ui.render(row('node /tools/codex-companion.mjs observe follow task-abc123-xyz789', { tool_use_id: 'tool-2' }));
    await clock.advance(1500);
    assert.equal(state.runs.length, 1);
    assert.deepEqual(state.runs[0].argv, ['node', '/tools/codex-companion.mjs', 'observe', 'view-path', 'task-abc123-xyz789', '--cwd', '/work']);
    assert.equal(state.reads, 1);
    assert.equal(clock.timers.size, 1);
    state.mtime++;
    state.text = JSON.stringify({ ...fixture(), label: 'updated' });
    await clock.advance(500);
    assert.equal(state.reads, 2);
    assert.match(textOf(await $.ui.render(row())), /updated/);
  });
  test('resolves worker companion, expands home and defaults cwd', async ($, on) => {
    const { clock, state } = world($, on);
    const input = row('bash ~/.claude/codex-worker.sh follow task-abc123-xyz789');
    await $.ui.render(input);
    await clock.settle();
    await $.ui.render(input);
    await clock.advance(1000);
    assert.equal(state.runs.length, 2);
    assert.deepEqual(state.runs[0].argv, ['bash', '/home/test/.claude/codex-worker.sh', 'companion']);
    assert.equal(state.runs[1].init.cwd, '/work');
    $.session.cwd = async () => '/other';
    await $.ui.render(row('node /tools/codex-companion.mjs observe follow task-new123-xyz789'));
    await clock.advance(500);
    assert.equal(state.runs.at(-1).init.cwd, '/other');
  });
  test('invalid JSON falls back to native, retains prior data, and recovers', async ($, on) => {
    const { clock, state } = world($, on);
    const previous = fixture();
    const job = { follow: followOf(row().props.input.command), path: Promise.resolve('/jobs/live-view.json'), data: previous, mtime: 0, error: '' };
    state.text = '{broken';
    await refresh($, job);
    assert.equal(job.data, previous);
    assert.ok(job.error);
    await $.ui.render(row());
    await clock.settle();
    const text = textOf(await $.ui.render(row()));
    assert.equal(text, 'native Bash row');
    const reads = state.reads;
    await clock.advance(1000);
    assert.ok(state.reads > reads);
    state.text = JSON.stringify(fixture());
    await clock.advance(500);
    assert.match(textOf(await $.ui.render(row())), /Codex · fixture task/);
    state.missing = true;
    await clock.advance(500);
    assert.match(textOf(await $.ui.render(row())), /Codex · fixture task/);
    state.missing = false;
    await clock.advance(500);
    assert.match(textOf(await $.ui.render(row())), /Codex · fixture task/);
  });
  test('retries a failed view-path lookup after a few polls instead of caching it', async ($, on) => {
    const { clock, state } = world($, on);
    state.unknown = true;
    await $.ui.render(row());
    await clock.settle();
    assert.equal(textOf(await $.ui.render(row())), 'native Bash row');
    const runs = state.runs.length;
    await clock.advance(1500);
    assert.equal(state.runs.length, runs);
    state.unknown = false;
    await clock.advance(1000);
    assert.ok(state.runs.length > runs);
    assert.match(textOf(await $.ui.render(row())), /Codex · fixture task/);
  });
  test('ending the final row cancels polling; lookup remains cached', async ($, on) => {
    const { clock, state } = world($, on);
    await $.ui.render(row());
    await clock.settle();
    await $.ui.render(row(undefined, { tool_use_id: 'tool-2' }));
    assert.match(textOf(await $.ui.render(row(undefined, { isRunning: false, output: terminalOutput('DONE') }))), /Codex · fixture task/);
    assert.equal(clock.timers.size, 1);
    await $.ui.render(row(undefined, { tool_use_id: 'tool-2', isRunning: false, isInterrupted: true }));
    await clock.settle();
    const stats = state.stats;
    await clock.advance(3000);
    assert.equal(clock.timers.size, 0);
    assert.equal(state.stats, stats);
    await $.ui.render(row());
    await clock.settle();
    assert.equal(state.runs.length, 1);
  });
  test('elapsed redraw is once per second and shared across many rows', async ($, on) => {
    const { clock, state } = world($, on);
    for (let n = 0; n < 20; n++) await $.ui.render(row(undefined, { tool_use_id: `tool-${n}` }));
    await clock.settle();
    state.invalidations.length = 0;
    await clock.advance(3000);
    assert.equal(state.invalidations.length, 3);
    assert.ok(state.invalidations.every(call => call.event === 'ui.render'));
    assert.match(textOf(await $.ui.render(row())), /3s/);
  });
  test('bounds non-prose cells, keeps newest tail and displays unknown file counts', async ($, on) => {
    world($, on);
    const data = fixture();
    const long = '中文😀🧑‍💻e\u0301\u001b\t'.repeat(150);
    data.label = long;
    data.activeCommands = Array.from({ length: 5 }, () => ({ ...data.activeCommands[0], command: long }));
    data.pendingQuestion = { requestId: 'q', text: long, openedAt: data.startedAt, expiresAt: null };
    data.lastMessage.text = `${long}\n${long}\n${long}\nnot shown`;
    data.tail = Array.from({ length: 200 }, (_, n) => ({ seq: `${n}`, text: `event-${n} ${long}` }));
    for (const columns of [1, 2, 9, 40, 120]) {
      const tree = liveTree($.ui.resolve(row()), data, columns, Date.parse(data.startedAt) + 1000);
      const lines = textOf(tree).split('\n');
      assert.equal(rowsOf(tree).length, 24);
      // Independently count conservative code-point cells; combining marks
      // have zero physical width, emoji/CJK two. No raw controls can survive.
      // Prose rows wrap instead of being cut, so only truncated rows are measured.
      for (const node of rowsOf(tree)) {
        const line = textOf(node);
        assert.equal(/[\p{Cc}\p{Cf}]/u.test(line.replaceAll('\n', '')), false);
        if (['wrap', 'truncate-middle'].includes(node.props?.wrap)) continue;
        const cells = Array.from(line).reduce((sum, char) => sum + (/\p{Mark}/u.test(char) ? 0 : /[\p{Extended_Pictographic}\p{Script=Han}]/u.test(char) ? 2 : 1), 0);
        const available = node === rowsOf(tree)[0] ? columns : Math.max(1, columns - 2);
        assert.ok(cells <= available, `${cells} > ${available}: ${line}`);
      }
      if (columns === 120) {
        assert.match(lines.at(-1), /event-199/);
        assert.equal(rowsOf(tree)[0].children[1].props.bold, true);
        assert.equal(rowsOf(tree)[0].children[2].props.color, 'cyan');
      }
    }
    data.files[0].additions = null;
    assert.equal(textOf(liveTree($.ui.resolve(row()), data, 120, 0)).includes('(+? −1)'), true);
    data.files = [];
    assert.equal(textOf(liveTree($.ui.resolve(row()), data, 120, 0)).includes('files:'), false);
  });
  test('prose rows wrap whole; the newest assistant row shows the full lastMessage; commands stay one line', async ($, on) => {
    world($, on);
    const data = fixture();
    const paragraph = 'first line\nsecond line that is quite a bit longer than forty columns\tend\u001b';
    data.lastMessage = { kind: 'assistant', text: paragraph, at: data.startedAt };
    data.tail = [
      { seq: '1', at: data.startedAt, type: 'command.completed', text: `$ ${'x'.repeat(100)}`, exitCode: 0, durationMs: 1200 },
      { seq: '2', at: data.startedAt, type: 'message.completed', text: 'assistant: first line second line…' },
      { seq: '3', at: data.startedAt, type: 'reasoning.completed', text: 'reasoning: older thought' },
    ];
    const tree = liveTree($.ui.resolve(row()), data, 40, 0, undefined, undefined, 200);
    const rows = rowsOf(tree).map(node => ({ text: textOf(node), wrap: node.props?.wrap }));
    const command = rows.find(r => r.text === '● Ran 1 shell command');
    assert.equal(command.wrap, 'truncate-end');
    const message = rows.find(r => r.text.startsWith('›'));
    assert.equal(rowsOf(tree).find(node => textOf(node).startsWith('›')).children[1].children[0].type, 'Markdown');
    assert.equal(message.text, '› first line\nsecond line that is quite a bit longer than forty columns end');
    // Thinking is not part of the trace; only the answer and the work are.
    assert.equal(rows.find(r => r.text.includes('older thought')), undefined);
    assert.equal(clip('中文😀', 5), '中文');
  });
});


describe('live row polish', () => {
  test('parses the last terminal line from string or Bash stdout and strips only metadata', () => {
    for (const kind of ['DONE', 'FAILED', 'QUESTION', 'NOTIFIED', 'TIMEOUT']) {
      const text = 'Which color? [green] request=keep this text';
      const output = terminalOutput(kind, text, 'named job');
      const expected = { kind, text, label: 'named job' };
      assert.deepEqual(terminalOf(output), expected);
      assert.deepEqual(terminalOf({ stdout: `${terminalOutput('NOTIFIED', 'old')}\r\n${output}\r\n` }), expected);
    }
    assert.deepEqual(terminalOf('TIMEOUT job=task-abc123-xyz789 [name] 60s elapsed, continue with --after'), { kind: 'TIMEOUT', label: 'name', text: '60s elapsed, continue with --after' });
    assert.deepEqual(terminalOf('DONE job=task-abc123-xyz789'), { kind: 'DONE', text: '', label: undefined });
    assert.deepEqual(terminalOf('QUESTION job=task-abc123-xyz789 thread=t request=1 Which color?'), { kind: 'QUESTION', text: 'Which color?', label: undefined });
    assert.deepEqual(terminalOf('QUESTION job=task-abc123-xyz789 request=1 ids=color,size Which color?'), { kind: 'QUESTION', text: 'Which color?', label: undefined });
    for (const output of [null, {}, { stdout: 123 }, 'CURSOR: x', 'NOTIFIED job=', 'QUESTION_PENDING job=task-abc123-xyz789 request=1 wait', 'text DONE job=x']) assert.equal(terminalOf(output), undefined);
  });
  for (const [kind, status, color, dim] of [['QUESTION', 'question', 'magenta', false], ['NOTIFIED', 'notified', 'cyan', false], ['TIMEOUT', 'paused', undefined, true]]) {
    test(`renders ${kind} from its own stdout without lookup, file reads or timers`, async ($, on) => {
      const { state, clock } = world($, on);
      state.missing = true;
      const body = 'Original text with enough words to wrap at a narrow terminal width.';
      const input = row(undefined, { isRunning: false, output: terminalOutput(kind, body) });
      input.viewport.columns = 40;
      const tree = await $.ui.render(input);
      assert.equal(textOf(tree), `● Codex · row label · ${status}${kind === 'TIMEOUT' ? '' : `\n${kind === 'NOTIFIED' ? '◇ ↑ Executor notification\n' : ''}${body}`}`);
      assert.equal(tree.children[0].props.color, color);
      assert.equal(tree.children[0].props.dimColor, dim);
      if (kind !== 'TIMEOUT') {
        assert.equal(tree.children[1].props.paddingLeft, kind === 'NOTIFIED' ? 0 : 2);
        assert.equal(tree.children[1].children[0].props.wrap, 'wrap');
        if (kind === 'NOTIFIED') {
          assert.equal(tree.children[1].children[0].props.color, 'cyan');
          assert.equal(textOf(tree.children[1].children[1]), body);
          assert.equal(tree.children[1].children[1].children[0].props.wrap, 'wrap');
        }
      }
      await clock.advance(2000);
      assert.equal(state.runs.length, 0);
      assert.equal(state.stats, 0);
      assert.equal(state.reads, 0);
      assert.equal(clock.timers.size, 0);
      assert.equal(state.toasts.length, 0);
    });
  }
  for (const [kind, status, color] of [['DONE', 'completed', 'green'], ['FAILED', 'failed', 'red']]) {
    test(`renders ${kind} full answer with its own status despite stale shared status`, async ($, on) => {
      const { state, clock } = world($, on);
      const input = row(undefined, { isRunning: false, output: terminalOutput(kind) });
      await $.ui.render(input); await clock.settle();
      const tree = await $.ui.render(input);
      assert.match(textOf(tree), new RegExp(`fixture task · ${status} ·`));
      assert.match(textOf(tree), /Checking the change/);
      assert.equal(rowsOf(tree)[0].children[2].props.color, color);
      assert.doesNotMatch(textOf(tree), /running|cursor|CURSOR/);
      await $.ui.render(input);
      assert.equal(state.reads, 1);
    });
  }
  test('keeps NOTIFIED and QUESTION rows stable beside DONE for the same job', async ($, on) => {
    const { state, clock } = world($, on);
    await $.ui.render(row()); await clock.settle();
    const notified = row(undefined, { isRunning: false, output: terminalOutput('NOTIFIED', 'color received: green') });
    const question = row(undefined, { tool_use_id: 'question', isRunning: false, output: terminalOutput('QUESTION', 'Which color?') });
    const first = await $.ui.render(notified);
    const second = await $.ui.render(question);
    assert.equal(textOf(first), '● Codex · fixture task · notified\n◇ ↑ Executor notification\ncolor received: green');
    assert.equal(textOf(second), '● Codex · fixture task · question\nWhich color?');
    assert.equal(state.reads, 1);
    const data = fixture(); data.label = 'latest label'; data.lastMessage.text = 'FINAL FULL ANSWER';
    state.mtime++; state.text = JSON.stringify(data);
    const done = row(undefined, { tool_use_id: 'done', isRunning: false, output: terminalOutput('DONE') });
    await $.ui.render(done); await clock.settle();
    const third = await $.ui.render(done);
    assert.match(textOf(third), /latest label · completed/);
    assert.match(textOf(third), /FINAL FULL ANSWER/);
    assert.deepEqual(await $.ui.render(notified), first);
    assert.deepEqual(await $.ui.render(question), second);
    assert.doesNotMatch(textOf(first) + textOf(second), /FINAL FULL ANSWER/);
    assert.equal(state.reads, 2);
    assert.equal(clock.timers.size, 0);
  });
  test('unparseable ended output returns the native row and releases polling without a final read', async ($, on) => {
    const { state, clock } = world($, on);
    for (const output of [undefined, { stdout: 'CURSOR: x\nNOTIFI' }, 'no terminal']) {
      assert.equal(textOf(await $.ui.render(row(undefined, { isRunning: false, output }))), 'native Bash row');
    }
    assert.equal(state.runs.length, 0);
    await $.ui.render(row()); await clock.settle();
    assert.equal(textOf(await $.ui.render(row(undefined, { isRunning: false }))), 'native Bash row');
    assert.equal(clock.timers.size, 0);
    assert.equal(state.reads, 1);
  });
  test('shows one magenta question and director reply, filters closed and dynamic tool lifecycle before tail limiting', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.tail = [
      { type: 'question.opened', text: 'Question request=1: Which color?' },
      { type: 'question.resolved', text: 'director → answer delivered request=1', answer: 'color: Blue\nKeep the existing theme.' },
      { type: 'question.closed', text: 'Question resolved request=1' },
      { type: 'tool.started', text: 'regular tool started' },
      { type: 'tool.completed', text: 'regular tool completed' },
      ...Array.from({ length: 12 }, () => [
        { type: 'tool.started', text: 'dynamicToolCall started: notify_director' },
        { type: 'tool.completed', text: 'dynamicToolCall completed: notify_director' },
      ]).flat(),
    ];
    const tree = liveTree($.ui.resolve(row()), data, 120, 0, 16);
    const nodes = rowsOf(tree);
    const question = nodes.find(node => textOf(node).startsWith('?'));
    assert.equal(textOf(question), '? Question request=1: Which color?');
    assert.equal(question.props.color, 'magenta');
    const answer = nodes.find(node => textOf(node).startsWith('◆ ↓'));
    assert.equal(textOf(answer), '◆ ↓ Director reply\ncolor: Blue\nKeep the existing theme.');
    assert.equal(answer.children[0].props.color, 'cyan');
    assert.equal(answer.children[1].children[0].props.wrap, 'wrap');
    assert.doesNotMatch(textOf(tree), /Question resolved|dynamicToolCall|director →/);
    assert.match(textOf(tree), /● Calling 2 tools…\n  ⎿  regular tool completed/);
    assert.equal(nodes.filter(node => node.props.color === 'magenta').length, 1);
  });
  test('collapses a finished tool onto one row titled by the work itself', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.tail = [
      { type: 'tool.started', text: 'Read started: /repo/src/main.ts' },
      { type: 'tool.completed', text: 'Read completed: /repo/src/main.ts' },
      { type: 'tool.started', text: 'Write started: /repo/src/pending.ts' },
    ];
    const text = textOf(liveTree($.ui.resolve(row()), data, 120, 0, 40));
    assert.match(text, /● Reading 1 file, calling 1 tool…/);
    assert.match(text, /  ⎿  \/repo\/src\/pending\.ts/);
    assert.doesNotMatch(text, /main\.ts|Read started|Read completed|Write started/);
  });
  test('formats tokens, durations, paths and waiting without controls', () => {
    assert.equal(tokens(82400), '82.4k');
    assert.equal(tokens(999), '999');
    assert.equal(tokens(1000), '1k');
    for (const [ms, text] of [[-100, '0s'], [400, '0s'], [1234, '1s'], [59999, '59s'], [60000, '1m0s'], [61000, '1m1s']]) {
      assert.equal(duration(ms), text);
    }
    // Past a minute the live clock drops to minutes, so a redraw that could not
    // happen does not read as the task jumping forward.
    assert.equal(elapsed('2026-09-15T00:00:00Z', Date.parse('2026-09-15T00:00:03Z')), '3s');
    assert.equal(elapsed('2026-09-15T00:00:00Z', Date.parse('2026-09-15T00:02:13Z')), '2m');
    assert.equal(elapsed('2026-09-15T00:00:00Z', Date.parse('2026-09-15T01:05:40Z')), '1h5m');
    assert.equal(shortPath('a/long/path/main.ts', 10), '…h/main.ts');
    assert.equal(shortPath('main.ts', 10), 'main.ts');
    const now = Date.parse('2026-09-15T00:03:00Z');
    assert.equal(waiting('2026-09-15T00:00:00Z', '2026-09-15T00:10:00Z', now), 'waiting 3m · expires in 7m');
    assert.equal(waiting('2026-09-15T00:00:00Z', null, now), 'waiting 3m');
    assert.equal(waiting('2026-09-15T00:00:00Z', '2026-09-15T00:01:00Z', now), 'waiting 3m · expires in 0s');
    assert.equal(tailLimit(), 8);
  });
  test('renders ACP executor labels and drops the token segment it cannot fill', ($, on) => {
    world($, on);
    const data = fixture();
    data.executor = { kind: 'acp', label: 'Qoder' };
    data.usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: false };
    data.activeCommands = [{ itemId: 'tool-1', command: 'Build project', cwd: '/work', startedAt: data.startedAt }];
    data.files = [];
    data.subAgents = [];
    const text = textOf(liveTree($.ui.resolve(row()), data, 120, Date.parse(data.startedAt)));
    // An ACP agent never reports usage, so the counts stay at zero for the whole
    // run: the segment goes rather than repeating that it has nothing to say.
    assert.match(text, /^● Qoder · fixture task · running · 0s$/m);
    assert.doesNotMatch(text, /tokens/);
    assert.match(text, /^\$ Build project · 0s$/m);
    assert.equal(statusText([data], Date.parse(data.startedAt)), 'Qoder · 1 running · fixture task 0s $ Build project');
  });
  test('pane footer shows native context usage without repeating the task name', ($, on) => {
    world($, on);
    const data = fixture();
    data.executor = { kind: 'acp', label: 'Antigravity' };
    data.usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: false, contextUsed: 700000, contextSize: 1000000 };
    const now = Date.parse(data.startedAt);
    const draw = (headingLast) => liveTree($.ui.resolve(row()), data, 120, now, 48, undefined, 200, headingLast);
    const footer = () => textOf(draw(true).children.at(-1));
    assert.equal(footer(), '● 0s · 700k/1000k (70%)');
    data.activitySummary = '正在核对通知路由';
    data.usage.outputTokens = 45300;
    assert.equal(footer(), '● 正在核对通知路由 · 0s · ↓45.3k · 700k/1000k (70%)');
    const other = { ...data, recordId: 'other-thread', jobId: 'other-job', label: 'second task', activitySummary: '正在运行回归测试' };
    const ui = { ...$.ui.resolve(row()), Button: ({ children, ...props }) => ({ type: 'Button', props, children }) };
    const selected = textOf(paneBody(ui, [data, other], 120, 24, now, 'other-thread', () => {}));
    assert.match(selected, /正在运行回归测试/);
    assert.doesNotMatch(selected, /正在核对通知路由/);
    assert.match(selected, /fixture task/);
    assert.match(selected, /second task/);
    assert.match(selected, /second task · Antigravity/);
    assert.match(textOf(draw(false).children[0]), /Antigravity · fixture task · running/);
    data.status = 'waiting-for-answer';
    assert.match(footer(), /waiting-for-answer/);
    assert.doesNotMatch(footer(), /正在核对通知路由/);
    data.status = 'running';
    data.usage.contextUsed = 0;
    assert.match(footer(), / · 0\/1000k \(0%\)/);
    data.usage = { ...data.usage, contextUsed: 418105, contextSize: 524288 };
    assert.match(footer(), / · 418\.1k\/512k \(80%\)$/);
    data.usage = { ...data.usage, contextUsed: 243000, contextSize: 1048576 };
    assert.match(footer(), / · 243k\/1M \(23%\)$/);
    data.usage = { ...data.usage, contextUsed: 700000, contextSize: null };
    assert.match(footer(), / · 700k$/);
    for (const context of [{}, { contextSize: 1000000 }]) {
      data.usage = { inputTokens: 900000, outputTokens: 100000, cachedInputTokens: 0, complete: true, ...context };
      assert.doesNotMatch(footer(), /700k|1000k|ctx/);
    }
  });
  test('times and counts only the newest round in a thread header', ($, on) => {
    world($, on);
    const data = fixture();
    const round = (jobId, startedAt, inputTokens, outputTokens) => ({ jobId, sessionId: null, prompt: null, executorTurnIds: [], firstSeq: '1', lastSeq: '1',
      usage: { inputTokens, outputTokens, cachedInputTokens: 0, complete: true }, result: null, status: 'running', startedAt, endedAt: null });
    Object.assign(data, { usage: { inputTokens: 9000, outputTokens: 900, cachedInputTokens: 0, complete: true }, activeRoundId: 'job-2', latestRoundId: 'job-2',
      rounds: [round('job-1', data.startedAt, 7000, 700), round('job-2', '2026-09-15T01:57:00Z', 2000, 200)] });
    const now = Date.parse('2026-09-15T02:00:00Z');
    const text = textOf(liveTree($.ui.resolve(row()), data, 120, now));
    assert.match(text, /^● Codex · fixture task · running · 3m · ↓200 tokens /m);
    assert.equal(statusText([data], now), 'Codex · 1 running · fixture task 3m $ npm test');
  });
  test('renders a completed card once, preserves original output, and falls back on interruption/error', async ($, on) => {
    const { state, clock } = world($, on);
    const data = { ...fixture(), status: 'completed', endedAt: '2026-09-15T00:01:02Z' };
    data.lastMessage.text = 'Original answer\nsecond line';
    data.files = Array.from({ length: 5 }, (_, n) => ({ ...data.files[0], path: `file-${n}.ts` }));
    state.text = JSON.stringify(data);
    const output = { stdout: `private tool result\n${terminalOutput('DONE')}` };
    const done = row(undefined, { isRunning: false, output });
    await $.ui.render(done); await clock.settle();
    const tree = await $.ui.render(done);
    assert.match(textOf(tree), /completed · 1m2s · 5 files\nOriginal answer\nsecond line/);
    assert.match(textOf(tree), /file-2.ts \(\+3 −1\)\n\+2 more$/);
    assert.equal(rowsOf(tree).at(-1).props.dimColor, true);
    assert.equal(done.props.output, output);
    assert.equal(output.stdout, `private tool result\n${terminalOutput('DONE')}`);
    assert.doesNotMatch(textOf(tree), /cursor|CURSOR/);
    await $.ui.render(done);
    await clock.advance(3000);
    assert.equal(state.reads, 1);
    assert.equal(state.stats, 1);
    assert.equal(clock.timers.size, 0);
    for (const flag of ['isInterrupted', 'isErrored']) assert.equal(textOf(await $.ui.render(row(undefined, { isRunning: false, [flag]: true }))), 'native Bash row');
    assert.equal(state.reads, 1);
    assert.doesNotMatch(textOf(await $.ui.render(row(undefined, { isRunning: false, output: terminalOutput('DONE') }))), /cursor/);
  });
  test('does not reread an ended row when another follow for the same job rerenders', async ($, on) => {
    const { state, clock } = world($, on);
    await $.ui.render(row()); await clock.settle();
    const done = row(undefined, { isRunning: false, output: terminalOutput('DONE') });
    await $.ui.render(done);
    await $.ui.render(row(undefined, { tool_use_id: 'another-follow' })); await clock.settle();
    const reads = state.reads;
    await $.ui.render(done);
    assert.equal(state.reads, reads);
  });
  test('aggregates distinct running jobs in PromptHint and restores the hint on terminal data', async ($, on) => {
    const { state, clock } = world($, on);
    const data = fixture();
    const other = { ...fixture(), label: 'second', jobId: 'task-second-abcdef', activeCommands: [], files: [...data.files, ...data.files] };
    assert.equal(statusText([data, other], Date.parse(data.startedAt)), 'Codex · 2 running · fixture task 0s $ npm test · second 0s ✎ 2 files');
    assert.equal(statusText([{ ...data, status: 'completed' }], 0), undefined);
    await $.ui.render(row()); await clock.settle();
    await $.ui.render(row(undefined, { tool_use_id: 'duplicate' }));
    const initial = textOf(await $.ui.render(hint()));
    assert.equal(initial, '? for shortcuts');
    assert.match(state.hints.at(-1).props.tail, /^Codex · 1 running/);
    await clock.advance(500);
    assert.equal(textOf(await $.ui.render(hint())), initial);
    state.mtime++; state.text = JSON.stringify({ ...data, status: 'completed' });
    await clock.advance(500);
    assert.equal(textOf(await $.ui.render(hint())), '? for shortcuts');
    await clock.advance(1000);
    assert.equal(textOf(await $.ui.render(hint())), '? for shortcuts');
    assert.deepEqual(state.statuses, []);
  });
  test('restores PromptHint when the last running row is interrupted', async ($, on) => {
    const { state, clock } = world($, on);
    await $.ui.render(row()); await clock.settle();
    await $.ui.render(row(undefined, { isRunning: false, isInterrupted: true }));
    assert.equal(textOf(await $.ui.render(hint())), '? for shortcuts');
    assert.deepEqual(state.statuses, []);
    assert.equal(clock.timers.size, 0);
  });
  test('toasts each question, notification and terminal event once across ticks and tail eviction', async ($, on) => {
    const { state, clock } = world($, on);
    const data = fixture();
    data.status = 'waiting-for-answer';
    data.pendingQuestion = { requestId: 'q1', text: 'Question '.repeat(30), openedAt: data.startedAt, expiresAt: null };
    data.tail = [{ seq: '2', type: 'question.opened', text: '?', at: data.startedAt }, { seq: '3', type: 'director.notified', text: 'review ready', at: data.startedAt }];
    state.text = JSON.stringify(data);
    await $.ui.render(row()); await clock.settle();
    await $.ui.render(row(undefined, { tool_use_id: 'duplicate' }));
    await clock.advance(1500);
    assert.equal(state.toasts.length, 2);
    const question = state.toasts.find(item => item.timeoutMs === 8000);
    assert.match(question.text, /^Codex/);
    assert.doesNotMatch(question.text, /[\p{Cc}]/u);
    assert.ok(question.text.includes(clip(data.pendingQuestion.text, 80)));
    data.tail = []; state.mtime++; state.text = JSON.stringify(data); await clock.advance(500);
    assert.equal(state.toasts.length, 2);
    data.tail.push({ seq: '4', type: 'director.notified', text: 'new event', at: data.startedAt });
    state.mtime++; state.text = JSON.stringify(data); await clock.advance(500);
    assert.equal(state.toasts.length, 3);
    for (const status of ['completed', 'failed', 'cancelled']) {
      data.status = status; data.endedAt = '2026-09-15T00:01:00Z';
      state.mtime++; state.text = JSON.stringify(data); await clock.advance(1000);
      assert.equal(state.toasts.filter(item => item.text.endsWith(`· ${status}`)).length, 1);
    }
  });
  test('a follow row draws no result block; other Bash results stay native', async ($, on) => {
    const { clock } = world($, on);
    const output = { stdout: '… 19:03:42 still running\nCURSOR: abc\nTIMEOUT job=task-abc123-xyz789 [fixture task] thread=t 540s elapsed, continue with --after', stderr: '', interrupted: false };
    assert.equal(textOf(await $.ui.render(resultRow(output))), '');
    assert.equal(textOf(await $.ui.render(resultRow({ stdout: 'hello', stderr: '' }, { tool_use_id: 'other' }))), 'native Bash result');
    assert.equal(textOf(await $.ui.render(resultRow(output, { isErrored: true }))), 'native Bash result');
    await $.ui.render(row(undefined, { tool_use_id: 'seen' })); await clock.settle();
    assert.equal(textOf(await $.ui.render(resultRow({ stdout: 'no terminal line yet', stderr: '' }, { tool_use_id: 'seen' }))), '');
    assert.equal(textOf(await $.ui.render(resultRow({ stdout: 'x', stderr: '' }, { tool: 'Read', tool_use_id: 'seen' }))), 'native Bash result');
  });
  test("interleaved sub-agent events update one anchored summary in live and result cards", ($, on) => {
    world($, on);
    const data = createLiveView({ id: "task", threadId: "parent", startedAt: fixture().startedAt });
    let seq = 0;
    const accept = (item, child = false, method = "item/completed") => {
      const event = normalizeJobEvent({ method, params: { threadId: child ? "child" : "parent", turnId: "turn", item } },
        { id: "task", threadId: "parent" }, child ? { id: "child", path: "baseline", parentId: "parent" } : null);
      event.seq = String(++seq);
      applyJobEvent(data, event);
    };
    const render = result => rowsOf(liveTree($.ui.resolve(row()), JSON.parse(JSON.stringify(data)), 120, 0, 16, result));
    const texts = () => render().map(textOf);
    accept({ type: "agentMessage", id: "before", text: "parent before" });
    accept({ type: "subAgentActivity", id: "spawn", agentThreadId: "child", agentPath: "/root/baseline", kind: "started" }, false, "item/started");
    accept({ type: "commandExecution", id: "cmd", command: "pwd", cwd: "/work" }, true, "item/started");
    accept({ type: "agentMessage", id: "after", text: "**parent** after" });
    assert.deepEqual(texts().slice(2), ["› parent before", " ", "⇢ baseline · running", "    $ pwd", " ", "› **parent** after"]);
    const anchor = texts().findIndex(text => text.startsWith("⇢"));
    accept({ type: "agentMessage", id: "child-message", text: "old child message" }, true);
    accept({ type: "commandExecution", id: "cmd", command: "pwd", exitCode: 1, aggregatedOutput: "old child warning" }, true);
    assert.equal(texts().findIndex(text => text.startsWith("⇢")), anchor, "completion replaces the earlier command in place");
    assert.match(texts()[anchor + 1], /pwd.*old child warning/, "the agent's line names it, the line under it says what it is doing");
    accept({ type: "agentMessage", id: "child-final", text: "**child** conclusion" }, true);
    accept({ type: "subAgentActivity", id: "done", agentThreadId: "child", agentPath: "/root/baseline", kind: "completed" });
    accept({ type: "agentMessage", id: "late", text: "late child message" }, true);
    for (const result of [undefined, { kind: "DONE" }, { kind: "FAILED" }]) {
      const nodes = render(result);
      const summaries = nodes.filter(node => textOf(node).startsWith("⇢"));
      assert.equal(summaries.length, 1);
      assert.equal(textOf(summaries[0]), "⇢ baseline · done");
      assert.equal(textOf(nodes[nodes.indexOf(summaries[0]) + 1]), "    **child** conclusion");
      assert.equal(summaries[0].props.wrap, "truncate-end");
      assert.equal(summaries[0].props.dimColor, true);
      assert.ok(summaries[0].children.every(child => typeof child === "string"));
      assert.doesNotMatch(nodes.map(textOf).join("\n"), /old child|late child|\[baseline\]|sub-agent|pwd/);
      assert.ok(nodes.some(node => textOf(node).includes("**parent** after")));
    }
    assert.equal(texts().findIndex(text => text.startsWith("⇢")), anchor);
    data.tail = data.tail.filter(event => event.type === "message.completed" && !event.agent && event.positionSeq !== "1");
    assert.deepEqual(texts().slice(2, 4), ["⇢ baseline · done", "    **child** conclusion"], "expired startup stays before newer parent activity");
  });
  test("agent summaries survive tail trimming and distinguish same-name threads", ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.subAgents = [
      { threadId: "a", path: "review", status: "completed", endedAt: data.startedAt, lastActivity: "first result" },
      { threadId: "b", path: "review", status: "interrupted", endedAt: data.startedAt, lastActivity: "second result" },
    ];
    data.tail = [{ seq: "1", at: data.startedAt, type: "message.completed", agent: "review", agentThreadId: "b", text: "[review] hidden detail" }];
    const original = JSON.stringify(data);
    assert.deepEqual(rowsOf(liveTree($.ui.resolve(row()), data, 120, 0)).slice(2).map(textOf), ["⇢ review · done", "    first result", " ", "⇢ review · failed", "    second result"]);
    assert.equal(JSON.stringify(data), original);
    data.subAgents = [{ threadId: "a", path: "review", status: "started", endedAt: null, startedSeq: "2", lastActivity: "working" }];
    data.tail = [
      { seq: "99", positionSeq: "1", at: data.startedAt, type: "command.completed", text: "$ parent before" },
      { seq: "3", positionSeq: "3", at: data.startedAt, type: "message.completed", text: "parent after" },
    ];
    assert.deepEqual(rowsOf(liveTree($.ui.resolve(row()), data, 120, 0)).slice(2).map(textOf), ["● Ran 1 shell command", " ", "⇢ review · running", "    working", " ", "› parent after"]);
    data.tail.pop();
    assert.deepEqual(rowsOf(liveTree($.ui.resolve(row()), data, 120, 0)).slice(2).map(textOf), ["● Ran 1 shell command", " ", "⇢ review · running", "    working"]);
    data.subAgents = [{ threadId: "a", path: "review", status: "started", endedAt: null }];
    data.tail = [
      { seq: "9", at: data.startedAt, type: "command.completed", agent: "review", text: "[review] $ latest completion" },
      { seq: "2", at: data.startedAt, type: "message.completed", agent: "review", text: "[review] stale message" },
    ];
    assert.deepEqual(rowsOf(liveTree($.ui.resolve(row()), data, 120, 0)).slice(2).map(textOf), ["⇢ review · running", "    $ latest completion"], "old projections use sequence, not tail position");
  });
  test("intermediate cards freeze each agent summary without reading newer state", async ($, on) => {
    const { state, clock } = world($, on);
    const data = fixture();
    data.subAgents = [{ threadId: "child", path: "baseline", status: "started", endedAt: null, lastActivity: "$ pwd" }];
    state.text = JSON.stringify(data);
    await $.ui.render(row()); await clock.settle();
    for (const kind of ["TIMEOUT", "QUESTION", "NOTIFIED"]) {
      const event = row(undefined, { tool_use_id: kind, isRunning: false, output: terminalOutput(kind, "parent note") });
      const card = textOf(await $.ui.render(event));
      assert.equal(card.match(/⇢ baseline/g)?.length, 1);
      assert.match(card, /⇢ baseline · running\n\s+\$ pwd/);
    }
    data.subAgents[0].status = "completed"; data.subAgents[0].lastActivity = "final";
    state.text = JSON.stringify(data); state.mtime++;
    await clock.advance(500);
    const reads = state.reads;
    assert.match(textOf(await $.ui.render(row(undefined, { tool_use_id: "TIMEOUT", isRunning: false, output: terminalOutput("TIMEOUT") }))), /⇢ baseline · running\n\s+\$ pwd/);
    assert.equal(state.reads, reads);
  });
  test('a job first seen already finished draws its card without a completion toast', async ($, on) => {
    const { state, clock } = world($, on);
    const data = fixture(); data.status = 'completed'; data.endedAt = '2026-09-15T00:01:00Z';
    state.text = JSON.stringify(data);
    await $.ui.render(row(undefined, { isRunning: false, output: 'CURSOR: abc123456\nDONE job=task-abc123-xyz789' })); await clock.settle();
    await clock.advance(1500);
    assert.equal(state.toasts.length, 0);
  });
  test('colors command completion dots, preserves suffix and styles event kinds', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.lastMessage = null; data.files = [];
    data.tail = [0, 7, null].map((exitCode, n) => ({ seq: String(n), type: 'command.completed', text: '$ echo hello', exitCode, durationMs: 1200 }));
    data.tail.push(...['message.completed', 'reasoning.completed', 'question.opened', 'director.notified', 'source.error', 'fileChange.completed', 'control.message.updated'].map(type => ({ type, text: 'body' })));
    const tree = liveTree($.ui.resolve(row()), data, 120, 0, 48);
    const commands = rowsOf(tree).filter(node => node.props.wrap === 'truncate-middle');
    assert.deepEqual(commands.map(textOf), ['● $ echo hello · exit 7 · 1s']);
    assert.equal(commands[0].children[0].props.color, 'red');
    assert.equal(rowsOf(tree).filter(node => textOf(node) === '● Ran 1 shell command').length, 2);
    for (const [prefix, color, dim] of [['›', undefined, false], ['?', 'magenta', false], ['◆', 'cyan', false], ['◇', 'cyan', false]]) {
      const row = rowsOf(tree).find(node => textOf(node).startsWith(prefix));
      const node = row.type === 'Box' ? row.children[0] : row;
      assert.equal(node.props.color, color); assert.equal(node.props.dimColor ?? false, dim);
    }
    // reasoning.completed is in the tail above and must not reach the tree.
    assert.equal(rowsOf(tree).find(node => textOf(node).startsWith('…')), undefined);
    assert.equal(rowsOf(tree).find(node => textOf(node) === 'body').props.color, 'red');
    assert.ok(rowsOf(tree).some(node => textOf(node) === '✎ body'));
    // A single edit also has a summary; opening it keeps the original file row.
    data.tail = [{ seq: 'f', type: 'fileChange.completed', text: '', status: 'completed',
      files: [{ path: `/${'deep/'.repeat(40)}order-space/Main.java`, kind: 'update', additions: 12, deletions: 3 }] }]
    assert.ok(rowsOf(liveTree($.ui.resolve(row()), data, 60, 0, 48)).some(node => textOf(node) === '● Editing 1 file +12 -3…'))
    // Files patched twice count once, and shell work shares the same fold.
    const edit = (seq, path, status = 'completed') => ({ seq, type: 'fileChange.completed', text: '', status, files: [{ path, kind: 'update', additions: 2, deletions: 1 }] })
    data.tail = [{ seq: 'c', type: 'command.completed', text: '$ ls', exitCode: 0 }, edit('1', '/r/a.ts'), edit('2', '/r/b.ts', 'failed'), edit('3', '/r/a.ts')]
    const rendered = rowsOf(liveTree($.ui.resolve(row()), data, 80, 0, 48)).map(textOf)
    assert.deepEqual(rendered.slice(-2), ['● Editing 2 files +4 -2, running 1 shell command · failed…', '  ⎿  a.ts'])
    // A retried edit that later succeeds on the same file clears the group's failed tag.
    data.tail = [...data.tail, edit('4', '/r/b.ts', 'completed')]
    assert.deepEqual(rowsOf(liveTree($.ui.resolve(row()), data, 80, 0, 48)).map(textOf).slice(-2),
      ['● Editing 2 files +4 -2, running 1 shell command…', '  ⎿  b.ts'])
    // Nonzero commands retain their own row without output.
    const run = (seq, text, exitCode = 0) => ({ seq, type: 'command.completed', text, exitCode, durationMs: 1000 })
    data.tail = [run('1', '$ ls'), run('2', '$ pwd'), { ...run('3', '$ false', 1), output: 'boom' }, run('4', '$ date'), run('5', '$ id')]
    assert.deepEqual(rowsOf(liveTree($.ui.resolve(row()), data, 80, 0, 48)).map(textOf).slice(-6),
      ['● Ran 2 shell commands', ' ', '● $ false · exit 1 · 1s', ' ', '● Running 2 shell commands…', '  ⎿  $ id'])
    // Given a press, a fold's words are a button that opens it into its rows.
    const open = new Set();
    const ui = $.ui.resolve(row());
    const fold = { Button: props => ({ type: 'Button', props, children: [props.label] }), isOpen: key => open.has(key), toggle: key => open.add(key) };
    const find = (node, key) => node?.props?.key === key ? node : (node?.children ?? []).map(child => find(child, key)).find(Boolean);
    find(liveTree(ui, data, 80, 0, 48, undefined, undefined, false, fold), 'codex_fold_1').props.onPress();
    const opened = rowsOf(liveTree(ui, data, 80, 0, 48, undefined, undefined, false, fold)).map(textOf);
    assert.ok(opened.includes('    ● $ ls · 1s') && opened.includes('    ● $ pwd · 1s'));
    assert.ok(opened.includes('  ⎿  $ id'), 'the other fold stays closed');
  });
  test('folds mixed work in fixed clause order and opens the original rows', ($, on) => {
    world($, on);
    const ui = $.ui.resolve(row());
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    const at = data.startedAt;
    const work = [
      { seq: '1', at, type: 'command.completed', text: '$ pwd', exitCode: 0, durationMs: 1000 },
      { seq: '2', at, type: 'fileChange.completed', text: '', status: 'completed', files: [{ path: '/r/a.ts', kind: 'update', additions: 2, deletions: 0 }] },
      { seq: '3', at, type: 'tool.completed', text: 'Grep completed: needle' },
      { seq: '4', at, type: 'tool.completed', text: 'Read completed: /r/b.ts' },
      { seq: '5', at, type: 'tool.completed', text: 'fetch completed: https://example.test' },
    ];
    const fold = { Button: props => ({ type: 'Button', props, children: [props.label] }), isOpen: key => key === '1', toggle: () => {} };
    const cases = [
      { tail: [...work, { seq: '6', at, type: 'command.completed', text: '$ false', exitCode: 1, output: 'boom' }], now: Date.parse(at),
        head: '● Edited 1 file +2, searched for 1 pattern, read 1 file, called 1 tool, ran 1 shell command',
        closed: ['● Edited 1 file +2, searched for 1 pattern, read 1 file, called 1 tool, ran 1 shell command', ' ', '● $ false · exit 1'] },
      { tail: [...work, { seq: '6', at, type: 'tool.completed', text: 'Read failed: /r/fail.ts', status: 'failed', output: 'denied' }], now: Date.parse(at),
        head: '● Edited 1 file +2, searched for 1 pattern, read 1 file, called 1 tool, ran 1 shell command',
        closed: ['● Edited 1 file +2, searched for 1 pattern, read 1 file, called 1 tool, ran 1 shell command', ' ', '● /r/fail.ts', '  denied'] },
      { tail: work, now: Date.parse(at) + 12000,
        head: '● Editing 1 file +2, searching for 1 pattern, reading 1 file, calling 1 tool, running 1 shell command · 12s…',
        closed: ['● Editing 1 file +2, searching for 1 pattern, reading 1 file, calling 1 tool, running 1 shell command · 12s…', '  ⎿  https://example.test'] },
    ];
    for (const { tail, now, head, closed } of cases) {
      data.tail = tail;
      const draw = controls => rowsOf(liveTree(ui, data, 120, now, 48, undefined, undefined, false, controls)).map(textOf);
      assert.deepEqual(draw().slice(-closed.length), closed);
      const opened = draw(fold);
      const headIndex = opened.findIndex(line => line.includes(head.slice(2).split(' · ')[0]));
      assert.ok(headIndex >= 0, JSON.stringify(opened));
      if (head.includes(' · 12s…')) assert.match(opened[headIndex], / · 12s…/);
      assert.deepEqual(opened.slice(headIndex + 1, headIndex + 6),
        ['    ● $ pwd · 1s', '    ● Update(/r/a.ts) +2 −0', '    ● needle', '    ● /r/b.ts', '    ● https://example.test']);
    }
  });
  test('puts the waiting question first and warns only when running without progress over 120 seconds', ($, on) => {
    world($, on);
    const data = fixture(); const now = Date.parse(data.startedAt) + 180000;
    let tree = liveTree($.ui.resolve(row()), data, 200, now);
    assert.match(textOf(rowsOf(tree)[0]), /no progress 3m/);
    assert.equal(rowsOf(tree)[0].children.at(-1).props.dimColor, true);
    assert.doesNotMatch(textOf(liveTree($.ui.resolve(row()), data, 200, now - 60000)), /no progress/);
    data.status = 'waiting-for-answer';
    data.pendingQuestion = { requestId: 'q', text: 'first\nsecond', openedAt: data.startedAt, expiresAt: '2026-09-15T00:10:00Z' };
    tree = liveTree($.ui.resolve(row()), data, 200, now);
    assert.equal(rowsOf(tree)[0].props.color, 'magenta');
    assert.equal(textOf(rowsOf(tree)[1]), '? first\nsecond');
    assert.equal(textOf(rowsOf(tree)[2]), 'waiting 3m · expires in 7m');
    assert.doesNotMatch(textOf(tree), /no progress/);
  });
  test("thinking with no summary draws one row timed from its first item instead of the stall warning", ($, on) => {
    world($, on);
    const start = Date.parse(fixture().startedAt);
    const data = createLiveView({ id: "task", threadId: "parent", startedAt: fixture().startedAt });
    let seq = 0;
    const accept = (method, item, second) => {
      const event = normalizeJobEvent({ method, emittedAtMs: start + second * 1000, params: { threadId: "parent", turnId: "turn", item } },
        { id: "task", threadId: "parent" });
      event.seq = String(++seq);
      applyJobEvent(data, event);
    };
    const draw = second => rowsOf(liveTree($.ui.resolve(row()), JSON.parse(JSON.stringify(data)), 120, start + second * 1000)).map(textOf);
    accept("item/completed", { type: "agentMessage", id: "m", text: "answer received" }, 0);
    // A model with no summary thinks in back-to-back reasoning items with
    // empty bodies, none of which writes a row.
    accept("item/started", { type: "reasoning", id: "r1", summary: [], content: [] }, 3);
    accept("item/completed", { type: "reasoning", id: "r1", summary: [], content: [] }, 35);
    accept("item/started", { type: "reasoning", id: "r2", summary: [], content: [] }, 35);
    const thinking = draw(280);
    assert.equal(thinking.at(-1), "● Thinking · 4m…");
    assert.doesNotMatch(thinking.join("\n"), /no progress/);
    accept("item/started", { type: "commandExecution", id: "c", command: "pwd", cwd: "/w" }, 281);
    assert.doesNotMatch(draw(282).join("\n"), /Thinking/);
  });
  test('selects the newest 4 to 12 tail entries from viewport rows, defaulting to 8', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.tail = Array.from({ length: 30 }, (_, n) => ({ seq: String(n), type: 'message.completed', text: `event-${n}`, at: data.startedAt }));
    for (const [rows, count] of [[4, 4], [24, 6], [40, 10], [100, 12], [undefined, 8]]) {
      const tree = liveTree($.ui.resolve(row()), data, 120, 0, rows);
      const events = rowsOf(tree).filter(node => textOf(node).startsWith('›'));
      assert.equal(events.length, count);
      assert.equal(textOf(events[0]), `› event-${30 - count}`);
      assert.equal(textOf(events.at(-1)), '› event-29');
    }
  });
});

describe('Markdown and prompt footer', () => {
  test('renders completed tables as bordered wrapping cells or labelled rows without changing fenced code', ($, on) => {
    world($, on);
    const table = '| 时间节点，北京时间 | 本轮 | 第53轮 |\n|---|---|---|\n'
      + '| SC 收到 FULFILLED 事件 | **14:11:55.976** | `13:40:51.117` |\n'
      + '| 生成物流单 | [完整单号](https://example.com/order) | ALS02023677001 \\| 完整结尾 |';
    const code = '```text\n| example | value |\n|---|---|\n| keep | literal |\n```';
    const source = `前文\n\n${table}\n\n后文\n\n${code}`;
    const walk = node => [node, ...(node.children ?? []).filter(child => typeof child !== 'string').flatMap(walk)];
    for (const columns of [120, 24]) {
      const tree = markdown($.ui.resolve(row()), source, {}, '› ', columns)[0];
      const nodes = walk(tree);
      const fragments = nodes.filter(node => node.type === 'Markdown').map(node => node.props.text);
      assert.ok(fragments.some(text => text.includes('前文')));
      assert.ok(fragments.some(text => text.includes(`后文\n\n${code}`)));
      assert.ok(fragments.some(text => text.includes('ALS02023677001 \\| 完整结尾')));
      assert.ok(fragments.every(text => !text.includes('| 时间节点，北京时间 |')));
      if (columns === 120) {
        const grid = nodes.find(node => node.props?.borderStyle === 'single');
        assert.ok(grid);
        assert.equal(grid.props.width, columns - 2);
        assert.ok(fragments.includes('**14:11:55.976**'));
        assert.ok(fragments.includes('[完整单号](https://example.com/order)'));
        const rows = grid.children.filter(node => node.props.flexDirection === 'row');
        assert.equal(rows.length, 3);
        for (const cells of rows) assert.equal(cells.children.reduce((sum, cell) => sum + (cell.props.width ?? 1), 0), columns - 4);
      } else {
        assert.ok(!nodes.some(node => node.props?.borderStyle));
        assert.ok(fragments.some(text => text.includes('**本轮**: **14:11:55.976**')));
      }
    }
    // A table still streaming is already the grid, never rows of pipes.
    const streaming = markdown($.ui.resolve(row()), table, {}, '› ', 120, true);
    assert.ok(walk(streaming[0]).some(node => node.props?.borderStyle === 'single'));
    assert.equal(textOf(streaming[1]), '…');
  });
  test('draws a streaming message as Markdown, its unfinished last block included', ($, on) => {
    world($, on);
    const ui = $.ui.resolve(row());
    for (const source of ['修复了 **三', '见 [文档](http', '```ts\nconst x = 1\n\n', '# Heading\n\n- item']) {
      const nodes = markdown(ui, source + '\u001b', {}, '› ', 100, true);
      const body = nodes[0].children[1].children[0];
      assert.equal(body.type, 'Markdown');
      assert.equal(body.props.text, source);
      assert.equal(textOf(nodes[1]), '…');
      assert.equal(nodes[1].props.dimColor, true);
    }
  });
  test('draws an earlier message whole in the pane once a later one begins', ($, on) => {
    world($, on);
    const ui = { ...$.ui.resolve(row()), Button: props => ({ type: 'Button', props, children: props.children ?? [props.label] }) };
    const data = fixture(); data.activeCommands = []; data.files = [];
    const whole = `${'前文'.repeat(200)}\n\n- [register.ts:738](/a/register.ts) 结尾`;
    data.tail = [
      { seq: '1', at: data.startedAt, type: 'message.completed', text: `assistant: ${whole.slice(0, 299)}…`, body: whole },
      { seq: '2', at: data.startedAt, type: 'message.delta', text: 'assistant: next', body: 'next' },
    ];
    data.lastMessage = { kind: 'assistant', text: 'next', at: data.startedAt };
    const text = textOf(paneBody(ui, [data], 160, 60, Date.parse(data.startedAt), null, () => {}));
    assert.match(text, /register\.ts:738[\s\S]*结尾/);
  });
  test('renders streaming previews and completed cards through Markdown', async ($, on) => {
    const { state, clock } = world($, on);
    const data = fixture(); data.activeCommands = []; data.files = [];
    data.lastMessage.text = '| Name | Detail |\n|--|--|\n| file | [a](/x/y) |';
    data.tail = [{ type: 'message.completed', text: 'assistant: **older**' }, { type: 'message.delta', text: 'truncated' }];
    state.text = JSON.stringify(data);
    await $.ui.render(row()); await clock.settle();
    let tree = await $.ui.render(row());
    assert.match(textOf(tree), /› \*\*older\*\*/);
    assert.equal(textOf(rowsOf(tree).at(-1)), '…');
    assert.equal(rowsOf(tree).find(node => node.type === 'Box').children[1].children[0].type, 'Markdown');
    const result = liveTree($.ui.resolve(row()), data, 120, 0, undefined, { kind: 'DONE' });
    assert.match(textOf(rowsOf(result).find(node => node.type === 'Box')), /Name[\s\S]*Detail[\s\S]*file[\s\S]*\[a\]\(\/x\/y\)/);
    data.tail.at(-1).type = 'message.completed';
    state.text = JSON.stringify(data); state.mtime++;
    await clock.advance(500);
    tree = await $.ui.render(row());
    assert.equal(textOf(rowsOf(tree).at(-1)), '› truncated');
    assert.equal(rowsOf(tree).find(node => node.type === 'Box').children[1].children[0].type, 'Markdown');
  });
  test('hands complete sanitized Markdown to the host without the old code limit', ($, on) => {
    world($, on);
    const source = '# Heading\n\n**bold** [link](https://example.com)\n\n```ts\n' + 'x'.repeat(10001) + '\u001b\n```';
    const nodes = markdown($.ui.resolve(row()), source, { dimColor: true });
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].type, 'Markdown');
    assert.equal(nodes[0].props.text, source.replace('\u001b', ''));
    assert.equal(nodes[0].props.dimColor, true);
  });
  test('renders older and full newest assistant text and result Markdown while thinking stays out', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = [];
    data.lastMessage.text = '# Full answer\n```ts\nconst full = true\n```';
    data.tail = [
      { type: 'message.completed', text: 'assistant: **older**' },
      { type: 'message.updated', text: 'assistant: truncated' },
      { type: 'reasoning.completed', text: 'reasoning: **plain** `raw`' },
    ];
    const ui = $.ui.resolve(row());
    let tree = liveTree(ui, data, 120, 0, undefined, undefined, 200);
    assert.match(textOf(tree), /› \*\*older\*\*\n \n› # Full answer\n```ts\nconst full = true\n```/);
    // The trace shows the answer and the work; the thinking behind it stays out.
    assert.doesNotMatch(textOf(tree), /plain|raw/);
    tree = liveTree(ui, data, 120, 0, undefined, { kind: 'DONE' });
    assert.equal(rowsOf(tree)[1].type, 'Markdown');
    assert.equal(rowsOf(tree)[1].props.text, data.lastMessage.text);
    // A job whose final output is a thought still reports it on the result card,
    // which draws lastMessage rather than the trace.
    data.lastMessage = { ...data.lastMessage, kind: 'reasoning', text: '**raw thought**' };
    tree = liveTree(ui, data, 120, 0, undefined, { kind: 'DONE' });
    assert.ok(rowsOf(tree).find(node => textOf(node).includes('**raw thought**')).props.dimColor);
  });
  test('terminal PromptHint preserves the engine hint and delegates the status tail at every width', async ($, on) => {
    const { state, clock } = world($, on);
    await $.ui.render(row()); await clock.settle();
    const own = statusText([fixture()], Date.parse(fixture().startedAt));
    for (const columns of [1, 40, 120]) {
      const input = hint({ hint: '中文 ? for shortcuts' }, columns);
      await $.ui.render(input);
      const forwarded = state.hints.at(-1);
      assert.equal(forwarded.props.hint, input.props.hint);
      assert.equal(forwarded.props.tail, own);
      assert.equal(input.props.tail, undefined);
    }
    state.invalidations.length = 0;
    await clock.advance(1000);
    await $.ui.render(hint());
    assert.match(state.hints.at(-1).props.tail, /fixture task 1s/);
    assert.equal(state.invalidations.length, 1);
    assert.equal(clock.timers.size, 1);
    assert.deepEqual(state.statuses, []);
  });
  test('desktop PromptHint retains cyan Codex, dim status and hint fitting', async ($, on) => {
    const { state, clock } = world($, on);
    await $.ui.render(row()); await clock.settle();
    const desktopHint = (props = {}, columns = 120) => ({ ...hint(props, columns), surface: 'desktop' });
    let tree = await $.ui.render(desktopHint());
    assert.equal(textOf(tree), 'Codex · 1 running · fixture task 0s $ npm test  ? for shortcuts');
    assert.equal(tree.children[0].props.color, 'cyan');
    assert.ok(tree.children.slice(1).every(node => node.props.dimColor));
    const own = statusText([fixture()], Date.parse(fixture().startedAt));
    for (const columns of [own.length, own.length + 16]) {
      tree = await $.ui.render(desktopHint({}, columns));
      assert.equal(textOf(tree), own);
    }
    assert.equal(textOf(await $.ui.render(desktopHint({}, own.length + 17))), `${own}  ? for shortcuts`);
    assert.equal(textOf(await $.ui.render(desktopHint({ hint: '中文' }, own.length + 5))), own);
    assert.equal(textOf(await $.ui.render(desktopHint({ hint: '中文' }, own.length + 6))), `${own}  中文`);
  });
  test('PromptHint passes the original event through when no job exists or the prompt is a draft', async ($, on) => {
    const seen = [];
    on('ui.render', { component: 'PromptHint' }, (_, e) => { seen.push(e); return { type: 'Text', children: ['original hint'] }; });
    const { clock } = world($, on);
    const empty = hint();
    assert.equal(textOf(await $.ui.render(empty)), 'original hint');
    assert.equal(seen.at(-1), empty);
    await $.ui.render(row()); await clock.settle();
    const draft = hint({ isDraft: true });
    assert.equal(textOf(await $.ui.render(draft)), 'original hint');
    assert.equal(seen.at(-1), draft);
  });
  test('commands omit output and preview controls in inline traces and the task pane', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    const output = '        }\n\n    }\n\n    /**\n     * Address snapshot';
    data.tail = [null, 2, 0].map((exitCode, index) => ({ seq: String(index), positionSeq: `start-${index}`, type: 'command.completed', text: '$ echo hello', output, exitCode, durationMs: 1200 }));
    data.tail.push({ type: 'command.started', text: '$ started', output: 'hidden', exitCode: 2 });
    // A heredoc's body is not worth a row of glyphs: the row says it was cut.
    // The last three fold, and the fold names the newest command.
    data.tail.push({ type: 'command.completed', text: "$ apply_patch <<'PATCH' ⏎ *** Begin Patch ⏎ PATCH", exitCode: 0, durationMs: 1200 });
    const tree = liveTree($.ui.resolve(row()), data, 40, 0);
    const commands = rowsOf(tree).filter(node => node.props.wrap === 'truncate-middle');
    assert.deepEqual(commands.map(textOf), ['● $ echo hello · exit 2 · 1s', "  ⎿  $ apply_patch <<'PATCH' …"]);
    assert.equal(commands[0].children[0].props.color, 'red');
    assert.ok(rowsOf(tree).some(node => textOf(node) === '● Ran 1 shell command'));
    assert.ok(rowsOf(tree).some(node => textOf(node) === '● Running 3 shell commands…'));
    assert.doesNotMatch(textOf(tree), /Output preview|Address snapshot|\/\*\*|\}|hidden/);
    const fold = { Button: props => ({ type: 'Button', props, children: [props.label] }), isOpen: () => false, toggle: () => {} };
    const original = JSON.stringify(data);
    for (const open of [new Set(), new Set(['command-output-start-1'])]) {
      fold.isOpen = key => open.has(key);
      const pane = liveTree($.ui.resolve(row()), data, 80, 0, 48, undefined, undefined, false, fold);
      assert.doesNotMatch(textOf(pane), /Output preview|Address snapshot|\/\*\*|\}|hidden/);
      assert.ok(rowsOf(pane).some(node => textOf(node) === '● $ echo hello · exit 2 · 1s'));
    }
    assert.equal(JSON.stringify(data), original);
  });
});

describe('body indent and startup noise', () => {
  const source = '| Name | Detail |\n|---|:--:|\n| 中文😀 | **bold** *italic* `code` [link](https://example.com) |\n| second | final cell |';
  test('indents every body node two cells and subtracts two from clipping and the native Markdown container in live and result cards', ($, on) => {
    world($, on);
    const ui = $.ui.resolve(row());
    const data = fixture();
    data.pendingQuestion = { requestId: 'q', text: 'question\ncontinued', openedAt: data.startedAt, expiresAt: null };
    data.lastMessage.text = source;
    data.tail.push({ type: 'other', text: 'x'.repeat(100) });
    for (const result of [undefined, { output: 'CURSOR: abc123456' }]) {
      const tree = liveTree(ui, data, 26, 0, undefined, result, result ? undefined : 200);
      assert.equal(tree.children.length, 2);
      assert.match(textOf(tree.children[0]), /^● Codex/);
      const body = tree.children[1];
      assert.equal(body.props.paddingLeft, 2);
      assert.equal(body.children[0].props.width, 24);
      const message = result ? rowsOf(tree).find(node => node.type === 'Box')
        : rowsOf(tree).find(node => node.type === 'Box').children[1].children[0];
      assert.match(textOf(message), /\*\*Name\*\*/);
      assert.match(textOf(message), /中文😀/);
      assert.ok(textOf(message).includes('**bold** *italic* `code` [link](https://example.com)'));
      assert.match(textOf(message), /final cell/);
      if (!result) {
        assert.equal(textOf(rowsOf(tree).at(-1)), 'x'.repeat(24));
        assert.ok(rowsOf(tree).some(node => textOf(node) === ' '));
        assert.ok(rowsOf(tree).some(node => textOf(node).startsWith('$ npm')));
        assert.ok(rowsOf(tree).some(node => textOf(node).includes('question\ncontinued')));
      }
    }
  });
  test('removes startup events and duplicate warnings before tail limiting without mutating data', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.tail = [{ type: 'job.started', text: 'Job started' }, { type: 'source.warning', text: 'warning' }, { type: 'source.warning', text: 'distinct warning' }, ...Array.from({ length: 15 }, () => ({ type: 'source.warning', text: 'warning' }))];
    const original = JSON.stringify(data);
    const tree = liveTree($.ui.resolve(row()), data, 100, 0);
    assert.deepEqual(rowsOf(tree).slice(1).map(textOf), [' ', 'warning', ' ', 'distinct warning']);
    assert.ok(rowsOf(tree).slice(2).filter(node => textOf(node) !== ' ').every(node => node.props.dimColor));
    assert.equal(JSON.stringify(data), original);
    data.tail = [{ type: 'job.started', text: 'Job started' }];
    assert.equal(rowsOf(liveTree($.ui.resolve(row()), data, 100, 0)).length, 1);
  });
  test('status detail prefers changed files, then clipped latest tail, then only label and time', () => {
    const data = fixture(); data.activeCommands = [];
    const now = Date.parse(data.startedAt);
    assert.equal(statusText([data], now), 'Codex · 1 running · fixture task 0s ✎ 1 files');
    data.files = []; data.tail.push({ text: '中文'.repeat(30) });
    assert.equal(statusText([data], now), `Codex · 1 running · fixture task 0s ${'中文'.repeat(7)}中`);
    data.tail = [];
    assert.equal(statusText([data], now), 'Codex · 1 running · fixture task 0s');
  });
});

describe('transcript block spacing', () => {
  test('separates every entry with one blank row without changing the entry budget', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.subAgents = [{ threadId: 'child', path: 'review', status: 'started', endedAt: null, startedSeq: '5', lastActivity: '$ inspect' }];
    data.tail = [
      { type: 'source.warning', text: 'Warning: timeout clamped' },
      { type: 'command.completed', text: '$ git status', exitCode: 0 },
      { type: 'message.completed', text: 'assistant: I will check the contract.' },
      { type: 'command.completed', text: '$ rg requestId', exitCode: 1, durationMs: 400 },
      { type: 'agent.activity', agentThreadId: 'child', text: '⇢ sub-agent review started' },
      { type: 'command.completed', text: '$ validate', output: 'validation failed', exitCode: 1 },
      { type: 'question.resolved', text: 'delivered' },
      { type: 'reasoning.completed', text: 'reasoning: Check the result.' },
      { type: 'message.completed', text: 'assistant: Finished.' },
      { type: 'source.warning', text: 'Warning: final note' },
    ].map((event, index) => ({ ...event, seq: String(index + 1), at: data.startedAt }));
    const original = JSON.stringify(data);
    const rendered = rowsOf(liveTree($.ui.resolve(row()), data, 120, Date.parse(data.startedAt), 48)).map(textOf);
    assert.deepEqual(rendered.slice(1), [
      ' ', 'Warning: timeout clamped', ' ', '● Ran 1 shell command',
      ' ', '› I will check the contract.',
      ' ', '● $ rg requestId · exit 1 · 0s', ' ', '⇢ review · running', '    $ inspect', ' ', '● $ validate · exit 1', ' ', '◆ ↓ Director reply\nanswer delivered',
      // The reasoning row between them is dropped, so one gap joins the blocks.
      ' ', '› Finished.',
      ' ', 'Warning: final note',
    ]);
    assert.ok(rendered[0].startsWith('● Codex'));
    assert.notEqual(rendered.at(-1), ' ');
    assert.ok(rendered.every((text, index) => text !== ' ' || rendered[index - 1] !== ' '));
    assert.equal(JSON.stringify(data), original);
  });
  test('treats each prose kind as a block and keeps a pending question together', ($, on) => {
    world($, on);
    const data = fixture(); data.activeCommands = []; data.files = []; data.lastMessage = null;
    const render = () => rowsOf(liveTree($.ui.resolve(row()), data, 120, Date.parse(data.startedAt))).map(textOf).slice(1);
    for (const type of ['message.completed', 'question.opened', 'director.notified', 'control.message.updated']) {
      data.tail = [{ type: 'command.started', text: '$ before' }, { type, text: 'body' }, { type: 'command.started', text: '$ after' }];
      const lines = render();
      assert.deepEqual(lines.slice(0, 3), [' ', '● Ran 1 shell command', ' ']);
      assert.ok(lines[3].endsWith('body'));
      assert.deepEqual(lines.slice(4), [' ', '● Running 1 shell command…', '  ⎿  $ after']);
      data.tail = [{ type, text: 'body' }];
      assert.equal(render().length, 2, 'only the existing header gap surrounds a lone block');
    }
    data.pendingQuestion = { requestId: 'q', text: 'Which source?\nChoose one.', openedAt: data.startedAt, expiresAt: null };
    data.tail = [{ type: 'command.started', text: '$ after' }, { type: 'source.warning', text: 'Warning: note' }];
    assert.deepEqual(render(), ['? Which source?\nChoose one.', 'waiting 0s', ' ', '● Ran 1 shell command', ' ', 'Warning: note']);
    data.pendingQuestion = null;
    data.activeCommands = fixture().activeCommands;
    data.files = fixture().files;
    assert.deepEqual(render(), ['$ npm test · 0s', '✎ main.ts (+3 −1)', ' ', '● Ran 1 shell command', ' ', 'Warning: note']);
  });
  test('separates result prose from files and agents without leading or trailing gaps', ($, on) => {
    world($, on);
    const data = fixture();
    data.subAgents = [{ threadId: 'child', path: 'review', status: 'completed', endedAt: data.startedAt, lastActivity: 'done' }];
    const render = () => rowsOf(liveTree($.ui.resolve(row()), data, 120, Date.parse(data.startedAt), undefined, { kind: 'DONE' })).map(textOf).slice(1);
    for (const kind of ['assistant', 'reasoning']) {
      data.lastMessage = { kind, text: 'Final answer', at: data.startedAt };
      data.files = fixture().files;
      assert.deepEqual(render(), ['Final answer', ' ', '✎ main.ts (+3 −1)', '⇢ review · done', '    done']);
      data.files = [];
      assert.deepEqual(render(), ['Final answer', ' ', '⇢ review · done', '    done']);
    }
    data.lastMessage = null;
    assert.deepEqual(render(), ['⇢ review · done', '    done']);
    data.lastMessage = fixture().lastMessage;
    data.subAgents = [];
    assert.deepEqual(render(), ['Checking the change']);
  });
  test('wraps failure reasons in red instead of clipping them to one row', ($, on) => {
    world($, on);
    const data = fixture();
    data.activeCommands = []; data.files = []; data.lastMessage = null;
    const reason = 'Job failed: ACP connection closed (signal SIGTERM)\nShutdown timed out after 3s, forcing exit.';
    data.tail = [{ seq: '1', at: data.startedAt, type: 'job.failed', text: reason }];
    const nodes = rowsOf(liveTree($.ui.resolve(row()), data, 40, Date.parse(data.startedAt)));
    const failure = nodes.find(node => textOf(node).startsWith('Job failed:'));
    assert.equal(textOf(failure), reason);
    assert.equal(failure.props.color, 'red');
    assert.equal(failure.props.wrap, 'wrap');
  });
  test('surfaces MCP startup and rerouted model in the task pane', ($, on) => {
    world($, on);
    const data = fixture();
    data.activeCommands = []; data.files = []; data.lastMessage = null;
    data.model = 'gpt-5.3';
    data.tail = [
      { seq: '1', at: data.startedAt, type: 'mcp.startup.updated', text: 'MCP github: starting' },
      { seq: '2', at: data.startedAt, type: 'model.rerouted', text: 'Model rerouted: gpt-5.4 → gpt-5.3 (highRiskCyberActivity)' },
    ];
    const ui = { ...$.ui.resolve(row()), Button: props => ({ type: 'Button', props, children: props.children ?? [props.label] }) };
    const rendered = textOf(paneBody(ui, [data], 160, 30, Date.parse(data.startedAt), null, () => {}));
    assert.match(rendered, /MCP github: starting/);
    assert.match(rendered, /Model rerouted: gpt-5\.4 → gpt-5\.3 \(highRiskCyberActivity\)/);
    assert.match(rendered, /Codex · gpt-5\.3/);
  });
  test('folds command.interaction stdin writes with shell commands and cleans up expanded stdin rows', ($, on) => {
    world($, on);
    const ui = $.ui.resolve(row());
    const data = fixture();
    data.activeCommands = []; data.files = []; data.lastMessage = null;
    const at = data.startedAt;
    data.tail = [
      { seq: '1', at, type: 'command.started', text: '$ python3 -B -i -q' },
      { seq: '2', at, type: 'command.interaction', text: 'stdin 89995: exec("\\nimport runpy, pathlib\\nprint(1)\\n") ⏎ ' },
      { seq: '3', at, type: 'command.interaction', text: 'stdin 89995:  ⏎ import os ⏎ print(os.getcwd()) ⏎ ' },
      { seq: '4', at, type: 'command.completed', text: '$ echo done', exitCode: 0, durationMs: 1000 },
    ];
    // Collapsed while running: merged into one group, active preview shows clean latest command.
    const collapsed = rowsOf(liveTree(ui, data, 120, Date.parse(at), 48)).map(textOf).slice(1);
    assert.deepEqual(collapsed, [' ', '● Running 4 shell commands…', '  ⎿  $ echo done']);
    // When stdin is the newest active item, preview strips PID/escapes and avoids "$ stdin ...".
    const activeStdin = { ...data, tail: data.tail.slice(0, 2) };
    const stdinPreview = rowsOf(liveTree(ui, activeStdin, 120, Date.parse(at), 48)).map(textOf).slice(1);
    assert.deepEqual(stdinPreview, [' ', '● Running 2 shell commands…', '  ⎿  stdin › exec(" import runpy, pathlib print(1) ")']);
    // Expanded fold renders clean stdin › lines without double "$ stdin <pid>:" prefix.
    const fold = { Button: props => ({ type: 'Button', props, children: [props.label] }), isOpen: () => true, toggle: () => {} };
    const expanded = rowsOf(liveTree(ui, { ...data, status: 'completed', endedAt: at }, 120, Date.parse(at), 48, undefined, undefined, false, fold)).map(textOf).slice(1);
    assert.deepEqual(expanded, [
      ' ',
      '● Ran 4 shell commands ▾',
      '    $ python3 -B -i -q',
      '    stdin › exec(" import runpy, pathlib print(1) ")',
      '    stdin › import os …',
      '    ● $ echo done · 1s',
    ]);
  });
  test('keeps a running command that streams output inside its shell command group', ($, on) => {
    world($, on);
    const ui = $.ui.resolve(row());
    const data = fixture();
    data.activeCommands = []; data.files = []; data.lastMessage = null;
    const at = data.startedAt;
    data.tail = [
      { seq: '1', at, type: 'command.completed', text: '$ pwd', exitCode: 0, durationMs: 0 },
      { seq: '2', at, type: 'command.output.delta', text: '$ a1 cd-pipeline run list', output: 'partial' },
      { seq: '3', at, type: 'command.started', text: '$ a1 cd-pipeline run get 1' },
    ];
    const collapsed = rowsOf(liveTree(ui, data, 120, Date.parse(at), 48)).map(textOf).slice(1);
    assert.deepEqual(collapsed, [' ', '● Running 3 shell commands…', '  ⎿  $ a1 cd-pipeline run get 1']);
  });
});
