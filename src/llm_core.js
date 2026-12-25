// Shared LLM engine for the sidebar and the llm-request node: storage,
// encrypted credentials, settings, providers, prompts, redaction.
// See docs/{en,jp}/architecture.md. Usage: require('./llm_core.js')(RED).
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { OpenAI } = require('openai');
const FlowConverterCore = require('./core/flow_converter_core');
const tracing = require('./tracing');

// No fallback prompt: a failure here means the file did not ship, and a
// stand-in would keep generating flows while silently dropping the rules the
// importer depends on. Failing to load is the honest answer.
const SYSTEM_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'prompt_system.txt'), 'utf8');
// Sent after the flow, right before the request: a small model copies back the
// last long thing it read, and rules placed above the flow are forgotten.
const EDIT_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'prompt_edit.txt'), 'utf8');
const BUILD_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'prompt_build.txt'), 'utf8');
// Ask reads the flow and explains it, and is told NOT to propose one: its own
// prompt, since the schema rules are most of the other file.
const ASK_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'prompt_ask.txt'), 'utf8');

// Per-process singleton: two instances would cache credentials separately (a
// key saved in the sidebar would never reach the node) and could encrypt with
// different in-memory secrets.
let sharedInstance = null;

function createLLMCore(RED) {
    if (sharedInstance) return sharedInstance;

    // `userDir/llm-plugin`, or memory only. There is deliberately no second
    // location: the OS temp dir is world-readable on some hosts and cleared on
    // no schedule, and npm replaces the plugin's own directory on upgrade.
    let baseDir = null;
    let chatsDir = null;
    let checkpointsDir = null;
    let persistenceEnabled = false;

    (function setupStorage() {
        let root = RED.settings && RED.settings.userDir;
        if (root) {
            let base = path.join(root, 'llm-plugin');
            try {
                fs.ensureDirSync(base);
                fs.ensureDirSync(path.join(base, 'chats'));
                fs.ensureDirSync(path.join(base, 'checkpoints'));
                baseDir = base;
                chatsDir = path.join(base, 'chats');
                checkpointsDir = path.join(base, 'checkpoints');
                persistenceEnabled = true;
                RED.log.info('[LLM Plugin] Storage: ' + base);
                return;
            } catch (e) {
                RED.log.warn('[LLM Plugin] Could not use ' + base + ': ' + (e && e.message ? e.message : e));
            }
        }
        // Everything still works from here — chats and checkpoints are held
        // in memory and API keys stay in the process — but none of it
        // outlives a restart, so say so once rather than failing later.
        RED.log.warn('[LLM Plugin] No writable storage under userDir; chat history, ' +
            'checkpoints and API keys will be kept in memory only and lost on restart.');
    })();

    // Write-then-rename, so a reader never sees a half-written file. The temp
    // name is unique per call, and `mode` is applied to the TEMP file — that
    // is what makes it stick across the rename.
    function writeFileAtomic(filepath, content, mode) {
        const tmpPath = filepath + '.' + process.pid + '.' +
            crypto.randomBytes(4).toString('hex') + '.tmp';
        try {
            fs.writeFileSync(tmpPath, content, mode ? { encoding: 'utf8', mode: mode } : 'utf8');
            fs.renameSync(tmpPath, filepath);
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch (e2) { /* already gone */ }
            throw e;
        }
    }

    // ------------------------------------------------------------------ //
    //  Settings + credential persistence                                  //
    // ------------------------------------------------------------------ //
    // All in `<userDir>/llm-plugin` (settings.json, credentials.json, credential.key);
    // removing it resets the plugin. See docs/{en,jp}/architecture.md — Security measures.
    const credsFile = persistenceEnabled ? path.join(baseDir, 'credentials.json') : null;
    const settingsFile = persistenceEnabled ? path.join(baseDir, 'settings.json') : null;
    const secretFile = persistenceEnabled ? path.join(baseDir, 'credential.key') : null;
    let credsCache = null;
    let settingsCache = null;

    function readRuntimeSetting(name) {
        try { return RED.settings.get(name); } catch (e) { return undefined; }
    }

    function dropRuntimeSetting(name) {
        try {
            if (typeof RED.settings.delete !== 'function') return;
            const result = RED.settings.delete(name);
            if (result && typeof result.catch === 'function') result.catch(function() { /* left in place */ });
        } catch (e) { /* left in place */ }
    }

    // An older build kept the settings and the key in Node-RED's runtime
    // settings (`.config.runtime.json`). They move into the folder once, and
    // leave the runtime settings only once they are written here.
    (function moveFromRuntimeSettings() {
        if (!persistenceEnabled) return;
        try {
            const settings = readRuntimeSetting('llmPluginSettings');
            if (settings && typeof settings === 'object') {
                if (!fs.existsSync(settingsFile)) writeFileAtomic(settingsFile, JSON.stringify(settings, null, 2));
                dropRuntimeSetting('llmPluginSettings');
            }
            const secret = readRuntimeSetting('llmPluginCredentialSecret');
            if (typeof secret === 'string' && secret) {
                if (!fs.existsSync(secretFile)) writeFileAtomic(secretFile, secret, 0o600);
                dropRuntimeSetting('llmPluginCredentialSecret');
            }
        } catch (e) {
            RED.log.warn('[LLM Plugin] Could not move settings into ' + baseDir + ': ' + (e && e.message ? e.message : e));
        }
    })();

    // With no writable folder the settings live in memory, starting from
    // whatever an older build left in the runtime settings.
    function loadPlainSettings() {
        if (settingsCache) return settingsCache;
        settingsCache = {};
        if (settingsFile) {
            try {
                if (fs.existsSync(settingsFile)) settingsCache = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {};
            } catch (e) {
                RED.log.warn('[LLM Plugin] Failed to read settings file: ' + (e && e.message ? e.message : e));
            }
        } else {
            const legacy = readRuntimeSetting('llmPluginSettings');
            if (legacy && typeof legacy === 'object') settingsCache = Object.assign({}, legacy);
        }
        return settingsCache;
    }

    function persistPlainSettings(value) {
        const next = Object.assign({}, value);
        try {
            if (settingsFile) writeFileAtomic(settingsFile, JSON.stringify(next, null, 2));
        } catch (e) {
            return Promise.reject(e);
        }
        settingsCache = next;
        return Promise.resolve();
    }

    // The plugin keeps its OWN secret rather than deriving from Node-RED's.
    // Node-RED's are read only to decrypt blobs an older build wrote.
    const LEGACY_SECRET_SETTINGS = ['credentialSecret', '_credentialSecret'];

    let credentialSecret = null;

    function resolveCredentialSecret() {
        if (credentialSecret) return credentialSecret;
        try {
            if (secretFile && fs.existsSync(secretFile)) credentialSecret = fs.readFileSync(secretFile, 'utf8').trim() || null;
        } catch (e) { /* minted below */ }
        if (credentialSecret) return credentialSecret;

        // Nothing stored yet: mint one. It is used for this session either
        // way, so a failed write costs the keys only on restart — and says so.
        credentialSecret = crypto.randomBytes(32).toString('hex');
        if (secretFile) {
            try {
                writeFileAtomic(secretFile, credentialSecret, 0o600);
            } catch (e) {
                RED.log.warn('[LLM Plugin] Could not persist the credential key (' +
                    (e && e.message ? e.message : e) + '). Stored API keys will not ' +
                    'survive a restart.');
            }
        }
        return credentialSecret;
    }

    function keyFrom(secret) {
        return crypto.createHash('sha256').update(secret).digest();
    }

    // Encrypt with the plugin's key; decrypt with it or any legacy secret an
    // older build may have used, so an existing install keeps its keys.
    function encryptionKey() {
        return keyFrom(resolveCredentialSecret());
    }

    function decryptionKeys() {
        const keys = [encryptionKey()];
        LEGACY_SECRET_SETTINGS.forEach(function(name) {
            const s = readRuntimeSetting(name);
            if (typeof s === 'string' && s) keys.push(keyFrom(s));
        });
        return keys;
    }

    // `g1:<iv hex>:<tag hex>:<ciphertext b64>`. GCM, not the CTR used before:
    // CTR is unauthenticated, so a tampered file decrypts to attacker-chosen
    // bits without error. Old blobs still read; the next save rewrites them.
    const GCM_PREFIX = 'g1:';

    function encryptBlob(plain) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
        const encrypted = cipher.update(JSON.stringify(plain), 'utf8', 'base64') + cipher.final('base64');
        const tag = cipher.getAuthTag();
        return GCM_PREFIX + iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted;
    }

    function decryptWith(blob, key) {
        if (blob.startsWith(GCM_PREFIX)) {
            const parts = blob.substring(GCM_PREFIX.length).split(':');
            if (parts.length !== 3) throw new Error('Malformed credentials blob');
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'hex'));
            decipher.setAuthTag(Buffer.from(parts[1], 'hex'));
            // final() throws if the tag does not verify.
            return JSON.parse(decipher.update(parts[2], 'base64', 'utf8') + decipher.final('utf8'));
        }
        // Legacy AES-256-CTR blob from before the GCM migration. CTR never
        // fails on a wrong key, so the JSON.parse is what rejects one.
        const iv = Buffer.from(blob.substring(0, 32), 'hex');
        const decipher = crypto.createDecipheriv('aes-256-ctr', key, iv);
        return JSON.parse(decipher.update(blob.substring(32), 'base64', 'utf8') + decipher.final('utf8'));
    }

    function decryptBlob(blob) {
        const keys = decryptionKeys();
        for (let i = 0; i < keys.length; i++) {
            try { return decryptWith(blob, keys[i]); } catch (e) { /* try the next key */ }
        }
        throw new Error('Credentials could not be decrypted with any known key');
    }

    function loadCredsFromFile() {
        if (!credsFile) return {};
        try {
            if (!fs.existsSync(credsFile)) return {};
            const raw = fs.readFileSync(credsFile, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.$ === 'string') return decryptBlob(parsed.$) || {};
            return {};
        } catch (e) {
            RED.log.warn('[LLM Plugin] Failed to read credentials file: ' + (e && e.message ? e.message : e));
            return {};
        }
    }

    function loadCreds() {
        if (credsCache === null) credsCache = loadCredsFromFile();
        return credsCache;
    }

    function persistCreds() {
        if (!credsFile) return; // no writable storage; in-memory only
        try {
            // Atomic: a crash mid-write would otherwise leave a truncated
            // blob, which is every stored key gone.
            writeFileAtomic(credsFile, JSON.stringify({ $: encryptBlob(credsCache || {}) }), 0o600);
        } catch (e) {
            RED.log.warn('[LLM Plugin] Failed to persist credentials: ' + (e && e.message ? e.message : e));
        }
    }

    function setCredField(key, value) {
        let creds = loadCreds();
        if (value === '' || value === null || value === undefined) delete creds[key];
        else creds[key] = value;
        persistCreds();
    }

    // Merge secrets back in for runtime use; the client GET handler will
    // mask the API key separately before responding.
    function getPluginSettings() {
        let s = Object.assign({}, loadPlainSettings());
        let creds = loadCreds();
        if (creds.openaiApiKey) s.openaiApiKey = creds.openaiApiKey;
        if (creds.customApiKey) s.customApiKey = creds.customApiKey;
        return s;
    }

    // Strips secret fields from `settings` (routed to encrypted creds
    // instead) and persists the rest as plain settings.
    function savePluginSettings(settings) {
        let plain = Object.assign({}, settings);
        if ('openaiApiKey' in plain) {
            setCredField('openaiApiKey', plain.openaiApiKey);
            delete plain.openaiApiKey;
        }
        if ('customApiKey' in plain) {
            setCredField('customApiKey', plain.customApiKey);
            delete plain.customApiKey;
        }
        return persistPlainSettings(plain);
    }

    // One-time migration out of the old plaintext store and the earlier
    // broken `addCredentials` attempt.
    (function migrateLegacyApiKey() {
        let raw = Object.assign({}, loadPlainSettings());
        let creds = loadCreds();
        let migrated = false;
        let plaintextCleared = false;

        // Both secret fields are handled, not just the OpenAI one: an install
        // predating the encrypted store keeps whichever it had in plaintext,
        // and a field left out here stays in plaintext settings forever.
        ['openaiApiKey', 'customApiKey'].forEach(function(field) {
            if (!raw[field]) return;
            if (!creds[field]) {
                creds[field] = raw[field];
                migrated = true;
                RED.log.info('[LLM Plugin] Migrated ' + field +
                    ' from plaintext settings to the encrypted credentials file.');
            }
            delete raw[field];
            plaintextCleared = true;
        });

        if (!creds.openaiApiKey && RED.nodes && typeof RED.nodes.getCredentials === 'function') {
            try {
                let legacy = RED.nodes.getCredentials('llm-plugin-credentials');
                if (legacy && legacy.openaiApiKey) {
                    creds.openaiApiKey = legacy.openaiApiKey;
                    migrated = true;
                    RED.log.info('[LLM Plugin] Recovered API key from legacy synthetic-id credentials store.');
                }
            } catch (e) { /* ignore */ }
        }

        if (plaintextCleared) {
            persistPlainSettings(raw).catch(function(e) {
                RED.log.warn('[LLM Plugin] Could not clear the plaintext API key from settings: ' +
                    (e && e.message ? e.message : e));
            });
        }
        if (migrated) persistCreds();
    })();

    // A stored key must ALWAYS mask to something non-empty: the form reads an
    // empty mask as "no key" and the next save would delete it.
    function maskApiKey(key) {
        if (!key) return '';
        let s = String(key);
        // Fixed width for a key too short to show ends of: repeating by
        // length would publish the length of the secret.
        if (s.length < 12) return '********';
        return s.substring(0, 5) + '...' + s.substring(s.length - 4);
    }

    function redactSecrets(input) {
        let text = String(input || '');
        // The stored key VALUES go first, matched literally; the patterns
        // below are only a net for keys that were never stored here.
        // See docs/{en,jp}/architecture.md — Security measures.
        try {
            const creds = loadCreds();
            Object.keys(creds).forEach(function(field) {
                const value = creds[field];
                if (typeof value === 'string' && value.length >= 8) {
                    text = text.split(value).join('***REDACTED***');
                }
            });
        } catch (e) { /* patterns still apply */ }
        text = text.replace(/sk-[A-Za-z0-9_-]{10,}/g, 'sk-***REDACTED***');
        text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1***REDACTED***');
        text = text.replace(/("(?:openai|custom)ApiKey"\s*:\s*")([^"]+)(")/gi, '$1***REDACTED***$3');
        text = text.replace(/https?:\/\/[^\s'"`]+/gi, '***URL_REDACTED***');
        text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '***IP_REDACTED***');
        return text;
    }

    // A lighter touch than redactSecrets for a log line that has to stay
    // useful: the URL survives, the `user:pass@` in it does not.
    function scrubUrlCredentials(text) {
        return String(text).replace(/(\bhttps?:\/\/)[^\s/@"']*@/gi, '$1');
    }

    // ------------------------------------------------------------------ //
    //  Prompt construction & flow context                                  //
    // ------------------------------------------------------------------ //

    // The flow context for the prompt, as Vibe Schema: aliases, no ids or coordinates.
    function buildFlowContextDescription(flow, activeWorkspaceId) {
        const empty = { header: 'CURRENT FLOW (Vibe Schema):', body: 'No current flow context available.' };
        if (!flow) return empty;

        // Both input shapes get the same validity filter.
        let nodes = [];
        if (Array.isArray(flow)) {
            nodes = flow.filter(n => n && n.type);
        } else if (Array.isArray(flow.nodes)) {
            nodes = flow.nodes.filter(n => n && n.type);
        }

        if (!nodes || nodes.length === 0) return empty;

        // Defensive credential stripping
        nodes = nodes.map(n => {
            const out = Object.assign({}, n);
            delete out.credentials;
            return out;
        });

        // Index tab labels and split nodes by category.
        const tabLabelById = {};
        const canvasNodes = [];
        const configById = {};
        for (const n of nodes) {
            if (n.type === 'tab') {
                tabLabelById[n.id] = n.label || n.id;
            } else if (n.z) {
                canvasNodes.push(n);
            } else {
                configById[n.id] = n;
            }
        }

        // Group canvas nodes by their workspace (z).
        const byTab = {};
        for (const n of canvasNodes) {
            (byTab[n.z] = byTab[n.z] || []).push(n);
        }
        const tabIdSet = new Set(Object.keys(tabLabelById));
        Object.keys(byTab).forEach(z => tabIdSet.add(z));
        const tabIds = Array.from(tabIdSet);

        // One flow: its schema under `CURRENT FLOW (<name>)`.
        if (tabIds.length <= 1) {
            let flowDisplay = 'Vibe Schema';
            if (tabIds.length === 1) {
                flowDisplay += ' - ' + JSON.stringify(tabLabelById[tabIds[0]] || tabIds[0]);
            }
            return {
                header: 'CURRENT FLOW (' + flowDisplay + '):',
                body: JSON.stringify(FlowConverterCore.toIntermediate(nodes), null, 2)
            };
        }

        // Multi-flow: ONE flat Vibe Schema, every canvas node carrying a
        // `flow` field, grouped tab-by-tab so the alias numbering matches what
        // the client resolves against. See docs/{en,jp}/design.md §6.
        const allCanvas = [];
        for (const z of tabIds) {
            const flowNodes = byTab[z] || [];
            for (const n of flowNodes) allCanvas.push(n);
        }
        const allNodes = allCanvas.concat(Object.values(configById));
        const inter = FlowConverterCore.toIntermediate(allNodes, { includeIdMap: true });
        const idToAlias = (inter._meta && inter._meta.idToAlias) || {};
        delete inter._meta;

        // Annotate each canvas node's intermediate entry with its flow label.
        // Config nodes get no flow tag (shared/global scope).
        for (const n of allCanvas) {
            const alias = idToAlias[n.id];
            if (!alias) continue;
            const label = tabLabelById[n.z] || n.z;
            if (inter.nodes[alias]) inter.nodes[alias].flow = label;
        }

        const flowNames = [];
        let activeLabel = null;
        for (const z of tabIds) {
            const label = tabLabelById[z] || z;
            if (flowNames.indexOf(label) === -1) flowNames.push(label);
            if (activeWorkspaceId && z === activeWorkspaceId) activeLabel = label;
        }

        let header = 'CURRENT FLOWS (Vibe Schema - each canvas node has a "flow" field naming its home flow tab). Aliases are globally unique across all flows; do not rename existing aliases.';
        header += '\nFLOWS: ' + flowNames.map(n => JSON.stringify(n)).join(', ');
        if (activeLabel) header += '\nACTIVE FLOW: ' + JSON.stringify(activeLabel);
        header += '\nAll listed flows are editable. When adding a new node, set its "flow" field to one of the FLOWS names to choose its target flow. DO NOT output tab (workflow/canvas) definition nodes yourself.';

        return {
            header: header,
            body: JSON.stringify(inter, null, 2)
        };
    }

    // The user's custom system prompt from plugin settings (trimmed; '' when
    // unset).
    function getUserSystemPrompt(settings) {
        const s = settings || getPluginSettings();
        return (s.systemPrompt !== undefined && s.systemPrompt !== null)
            ? String(s.systemPrompt).trim()
            : '';
    }

    // Earlier turns of the chat, so "put it back" or "add that one" means
    // something. A turn is { prompt, reply, flow }: `flow` is what the canvas
    // held when the turn was sent. The text alone does not say what a value
    // was before the edit, so the edit itself is described from two flows.
    // Only tabs present in both are compared: a tab that was merely not
    // selected this time was not deleted.
    const HISTORY_TURNS = 3;
    const HISTORY_CHARS = 1500;
    const POSITION_KEYS = { x: 1, y: 1, w: 1, h: 1, z: 1, g: 1, id: 1 };

    // id -> alias, as the flow context names the same nodes.
    function aliasesOf(nodes) {
        const used = {}, out = {};
        nodes.forEach(function(n) {
            if (!n.type || n.type === 'tab') return;
            used[out[n.id] = FlowConverterCore.generateAlias(n, used)] = true;
        });
        return out;
    }

    function describeChanges(before, after) {
        const list = function(f) { return (Array.isArray(f) ? f : []).filter(function(n) { return n && n.id && n.type; })
            .map(function(n) { const c = Object.assign({}, n); delete c.credentials; return c; }); };
        const tabsOf = function(f) { const t = {}; f.forEach(function(n) { t[n.type === 'tab' ? n.id : (n.z || '')] = true; }); return t; };
        let was = list(before), then = list(after);
        const wasTabs = tabsOf(was), nowTabs = tabsOf(then);
        const both = function(n) { const z = n.type === 'tab' ? n.id : (n.z || ''); return z ? (wasTabs[z] && nowTabs[z]) : true; };
        const sameTabs = Object.keys(wasTabs).concat(Object.keys(nowTabs)).every(function(z) { return !z || (wasTabs[z] && nowTabs[z]); });
        // A config node (no z) comes and goes with the tabs that use it.
        const keep = function(n) { return both(n) && (sameTabs || n.z || now[n.id] && had0[n.id]); };
        const now = {}, had0 = {}, oldNames = aliasesOf(was), newNames = aliasesOf(then), names = Object.assign({}, oldNames, newNames);
        was.forEach(function(n) { had0[n.id] = true; });
        then.forEach(function(n) { now[n.id] = n; });
        was = was.filter(keep); then = then.filter(keep);
        const show = function(key, value) {
            return key === 'wires' && Array.isArray(value)
                ? value.map(function(port) { return (Array.isArray(port) ? port : []).map(function(id) { return names[id] || id; }); })
                : value;
        };
        const lines = [], had = {};
        was.forEach(function(n) {
            had[n.id] = true;
            const m = now[n.id], old = {};
            Object.keys(n).forEach(function(k) {
                if (POSITION_KEYS[k] || (m && JSON.stringify(m[k]) === JSON.stringify(n[k]))) return;
                old[k] = show(k, n[k]);
            });
            if (!m) lines.push('- removed ' + (oldNames[n.id] || n.type) + '; it was ' + JSON.stringify(old));
            else if (Object.keys(old).length) lines.push('- changed ' + (newNames[n.id] || n.type) + '; before: ' + JSON.stringify(old));
        });
        then.forEach(function(n) { if (!had[n.id]) lines.push('- added ' + (newNames[n.id] || n.type)); });
        return lines.join('\n');
    }

    function historyMessages(turns, currentFlow, userPrompt, detail) {
        const list = (Array.isArray(turns) ? turns : []).slice(-HISTORY_TURNS);
        const cut = function(t) { t = String(t || ''); return t.length > HISTORY_CHARS ? t.slice(0, HISTORY_CHARS) + ' …' : t; };
        const out = [];
        // The note goes in front of the next request: in the assistant's own
        // message, small models copied it into their replies.
        let note = '';
        const ask = function(prompt) { const c = note ? note + '\n\n' + prompt : prompt; note = ''; return { role: 'user', content: c }; };
        list.forEach(function(t, i) {
            if (!t || !t.prompt) return;
            const next = i + 1 < list.length ? (list[i + 1] || {}).flow : currentFlow;
            const changes = detail === 'text' ? '' : describeChanges(t.flow, next);
            out.push(ask(cut(t.prompt)));
            out.push({ role: 'assistant', content: cut(t.reply) });
            if (changes) note = '[Since the last request, the canvas changed like this]\n' + cut(changes) + '\n[My request now]';
        });
        out.push(ask(String(userPrompt || '')));
        return out;
    }

    // The system prompt: `options.mode` 'ask' explains, anything else builds.
    // The flow context is the same either way. `settings` may be passed in to
    // save a second read. See docs/{en,jp}/vibe-schema.md.
    function buildMessages(userPrompt, flowContext, activeWorkspaceId, settings, options) {
        const userSystemPrompt = getUserSystemPrompt(settings);
        const asking = !!(options && options.mode === 'ask');

        let system = '';
        if (userSystemPrompt) {
            system += userSystemPrompt + '\n\n';
        }
        system += asking ? ASK_PROMPT_TEMPLATE : SYSTEM_PROMPT_TEMPLATE;

        if (flowContext) {
            const ctx = buildFlowContextDescription(flowContext, activeWorkspaceId);
            system += '\n' + ctx.header + '\n' + ctx.body + '\n';
            if (!asking) system += '\n' + EDIT_PROMPT_TEMPLATE + BUILD_PROMPT_TEMPLATE;
        } else if (asking) {
            // The Ask prompt opens with "the flow below": with nothing
            // selected there is no flow below, and a model told to read one
            // will invent it. Say what actually happened instead.
            system += '\nNO FLOW WAS SENT — the flow selector is empty, so there is ' +
                'nothing below to read. Say that, and that selecting a flow in the ' +
                'sidebar is what lets you answer. Do not guess at a flow you cannot see.\n';
        } else {
            system += '\nEXAMPLE (made-up aliases):\n' + BUILD_PROMPT_TEMPLATE;
        }

        return [{ role: 'system', content: system }]
            .concat(historyMessages(options && options.history, flowContext, userPrompt, options && options.historyDetail));
    }

    // ------------------------------------------------------------------ //
    //  LLM provider adapters                                              //
    // ------------------------------------------------------------------ //

    // `options.timeoutMs` bounds one generation (0 / omitted = no limit).
    // The node passes its configured timeout; the sidebar passes nothing.
    // One hour: local LLMs are slow. Shared by the sidebar and the node.
    const DEFAULT_TIMEOUT_MS = 3600 * 1000;

    // `options.timeoutMs` (0 = none) bounds the wait; `options.signal` lets
    // the caller give up earlier, e.g. when the requester went away.
    // The model call, traced as a `gen_ai.chat` span when Sentry is on
    // (src/tracing.js). The adapters fill `meta` with what the stream reports.
    // Some OpenAI-compatible servers drop the `system` role without a word
    // (found through the traces: llm-jp on one endpoint billed ~50 input
    // tokens for a ~3,000-token prompt, and never answered in Vibe Schema).
    // The input token count gives it away; such a model then gets the system
    // prompt at the top of the first user message, now and for the rest of
    // the process. Keyed by endpoint and model.
    const dropsSystem = new Set();

    function systemChars(messages) {
        return (Array.isArray(messages) ? messages : []).filter(function(m) { return m && m.role === 'system'; })
            .reduce(function(n, m) { return n + String(m.content || '').length; }, 0);
    }

    // Any tokenizer spends at least one token per ~6 characters of prose.
    function systemDropped(messages, usage) {
        const chars = systemChars(messages);
        return chars >= 600 && usage && typeof usage.input === 'number' && usage.input < chars / 6;
    }

    function foldSystem(messages) {
        const list = Array.isArray(messages) ? messages : [];
        const sys = list.filter(function(m) { return m && m.role === 'system'; }).map(function(m) { return String(m.content); });
        const rest = list.filter(function(m) { return m && m.role !== 'system'; }).map(function(m) { return Object.assign({}, m); });
        if (!sys.length) return list;
        const first = rest.findIndex(function(m) { return m.role === 'user'; });
        const head = sys.join('\n\n');
        if (first === -1) return [{ role: 'user', content: head }].concat(rest);
        rest[first].content = head + '\n\n---\n\n' + String(rest[first].content);
        return rest;
    }

    async function generateWithProvider(provider, settings, model, messages, options) {
        const key = provider === 'custom' ? String(settings.customBaseUrl || '') + '|' + model : null;
        if (key && dropsSystem.has(key)) {
            return generateOnce(provider, settings, model, foldSystem(messages), options, { 'llm_plugin.system_folded': true });
        }
        const meta = {};
        const content = await generateOnce(provider, settings, model, messages,
            Object.assign({}, options, { meta: meta }), {});
        if (key && systemDropped(messages, meta.usage)) {
            dropsSystem.add(key);
            return generateOnce(provider, settings, model, foldSystem(messages), options,
                { 'llm_plugin.system_folded': true, 'llm_plugin.retry_reason': 'system_prompt_dropped' });
        }
        if (options && options.meta) Object.assign(options.meta, meta);
        return content;
    }

    function generateOnce(provider, settings, model, messages, options, extraAttrs) {
        tracing.init({ redact: redactSecrets });
        const agentName = (options && options.agentName) || 'llm-plugin';
        const providerName = provider === 'custom' ? 'openai' : provider;
        let host;
        try { host = provider === 'custom' ? new URL(String(settings.customBaseUrl)).hostname : undefined; } catch (e) { host = undefined; }
        return tracing.chat(agentName, providerName, model, messages,
            Object.assign({ 'llm_plugin.provider': provider, 'server.address': host,
                'llm_plugin.system_prompt_chars': systemChars(messages),
                'gen_ai.request.reasoning.level': (provider === 'custom' && settings.customReasoningEffort) || undefined }, extraAttrs), async function(span) {
                const meta = {};
                const started = Date.now();
                try {
                    const content = await callProvider(provider, settings, model, messages,
                        Object.assign({}, options, { meta: meta, started: started }));
                    tracing.recordReply(span, meta, content);
                    if (systemDropped(messages, meta.usage)) {
                        span.setAttribute('llm_plugin.system_prompt_dropped', true);
                        tracing.fail(span, 'system_prompt_dropped',
                            'the endpoint billed ' + meta.usage.input + ' input tokens for ' + systemChars(messages) + ' characters of system prompt');
                    }
                    if (options && options.meta) Object.assign(options.meta, meta);
                    return content;
                } catch (e) {
                    tracing.fail(span, (e && e.code) || (e && e.name) || 'provider_error', String(e && e.message || e).slice(0, 200));
                    throw e;
                }
            });
    }

    function callProvider(provider, settings, model, messages, options) {
        const meta = (options && options.meta) || {};
        const started = (options && options.started) || Date.now();
        const timeoutMs = (options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0)
            ? Math.floor(options.timeoutMs)
            : 0;
        const signal = (options && options.signal) || undefined;
        if (provider === 'openai') {
            if (!settings.openaiApiKey) {
                return Promise.reject(new Error('OpenAI API key is not configured. Please set it in LLM Plugin settings.'));
            }
            return generateWithOpenAIResponses(settings.openaiApiKey, model, messages, timeoutMs, signal, meta, started);
        }
        if (provider === 'custom') {
            let baseUrl = (settings.customBaseUrl && String(settings.customBaseUrl).trim()) || '';
            if (!baseUrl) {
                return Promise.reject(new Error('Custom endpoint Base URL is not configured. Please set it in LLM Plugin settings.'));
            }
            return generateWithOpenAICompatible(settings.customApiKey, baseUrl, model, messages, timeoutMs, signal, meta, started,
                settings.customReasoningEffort);
        }
        return generateWithOllamaChat(settings, model, messages, timeoutMs, signal, meta, started);
    }

    // Ollama chat generation (timeout 0 = wait indefinitely). `fetch` rather
    // than http/https: one code path for both schemes.
    async function generateWithOllamaChat(settings, model, messages, timeout = 0, callerSignal, meta = {}, started = Date.now()) {
        const ollamaUrlStr = (settings && settings.ollamaUrl) || 'http://localhost:11434';
        // No fallback to localhost: the settings endpoint already rejects
        // unparseable URLs, and a silent redirect would be unexplainable.
        const ollamaUrl = new URL(ollamaUrlStr);

        let basePath = ollamaUrl.pathname;
        if (basePath.endsWith('/')) basePath = basePath.slice(0, -1);
        const endpoint = ollamaUrl.origin + basePath + '/api/chat';

        // Streamed: unstreamed, Ollama sends no headers until the reply is
        // done, and fetch gives up on headers after 300 s whatever the
        // timeout says. A stream sends them at once and a line per token.
        const body = JSON.stringify({
            model: model,
            messages: Array.isArray(messages) ? messages : [],
            stream: true
        });

        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body: body,
                // Bounds the total wait, which is what the setting means.
                signal: combineSignals(
                    (timeout && timeout > 0) ? AbortSignal.timeout(timeout) : null, callerSignal)
            });
            if (res.status >= 400) {
                const responseData = await res.text();
                throw new Error(`Ollama API error (${res.status}): ${responseData.substring(0, 200)}`);
            }
            return await readOllamaStream(res.body, meta, started);
        } catch (e) {
            if (callerSignal && callerSignal.aborted) throw e;
            // Callers detect a timeout by `err.code === 'ETIMEDOUT'` rather
            // than by parsing the message (llm-request's status display),
            // and an aborted fetch carries no such code. Put it back.
            if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
                const timedOut = new Error('Request timed out');
                timedOut.code = 'ETIMEDOUT';
                throw timedOut;
            }
            throw e;
        }
    }

    // One JSON object per line; the reply is the `message.content` pieces
    // joined. An `error` line is Ollama failing mid-generation.
    async function readOllamaStream(stream, meta = {}, started = Date.now()) {
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let sawMessage = false;
        let done = false;
        function take(line) {
            line = line.trim();
            if (!line) return;
            let obj;
            try { obj = JSON.parse(line); } catch (e) { throw new Error('Invalid response format'); }
            if (obj && obj.error) throw new Error('Ollama API error: ' + String(obj.error).substring(0, 200));
            if (obj && obj.message && typeof obj.message.content === 'string') {
                if (obj.message.content && meta.firstTokenMs === undefined) meta.firstTokenMs = Date.now() - started;
                content += obj.message.content;
                sawMessage = true;
            }
            if (obj && obj.message && typeof obj.message.thinking === 'string') {
                meta.reasoning = (meta.reasoning || '') + obj.message.thinking;
            }
            if (obj && obj.done === true) {
                done = true;
                meta.finishReason = obj.done_reason;
                meta.responseModel = obj.model;
                meta.usage = { input: obj.prompt_eval_count, output: obj.eval_count };
            }
        }
        for await (const chunk of stream) {
            buffer += decoder.decode(chunk, { stream: true });
            let nl;
            while ((nl = buffer.indexOf('\n')) !== -1) {
                take(buffer.slice(0, nl));
                buffer = buffer.slice(nl + 1);
            }
        }
        take(buffer + decoder.decode());
        if (!sawMessage) throw new Error('No response from model');
        // A proxy that drops the connection ends the stream just as cleanly
        // as the last line does; only `done` says the reply is whole.
        if (!done) throw connectionClosed();
        return content;
    }

    function connectionClosed() {
        const e = new Error('The connection closed before the reply finished');
        e.code = 'ECONNRESET';
        return e;
    }

    function combineSignals(a, b) {
        if (a && b) return AbortSignal.any([a, b]);
        return a || b || undefined;
    }

    // Re-label the OpenAI SDK's cryptic "… is not valid JSON" error (an
    // endpoint that answered with plain text) into an actionable message.
    function wrapProviderError(err) {
        const m = (err && err.message) ? String(err.message) : String(err);
        if (/is not valid JSON|Unexpected token/.test(m)) {
            const e = new Error('The LLM endpoint returned a non-JSON response. Verify the Base URL points ' +
                'to an OpenAI-compatible chat-completions API (e.g. ends in /v1) and that the model name is ' +
                'valid. Endpoint said: ' + m.slice(0, 200));
            e.cause = err;
            return e;
        }
        return err;
    }

    // OpenAI itself speaks the Responses API, which newer models need (some
    // are served nowhere else). Compatible servers (llama.cpp, LM Studio,
    // vLLM, …) speak chat completions. A blank key becomes a placeholder: the
    // SDK insists on one.
    function openAIClient(apiKey, baseURL) {
        const effectiveKey = (apiKey && String(apiKey).trim()) ? String(apiKey).trim() : 'no-key';
        return new OpenAI(baseURL ? { apiKey: effectiveKey, baseURL: baseURL } : { apiKey: effectiveKey });
    }

    // Streamed for the reason the Ollama adapter is: unstreamed, a reply over
    // 300 s dies waiting for headers, and the SDK retries it whole. `read`
    // takes each event and returns true on the end marker; `blank` is the
    // error for a stream that carried nothing at all.
    async function readSdkStream(open, read, timeoutMs, signal, blank) {
        const timer = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
        let saw = false;
        let finished = false;
        try {
            const stream = await open({
                timeout: timeoutMs > 0 ? timeoutMs : 2147483647,
                signal: combineSignals(timer, signal)
            });
            for await (const event of stream) {
                const r = read(event);
                if (r === undefined) continue;
                saw = true;
                if (r) finished = true;
            }
            // The SDK ends an aborted stream quietly; a cut-off reply must not
            // pass for a whole one.
            if ((timer && timer.aborted) || (signal && signal.aborted)) {
                throw (signal && signal.aborted) ? signal.reason : timer.reason;
            }
        } catch (e) {
            // Normalize the SDK's timeout error to the same code the Ollama
            // adapter uses, so callers detect timeouts without message parsing.
            if (e && e.name === 'APIConnectionTimeoutError') e.code = 'ETIMEDOUT';
            if (timer && timer.aborted && !(signal && signal.aborted)) {
                const timedOut = new Error('Request timed out');
                timedOut.code = 'ETIMEDOUT';
                throw timedOut;
            }
            throw wrapProviderError(e);
        }
        if (!saw) throw new Error(blank);
        if (!finished) throw connectionClosed();
    }

    // Request fields a server has rejected, as `<Base URL>|<field>`.
    const rejectedFields = new Set();
    const OPTIONAL_FIELDS = { stream_options: /stream_options|include_usage/i, reasoning_effort: /reasoning/i };

    async function generateWithOpenAICompatible(apiKey, baseURL, model, messages, timeoutMs, signal, meta = {}, started = Date.now(), reasoningEffort = '') {
        const openai = openAIClient(apiKey, baseURL);
        let content = '';
        await readSdkStream(function(opts) {
            const body = {
                messages: Array.isArray(messages) ? messages : [],
                model: model,
                stream: true,
            };
            // Token counts arrive in a last, choice-less chunk only when asked
            // for; they are how a dropped system prompt shows.
            body.stream_options = { include_usage: true };
            // How long a reasoning model may think, when the user has set it.
            if (reasoningEffort) body.reasoning_effort = reasoningEffort;
            Object.keys(OPTIONAL_FIELDS).forEach(function(f) {
                if (rejectedFields.has(baseURL + '|' + f)) delete body[f];
            });
            // A server that rejects one of these fields is asked again without it.
            const ask = function() {
                return openai.chat.completions.create(body, opts).catch(function(e) {
                    const field = e && (e.status === 400 || e.status === 422) && Object.keys(OPTIONAL_FIELDS).find(function(f) {
                        return body[f] !== undefined && OPTIONAL_FIELDS[f].test(String(e.message));
                    });
                    if (!field) throw e;
                    rejectedFields.add(baseURL + '|' + field);
                    delete body[field];
                    return ask();
                });
            };
            return ask();
        }, function(part) {
            if (part && part.usage) {
                const d = part.usage.completion_tokens_details || {};
                meta.usage = { input: part.usage.prompt_tokens, output: part.usage.completion_tokens, reasoning: d.reasoning_tokens };
            }
            if (part && part.model) meta.responseModel = part.model;
            if (part && part.id) meta.responseId = part.id;
            const choice = part && part.choices && part.choices[0];
            if (!choice) return meta.finishReason ? false : undefined;
            const delta = choice.delta || {};
            const thinking = delta.reasoning_content || delta.reasoning;
            if (typeof thinking === 'string') meta.reasoning = (meta.reasoning || '') + thinking;
            if (typeof delta.content === 'string') {
                if (delta.content && meta.firstTokenMs === undefined) meta.firstTokenMs = Date.now() - started;
                content += delta.content;
            }
            if (choice.finish_reason) meta.finishReason = choice.finish_reason;
            // The last chunk carries `finish_reason`; without it the stream was cut.
            return !!choice.finish_reason;
        }, timeoutMs, signal,
        'The LLM endpoint returned no message content. Verify the Base URL points to an ' +
            'OpenAI-compatible chat-completions API (e.g. ends in /v1) and that the model name is valid.');
        return content;
    }

    // System messages become `instructions`; the rest is the input. `store:
    // false`: OpenAI keeps a response for 30 days unless told not to.
    async function generateWithOpenAIResponses(apiKey, model, messages, timeoutMs, signal, meta = {}, started = Date.now()) {
        const openai = openAIClient(apiKey, null);
        const list = Array.isArray(messages) ? messages : [];
        const instructions = list.filter(function(m) { return m && m.role === 'system'; })
            .map(function(m) { return String(m.content); }).join('\n\n');
        const input = list.filter(function(m) { return m && m.role !== 'system'; })
            .map(function(m) { return { role: m.role, content: String(m.content) }; });
        let content = '';
        await readSdkStream(function(opts) {
            let body = { model: model, input: input, stream: true, store: false };
            if (instructions) body.instructions = instructions;
            return openai.responses.create(body, opts);
        }, function(ev) {
            if (!ev || !ev.type) return undefined;
            // A refusal is the model's answer too; dropping it would leave
            // an empty reply with no reason.
            if (ev.type === 'response.output_text.delta' || ev.type === 'response.refusal.delta') {
                if (ev.delta && meta.firstTokenMs === undefined) meta.firstTokenMs = Date.now() - started;
                content += ev.delta || '';
                return false;
            }
            if (ev.type === 'response.completed') {
                const r = ev.response || {};
                const u = r.usage || {};
                meta.responseModel = r.model;
                meta.responseId = r.id;
                meta.finishReason = r.status;
                meta.usage = { input: u.input_tokens, output: u.output_tokens,
                    reasoning: u.output_tokens_details && u.output_tokens_details.reasoning_tokens };
                return true;
            }
            if (ev.type === 'response.incomplete') {
                const why = ev.response && ev.response.incomplete_details && ev.response.incomplete_details.reason;
                throw new Error('The reply was cut short' + (why ? ' (' + why + ')' : '') + '.');
            }
            if (ev.type === 'response.failed' || ev.type === 'error') {
                const err = (ev.response && ev.response.error) || ev;
                throw new Error('OpenAI API error: ' + String(err.message || err.code || 'the response failed'));
            }
            return false;
        }, timeoutMs, signal, 'OpenAI returned an empty stream.');
        return content;
    }

    sharedInstance = {
        // storage (consumed by server.js for chat / checkpoint persistence)
        chatsDir: chatsDir,
        checkpointsDir: checkpointsDir,
        persistenceEnabled: persistenceEnabled,
        writeFileAtomic: writeFileAtomic,
        // settings + credentials
        getPluginSettings: getPluginSettings,
        savePluginSettings: savePluginSettings,
        maskApiKey: maskApiKey,
        redactSecrets: redactSecrets,
        scrubUrlCredentials: scrubUrlCredentials,
        // prompt construction
        buildMessages: buildMessages,
        // generation
        DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
        generateWithProvider: generateWithProvider
    };
    return sharedInstance;
}

module.exports = createLLMCore;
