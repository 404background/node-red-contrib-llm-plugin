// The shared engine's two durability guarantees, plus the packaging
// assumption it now depends on.
//
// (1) CREDENTIAL KEY — `_credentialSecret` belongs to the Node-RED runtime.
//     It generates that key, and it DELETES it the moment the user sets their
//     own `credentialSecret` in settings.js. An earlier build both wrote to it
//     and derived from it, so that (documented, encouraged) change silently
//     made every stored API key undecryptable. The plugin now keeps its own
//     secret and only READS the runtime's to decrypt older blobs.
//
// (2) SETTINGS WRITES — a failed write reaches the caller, rather than an
//     unhandled rejection and a "saved" setting that was never written.
//
// Everything the plugin keeps is in one folder, <userDir>/llm-plugin.
//
// (3) PACKAGING — the system prompt has no embedded fallback, so it must ship.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ok, summary } = require('../helpers.js');

const CORE = path.resolve(__dirname, '..', '..', 'src', 'llm_core.js');

// llm_core is a per-process singleton, so a "restart" has to be a real
// subprocess. `store` stands in for Node-RED's settings storage and is handed
// back out as JSON so the next session can start from it.
const BOOT = `
let store = JSON.parse(process.env.STORE);
const calls = [];
const RED = {
  settings: {
    userDir: process.env.DIR,
    get: (k) => store[k],
    set: (k, v) => { calls.push(k); store[k] = v; return Promise.resolve(); },
    delete: (k) => { delete store[k]; return Promise.resolve(); }
  },
  log: { info() {}, warn() {}, error() {} }
};
const core = require(${JSON.stringify(CORE)})(RED);
`;

function session(dir, store, body) {
  return execFileSync(process.execPath, ['-e', BOOT + body], {
    env: { ...process.env, DIR: dir, STORE: JSON.stringify(store) }, encoding: 'utf8'
  }).trim();
}

function tmpUserDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function credentialKeyIsPluginOwned() {
  console.log('The credential key is the plugin\'s own, not the runtime\'s');
  const dir = tmpUserDir('llmp-key-');

  const store = JSON.parse(session(dir, {}, `
    (async () => {
      await core.savePluginSettings({ provider: 'openai', openaiApiKey: 'sk-persisted-key' });
      console.log(JSON.stringify({ store, calls }));
    })();
  `)).store;

  const keyFile = path.join(dir, 'llm-plugin', 'credential.key');
  ok(fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8').trim().length > 0,
    'the plugin minted a secret of its own, in its folder');
  ok(Object.keys(store).length === 0,
    'and wrote nothing to the runtime settings (' + Object.keys(store).join(',') + ')');
  ok(!fs.readFileSync(path.join(dir, 'llm-plugin', 'settings.json'), 'utf8').includes('sk-'),
    'the API key is not left in plain settings');

  // The user now sets their own credentialSecret, which is when Node-RED
  // drops _credentialSecret. The stored key must still open.
  store.credentialSecret = 'the-users-own-secret';
  const recovered = session(dir, store, `console.log(core.getPluginSettings().openaiApiKey);`);
  ok(recovered === 'sk-persisted-key',
    'the stored key survives the user setting their own credentialSecret');
}

function legacyBlobsStillOpen() {
  console.log('\nAn existing install keeps its key');
  const crypto = require('crypto');
  const dir = tmpUserDir('llmp-legacy-');
  fs.mkdirSync(path.join(dir, 'llm-plugin'), { recursive: true });

  // A blob as the previous build wrote it: keyed off the runtime secret.
  const legacySecret = 'deadbeef'.repeat(8);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm', crypto.createHash('sha256').update(legacySecret).digest(), iv);
  const body = cipher.update(JSON.stringify({ openaiApiKey: 'sk-legacy-key' }), 'utf8', 'base64') +
    cipher.final('base64');
  fs.writeFileSync(path.join(dir, 'llm-plugin', 'credentials.json'), JSON.stringify({
    $: 'g1:' + iv.toString('hex') + ':' + cipher.getAuthTag().toString('hex') + ':' + body
  }));

  const store = { _credentialSecret: legacySecret };
  const out = session(dir, store, `console.log(core.getPluginSettings().openaiApiKey);`);
  ok(out === 'sk-legacy-key', 'a blob written by the previous build still decrypts');
}

function settingsWritesAreAwaited() {
  console.log('\nSettings writes are awaited, not dropped');
  const dir = tmpUserDir('llmp-async-');
  // settings.json cannot be written where a directory of that name sits.
  fs.mkdirSync(path.join(dir, 'llm-plugin', 'settings.json'), { recursive: true });

  const out = execFileSync(process.execPath, ['-e', `
    const RED = {
      settings: { userDir: process.env.DIR, get: () => undefined, set: () => Promise.resolve() },
      log: { info() {}, warn() {}, error() {} }
    };
    process.on('unhandledRejection', () => { console.log('UNHANDLED'); process.exit(0); });
    const core = require(${JSON.stringify(CORE)})(RED);
    core.savePluginSettings({ provider: 'ollama' })
      .then(() => console.log('RESOLVED'))
      .catch((e) => console.log('REJECTED:' + e.message));
  `], { env: { ...process.env, DIR: dir }, encoding: 'utf8' }).trim();

  ok(out.startsWith('REJECTED:'),
    'a failed settings write reaches the caller (got: ' + out.slice(0, 60) + ')');
  ok(!out.includes('UNHANDLED'), 'and never becomes an unhandled rejection');
}

// An older build kept the settings and the key in Node-RED's runtime
// settings. They move into the folder, and out of the runtime settings.
function runtimeSettingsMoveIntoTheFolder() {
  console.log('\nSettings an older build kept in the runtime move into the folder');
  const dir = tmpUserDir('llmp-move-');
  const store = { llmPluginSettings: { provider: 'ollama', ollamaUrl: 'http://gpu:11434' },
                  llmPluginCredentialSecret: 'cafe'.repeat(16) };
  const out = JSON.parse(session(dir, store, `
    setTimeout(() => console.log(JSON.stringify({ store, url: core.getPluginSettings().ollamaUrl })), 20);
  `));
  ok(out.url === 'http://gpu:11434', 'the settings still read the same');
  ok(!('llmPluginSettings' in out.store) && !('llmPluginCredentialSecret' in out.store),
    'and are gone from the runtime settings (' + Object.keys(out.store).join(',') + ')');
  ok(fs.readFileSync(path.join(dir, 'llm-plugin', 'credential.key'), 'utf8') === 'cafe'.repeat(16),
    'the key is the one the runtime held, so stored API keys still open');
}

function onlyTheStorageItUses() {
  console.log('\nOnly the storage it actually uses');

  // chats/ and checkpoints/ are created up front — creating them IS the
  // writability probe that picks baseDir.
  const bare = tmpUserDir('llmp-dirs-');
  session(bare, {}, `(async () => { await core.savePluginSettings({ provider: 'ollama' }); })();`);
  const bareEntries = fs.readdirSync(path.join(bare, 'llm-plugin')).sort();
  ok(bareEntries.join(',') === 'chats,checkpoints,settings.json',
    'no API key configured -> no credentials file (got: ' + bareEntries.join(',') + ')');

  const keyed = tmpUserDir('llmp-dirs2-');
  session(keyed, {}, `
    (async () => { await core.savePluginSettings({ provider: 'openai', openaiApiKey: 'sk-x' }); })();
  `);
  const keyedEntries = fs.readdirSync(path.join(keyed, 'llm-plugin')).sort();
  ok(keyedEntries.join(',') === 'chats,checkpoints,credential.key,credentials.json,settings.json',
    'a configured key adds the key file and the encrypted one, in the same folder (got: ' + keyedEntries.join(',') + ')');
  ok(!keyedEntries.some((f) => f.includes('client-events')),
    'no client-events log: nothing ever read it, and RED.log already carries those events');
}

// A configured key must not escape through any of the four routes out of the
// engine: an error string, the masked form the settings form reads, the file
// on disk, or the prompt.
function apiKeysDoNotEscape() {
  console.log('\nA configured API key stays put');
  const dir = tmpUserDir('llmp-sec-');
  const OPENAI = 'sk-proj-AAAABBBBCCCCDDDDEEEE';
  // Deliberately not `sk-`-shaped: a custom endpoint's key can be anything,
  // so pattern-based redaction alone never covers it.
  const CUSTOM = 'f3a91c4e-77bd-4a2e-9c10-8de55b0f1a22';

  const out = JSON.parse(session(dir, {}, `
    (async () => {
      await core.savePluginSettings({
        provider: 'custom', customBaseUrl: 'http://llm.internal:8080/v1',
        openaiApiKey: ${JSON.stringify(OPENAI)}, customApiKey: ${JSON.stringify(CUSTOM)}
      });
      const prompt = core.buildMessages('hi', [{
        id: 'n1', type: 'mqtt in', z: 't', broker: 'b1', x: 1, y: 1, wires: [[]],
        credentials: { user: 'admin', password: 'hunter2' }
      }], 't')[0].content;
      console.log(JSON.stringify({
        store: store,
        echoed: core.redactSecrets('Endpoint said: {"error":"bad token ${CUSTOM}"}'),
        thrown: core.redactSecrets('request failed for ${OPENAI}'),
        maskedLong: core.maskApiKey(${JSON.stringify(OPENAI)}),
        maskedShortA: core.maskApiKey('abc123'),
        maskedShortB: core.maskApiKey('abcdefgh1'),
        prompt: prompt
      }));
    })();
  `));

  ok(!out.echoed.includes(CUSTOM),
    'a custom key echoed back by the endpoint is redacted from the error');
  ok(!out.thrown.includes(OPENAI), 'an OpenAI key in an error is redacted');
  ok(out.maskedShortA === out.maskedShortB,
    'a mask does not disclose the length of a short key');
  ok(out.maskedLong !== OPENAI && out.maskedLong.length < OPENAI.length,
    'a long key is only ever shown masked');

  const raw = fs.readFileSync(path.join(dir, 'llm-plugin', 'credentials.json'), 'utf8');
  ok(!raw.includes(OPENAI) && !raw.includes(CUSTOM), 'neither key is at rest in plaintext');
  ok(!JSON.stringify(out.store).includes(OPENAI) && !JSON.stringify(out.store).includes(CUSTOM),
    'neither key reaches the Node-RED settings store');
  ok(fs.readdirSync(path.join(dir, 'llm-plugin')).every((f) => !f.includes('.tmp')),
    'the atomic write leaves no temp copy of the credentials behind');

  ok(!out.prompt.includes('hunter2') && !out.prompt.includes('credentials'),
    'node credentials are stripped from the flow context sent to the model');
  ok(!out.prompt.includes(OPENAI) && !out.prompt.includes(CUSTOM),
    'and no API key is in the prompt');
}

// With no key set, a request says so in words the chat shows as they are.
function aMissingKeyIsNamed() {
  console.log('\nA request with no API key set says so');
  const dir = tmpUserDir('llmp-nokey-');
  const out = session(dir, {}, `
    (async () => {
      await core.savePluginSettings({ provider: 'openai' });
      core.generateWithProvider('openai', core.getPluginSettings(), 'gpt-4o', [{ role: 'user', content: 'x' }], {})
        .then(() => console.log('SENT'))
        .catch((e) => console.log(core.redactSecrets(e.message)));
    })();
  `);
  ok(/API key is not configured/.test(out) && /LLM Plugin settings/.test(out),
    'the error names the missing key and where to set it (' + out + ')');
}

function systemPromptShips() {
  console.log('\nPackaging');
  const prompt = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'prompt_system.txt'), 'utf8');
  ok(prompt.length > 500, 'prompt_system.txt is present and not truncated');
  ok(/Vibe Schema/.test(prompt), 'and still describes the Vibe Schema');
  const ask = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'prompt_ask.txt'), 'utf8');
  ok(ask.length > 200, 'prompt_ask.txt ships too — neither has a fallback');
  ok(typeof require('../../src/llm_core.js') === 'function',
    'llm_core loads, which is what proves both prompts are readable');
}

// Ask and Agent are different jobs. Ask reads the flow and explains it, and is
// told not to propose one: a schema it emitted could not be applied from that
// mode anyway, so the two used to differ only in what the sidebar did with the
// reply — which left Ask answering "add a debug node" with a flow to import.
function askIsToldToExplainNotBuild() {
  console.log('\nAsk mode asks a different question');
  const dir = tmpUserDir('llmp-mode-');
  const flow = [{ id: 'n1', type: 'inject', z: 't', name: 'tick', x: 1, y: 1, wires: [[]] }];

  const out = JSON.parse(session(dir, {}, `
    const flow = ${JSON.stringify(flow)};
    console.log(JSON.stringify({
      ask:   core.buildMessages('what does this do?', flow, 't', {}, { mode: 'ask' })[0].content,
      askWithNoFlow: core.buildMessages('what does this do?', null, null, {}, { mode: 'ask' })[0].content,
      agent: core.buildMessages('add a debug node', flow, 't', {}, { mode: 'agent' })[0].content,
      byDefault: core.buildMessages('add a debug node', flow, 't', {})[0].content
    }));
  `));

  // The Ask prompt names the schema once, to say not to send one, so the
  // check is for the RULES that tell a model how to build it.
  ok(!/SEQUENCES AND GROUPS/.test(out.ask) && !/LAYOUT FIX/.test(out.ask),
    'Ask is not given the schema-building instructions');
  ok(/DIAGNOSE, DO NOT BUILD/.test(out.ask), 'it is told to diagnose rather than build');
  ok(/Name the node/.test(out.ask) && /which property/.test(out.ask),
    'and to point at the node and the property, which is what makes an answer actionable');
  ok(/single backticks/.test(out.ask),
    'node names come back in backticks, which is what the sidebar turns into links');
  ok(/Agent/.test(out.ask), 'and where to go if the user wants the change made');
  ok(out.ask.includes('tick'), 'but it still gets the flow — that is what it explains');

  ok(/NO FLOW WAS SENT/.test(out.askWithNoFlow),
    'and with nothing selected it is told so, rather than left promising a flow that is not there');

  ok(/SEQUENCES:/.test(out.agent) && /Vibe Schema/.test(out.agent),
    'Agent still gets the schema-building instructions');
  ok(out.agent === out.byDefault,
    'and so does a caller that names no mode, which is every existing one');
}

// "Put it back" needs the value from before the edit, which neither the canvas
// nor the reply holds any more.
function earlierTurnsAreSent() {
  console.log('\nEarlier turns of the chat are sent with what they changed');
  const core = require(CORE)({ nodes: {}, log: { info() {}, warn() {}, error() {} },
    settings: { userDir: fs.mkdtempSync(path.join(os.tmpdir(), 'llm-hist-')), get() {}, set() { return Promise.resolve(); } } });
  const tab = { id: 't1', type: 'tab', label: 'A' };
  const before = [tab, { id: 'n1', type: 'inject', z: 't1', name: 'tick', repeat: '30', x: 10, wires: [['n2']] },
    { id: 'n2', type: 'function', z: 't1', name: 'calc', func: 'return msg;', wires: [[]], credentials: { password: 'hunter2' } }];
  const after = [tab, { id: 'n1', type: 'inject', z: 't1', name: 'tick', repeat: '5', x: 90, wires: [['n2']] }];
  const msgs = core.buildMessages('Put it back', after, 't1', null,
    { mode: 'agent', history: [{ prompt: 'Every 5 s', reply: 'done', flow: before }] });
  ok(msgs.map(function(m) { return m.role; }).join() === 'system,user,assistant,user', 'the earlier turn sits between the instructions and the new request');
  ok(/changed inject_tick; before: \{"repeat":"30"\}/.test(msgs[3].content), 'the value before the edit is given, and a mere move is not');
  ok(/removed function_calc; it was .*return msg;/.test(msgs[3].content), 'a removed node comes with its settings');
  ok(/\nPut it back$/.test(msgs[3].content) && msgs[2].content === 'done', 'the note is in front of the new request, not in the reply');
  ok(!/hunter2/.test(JSON.stringify(msgs)), 'credentials do not reach the note');

  const other = [{ id: 't2', type: 'tab', label: 'B' }, { id: 'm1', type: 'debug', z: 't2', name: 'log' }];
  const switched = core.buildMessages('And here', other, 't2', null, { history: [{ prompt: 'p', reply: 'r', flow: before }] });
  ok(switched[3].content === 'And here', 'a tab that is only no longer selected is not reported as deleted');

  const many = [1, 2, 3, 4, 5].map(function(i) { return { prompt: 'p' + i, reply: 'x'.repeat(9000), flow: null }; });
  const capped = core.buildMessages('q', null, null, null, { history: many });
  ok(capped.length === 8 && capped[1].content === 'p3', 'only the last three turns are kept');
  ok(capped[2].content.length < 1600, 'and a long reply is cut');
  ok(core.buildMessages('q', null, null, null, { history: 'junk' }).length === 2 && core.buildMessages('q', null, null, null).length === 2,
    'no usable history leaves the two messages there always were');
}

credentialKeyIsPluginOwned();
legacyBlobsStillOpen();
settingsWritesAreAwaited();
runtimeSettingsMoveIntoTheFolder();
onlyTheStorageItUses();
apiKeysDoNotEscape();
aMissingKeyIsNamed();
systemPromptShips();
askIsToldToExplainNotBuild();
earlierTurnsAreSent();
summary();
