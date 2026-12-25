// LLM JSON Parser Core: absorbs the ways LLM output is not quite JSON —
// comments, unescaped quotes, JSON buried in prose, inexact alias references.
// No plugin globals; `cfg` (FlowConverterCore) is passed in.
(function(factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        window.LLMPlugin = window.LLMPlugin || {};
        window.LLMPlugin.LLMJsonParser = factory();
    }
})(function() {
    'use strict';

    // ================================================================== //
    //  Token Normalization                                                //
    // ================================================================== //

    /** Normalize a string to a lowercase alphanumeric token (underscores as separators). */
    function normalizeToken(v) {
        return String(v || '').trim().toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '');
    }

    /**
     * Looser normalization: same as normalizeToken but also strips trailing/leading
     * numeric segments, so "inject_1" and "inject" resolve to the same token.
     */
    function normalizeTokenLoose(v) {
        let k = normalizeToken(v);
        if (!k) return '';
        return k
            .replace(/(^|_)\d+(?=_|$)/g, '$1')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '');
    }

    /**
     * Record a token→id mapping, marking the slot null when a collision occurs.
     * Null entries signal that the token is ambiguous and should not be resolved.
     */
    function putUniqueToken(mapObj, token, id) {
        if (!mapObj || !token || !id) return;
        if (!Object.prototype.hasOwnProperty.call(mapObj, token)) {
            mapObj[token] = id;
            return;
        }
        if (mapObj[token] !== id) mapObj[token] = null;
    }

    // Boundary/prefix match, but only when exactly ONE candidate qualifies —
    // an ambiguous token resolves to nothing rather than to a guess. Tokens
    // shorter than `minLen` (default 8) are not matched at all.
    function resolveUniqueApprox(mapObj, token, minLen) {
        let source = mapObj || {};
        let k = normalizeToken(token);
        let threshold = (typeof minLen === 'number' && minLen > 0) ? minLen : 8;
        if (!k || k.length < threshold) return null;

        let candidates = [];
        Object.keys(source).forEach(function(rawKey) {
            let nk = normalizeToken(rawKey);
            if (!nk || nk === k) return;
            // Reject matches where one token is much shorter than the other.
            // e.g. "venv" (4) vs "venv_square" (11) → ratio 0.36 → skip.
            // Legitimate fuzzy: "inject_trigger" vs "inject_trigger_1" → 0.875 → ok.
            let shorter = Math.min(nk.length, k.length);
            let longer  = Math.max(nk.length, k.length);
            if (shorter / longer < 0.5) return;

            let boundaryHit = ('_' + nk + '_').indexOf('_' + k + '_') >= 0 ||
                              ('_' + k + '_').indexOf('_' + nk + '_') >= 0;
            let prefixHit = nk.indexOf(k) === 0 || k.indexOf(nk) === 0;
            if (boundaryHit || prefixHit) {
                let value = source[rawKey];
                if (value != null && candidates.indexOf(value) === -1) {
                    candidates.push(value);
                }
            }
        });
        return (candidates.length === 1) ? candidates[0] : null;
    }

    // ================================================================== //
    //  JSON Parsing Utilities                                             //
    // ================================================================== //

    /** Strip JS-style // and /* comments from text before JSON.parse. */
    function stripJsonComments(text) {
        let src = String(text || '');
        let out = [];
        let i = 0;
        let inString = false;
        let escape = false;

        while (i < src.length) {
            let ch = src[i];
            let next = src[i + 1];

            if (inString) {
                out.push(ch);
                if (escape) { escape = false; }
                else if (ch === '\\') { escape = true; }
                else if (ch === '"') { inString = false; }
                i++;
                continue;
            }

            if (ch === '"') { inString = true; out.push(ch); i++; continue; }
            if (ch === '/' && next === '/') {
                i += 2;
                while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
                continue;
            }
            if (ch === '/' && next === '*') {
                i += 2;
                while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
                if (i + 1 < src.length) i += 2;
                continue;
            }
            out.push(ch);
            i++;
        }
        return out.join('');
    }

    // In JSONata a string literal is glued to what surrounds it by an
    // operator, so the code between two literals both starts and ends with
    // one. That is what tells the two readings of a repaired value apart.
    let OPERATOR_AFTER  = /^\s*(&|\+|-|\*|\/|%|!=|<=|>=|=|<|>|\?|:|,|\)|\]|\}|~>|\.|and\b|or\b|in\b)/;
    let OPERATOR_BEFORE = /(&|\+|-|\*|\/|%|!=|<=|>=|=|<|>|\?|:|,|\(|\[|\{|~>|\.|\band|\bor|\bin)\s*$/;

    // `segs` are a value's text runs, split at each quote the repair escaped.
    // `openLiteral` is the reading where the value starts INSIDE a literal
    // (segs[0] literal, segs[1] code, …); the other one starts outside it.
    function readingHolds(segs, openLiteral) {
        for (let i = openLiteral ? 1 : 0; i < segs.length; i += 2) {
            let seg = segs[i];
            let literalLeft  = i > 0;
            let literalRight = i < segs.length - 1;
            if (!seg.trim()) {
                // Two literals with nothing between them is not an expression;
                // at either end it is a value that begins or ends with one.
                if (literalLeft && literalRight) return false;
                continue;
            }
            if (literalLeft && !OPERATOR_AFTER.test(seg)) return false;
            if (literalRight && !OPERATOR_BEFORE.test(seg)) return false;
        }
        return true;
    }

    // Which of its own quotes an expression lost to the repair, as
    // { open, close }. Null when neither reading is an expression, or when
    // the value already reads as one. See docs/{en,jp}/design.md §14.
    function missingExpressionQuotes(segs) {
        if (segs.length < 2) return null;
        let openLiteral;
        if (readingHolds(segs, false)) openLiteral = false;
        else if (readingHolds(segs, true)) openLiteral = true;
        else return null;
        // The last run is a literal — left unclosed — when its index has the
        // same parity as the first literal's.
        let endsInLiteral = ((segs.length - 1) % 2) === (openLiteral ? 0 : 1);
        if (!openLiteral && !endsInLiteral) return null;
        return { open: openLiteral, close: endsInLiteral };
    }

    // Repair unescaped double quotes inside string values. `newline` is what a raw
    // newline in a string means: 'keep' (fail), 'close' (the closing quote was
    // dropped there) or 'escape' (a multi-line value); parseJsonRelaxed tries each.
    function repairJsonQuotes(text, newline) {
        let result = [];
        let i = 0;
        let len = text.length;
        let inString = false;
        let isValueString = false;
        let valueStart = -1;        // result index just after the opening quote
        let escapedQuotes = [];     // result indices of the quotes we escaped
        // Which container the cursor is in. A string inside an ARRAY is always a
        // value — there are no keys there — and reading one as a key is how a
        // `["a", "b"]` came out with its commas swallowed.
        let containers = [];

        function valueSegments(end) {
            let segs = [];
            let from = valueStart;
            for (let q = 0; q < escapedQuotes.length; q++) {
                segs.push(result.slice(from, escapedQuotes[q]).join(''));
                from = escapedQuotes[q] + 1;
            }
            segs.push(result.slice(from, end).join(''));
            return segs;
        }

        // Give an expression back the delimiters this pass ate. Returns `end`
        // shifted by what was inserted, so the caller can still close there.
        function restoreExpressionQuotes(end) {
            if (!isValueString || escapedQuotes.length === 0) return end;
            let missing = missingExpressionQuotes(valueSegments(end));
            if (!missing) return end;
            let added = 0;
            if (missing.close) { result.splice(end, 0, '\\"'); added++; }
            if (missing.open) { result.splice(valueStart, 0, '\\"'); added++; }
            return end + added;
        }

        // Close the open string at the end of the line just walked: before a
        // trailing comma when there is one, since a line ending in a comma
        // inside an object is a separator, not the last character of a value.
        function closeAtLineEnd() {
            let k = result.length - 1;
            while (k >= 0 && (result[k] === ' ' || result[k] === '\t')) k--;
            let at = (k >= 0 && result[k] === ',') ? k : k + 1;
            result.splice(restoreExpressionQuotes(at), 0, '"');
            inString = false;
        }

        while (i < len) {
            let ch = text[i];
            if (!inString) {
                result.push(ch);
                if (ch === '{' || ch === '[') containers.push(ch);
                else if (ch === '}' || ch === ']') containers.pop();
                else if (ch === '"') {
                    inString = true;
                    let j = result.length - 2;
                    while (j >= 0 && /\s/.test(result[j])) j--;
                    isValueString = (containers[containers.length - 1] === '[')
                        ? true
                        : (j >= 0 && result[j] === ':');
                    valueStart = result.length;
                    escapedQuotes = [];
                }
                i++;
            } else {
                if (ch === '\\' && i + 1 < len) {
                    result.push(ch, text[i + 1]);
                    i += 2;
                } else if (ch === '"') {
                    let k = i + 1;
                    while (k < len && /\s/.test(text[k])) k++;
                    let next = k < len ? text[k] : '';
                    let isEnd;
                    if (isValueString) {
                        isEnd = next === '' ||
                                next === ',' ||
                                next === '}' ||
                                next === ']';
                    } else {
                        isEnd = next === '' || next === ':';
                    }
                    if (isEnd) {
                        restoreExpressionQuotes(result.length);
                        result.push('"');
                        inString = false;
                        i++;
                    } else {
                        if (isValueString) escapedQuotes.push(result.length);
                        result.push('\\"');
                        i++;
                    }
                } else if (newline && (ch === '\n' || ch === '\r')) {
                    if (newline === 'escape') {
                        result.push(ch === '\r' ? '\\r' : '\\n');
                    } else {
                        closeAtLineEnd();
                        result.push(ch);
                    }
                    i++;
                } else {
                    result.push(ch);
                    i++;
                }
            }
        }
        return result.join('');
    }

    // A `}` that would close the outermost object while `, "key"` follows it.
    function dropEarlyClosers(text) {
        let out = '';
        let depth = 0;
        let inString = false;
        for (let i = 0; i < text.length; i++) {
            let ch = text[i];
            if (inString) {
                if (ch === '\\') { out += ch + (text[i + 1] || ''); i++; continue; }
                if (ch === '"') inString = false;
            } else if (ch === '"') inString = true;
            else if (ch === '{' || ch === '[') depth++;
            else if (ch === '}' || ch === ']') {
                if (ch === '}' && depth === 1 && /^\s*,\s*"[^"\n]*"\s*:/.test(text.slice(i + 1, i + 200))) continue;
                depth--;
            }
            out += ch;
        }
        return out;
    }

    // JSON.parse, then each repair in turn. Ordered from the least assumed to
    // the most: an unterminated string has two plausible readings and only the
    // one that parses is taken. Throws the last error when none does.
    function parseJsonRelaxed(text) {
        let attempts = [
            function() { return JSON.parse(text); },
            function() { return JSON.parse(repairJsonQuotes(text)); },
            function() { return JSON.parse(repairJsonQuotes(text, 'close')); },
            function() { return JSON.parse(repairJsonQuotes(text, 'escape')); }
        ];
        // A list in the wrong brackets: `"delete": { "debug_log" }`.
        let relisted = text.replace(/(:\s*)\{((?:\s*"[^"\n]*"\s*,)*\s*"[^"\n]*"\s*,?\s*)\}/g,
            function(all, colon, items) { return colon + '[' + items.replace(/,\s*$/, '') + ']'; });
        if (relisted !== text) attempts.push(function() { return JSON.parse(relisted); });
        // The inside of an object with the braces left off: `"nodes": [ … ]`.
        if (/^\s*"[^"]+"\s*:/.test(text)) {
            let wrapped = '{' + text + '}';
            attempts.push(function() { return JSON.parse(wrapped); });
            attempts.push(function() { return JSON.parse(repairJsonQuotes(wrapped)); });
        }
        // One `}` too many closes the reply before `, "connections"`.
        let reopened = dropEarlyClosers(text);
        if (reopened !== text) {
            attempts.push(function() { return JSON.parse(reopened); });
            attempts.push(function() { return JSON.parse(repairJsonQuotes(reopened)); });
        }
        let lastError = null;
        for (let i = 0; i < attempts.length; i++) {
            try { return attempts[i](); } catch (e) { lastError = e; }
        }
        throw lastError;
    }

    // One block of a reply, read the way the importer reads it: strict JSON
    // first, then the repairs. `repaired` says the text as written was not
    // valid JSON. Null when even the repairs cannot read it.
    function parseJsonBlock(text) {
        let src = stripJsonComments(String(text || ''));
        try { return { value: JSON.parse(src), repaired: false }; }
        catch (e) { /* fall through to the repairs */ }
        try { return { value: parseJsonRelaxed(src), repaired: true }; }
        catch (e) { return null; }
    }

    // ================================================================== //
    //  Balanced JSON Snippet Extraction                                   //
    // ================================================================== //

    // All balanced `openChar`…`closeChar` spans, in start order. String
    // literals are tracked so a brace inside one is not counted.
    function collectBalancedJsonSnippets(text, openChar, closeChar) {
        let snippets = [];
        let stack = [];
        let inString = false;
        let escape = false;

        for (let i = 0; i < text.length; i++) {
            let ch = text[i];
            if (inString) {
                if (escape) { escape = false; continue; }
                if (ch === '\\') { escape = true; continue; }
                if (ch === '"') { inString = false; }
                continue;
            }
            if (ch === '"') { inString = true; continue; }
            if (ch === openChar) { stack.push(i); continue; }
            if (ch === closeChar && stack.length > 0) {
                let start = stack.pop();
                snippets.push(text.substring(start, i + 1));
            }
        }
        return snippets;
    }

    // ================================================================== //
    //  Vibe Schema Extraction                                             //
    // ================================================================== //

    // Reply shapes that mean the one map form unambiguously, read as it: node
    // lists (by `alias` or export-style `id`), one schema per sequence, source-keyed
    // connections, delete spellings. See docs/{en,jp}/vibe-schema.md.
    function normalizeAliasList(parsed) {
        function isAliased(n) {
            return !!n && typeof n === 'object' && !Array.isArray(n) &&
                typeof n.alias === 'string' && !!n.alias.trim();
        }
        function isConnection(c) {
            return !!c && typeof c === 'object' &&
                ((typeof c.from === 'string' && typeof c.to === 'string') || (c.remove && typeof c.remove === 'object'));
        }
        // `{ "delete": { from, to } }` is the connection delete the prompt
        // teaches; `remove` is how it is carried from here on.
        function readDelete(c) {
            if (!c || typeof c !== 'object' || Array.isArray(c) || !c.delete || typeof c.delete !== 'object' || c.remove) return c;
            let copy = Object.assign({}, c, { remove: c.delete });
            delete copy.delete;
            return copy;
        }
        // `connections: { from, to }` is one connection, not a map of sources.
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && isConnection(parsed.connections) &&
            !Array.isArray(parsed.connections) && !parsed.connections.remove) {
            parsed = Object.assign({}, parsed, { connections: [parsed.connections] });
        }
        if (Array.isArray(parsed)) parsed = parsed.map(readDelete);
        else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.connections)) {
            parsed = Object.assign({}, parsed, { connections: parsed.connections.map(function(c) {
                // `["a", "b"]` is a pair: from, to.
                if (Array.isArray(c) && c.length === 2 && typeof c[0] === 'string' && typeof c[1] === 'string') return { from: c[0], to: c[1] };
                return readDelete(c);
            }) });
        }
        function toMap(list) {
            let map = {};
            list.forEach(function(n) {
                let copy = Object.assign({}, n);
                let alias = copy.alias.trim();
                delete copy.alias;
                map[alias] = copy;
            });
            return map;
        }
        // A list whose entries have neither `alias` nor `id`: the connections
        // call the nodes by `name`, so the name is the alias. Tabs in the list
        // are definitions, not nodes. Two nodes with one name stay unread.
        function readNamedList(schema) {
            let list = schema.nodes.filter(function(n) {
                return !(n && typeof n === 'object' && !isAliased(n) && String(n.type).toLowerCase() === 'tab');
            });
            let used = {};
            let named = list.map(function(n) {
                if (!n || typeof n !== 'object' || Array.isArray(n) || typeof n.type !== 'string') return null;
                let key = isAliased(n) ? n.alias.trim() : (typeof n.id === 'string' && n.id.trim()) || (typeof n.name === 'string' && n.name.trim());
                if (!key || used[key]) return null;
                used[key] = true;
                if (isAliased(n) || (typeof n.id === 'string' && n.id.trim())) return n;
                let copy = Object.assign({}, n, { alias: key });
                ['x', 'y', 'z', 'g'].forEach(function(k) { delete copy[k]; });
                return copy;
            });
            if (!list.length || named.indexOf(null) !== -1) return schema;
            return Object.assign({}, schema, { nodes: named });
        }
        // One schema per sequence, listed: read as one schema.
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(function(x) {
            return !!x && typeof x === 'object' && !Array.isArray(x) && (x.nodes || x.connections) && !x.id;
        })) {
            let merged = { nodes: {}, connections: [] };
            parsed.forEach(function(part) {
                let one = normalizeAliasList(part);
                if (one.nodes && typeof one.nodes === 'object' && !Array.isArray(one.nodes)) Object.assign(merged.nodes, one.nodes);
                if (Array.isArray(one.connections)) merged.connections = merged.connections.concat(one.connections);
            });
            return merged;
        }
        if (Array.isArray(parsed)) {
            if (!parsed.some(isAliased) || !parsed.every(function(x) { return isAliased(x) || isConnection(x); })) return parsed;
            return { nodes: toMap(parsed.filter(isAliased)), connections: parsed.filter(function(x) { return !isAliased(x); }) };
        }
        let out = parsed;
        if (out && Array.isArray(out.nodes)) out = readNamedList(out);
        // `nodes` listed the way an export lists them, keyed by `id` (the
        // connections name the same ids): the id is the alias, the canvas
        // fields go, and `wires` are connections.
        if (out && Array.isArray(out.nodes) && out.nodes.length > 0 && !out.nodes.some(isAliased) &&
            out.nodes.every(function(n) {
                return !!n && typeof n === 'object' && typeof n.id === 'string' && !!n.id.trim() && typeof n.type === 'string';
            })) {
            let wired = [];
            out = Object.assign({}, out);
            out.nodes = out.nodes.map(function(n) {
                let copy = Object.assign({}, n, { alias: n.id.trim() });
                (Array.isArray(n.wires) ? n.wires : []).forEach(function(port, i) {
                    (Array.isArray(port) ? port : []).forEach(function(to) {
                        if (typeof to === 'string') wired.push({ from: copy.alias, to: to, fromPort: i });
                    });
                });
                ['id', 'x', 'y', 'z', 'g', 'wires'].forEach(function(k) { delete copy[k]; });
                return copy;
            });
            let listed = Array.isArray(out.connections) ? out.connections : [];
            out.connections = listed.concat(wired.filter(function(w) {
                return !listed.some(function(c) { return c && c.from === w.from && c.to === w.to; });
            }));
        }
        if (out && Array.isArray(out.nodes) && out.nodes.length > 0 && out.nodes.every(isAliased)) {
            out = Object.assign({}, out);
            out.nodes = toMap(out.nodes);
        }
        // `connections: { "delete": { from, to }, "add": [...] }` — sorted by
        // what to do with them rather than listed: each a connection or a list.
        if (out && out.connections && typeof out.connections === 'object' && !Array.isArray(out.connections)) {
            let keys = Object.keys(out.connections);
            let dels = [];
            let sorted = keys.length > 0 && keys.every(function(k) {
                if (k !== 'delete' && k !== 'remove' && k !== 'add') return false;
                let list = [].concat(out.connections[k]);
                return list.every(function(r) { return isConnection(r) && !r.remove && dels.push(k === 'add' ? r : { remove: r }); });
            });
            if (sorted) {
                out = (out === parsed) ? Object.assign({}, out) : out;
                out.connections = dels;
            }
        }
        // `connections: { "a": { "to": "b" } }` — keyed by the source node,
        // with a target, a list of targets, or `{ to, fromPort }` entries.
        // `connections: { "from": [{ "a": { "to": "b" } }] }` is the same map,
        // one source at a time.
        if (out && out.connections && typeof out.connections === 'object' && !Array.isArray(out.connections)) {
            let list = [];
            let maps = [out.connections];
            if (Object.keys(out.connections).length === 1 && Array.isArray(out.connections.from) && out.connections.from.length > 0 &&
                out.connections.from.every(function(m) { return !!m && typeof m === 'object' && !Array.isArray(m) && m.to === undefined && Object.keys(m).length > 0; })) {
                maps = out.connections.from;
            }
            let readable = maps.every(function(map) { return Object.keys(map).every(function(from) {
                let entries = [].concat(map[from]);
                return entries.every(function(e) {
                    if (typeof e === 'string') { list.push({ from: from, to: e }); return true; }
                    if (!e || typeof e !== 'object') return false;
                    let targets = [].concat(e.to);
                    if (!targets.length || !targets.every(function(t) { return typeof t === 'string'; })) return false;
                    targets.forEach(function(t) {
                        let c = { from: from, to: t };
                        if (typeof e.fromPort === 'number') c.fromPort = e.fromPort;
                        list.push(c);
                    });
                    return true;
                });
            }); });
            if (readable) {
                out = (out === parsed) ? Object.assign({}, out) : out;
                out.connections = list;
            }
        }
        // `"debug_old": { "alias": null }` — the key already is the alias, so
        // a null alias inside can only mean delete; so can `"debug_old": "delete"`.
        if (out && out.nodes && typeof out.nodes === 'object' && !Array.isArray(out.nodes)) {
            Object.keys(out.nodes).forEach(function(k) {
                let spec = out.nodes[k];
                if (spec === 'delete' || (spec && typeof spec === 'object' && !Array.isArray(spec) &&
                    Object.prototype.hasOwnProperty.call(spec, 'alias') && spec.alias === null)) {
                    out = (out === parsed) ? Object.assign({}, out, { nodes: Object.assign({}, out.nodes) }) : out;
                    out.nodes[k] = null;
                }
                // `above` belongs beside `props`; a comment has no such property.
                let p = spec && typeof spec === 'object' && spec.props;
                if (p && typeof p.above === 'string' && spec.above === undefined &&
                    (spec.type === 'comment' || (!spec.type && /^comment(_|$)/.test(k)))) {
                    out = (out === parsed) ? Object.assign({}, out, { nodes: Object.assign({}, out.nodes) }) : out;
                    let rest = Object.assign({}, p);
                    delete rest.above;
                    out.nodes[k] = Object.assign({}, spec, { above: p.above, props: rest });
                }
            });
        }
        // A connection delete written at the top level (`delete: { from, to }`)
        // instead of inside `connections`, alone or among the aliases of
        // node deletes, which stay where they are. `delete: { nodes: [...],
        // connections: [...] }` is the same list, sorted by kind.
        ['delete', 'remove'].forEach(function(key) {
            let kinds = out && !Array.isArray(out) && typeof out === 'object' ? out[key] : null;
            if (kinds && typeof kinds === 'object' && !Array.isArray(kinds) && Object.keys(kinds).length > 0 &&
                Object.keys(kinds).every(function(k) { return (k === 'nodes' || k === 'connections') && Array.isArray(kinds[k]); }) &&
                (kinds.nodes || []).every(function(n) { return typeof n === 'string'; }) &&
                (kinds.connections || []).every(function(c) { return isConnection(c) && !c.remove; })) {
                out = Object.assign({}, out);
                out[key] = (kinds.nodes || []).concat(kinds.connections || []);
            }
            let rm = out && !Array.isArray(out) && typeof out === 'object' ? out[key] : null;
            let rmList = Array.isArray(rm) ? rm : (rm ? [rm] : []);
            // `delete: [{ nodes: ["debug_a"] }]`: the aliases, one level too deep.
            rmList = rmList.reduce(function(list, r) {
                let names = r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).length === 1 ? r.nodes : null;
                let plain = Array.isArray(names) && names.every(function(n) { return typeof n === 'string'; });
                return list.concat(plain ? names : [r]);
            }, []);
            let edges = rmList.filter(function(r) { return isConnection(r) && !r.remove; });
            // `{ from }` with no `to` says nothing that can be deleted; the
            // entries beside it still do.
            rmList = rmList.filter(function(r) { return !(r && typeof r === 'object' && typeof r.from === 'string' && r.to === undefined); });
            let unwrapped = Array.isArray(rm) && rm.some(function(r) { return r && typeof r === 'object' && Array.isArray(r.nodes); });
            if ((edges.length === 0 && !unwrapped) || edges.length + rmList.filter(function(r) { return typeof r === 'string'; }).length !== rmList.length) return;
            out = Object.assign({}, out);
            let aliases = rmList.filter(function(r) { return typeof r === 'string'; });
            if (aliases.length) out[key] = aliases; else delete out[key];
            out.connections = (Array.isArray(out.connections) ? out.connections : [])
                .concat(edges.map(function(r) { return { remove: r }; }));
        });
        return dropContradictoryDeletes(readNodeProps(collectStrayNodes(out)));
    }

    // Nodes declared beside `nodes` under a key of the model's own
    // (`"add_comment": { alias, type }`, `"extras": [...]`, `"nodes_to_add":
    // { alias: spec }`). One that `nodes` already declares is left alone.
    let SCHEMA_KEYS = ['nodes', 'connections', 'delete', 'remove', 'removeNodes', 'deleted', 'reposition', 'relayout', 'reflow',
        'layout', 'groups', 'group', 'flows', 'tabs', 'meta'];
    function collectStrayNodes(out) {
        if (!out || typeof out !== 'object' || Array.isArray(out) || (!out.nodes && !out.connections)) return out;
        if (out.nodes && (typeof out.nodes !== 'object' || Array.isArray(out.nodes))) return out;
        function isSpec(n) {
            return !!n && typeof n === 'object' && !Array.isArray(n) && typeof n.type === 'string' && !!n.type.trim() && n.type !== 'tab';
        }
        let found = {};
        Object.keys(out).forEach(function(key) {
            let v = out[key];
            // `"comments": [{ name, above }]` says the type in the key.
            if (/^comments?$/.test(key) && v && typeof v === 'object') {
                v = [].concat(v).map(function(n, i) {
                    if (!n || typeof n !== 'object' || n.type !== undefined || typeof n.name !== 'string') return n;
                    return Object.assign({ alias: 'comment_new' + (i ? '_' + (i + 1) : '') }, n, { type: 'comment' });
                });
            }
            if (SCHEMA_KEYS.indexOf(key) !== -1 || !v || typeof v !== 'object') return;
            let entries = Array.isArray(v) ? v.map(function(n) { return [null, n]; })
                : (isSpec(v) ? [[key, v]] : Object.keys(v).map(function(k) { return [k, v[k]]; }));
            if (!entries.length || !entries.every(function(e) { return isSpec(e[1]); })) return;
            let named = entries.map(function(e) {
                let own = [e[1].alias, e[1].id, e[0]].filter(function(a) { return typeof a === 'string' && a.trim(); })[0];
                return own ? [own.trim(), e[1]] : null;
            });
            if (named.indexOf(null) !== -1) return;
            named.forEach(function(e) {
                let copy = Object.assign({}, e[1]);
                ['alias', 'id', 'x', 'y', 'z', 'g'].forEach(function(k) { delete copy[k]; });
                found[e[0]] = copy;
            });
        });
        let fresh = Object.keys(found).filter(function(a) { return !out.nodes || out.nodes[a] === undefined; });
        if (!fresh.length) return out;
        out = Object.assign({}, out, { nodes: Object.assign({}, out.nodes) });
        fresh.forEach(function(a) { out.nodes[a] = found[a]; });
        return out;
    }

    // Properties whose meaning is plain though the spelling is not Node-RED's.
    function readNodeProps(out) {
        if (!out || typeof out !== 'object' || !out.nodes || typeof out.nodes !== 'object' || Array.isArray(out.nodes)) return out;
        let nodes = null;
        Object.keys(out.nodes).forEach(function(alias) {
            let spec = out.nodes[alias];
            if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return;
            let inProps = !!spec.props && typeof spec.props === 'object' && !Array.isArray(spec.props);
            let holder = Object.assign({}, inProps ? spec.props : spec);
            let changed = false;
            // `props: [{ name, value }]` is the same as `{ name: value }`.
            if (!inProps && Array.isArray(spec.props) && spec.props.length > 0 && spec.props.every(function(p) {
                return !!p && typeof p === 'object' && typeof p.name === 'string' && !!p.name && p.value !== undefined;
            })) {
                delete holder.props;
                spec.props.forEach(function(p) { holder[p.name] = p.value; });
                changed = true;
            }
            if (/^http[ _-]in$/.test(spec.type) && holder.url === undefined && typeof holder.path === 'string' && holder.path) {
                holder.url = holder.path;
                delete holder.path;
                changed = true;
            }
            // A change node that names one property and its value has one rule.
            if (spec.type === 'change' && holder.rules === undefined && holder.rule === undefined &&
                typeof holder.property === 'string' && holder.property && typeof holder.value === 'string') {
                holder.rules = [{ t: 'set', p: holder.property.replace(/^msg\./, ''), pt: 'msg', to: holder.value, tot: 'str' }];
                delete holder.property;
                delete holder.value;
                changed = true;
            }
            // `rule: [...]` on a switch or change node is its `rules`.
            if ((spec.type === 'switch' || spec.type === 'change') && Array.isArray(holder.rule) && holder.rules === undefined) {
                holder.rules = holder.rule;
                delete holder.rule;
                changed = true;
            }
            if (spec.type === 'function') {
                let from = [holder, spec].filter(function(h) { return typeof h.func === 'string'; })[0];
                let body = from ? functionBody(from.func) : null;
                if (body !== null) {
                    holder.func = body;
                    if (inProps && spec.func !== undefined) { spec = Object.assign({}, spec); delete spec.func; }
                    changed = true;
                }
                // No `outputs`, but the code returns one entry per output.
                let func = typeof holder.func === 'string' ? holder.func : (from ? from.func : '');
                let n = returnedOutputs(func);
                if (n > 1 && holder.outputs === undefined && spec.outputs === undefined) { holder.outputs = n; changed = true; }
            }
            if (!changed) return;
            nodes = nodes || Object.assign({}, out.nodes);
            nodes[alias] = inProps ? Object.assign({}, spec, { props: holder }) : holder;
        });
        return nodes ? Object.assign({}, out, { nodes: nodes }) : out;
    }

    // Where the bracket opened at `open` closes, strings and comments skipped,
    // with the commas directly inside it. Null when it does not close.
    function spanOf(src, open) {
        let depth = 0;
        let commas = [];
        for (let i = open; i < src.length; i++) {
            let ch = src[i];
            if (ch === '"' || ch === "'" || ch === '`') {
                for (i++; i < src.length && src[i] !== ch; i++) if (src[i] === '\\') i++;
            } else if (ch === '/' && src[i + 1] === '/') {
                while (i < src.length && src[i] !== '\n') i++;
            } else if (ch === '/' && src[i + 1] === '*') {
                i = src.indexOf('*/', i + 2);
                if (i === -1) return null;
                i++;
            } else if (ch === '{' || ch === '[' || ch === '(') depth++;
            else if (ch === '}' || ch === ']' || ch === ')') {
                depth--;
                if (depth === 0) return { end: i, commas: commas };
            } else if (ch === ',' && depth === 1) commas.push(i);
        }
        return null;
    }

    // `function (msg) { … }` as the whole code of a function node only declares
    // a function; the node runs its body. Null when the code is not that.
    function functionBody(src) {
        let m = /^\s*(?:async\s+)?function\s*[\w$]*\s*\(\s*(?:msg\s*(?:,[\s\w$,]*)?)?\)\s*\{/.exec(src);
        if (!m) return null;
        let open = m[0].length - 1;
        let span = spanOf(src, open);
        if (!span || /[^\s;]/.test(src.slice(span.end + 1))) return null;
        return src.slice(open + 1, span.end).trim();
    }

    // The most entries any `return [a, b]` names; 0 without one.
    function returnedOutputs(src) {
        let most = 0;
        let re = /\breturn\s*\[/g;
        let m;
        while ((m = re.exec(src)) !== null) {
            let open = m.index + m[0].length - 1;
            let span = spanOf(src, open);
            if (!span) continue;
            let last = span.commas.length ? span.commas[span.commas.length - 1] : open;
            let n = span.commas.length + (src.slice(last + 1, span.end).trim() ? 1 : 0);
            if (n > most) most = n;
        }
        return most;
    }

    // A reply that deletes a node and declares it in the same breath (small
    // models list `delete` next to every node they restate) keeps the node:
    // the delete runs first and a deleted alias cannot come back, so obeying
    // both loses the node. A connection deleted from a node to itself is noise.
    function dropContradictoryDeletes(out) {
        if (!out || typeof out !== 'object' || Array.isArray(out)) return out;
        let declared = {};
        let nodes = (out.nodes && typeof out.nodes === 'object' && !Array.isArray(out.nodes)) ? out.nodes : {};
        Object.keys(nodes).forEach(function(k) { if (nodes[k] && typeof nodes[k] === 'object') declared[k] = true; });
        ['delete', 'remove'].forEach(function(key) {
            if (!Array.isArray(out[key])) return;
            let kept = out[key].filter(function(a) { return !(typeof a === 'string' && declared[a.trim()]); });
            if (kept.length !== out[key].length) { out = Object.assign({}, out); out[key] = kept; }
        });
        if (Array.isArray(out.connections)) {
            let conns = out.connections.filter(function(c) {
                return !(c && c.remove && typeof c.remove === 'object' && c.remove.from === c.remove.to);
            });
            if (conns.length !== out.connections.length) { out = Object.assign({}, out); out.connections = conns; }
        }
        return out;
    }

    // The alias the context would give a node: `Temp Debug` of type debug is
    // `debug_temp_debug`.
    function spokenAlias(type, name) {
        let said = normalizeToken(name);
        return said ? normalizeToken(String(type || '') + ' ' + name) : name;
    }

    // A connection endpoint written as a declared node's `name` (or the alias
    // made from it) means that node, when exactly one declared node has it and
    // no alias is spelled that way.
    function resolveEndpointsByName(schema) {
        if (!schema || !schema.nodes || typeof schema.nodes !== 'object' || Array.isArray(schema.nodes)) return schema;
        if (!Array.isArray(schema.connections)) {
            if (schema.connections !== undefined) return schema;
            schema = Object.assign({}, schema, { connections: [] });
        }
        let byName = {};
        Object.keys(schema.nodes).forEach(function(alias) {
            let spec = schema.nodes[alias];
            let name = spec && typeof spec.name === 'string' ? spec.name.trim() : '';
            if (!name) return;
            [name, spokenAlias(spec.type, name)].forEach(function(n) {
                byName[n] = (byName[n] === undefined || byName[n] === alias) ? alias : null;
            });
        });
        function fix(token) {
            if (typeof token !== 'string' || schema.nodes[token] !== undefined) return token;
            return byName[token.trim()] || token;
        }
        // So does the `above` of a comment.
        Object.keys(schema.nodes).forEach(function(alias) {
            let spec = schema.nodes[alias];
            if (spec && typeof spec === 'object' && typeof spec.above === 'string') spec.above = fix(spec.above);
        });
        schema.connections.forEach(function(c) {
            if (!c || typeof c !== 'object') return;
            let target = (c.remove && typeof c.remove === 'object') ? c.remove : c;
            target.from = fix(target.from);
            target.to = fix(target.to);
        });
        return spreadUnportedWires(shiftOneBasedPorts(schema));
    }

    function outputsOf(spec) {
        if (!spec || typeof spec !== 'object') return 0;
        let props = (spec.props && typeof spec.props === 'object' && !Array.isArray(spec.props)) ? spec.props : {};
        let rules = Array.isArray(props.rules) ? props.rules : (Array.isArray(spec.rules) ? spec.rules : null);
        let raw = props.outputs !== undefined ? props.outputs : spec.outputs;
        if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) raw = parseInt(raw, 10);
        return typeof raw === 'number' ? raw : (rules ? rules.length : 0);
    }

    // N unported wires from a declared N-output node to N different nodes take one
    // port each, in order (all would leave port 0). A function whose `outputs` is
    // not a count gets as many as its wires name.
    function spreadUnportedWires(schema) {
        schema.connections.forEach(function(c) {
            if (c && typeof c.fromPort === 'string' && /^\d+$/.test(c.fromPort.trim())) c.fromPort = parseInt(c.fromPort, 10);
        });
        Object.keys(schema.nodes).forEach(function(alias) {
            let spec = schema.nodes[alias];
            if (!spec || typeof spec !== 'object' || spec.type !== 'function') return;
            let holder = (spec.props && typeof spec.props === 'object' && spec.props.outputs !== undefined) ? spec.props : spec;
            let raw = holder.outputs;
            if (raw === undefined || typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw.trim()))) return;
            let top = -1;
            schema.connections.forEach(function(c) {
                if (c && c.from === alias && typeof c.fromPort === 'number' && c.fromPort > top) top = c.fromPort;
            });
            holder.outputs = Math.max(1, top + 1);
        });
        Object.keys(schema.nodes).forEach(function(alias) {
            let n = outputsOf(schema.nodes[alias]);
            if (n < 2) return;
            let out = schema.connections.filter(function(c) { return c && !c.remove && c.from === alias; });
            if (out.length !== n || out.some(function(c) { return c.fromPort !== undefined; })) return;
            let targets = out.map(function(c) { return c.to; });
            if (targets.some(function(t, i) { return targets.indexOf(t) !== i; })) return;
            out.forEach(function(c, i) { c.fromPort = i; });
        });
        return schema;
    }

    // Ports counted from 1: on a node this reply declares with N outputs,
    // a `fromPort` of N is out of range from 0, so with no port 0 in use
    // the whole numbering is one-based.
    function shiftOneBasedPorts(schema) {
        let ports = {};
        schema.connections.forEach(function(c) {
            if (c && typeof c.from === 'string' && typeof c.fromPort === 'number') {
                (ports[c.from] = ports[c.from] || []).push(c.fromPort);
            }
        });
        Object.keys(ports).forEach(function(from) {
            let spec = schema.nodes[from];
            if (!spec || typeof spec !== 'object') return;
            let props = (spec.props && typeof spec.props === 'object' && !Array.isArray(spec.props)) ? spec.props : {};
            let rules = Array.isArray(props.rules) ? props.rules : (Array.isArray(spec.rules) ? spec.rules : null);
            let outputs = typeof props.outputs === 'number' ? props.outputs
                : (typeof spec.outputs === 'number' ? spec.outputs : (rules ? rules.length : 0));
            let used = ports[from];
            if (!outputs || Math.min.apply(null, used) < 1 || Math.max.apply(null, used) !== outputs) return;
            schema.connections.forEach(function(c) {
                if (c && c.from === from && typeof c.fromPort === 'number') c.fromPort -= 1;
            });
        });
        return schema;
    }

    // A candidate JSON string, returned only if it is a Vibe Schema.
    function parseVibeSchemaCandidate(text, isVibeSchemaFn) {
        let parsed = null;
        try { parsed = resolveEndpointsByName(normalizeAliasList(parseJsonRelaxed(stripJsonComments(text)))); }
        catch (e) { /* not JSON, or beyond repair */ }
        return (parsed && isVibeSchemaFn(parsed)) ? parsed : null;
    }

    // The last Vibe Schema in a reply. Search order: code fences (last
    // first) → full text → balanced objects.
    function extractVibeSchema(messageContent, cfg) {
        if (!cfg || !cfg.isVibeSchema) return null;

        let raw = String(messageContent || '');
        let blocks = [];
        let codeBlockRegex = /```(?:json|javascript)?\s*\n?([\s\S]*?)\n?\s*```/gi;
        let m;
        while ((m = codeBlockRegex.exec(raw)) !== null) {
            blocks.push(m[1].trim());
        }
        for (let bi = blocks.length - 1; bi >= 0; bi--) {
            let fromBlock = parseVibeSchemaCandidate(blocks[bi], cfg.isVibeSchema);
            if (fromBlock) return fromBlock;
        }

        let stripped = raw.replace(/```[\s\S]*?```/g, '').trim();
        let whole = parseVibeSchemaCandidate(stripped, cfg.isVibeSchema);
        if (whole) return whole;

        // The whole reply is "`delete`: [aliases]" (or `reposition`), with no
        // block around it.
        let bare = /^[`"]*(delete|reposition)[`"]*\s*:\s*(\[[^\[\]{}]*\])\s*$/.exec(stripped);
        let listed = bare && parseVibeSchemaCandidate('{"' + bare[1] + '":' + bare[2] + '}', cfg.isVibeSchema);
        if (listed) return listed;

        let objectCandidates = collectBalancedJsonSnippets(stripped, '{', '}');
        for (let oi = objectCandidates.length - 1; oi >= 0; oi--) {
            let fromObj = parseVibeSchemaCandidate(objectCandidates[oi], cfg.isVibeSchema);
            if (fromObj) return fromObj;
        }
        return null;
    }

    // → [{ from, to, fromPort }]
    function extractConnectionHints(messageContent, cfg) {
        let hints = [];
        let parsed = extractVibeSchema(messageContent, cfg);
        if (!parsed || !Array.isArray(parsed.connections)) return hints;
        parsed.connections.forEach(function(c) {
            if (!c || typeof c.from !== 'string' || typeof c.to !== 'string') return;
            hints.push({ from: c.from, to: c.to, fromPort: c.fromPort || 0 });
        });
        return hints;
    }

    // Node deletions, connection deletions and reposition requests.
    // → { removeTokens, removeConnections, repositionTokens }
    function extractFlowDirectives(messageContent, cfg) {
        let directives = { removeTokens: [], removeConnections: [], repositionTokens: [] };
        let parsed = extractVibeSchema(messageContent, cfg);
        if (!parsed) return directives;

        let remove = parsed.remove || parsed.delete || parsed.removeNodes || parsed.deleted;
        if (Array.isArray(remove)) {
            remove.forEach(function(t) {
                if (typeof t === 'string' && t.trim()) directives.removeTokens.push(t.trim());
            });
        }
        if (Array.isArray(parsed.connections)) {
            parsed.connections.forEach(function(c) {
                if (!c || !c.remove || typeof c.remove !== 'object') return;
                let r = c.remove;
                if (typeof r.from !== 'string' || typeof r.to !== 'string') return;
                // No port named means the wire, whichever port it leaves from.
                directives.removeConnections.push({
                    from: r.from, to: r.to,
                    fromPort: (typeof r.fromPort === 'number' && r.fromPort >= 0) ? r.fromPort : null
                });
            });
        }
        Object.keys(parsed.nodes || {}).forEach(function(alias) {
            if (parsed.nodes[alias] === null) directives.removeTokens.push(alias);
        });
        // `reposition`: a flat alias list, or grouped lists, flattened.
        let repo = parsed.reposition || parsed.relayout || parsed.reflow;
        if (Array.isArray(repo)) {
            repo.forEach(function(entry) {
                if (typeof entry === 'string' && entry.trim()) {
                    directives.repositionTokens.push(entry.trim());
                } else if (Array.isArray(entry)) {
                    entry.forEach(function(inner) {
                        if (typeof inner === 'string' && inner.trim()) {
                            directives.repositionTokens.push(inner.trim());
                        }
                    });
                }
            });
        }
        return directives;
    }

    // ================================================================== //
    //  Flow Lookup                                                        //
    // ================================================================== //

    // Resolve an alias, name or raw ID to a node ID, in this order:
    //   exact ID → exact alias → normalized alias → name → loose alias → fuzzy
    // `resolve(token, { minLen, fuzzy, exactOnly })` plus the maps it built.
    function buildFlowLookup(flowNodes, cfg) {
        let aliasToId = {};
        let idToAlias = {};
        let nameToId = {};
        let byId = {};
        let _normAlias = {};
        let _looseAlias = {};
        let inter = null;

        if (cfg && cfg.toIntermediate && Array.isArray(flowNodes) && flowNodes.length > 0) {
            try {
                inter = cfg.toIntermediate(flowNodes, { includeIdMap: true });
                let raw = (inter && inter._meta && inter._meta.idToAlias) || {};
                Object.keys(raw).forEach(function(id) {
                    let alias = raw[id];
                    idToAlias[id] = alias;
                    aliasToId[alias] = id;
                    putUniqueToken(_normAlias, normalizeToken(alias), id);
                    putUniqueToken(_looseAlias, normalizeTokenLoose(alias), id);
                });
            } catch (e) { /* ignore */ }
        }

        (flowNodes || []).forEach(function(n) {
            if (!n || !n.id) return;
            byId[n.id] = n;
            let nk = normalizeToken(n.name || '');
            if (nk) putUniqueToken(nameToId, nk, n.id);
        });

        function resolve(token, opts) {
            if (!token || typeof token !== 'string') return null;
            let t = token.trim();
            if (!t) return null;
            let o = opts || {};
            let minLen = (typeof o.minLen === 'number') ? o.minLen : 8;

            if (byId[t]) return t;
            if (aliasToId[t]) return aliasToId[t];

            let k = normalizeToken(t);
            if (!k) return null;
            if (_normAlias[k]) return _normAlias[k];
            if (nameToId[k]) return nameToId[k];

            // exactOnly: stop before loose/fuzzy tiers. Used by the importer's
            // pre-pass so that strong matches can claim existing IDs before
            // weaker fuzzy matches are considered for other proposed nodes.
            if (o.exactOnly) return null;

            let lk = normalizeTokenLoose(t);
            if (lk) {
                if (_looseAlias[lk]) return _looseAlias[lk];
            }

            if (o.fuzzy !== false) {
                return resolveUniqueApprox(aliasToId, k, minLen)
                    || resolveUniqueApprox(nameToId, k, minLen)
                    || null;
            }
            return null;
        }

        return {
            aliasToId: aliasToId,
            idToAlias: idToAlias,
            nameToId: nameToId,
            byId: byId,
            inter: inter,
            resolve: resolve
        };
    }

    // ================================================================== //
    //  Schema Resolution                                                  //
    // ================================================================== //

    // Alias → alias, against the current flow's intermediate nodes
    // (normalized → name → fuzzy). Returns the token unchanged if nothing
    // resolves.
    function resolveAliasInSchema(token, currentNodes, explicitNodes) {
        if (typeof token !== 'string' || !token) return token;
        if (explicitNodes && explicitNodes[token]) return token;
        if (currentNodes && currentNodes[token]) return token;

        let k = normalizeToken(token);
        if (!k) return token;

        let byAlias = {};
        let byName = {};
        Object.keys(currentNodes || {}).forEach(function(alias) {
            let ak = normalizeToken(alias);
            if (ak && !byAlias[ak]) byAlias[ak] = alias;
            let n = currentNodes[alias] || {};
            let nk = normalizeToken(n.name || '');
            if (nk && !byName[nk]) byName[nk] = alias;
        });

        if (byAlias[k]) return byAlias[k];
        if (byName[k]) return byName[k];

        let found = resolveUniqueApprox(byAlias, k, 8) || resolveUniqueApprox(byName, k, 8);
        return found || token;
    }

    // An Agent reply may list only what changed, so connection endpoints it
    // never declared have to be pulled in from the current flow.
    function mergeAgentPartialSchemaWithCurrentFlow(schema, currentFlow, cfg) {
        try {
            if (!schema || !cfg || !cfg.toIntermediate || !Array.isArray(currentFlow) || currentFlow.length === 0) {
                return schema;
            }
            let lookup = buildFlowLookup(currentFlow, cfg);
            let currentInter = lookup.inter;
            if (!currentInter || !currentInter.nodes) return schema;

            let merged = {
                description: schema.description || '',
                nodes: {},
                // Deep-cloned: endpoint resolution below rewrites `from` / `to`, and a
                // shallow copy would change the caller's schema too.
                connections: Array.isArray(schema.connections)
                    ? JSON.parse(JSON.stringify(schema.connections))
                    : []
            };
            // Preserve directive fields the merger doesn't otherwise touch
            // so a reposition-only agent message survives the merge.
            ['reposition', 'relayout', 'reflow', 'remove', 'delete', 'removeNodes', 'deleted'].forEach(function(k) {
                if (schema[k] !== undefined) merged[k] = schema[k];
            });

            let schemaNodes = (schema.nodes && typeof schema.nodes === 'object') ? schema.nodes : {};
            Object.keys(schemaNodes).forEach(function(alias) {
                merged.nodes[alias] = JSON.parse(JSON.stringify(schemaNodes[alias]));
            });

            // Resolve connection endpoints; pull in referenced nodes from current flow
            let requiredAliases = {};
            merged.connections.forEach(function(conn) {
                if (!conn) return;
                if (typeof conn.from === 'string') {
                    conn.from = resolveAliasInSchema(conn.from, currentInter.nodes, merged.nodes);
                    if (!merged.nodes[conn.from]) requiredAliases[conn.from] = true;
                }
                if (typeof conn.to === 'string') {
                    conn.to = resolveAliasInSchema(conn.to, currentInter.nodes, merged.nodes);
                    if (!merged.nodes[conn.to]) requiredAliases[conn.to] = true;
                }
            });

            Object.keys(requiredAliases).forEach(function(alias) {
                if (currentInter.nodes[alias]) {
                    merged.nodes[alias] = JSON.parse(JSON.stringify(currentInter.nodes[alias]));
                }
            });

            return merged;
        } catch (e) {
            return schema;
        }
    }

    // ================================================================== //
    //  Flow Node Extraction                                               //
    // ================================================================== //

    // Drop null/invalid entries and infer a missing `type` from the current
    // flow, so the result is safe to hand to cfg.toNodeRed().
    function normalizeSchemaForConversion(schema, options, cfg) {
        let out = {
            description: (schema && schema.description) || '',
            nodes: {},
            connections: []
        };

        let currentNodesByAlias = {};
        let currentNodesByName = {};
        try {
            if (options && options.currentFlow && cfg && typeof cfg.toIntermediate === 'function') {
                let ci = cfg.toIntermediate(options.currentFlow, { includeIdMap: true });
                let interNodes = ci && ci.nodes ? ci.nodes : {};
                Object.keys(interNodes).forEach(function(a) {
                    let n = interNodes[a] || {};
                    if (n && n.type) {
                        currentNodesByAlias[a] = n;
                        let nk = normalizeToken(n.name || '');
                        if (nk && !currentNodesByName[nk]) currentNodesByName[nk] = n;
                    }
                });
            }
        } catch (e) { /* ignore */ }

        Object.keys((schema && schema.nodes) || {}).forEach(function(alias) {
            let spec = schema.nodes[alias];
            if (!spec || typeof spec !== 'object') return;

            if (typeof spec.type !== 'string' || !spec.type.trim()) {
                let inferred = null;
                if (currentNodesByAlias[alias] && currentNodesByAlias[alias].type) {
                    inferred = currentNodesByAlias[alias].type;
                }
                if (!inferred) {
                    let candidateName = (typeof spec.name === 'string' && spec.name)
                        ? spec.name
                        : (spec.props && spec.props.name ? spec.props.name : '');
                    let nk2 = normalizeToken(candidateName || '');
                    if (nk2 && currentNodesByName[nk2] && currentNodesByName[nk2].type) {
                        inferred = currentNodesByName[nk2].type;
                    }
                }
                if (inferred) {
                    spec = JSON.parse(JSON.stringify(spec));
                    spec.type = inferred;
                } else {
                    return; // skip — no type, can't convert
                }
            }
            out.nodes[alias] = JSON.parse(JSON.stringify(spec));
        });

        let conns = Array.isArray(schema && schema.connections) ? schema.connections : [];
        conns.forEach(function(c) {
            if (!c || typeof c.from !== 'string' || typeof c.to !== 'string') return;
            out.connections.push({
                from: c.from, to: c.to,
                fromPort: (typeof c.fromPort === 'number' && c.fromPort >= 0) ? c.fromPort : 0
            });
        });
        return out;
    }

    // One snippet → nodes. Accepts Vibe Schema, a raw Node-RED array, or a
    // single node object.
    function tryParseFlowNodes(text, options, cfg) {
        let cleaned = stripJsonComments(text).trim();
        let parsed;
        try { parsed = resolveEndpointsByName(normalizeAliasList(parseJsonRelaxed(cleaned))); }
        catch (e) { /* not JSON, or beyond repair */ }
        if (!parsed) return null;

        try {
            if (cfg && cfg.isVibeSchema && cfg.isVibeSchema(parsed)) {
                let sourceSchema = parsed;
                if (options && options.mode === 'agent') {
                    sourceSchema = mergeAgentPartialSchemaWithCurrentFlow(parsed, options.currentFlow, cfg);
                }

                let conversionSchema = normalizeSchemaForConversion(sourceSchema, options, cfg);
                if (Object.keys(conversionSchema.nodes).length === 0) return [];

                // preserveAlias is always on: the importer matches a comment's
                // `above: <alias>` against `_llmAlias` to find its target, and
                // strips the marker once consumed.
                let converted = cfg.toNodeRed(conversionSchema, {
                    preserveAlias: true
                });
                if (converted && converted.length > 0) return converted;
            }

            // Legacy: raw Node-RED JSON
            let nodes = null;
            if (Array.isArray(parsed)) {
                nodes = parsed;
            } else if (parsed && parsed.nodes && Array.isArray(parsed.nodes)) {
                nodes = parsed.nodes;
            } else if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
                nodes = [parsed];
            }
            if (nodes && nodes.length > 0 && nodes.some(function(n) {
                return n && typeof n.type === 'string' && n.type.trim().length > 0;
            })) {
                return nodes.filter(function(n) {
                    return n && typeof n.type !== 'undefined' && String(n.type).trim().length > 0;
                });
            }
        } catch (e) { /* not valid JSON */ }
        return null;
    }

    // Whole reply → nodes. Tries code fences → full text → balanced objects
    // → balanced arrays, last candidate first at each stage.
    function extractFlowNodes(messageContent, options, cfg) {
        let raw = String(messageContent || '');
        let codeBlockRegex = /```(?:json|javascript)?\s*\n?([\s\S]*?)\n?\s*```/gi;
        let candidates = [];
        let m;
        while ((m = codeBlockRegex.exec(raw)) !== null) {
            candidates.push(m[1].trim());
        }
        for (let i = candidates.length - 1; i >= 0; i--) {
            let nodes = tryParseFlowNodes(candidates[i], options, cfg);
            if (nodes) return nodes;
        }

        let stripped = raw.replace(/```[\s\S]*?```/g, '');
        let whole = stripped.trim();
        if (whole) {
            let wholeNodes = tryParseFlowNodes(whole, options, cfg);
            if (wholeNodes) return wholeNodes;
        }

        let objectCandidates = collectBalancedJsonSnippets(stripped, '{', '}');
        for (let oi = objectCandidates.length - 1; oi >= 0; oi--) {
            let objNodes = tryParseFlowNodes(objectCandidates[oi], options, cfg);
            if (objNodes) return objNodes;
        }

        let arrayCandidates = collectBalancedJsonSnippets(stripped, '[', ']');
        for (let ai = arrayCandidates.length - 1; ai >= 0; ai--) {
            let arrNodes = tryParseFlowNodes(arrayCandidates[ai], options, cfg);
            if (arrNodes) return arrNodes;
        }
        return null;
    }

    // Why extractFlowNodes returned null, so the importer can say "JSON parse
    // failed at line X" instead of "no JSON found". The usual cause is an
    // unescaped quote inside a JSONata expression. Null when there was no
    // fenced block at all, or when every block parses (failure was elsewhere).
    function diagnoseJsonExtractionFailure(messageContent) {
        let raw = String(messageContent || '');
        let codeBlockRegex = /```(?:json|javascript)?\s*\n?([\s\S]*?)\n?\s*```/gi;
        let candidates = [];
        let m;
        while ((m = codeBlockRegex.exec(raw)) !== null) {
            candidates.push(m[1].trim());
        }
        if (candidates.length === 0) return null;

        for (let i = candidates.length - 1; i >= 0; i--) {
            let text = stripJsonComments(candidates[i]).trim();
            if (!text) continue;
            try { parseJsonRelaxed(text); continue; } catch (e2) {
                let info = { error: (e2 && e2.message) ? e2.message : String(e2) };
                let posMatch = /position\s+(\d+)/.exec(info.error);
                // No position means the text simply ended (a truncated reply),
                // so the end of it is where to look.
                let pos = posMatch ? parseInt(posMatch[1], 10) : text.length;
                if (!isNaN(pos) && pos >= 0 && pos <= text.length) {
                    let before = text.substring(0, pos);
                    info.line = (before.match(/\n/g) || []).length + 1;
                    info.column = pos - (before.lastIndexOf('\n') + 1) + 1;
                    info.snippet = text
                        .substring(Math.max(0, pos - 30), Math.min(text.length, pos + 30))
                        .replace(/\n/g, '↵');
                }
                return info;
            }
        }
        return null;
    }

    // ================================================================== //
    //  Public API                                                         //
    // ================================================================== //

    // Internal steps are not exported; the repairs are reachable only through
    // parseJsonBlock, so the sidebar reads a block exactly as the importer will.
    return {
        // One block of reply text → its JSON, repairs included
        parseJsonBlock: parseJsonBlock,

        // Vibe Schema extraction (requires cfg with isVibeSchema)
        extractVibeSchema: extractVibeSchema,
        extractConnectionHints: extractConnectionHints,
        extractFlowDirectives: extractFlowDirectives,

        // Flow lookup (requires cfg with toIntermediate)
        buildFlowLookup: buildFlowLookup,

        // Flow node extraction (requires cfg with isVibeSchema, toNodeRed, toIntermediate)
        extractFlowNodes: extractFlowNodes,
        diagnoseJsonExtractionFailure: diagnoseJsonExtractionFailure
    };
});
