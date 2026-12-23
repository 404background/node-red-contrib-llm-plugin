// Optional Sentry Agent Tracing for the sidebar's agent loop.
//
// Off unless SENTRY_DSN is set and @sentry/node is installed: the plugin does
// not depend on Sentry, and nothing here runs (or loads) without it. With it,
// one request becomes one `gen_ai.invoke_agent` span, the model call inside it
// a `gen_ai.chat` span (tokens, finish reason, time to first token, reasoning),
// and each step that reads the reply a `gen_ai.execute_tool` span, following
// https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/
//
// Prompts and replies are recorded unless LLM_PLUGIN_SENTRY_RECORD_IO=0: they
// hold the user's flows. Secrets are redacted before anything is recorded.
'use strict';

let Sentry = null;
let initialised = false;
let redact = function(s) { return s; };

const RECORD_IO = process.env.LLM_PLUGIN_SENTRY_RECORD_IO !== '0';
const MAX_CHARS = parseInt(process.env.LLM_PLUGIN_SENTRY_MAX_CHARS, 10) || 20000;

function init(options) {
    if (initialised) return !!Sentry;
    initialised = true;
    if (options && typeof options.redact === 'function') redact = options.redact;
    const dsn = process.env.SENTRY_DSN;
    if (!dsn) return false;
    try {
        Sentry = require('@sentry/node');
    } catch (e) {
        return false;
    }
    if (!Sentry.getClient || !Sentry.getClient()) {
        Sentry.init({
            dsn: dsn,
            environment: process.env.SENTRY_ENVIRONMENT || 'development',
            release: process.env.SENTRY_RELEASE || undefined,
            tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '1.0'),
            sendDefaultPii: false,
            // The model call is traced by hand below (it streams, and Ollama is
            // not an SDK Sentry knows); the automatic OpenAI spans would double it.
            integrations: function(defaults) {
                return defaults.filter(function(i) { return !/openai/i.test(i.name); });
            }
        });
    }
    return true;
}

function enabled() { return !!Sentry; }

function clip(text) {
    const s = redact(String(text == null ? '' : text));
    return s.length > MAX_CHARS ? s.slice(0, MAX_CHARS) + '\n…[' + (s.length - MAX_CHARS) + ' more characters]' : s;
}

// [{role, content}] → the gen_ai message format: [{role, parts:[{type, content}]}]
function messagesJson(messages) {
    if (!RECORD_IO) return undefined;
    return JSON.stringify((messages || []).map(function(m) {
        return { role: m.role, parts: [{ type: 'text', content: clip(m.content) }] };
    }));
}

function outputJson(content, reasoning) {
    if (!RECORD_IO) return undefined;
    const parts = [];
    if (reasoning) parts.push({ type: 'reasoning', content: clip(reasoning) });
    parts.push({ type: 'text', content: clip(content) });
    return JSON.stringify([{ role: 'assistant', parts: parts }]);
}

const NOOP_SPAN = {
    setAttribute: function() {}, setAttributes: function() {}, setStatus: function() {}
};

function clean(attrs) {
    const out = {};
    Object.keys(attrs || {}).forEach(function(k) {
        const v = attrs[k];
        if (v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && isNaN(v))) out[k] = v;
    });
    return out;
}

function span(op, name, attrs, fn) {
    if (!Sentry) return fn(NOOP_SPAN);
    return Sentry.startSpan({ op: op, name: name, attributes: clean(attrs) }, fn);
}

function fail(s, type, message) {
    s.setStatus({ code: 2, message: message || 'internal_error' });
    s.setAttribute('error.type', type);
}

// One request from the sidebar (or one scenario of the test suite).
function agent(agentName, attrs, fn) {
    return span('gen_ai.invoke_agent', 'invoke_agent ' + agentName,
        Object.assign({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agentName }, attrs), fn);
}

// The test suite runs many requests in one process; without this they all land
// in the process's one trace.
function newTrace(fn) { return Sentry && Sentry.startNewTrace ? Sentry.startNewTrace(fn) : fn(); }

function chat(agentName, provider, model, messages, attrs, fn) {
    return span('gen_ai.chat', 'chat ' + model, Object.assign({
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': provider,
        'gen_ai.request.model': model,
        'gen_ai.agent.name': agentName,
        'gen_ai.input.messages': messagesJson(messages)
    }, attrs), fn);
}

function tool(agentName, toolName, description, attrs, fn) {
    return span('gen_ai.execute_tool', 'execute_tool ' + toolName, Object.assign({
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': toolName,
        'gen_ai.tool.description': description,
        'gen_ai.agent.name': agentName
    }, attrs), fn);
}

// What a finished model call reports: `meta` is filled in by the provider adapters.
function recordReply(s, meta, content) {
    const u = meta.usage || {};
    s.setAttributes(clean({
        'gen_ai.response.model': meta.responseModel,
        'gen_ai.response.id': meta.responseId,
        'gen_ai.response.finish_reasons': meta.finishReason ? JSON.stringify([meta.finishReason]) : undefined,
        'gen_ai.response.streaming': true,
        'gen_ai.usage.input_tokens': u.input,
        'gen_ai.usage.output_tokens': u.output,
        'gen_ai.usage.reasoning.output_tokens': u.reasoning,
        'gen_ai.usage.total_tokens': (u.input != null && u.output != null) ? u.input + u.output : undefined,
        'gen_ai.output.messages': outputJson(content, meta.reasoning),
        'llm_plugin.time_to_first_token_ms': meta.firstTokenMs,
        'llm_plugin.reply_chars': String(content || '').length,
        'llm_plugin.reasoning_chars': meta.reasoning ? meta.reasoning.length : 0
    }));
    if (!String(content || '').trim()) fail(s, 'empty_reply', 'the model returned no text');
}

function setConversationId(id) {
    if (Sentry && id && typeof Sentry.setConversationId === 'function') Sentry.setConversationId(String(id));
}

function flush(ms) { return Sentry ? Sentry.flush(ms || 5000) : Promise.resolve(true); }

module.exports = {
    init: init, enabled: enabled, agent: agent, newTrace: newTrace, chat: chat, tool: tool, fail: fail,
    recordReply: recordReply, setConversationId: setConversationId, flush: flush,
    recordIO: RECORD_IO, clip: clip
};
