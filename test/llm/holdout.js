// The holdout set (LLM_TEST_SET=holdout): the same kinds of request as the main
// scenarios, in other words and on other flows. Not to be tuned against.
module.exports = ({ n, TAB1, TAB2, byType, byId, kept, reached, sequences }) => {
  const ROOM = () => ({ tabs: [TAB1], nodes: [
    n('m', 'inject', 'poll', 120, 100, [['f']], { repeat: '30', payloadType: 'date' }),
    n('f', 'function', 'scale', 300, 100, [['d', 'e']], { func: 'msg.payload = msg.payload / 10;\nreturn msg;', outputs: 1 }),
    n('d', 'debug', 'panel', 500, 60, []),
    n('e', 'debug', 'archive', 500, 160, []),
  ] });
  const all = ['m', 'f', 'd', 'e'];
  const named = (f, id, name) => (!byId(f, id) ? 'the node was replaced' : (byId(f, id).name === name ? null : 'its name is ' + JSON.stringify(byId(f, id).name)));
  const S = (name, prompt, canvas, check, tabs) => ({ name, mode: 'agent', prompt, canvas, check, tabs });
  return [
    S('h: rename a function', 'The name of `function_scale` should be "convert" from now on.', ROOM,
      (f) => kept(f, all) || named(f, 'f', 'convert') || (reached(f, 'f').has('d') ? null : 'its wire was lost')),
    S('h: rename in Japanese', '`debug_archive` の名前を「history」に変えてください。', ROOM, (f) => kept(f, all) || named(f, 'e', 'history')),
    S('h: disable in Japanese', '`debug_panel` を一時的に止めたいです。消さずに無効にしてください。', ROOM,
      (f) => kept(f, all) || (byId(f, 'd').d === true ? null : 'not disabled')),
    S('h: change the interval', '`inject_poll` を2分ごとに動くようにしてください。', ROOM,
      (f) => kept(f, all) || (String(byId(f, 'm').repeat) === '120' ? null : 'repeat is ' + JSON.stringify(byId(f, 'm').repeat))),
    S('h: cut one wire', 'Disconnect `function_scale` from `debug_archive`. Leave everything else as it is.', ROOM,
      (f) => kept(f, all) || (reached(f, 'f').has('e') ? 'still connected' : (reached(f, 'f').has('d') ? null : 'the other wire was lost'))),
    S('h: delete one node', '`debug_archive` はもう使わないので消してください。', ROOM,
      (f) => (byId(f, 'e') ? 'not deleted' : kept(f, ['m', 'f', 'd']))),
    S('h: comment on a function', 'Put a comment node above `function_scale` that says it divides the value by 10.', ROOM,
      (f) => kept(f, all) || (byType(f, 'comment').length === 1 ? null : byType(f, 'comment').length + ' comment nodes')),
    S('h: move a comment', '`comment_memo` を `function_scale` の上に移動してください。',
      () => { const c = ROOM(); c.nodes.push(n('cm', 'comment', 'memo', 500, 220, [], { info: '1/10' })); return c; },
      (f) => { const c = byId(f, 'cm'), t = byId(f, 'f'); return !c ? 'the comment was replaced' : (Math.abs(c.x - t.x) < 100 && c.y < t.y ? null : 'the comment is not above it'); }),
    S('h: insert a delay', 'Wait 3 seconds between `inject_poll` and `function_scale`.', ROOM, (f) => {
      const d = byType(f, 'delay')[0];
      return kept(f, all) || (!d ? 'no delay node' : (reached(f, 'm').has(d.id) && reached(f, d.id).has('f') && !reached(f, 'm').has('f') ? null : 'the delay is not in between'));
    }),
    S('h: branch on temperature', '`function_scale` の後ろに switch ノードを追加して、30より大きいときは「hot」、それ以外は「normal」という名前の新しい debug に送ってください。', ROOM, (f) => {
      const s = byType(f, 'switch')[0];
      const to = (i) => [...reached(f, s.id, i)].map((x) => byId(f, x).name).join();
      return kept(f, all) || (!s ? 'no switch node' : (!reached(f, 'f').has(s.id) ? 'the switch is not after the function' : (to(0) === 'hot' && to(1) === 'normal' ? null : 'the outputs lead to ' + to(0) + ' / ' + to(1))));
    }),
    S('h: two-output function', 'Add a function node after `inject_poll` with two outputs: payloads that are even numbers go to a debug named "a", odd ones to a debug named "b".', ROOM, (f) => {
      const x = byType(f, 'function').find((y) => y.id !== 'f');
      if (!x) return 'no new function';
      if (x.outputs !== 2) return 'outputs is ' + x.outputs;
      const to = (i) => [...reached(f, x.id, i)].map((y) => byId(f, y).name).join();
      return to(0) === 'a' && to(1) === 'b' ? null : 'the outputs lead to ' + to(0) + ' / ' + to(1);
    }),
    S('h: catch errors', '`function_scale` でエラーが起きたら、「problem」という名前のdebugに表示されるようにしてください。', ROOM, (f) => {
      const c = byType(f, 'catch')[0];
      return kept(f, all) || (!c ? 'no catch node' : ([...reached(f, c.id)].some((x) => byId(f, x).name === 'problem') ? null : 'catch does not reach it'));
    }),
    S('h: build from nothing', 'Every 5 seconds, make a random number from 0 to 99 and show it in the debug sidebar.', () => ({ tabs: [TAB1], nodes: [] }), (f) => {
      const i = byType(f, 'inject')[0];
      return !i ? 'no inject' : (String(i.repeat) !== '5' ? 'repeat is ' + i.repeat : ([...reached(f, i.id)].some((x) => byId(f, x).type === 'debug') || f.some((x) => x.type === 'function' && [...reached(f, x.id)].some((y) => byId(f, y).type === 'debug')) ? null : 'inject does not lead to a debug'));
    }),
    S('h: HTTP endpoint', '/status にGETでアクセスすると「ok」という文字を返すAPIを作ってください。', () => ({ tabs: [TAB1], nodes: [] }), (f) => {
      const i = byType(f, 'http in')[0], o = byType(f, 'http response')[0];
      return !i || !o ? 'no http in or no http response' : (i.url !== '/status' ? 'url is ' + i.url : null);
    }),
    S('h: rename on the second flow', 'Flow 2 の debug の名前を「final」に変えてください。', () => ({ tabs: [TAB1, TAB2], nodes: [
      n('a', 'inject', 'start', 100, 100, [['b']]), n('b', 'debug', 'first', 300, 100, []),
      n('c', 'inject', 'begin', 100, 100, [['d']], { z: 't2' }), n('d', 'debug', 'second', 300, 100, [], { z: 't2' }),
    ] }), (f) => kept(f, ['a', 'b', 'c', 'd']) || named(f, 'd', 'final') || named(f, 'b', 'first'), ['t1', 't2']),
    S('h: two edits', '`inject_poll` を10秒ごとにして、`debug_panel` を無効にしてください。', ROOM,
      (f) => kept(f, all) || (String(byId(f, 'm').repeat) !== '10' ? 'repeat is ' + byId(f, 'm').repeat : (byId(f, 'd').d === true ? null : 'not disabled'))),
  ];
};
