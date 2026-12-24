// Live two-turn conversations: the second message only makes sense after the
// first one. Not part of `npm test`; needs an OpenAI-compatible endpoint:
//
//   LLM_TEST_CUSTOM_URL=... LLM_TEST_CUSTOM_KEY=... LLM_TEST_MODELS=... \
//   LLM_TEST_HISTORY=none|text|diff node test/llm/llm_conversations.test.js
//
// Both turns run on one canvas. A turn is `flow` when what it refers to is
// still on the canvas, and `history` when only the conversation says it.
// With SENTRY_DSN set, each chat is one conversation and each turn one trace.
const fs = require('fs'), os = require('os'), path = require('path');
const { loadPluginSandbox, buildEditorMock, clone } = require('../helpers.js');
const ROOT = path.resolve(__dirname, '..', '..');
const tracing = require(path.join(ROOT, 'src', 'tracing.js'));
const env = process.env, HISTORY = env.LLM_TEST_HISTORY || 'none', LABEL = env.LLM_TEST_RUN_LABEL || HISTORY;

const n = (id, type, name, x, y, wires, extra) => Object.assign({ id, type, z: 't1', name, x, y, wires: wires || [] }, extra || {});
const tickLog = (every) => [
  n('a', 'inject', 'tick', 150, 100, [['b']], { repeat: every || '', props: [{ p: 'payload' }], payload: '', payloadType: 'date' }),
  n('b', 'debug', 'log', 450, 100, [], { active: true, complete: 'payload' })];
const CALC = 'msg.payload = Math.round(msg.payload * 1.8 + 32);\nreturn msg;';
const get = (f, id) => f.find((x) => x.id === id);
const type = (f, t) => f.filter((x) => x.type === t);
const every = (s) => (f) => Number((get(f, 'a') || {}).repeat) === s ? null : 'inject repeats every "' + (get(f, 'a') || {}).repeat + '" s';
const named = (v) => (f) => (get(f, 'b') || {}).name === v ? null : 'the debug is named "' + (get(f, 'b') || {}).name + '"';
const delay = (s) => (f) => {
  const d = type(f, 'delay')[0]; if (!d) return 'no delay node';
  const secs = Number(d.timeout) * ({ milliseconds: 0.001, minutes: 60 }[d.timeoutUnits] || 1);
  return secs === s ? null : 'the delay is ' + d.timeout + ' ' + d.timeoutUnits;
};
const counts = (step) => (f) => {
  const fn = type(f, 'function')[0]; if (!fn) return 'no function node';
  try {
    const store = {}, ctx = { get: (k) => store[k], set: (k, v) => { store[k] = v; } };
    const run = new Function('msg', 'context', 'flow', 'global', 'node', String(fn.func));
    const node = { status() {}, send() {}, warn() {}, error() {} };
    const out = [0, 1, 2].map(() => { const m = run({ payload: 0 }, ctx, ctx, ctx, node); return Number((m || {}).payload); });
    return out[2] - out[1] === step ? null : 'counts ' + out.join(',');
  } catch (e) { return 'function throws: ' + e.message; }
};

const CHATS = [
  { name: 'undo an interval', nodes: () => tickLog('10'), turns: [
    { prompt: '`inject_tick` の間隔を30秒にしてください。', check: every(30) },
    { kind: 'history', prompt: 'やっぱり元の間隔に戻してください。', check: every(10) }] },
  { name: 'undo a rename', nodes: () => tickLog('10'), turns: [
    { prompt: '`debug_log` の名前を result に変えてください。', check: named('result') },
    { kind: 'history', prompt: '前の名前に戻してください。', check: named('log') }] },
  { name: 'undo a delete', nodes: () => { const [a, b] = tickLog('10'); a.wires = [['c']];
    return [a, n('c', 'function', 'calc', 300, 100, [['b']], { func: CALC, outputs: 1 }), b]; }, turns: [
    { prompt: '`function_calc` を削除して、`inject_tick` を `debug_log` に直接つないでください。', check: (f) => type(f, 'function').length ? 'the function is still there' : null },
    { kind: 'history', prompt: 'さっき消したノードを元に戻してください。', check: (f) => {
      const fn = type(f, 'function')[0]; if (!fn) return 'the function did not come back';
      try { return new Function('msg', String(fn.func))({ payload: 100 }).payload === 212 ? null : 'the function lost its code'; } catch (e) { return 'the function lost its code'; } } }] },
  { name: 'ask, then build it', nodes: () => tickLog('10'), turns: [
    { mode: 'ask', prompt: 'msg.payload が 30 より大きいときだけ `debug_log` に届くようにするには、どのノードを使えばいいですか？', check: (f, r) => /switch/i.test(r) ? null : 'the answer does not name switch' },
    { kind: 'history', prompt: 'では、それを追加してください。', check: (f) => {
      const s = type(f, 'switch')[0]; if (!s) return 'no switch node';
      return JSON.stringify(s.rules || []).indexOf('30') !== -1 ? null : 'the switch does not test 30'; } }] },
  { name: 'a naming rule', nodes: () => tickLog('10'), turns: [
    { prompt: 'これから追加するノードの名前は、先頭に room1_ を付けてください。まず `inject_tick` と `debug_log` の間に、payload を "ok" にする change ノードを追加してください。',
      check: (f) => { const c = type(f, 'change')[0]; return !c ? 'no change node' : /^room1_/.test(c.name) ? null : 'the change is named "' + c.name + '"'; } },
    { kind: 'history', prompt: '`inject_tick` につながる debug ノードをもう1つ追加してください。', check: (f) => {
      const d = type(f, 'debug').filter((x) => x.id !== 'b')[0]; return !d ? 'no new debug' : /^room1_/.test(d.name) ? null : 'the new debug is named "' + d.name + '"'; } }] },
  { name: 'adjust a delay', nodes: () => tickLog('10'), turns: [
    { prompt: '`inject_tick` と `debug_log` の間に、5秒待つ delay ノードを追加してください。', check: delay(5) },
    { kind: 'flow', prompt: 'やっぱり3秒にしてください。', check: delay(3) }] },
  { name: 'adjust a counter', nodes: () => tickLog('10'), turns: [
    { prompt: '`inject_tick` と `debug_log` の間に、メッセージが来るたびに1ずつ増える数を payload に入れる function ノードを追加してください。', check: counts(1) },
    { kind: 'flow', prompt: '2ずつ増えるようにしてください。', check: counts(2) }] },
  { name: 'extend what was added', nodes: () => tickLog('10'), turns: [
    { prompt: '`inject_tick` につながる debug ノードをもう1つ追加して、名前を second にしてください。', check: (f) => type(f, 'debug').some((d) => d.name === 'second') ? null : 'no debug named second' },
    { kind: 'flow', prompt: '今追加したノードを無効にしてください。', check: (f) => { const d = type(f, 'debug').find((x) => x.name === 'second'); return !d ? 'second is gone' : (d.d === true || d.active === false) ? null : 'second is still enabled'; } }] },
];

function makeCore() {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-chat-')), store = { llmPluginSettings: { provider: 'custom' } };
  return require(path.join(ROOT, 'src', 'llm_core.js'))({ nodes: {}, log: { info() {}, warn() {}, error() {} },
    settings: { userDir, get: (k) => store[k], set: (k, v) => { store[k] = v; return Promise.resolve(); } } });
}

async function turn(core, P, mock, model, chat, t, i, history) {
  const mode = t.mode || 'agent', agent = 'llm-plugin-' + mode;
  const flow = clone(P.UI.getFlowsByIds(['t1'], { includeCanvasExtras: true }));
  return tracing.newTrace(() => tracing.agent(agent, {
    'gen_ai.request.model': model, 'llm_plugin.mode': mode, 'llm_plugin.scenario': chat.name, 'llm_plugin.run_label': LABEL,
    'llm_plugin.history': HISTORY, 'llm_plugin.turn': i + 1, 'llm_plugin.refers_to': t.kind || 'first',
  }, async (span) => {
    tracing.setConversationId(chat.id);
    const settings = Object.assign({}, core.getPluginSettings(), { customBaseUrl: env.LLM_TEST_CUSTOM_URL,
      customApiKey: env.LLM_TEST_CUSTOM_KEY, customReasoningEffort: env.LLM_TEST_REASONING_EFFORT || '' });
    const messages = core.buildMessages(t.prompt, flow, 't1', settings, { mode, history: HISTORY === 'none' ? [] : history, historyDetail: HISTORY });
    const reply = await core.generateWithProvider('custom', settings, model, messages, { timeoutMs: 120000, agentName: agent });
    history.push({ prompt: t.prompt, reply, flow });
    let problem = null;
    if (mode === 'agent') {
      problem = await tracing.tool(agent, 'import_flow', 'Apply the reply to the canvas', {}, async (s) => {
        const r = await P.Importer.importFlowFromMessage(reply, { mode: 'agent', allowedWorkspaceIds: ['t1'] });
        if (!r || !r.ok) tracing.fail(s, 'import_failed', String(r && r.error).slice(0, 200));
        return r && r.ok ? null : 'nothing to import: ' + String(r && r.error).slice(0, 100);
      });
    }
    problem = problem || tracing.tool(agent, 'check_turn', 'Did the canvas end up as the user asked?', {}, (s) => {
      const p = t.check(mock.snapshot('t1'), reply); if (p) tracing.fail(s, 'wrong_result', p); return p; });
    span.setAttributes({ 'llm_plugin.pass': problem ? 'no' : 'yes', 'llm_plugin.problem': problem || 'ok' });
    if (problem) tracing.fail(span, 'wrong_result', problem);
    return { problem, reply };
  }));
}

(async function main() {
  tracing.init();
  const core = makeCore(); let failed = 0;
  for (const model of (env.LLM_TEST_MODELS || '').split(',').filter(Boolean)) {
    // LLM_TEST_PARALLEL chats side by side; hosted endpoints answer 429 to more.
    const queue = CHATS.map((c, k) => [c, k]);
    const next = async () => { while (queue.length) await play(...queue.shift()); };
    const play = async (c, k) => {
      const chat = Object.assign({}, c, { id: 'chat-' + LABEL + '-' + process.pid + '-' + (k + 1) });
      const mock = buildEditorMock({ tabs: [{ id: 't1', type: 'tab', label: 'Flow 1' }], nodes: clone(c.nodes()), junctions: [], groups: [], configs: [], activeId: 't1' });
      const P = loadPluginSandbox(mock.RED), history = [];
      for (let i = 0; i < c.turns.length; i++) {
        let r; try { r = await turn(core, P, mock, model, chat, c.turns[i], i, history); } catch (e) { r = { problem: 'error: ' + e.message, reply: '' }; }
        if (r.problem) failed++;
        await new Promise((done) => setTimeout(done, parseInt(env.LLM_TEST_GAP_MS, 10) || 0));
        console.log(JSON.stringify({ model, history: HISTORY, chat: c.name, turn: i + 1, kind: c.turns[i].kind || 'first', problem: r.problem, reply: r.problem ? r.reply.slice(0, 400) : undefined }));
        if (r.problem) break;      // the next message would refer to something that never happened
      }
    };
    await Promise.all(Array.from({ length: parseInt(env.LLM_TEST_PARALLEL, 10) || 1 }, next));
  }
  await tracing.flush(15000);
  process.exit(failed ? 1 : 0);
})();
