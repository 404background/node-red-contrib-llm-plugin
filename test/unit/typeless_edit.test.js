// A reply may edit an existing node by alias alone, without `type`.
//
// The schema is a delta, and models often send only what changed:
//   { "nodes": { "function_format_time": { "props": { "func": "..." } } } }
// Only the flow the reply was asked about knows that alias is a function
// node. The Import button (which Agent mode clicks itself) used to be decided
// without that flow, so such a reply read as "no flow": no button, and Agent
// mode applied nothing, without a word. Found while recording a demo with
// gpt-oss-120b on 2026-11-29.
const { ok, summary, fence, loadPluginSandbox, buildEditorMock } = require('../helpers.js');

const TABS = [{ id: 't1', type: 'tab', label: 'Main' }];

function nodes() {
  return [
    { id: 'inj', type: 'inject', z: 't1', name: 'timestamp', payloadType: 'date',
      x: 100, y: 100, wires: [['fn']] },
    { id: 'fn', type: 'function', z: 't1', name: 'format_time', func: 'return msg;', outputs: 1,
      x: 300, y: 100, wires: [['dbg']] },
    { id: 'dbg', type: 'debug', z: 't1', name: 'show', active: true, x: 500, y: 100, wires: [] },
  ];
}

const REPLY = fence({
  nodes: { function_format_time: { props: { func: 'msg.payload = "Now: " + msg.payload;\nreturn msg;' } } },
});

function sandbox() {
  const mock = buildEditorMock({ tabs: TABS, nodes: nodes(), activeId: 't1' });
  return { mock, LLMPlugin: loadPluginSandbox(mock.RED) };
}

async function typelessEditCarriesAFlow() {
  const { LLMPlugin } = sandbox();
  ok(LLMPlugin.Importer.extractFlowNodes(REPLY).length === 0,
    'without the flow, a type-less edit converts to nothing (the old check)');
  ok(LLMPlugin.Importer.replyCarriesFlow(REPLY, { targetFlowIds: ['t1'] }) === true,
    'with the flows the reply was asked about, it carries a flow');
  ok(LLMPlugin.Importer.replyCarriesFlow(REPLY, { homeWorkspaceId: 't1' }) === true,
    'the home workspace is enough when no target flows were recorded');
  ok(LLMPlugin.Importer.replyCarriesFlow(REPLY, {}) === true,
    'with no meta at all, the active flow is used');
  ok(LLMPlugin.Importer.replyCarriesFlow(REPLY, { targetFlowIds: ['gone'] }) === true,
    'a target flow that no longer exists falls back to the active flow');
}

async function unknownAliasStillCarriesNothing() {
  const { LLMPlugin } = sandbox();
  const reply = fence({ nodes: { function_nowhere: { props: { func: 'return msg;' } } } });
  ok(LLMPlugin.Importer.replyCarriesFlow(reply, { targetFlowIds: ['t1'] }) === false,
    'a type-less entry naming no existing node is still not a flow');
  ok(LLMPlugin.Importer.replyCarriesFlow('Use an inject node and a debug node.', {}) === false,
    'a plain answer is not a flow');
}

async function typelessEditIsApplied() {
  const { mock, LLMPlugin } = sandbox();
  await LLMPlugin.Importer.importFlowFromMessage(REPLY, { mode: 'agent', allowedWorkspaceIds: ['t1'] });
  const fn = mock.snapshot('t1').find((n) => n.id === 'fn');
  ok(fn && fn.type === 'function' && /Now: /.test(fn.func),
    'the edit lands on the existing function node');
}

(async () => {
  await typelessEditCarriesAFlow();
  await unknownAliasStillCarriesNothing();
  await typelessEditIsApplied();
  summary();
})();
