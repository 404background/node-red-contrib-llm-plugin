# Canvas Layout

Standalone layout engine for Node-RED node arrays. UMD module
(`window.LLMPlugin.CanvasLayout` / `require('./src/core/canvas_layout.js')`).
Width-aware: chains pack at `(widthA + widthB)/2 + edgeGap` so wide
labels push their neighbours out automatically.

## Examples

### 1. Full reflow

```js
const Layout = require('./src/core/canvas_layout.js');
const flow = [
    { id: 'a', type: 'inject',   wires: [['b']] },
    { id: 'b', type: 'function', wires: [['c']] },
    { id: 'c', type: 'debug',    wires: [] }
];
Layout.reflowCanvasNodes(flow, { startX: 100, startY: 100 });
// inject=120 ("timestamp"), function=120, debug=140 ("msg.payload")
// leftEdges:    a=100,         b=260 (=100+120+40),  c=420 (=260+120+40)
// x (centres):  a=160,         b=320,                c=490
// y all 120 (startY is the row's top edge; its centre rounded up to the grid)
```

### 2. Inserting a node between two existing ones

```js
const merged = [
    { id: 'a', type: 'inject',   x: 100, y: 100, wires: [['n']] },
    { id: 'n', type: 'function', wires: [['b']] },                  // new (120-px wide)
    { id: 'b', type: 'debug',    x: 280, y: 100, wires: [] }
];
Layout.placeAddedNodesNearNeighbors(
    merged,
    { a: true, b: true },
    { a: { x: 100, y: 100 }, b: { x: 280, y: 100 } }
);
// a stays at 100, n placed centre 260 (left edge 200 = 100+60+40), then
// Step 3.4 shifts b right so its left edge sits at n.right+40=360 (b.x=430).
```

### 3. Bare topological positions (no pixels)

```js
const positions = Layout.layoutNodes(
    ['a', 'b', 'c'],
    { a: ['b'], b: ['c'], c: [] },
    { a: [], b: ['a'], c: ['b'] }
);
// { a:{col:0,row:0,comp:0}, b:{col:1,row:0,comp:0}, c:{col:2,row:0,comp:0} }
```

## Pipeline

```
                       ┌──────────────────────────────┐
                       │         layoutNodes          │
                       │  col / row / comp (no pixels)│
                       └─────┬──────────────────┬─────┘
                             │                  │
                ┌────────────┘                  └────────────┐
                ▼                                            ▼
   ┌─────────────────────────┐              ┌──────────────────────────────────┐
   │   reflowCanvasNodes     │              │ placeAddedNodesNearNeighbors     │
   │ (full re-layout)        │              │ (incremental: keep existing)     │
   └────────────┬────────────┘              └─────────────────┬────────────────┘
                │                                             │
                └─────────────────────┬───────────────────────┘
                                      ▼
                       ┌──────────────────────────────┐
                       │ repositionCommentsByLlmOrder │
                       │  (every schema comment)      │
                       └──────────────┬───────────────┘
                                      ▼
                             nodes mutated in place
```

### Order of the passes, and why it is that order

The importer runs them inside-out: place what is inside a box, fit the box to
it, then arrange the boxes against each other. Each step depends on the one
before having finished, so none of them can be reordered without contradicting
another.

| # | Pass | Depends on |
|---|------|------------|
| 1 | `keepLeftEdges` | Nothing — it corrects the *input* coordinates, so every pass below reasons about left edges that are already true. Its result also feeds step 2 as `reflowIds`. |
| 2 | `reflowCanvasNodes` / `placeAddedNodesNearNeighbors` | (1). Places the members: columns, rows, captions. |
| 3 | `repositionSubsetByAliases` | (2). Rearranges one named subset in place, so it must run after the general pass or the general pass would undo it. Then the **routing** that was already there is placed: chains are laid out through a junction, but the layout never places one itself. Each junction, and each link node outside a box, goes back where it was, shifted by as much as what it serves moved (see [Routing follows what it serves](#routing-follows-what-it-serves)). |
| 4 | `fitGroups` | (2) and (3). A box is fitted to where its members ended up, so it cannot run before they are placed. Every box is fitted tightly. |
| 5 | `separateGroups` | (4). Aligns each boxed sequence by its members' left edge, then settles collisions (below), which is what keeps the boxes `groupGap` apart. Both read box bounds, which only exist once the boxes are fitted. |
| 6 | `applyCommentAnchors` | (5). Every caption onto the node it heads, re-read from where the passes above left it: one that would sit on its node is clamped to a full row above it. |
| 6½ | `snapToGrid` | (6). Everything the edit placed or moved goes onto the grid (see [Everything on the grid](#everything-on-the-grid)). Before step 7, so a node the snap moved is still kept clear; step 7 pushes in whole squares, and what a push moved off its old place is snapped in turn, until nothing moves. |
| 7 | `settleCollisions` | (6). The invariant, checked on the result rather than trusted to the passes above: no node on a node, no box on a box (closer than `groupGap`), no node inside a box it is not a member of. Comments count too. Siblings are compared level by level, and every collision counts, whoever placed the things involved. The lower party goes under the upper one as a whole (a box with its contents, a wired chain with its captions), except inside one chain, where the lower node steps off alone with its captions. A comment that heads nothing is the one that moves. Routing outside a box moves with what it serves. A junction (measured at its real 10×10) is never moved on its own account: what lands on it steps off below, and one on a box edge is an ordinary route, left alone. A link node on what it serves steps off alone. A caption outside a box that heads a member from on top of the frame joins that box. Boxes are refitted after each move, and a push that lands on something else is resolved in turn. It is the last pass that moves anything apart, so captions are placed before it. |
| 8 | `ensureCanvasMargins` | (7). One uniform shift on each axis, in whole grid squares, so it cannot disturb any spacing the passes above established. When it shifts anything, 6½ and 7 run again: a node that was off the grid has now moved. |

A box left at its old size is the case this order exists to avoid: step 5 would
line up a stale rectangle instead of the sequence inside it.

## Public API

| Function | Purpose |
|----------|---------|
| `layoutNodes(aliases, outgoing, incoming)` | Pure topological layout. Returns `{ alias: { col, row, comp } }`. |
| `reflowCanvasNodes(nodes, options?)` | Full canvas re-layout (recomputes every position). |
| `placeAddedNodesNearNeighbors(nodes, existingIdMap, basePositions, options?)` | Incremental layout (keeps existing nodes pinned, places only the new ones). |
| `estimateNodeWidth(node, options?)` | Label-based width estimate, snapped to `gridSize`. |
| `getNodeWidth(node, options?)` | `options.getNodeWidth(node)` if provided, else `estimateNodeWidth`. |
| `computeComponentYOffsets(ids, positions, startY, spacingY, gap, nodeHeight?, gridSize?)` | Y-offset per component for vertical stacking. `spacingY` and `gap` are edge-to-edge; the row pitch is `nodeHeight + spacingY` and the component step is `nodeHeight + gap`, each rounded up to `gridSize`. `nodeHeight` and `gridSize` default to `LAYOUT_DEFAULTS`. |
| `snapToGrid(nodes, options?)` | Put every node's left edge and centre y on the grid, captions keeping the left edge of the node they head; `options.keep` names ids to leave alone. Refits boxes. See [Everything on the grid](#everything-on-the-grid). |
| `fitGroups(nodes, options?)` | Fit every group box to its members. See [Group boxes](#group-boxes). |
| `separateGroups(nodes, options?)` | Line the boxes up and push blocks apart until every group box clears what is outside it (`groupGap` from a box, one padding more from a plain node). Runs after `fitGroups`. |
| `keepLeftEdges(nodes, widthsBefore, options?)` | Re-centre nodes whose width changed so their LEFT edge is where it was. Returns the ids it moved. |
| `ensureCanvasMargins(nodes, options?)` | Slide everything by one shared delta per axis when the topmost or leftmost edge — a box included — is nearer the canvas edge than `topMargin` / `leftMargin`. |
| `settleCollisions(nodes, options?)` | Resolve every collision on the canvas: node or caption on node, box on box, node inside a foreign box. Returns the ids it moved. |
| `routingAnchors(nodes)` | For every junction / `link in` / `link out` outside a box, the nodes it serves. See [Routing follows what it serves](#routing-follows-what-it-serves). |
| `LAYOUT_DEFAULTS` | Default constants. |

## Defaults

```js
LAYOUT_DEFAULTS = {
    startX:         60,    // left edge of the first column
    startY:         60,    // TOP edge of the first row — an edge, like startX
    spacingY:       40,    // edge-to-edge clearance between stacked node rows
    componentGap:   60,    // edge-to-edge clearance between disconnected components
    edgeGap:        40,    // edge-to-edge clearance between adjacent node edges (horizontal)
    minNodeWidth:  100,    // Node-RED MIN_NODE_WIDTH
    nodeHeight:     30,    // Node-RED's standard rendered node height
    gridSize:       20,    // Node-RED canvas grid: widths, vertical pitches, every position
    topMargin:      20,    // min clearance between the canvas top (y=0) and the topmost edge
    leftMargin:     20,    // the same on the left edge (x=0), boxes included
    groupPadding:   25,    // the editor's own clearance between a group's box and its members
    groupGap:       10     // box to box: componentGap between their members, less both paddings
};
```

`spacingY`, `componentGap`, and `edgeGap` all describe **edge-to-edge**
clearance (the visible whitespace), not centre-to-centre distance. The
layout engine adds `nodeHeight` internally whenever a centre coordinate
is needed, and rounds the vertical pitch up to the grid (below).

### Everything on the grid

The editor snaps a dragged node by its **left (or right) edge** and its
**centre y** (`RED.view.tools.calculateGridSnapOffsets`). A node the layout
leaves anywhere else jumps when it is dragged, and cannot be lined up with its
neighbours by hand. So:

- **Horizontally**, left edges are grid multiples by construction: `startX`,
  `edgeGap` and every width (`estimateNodeWidth`, and the editor's own `w`)
  are. Each centre is `leftEdge + width / 2`. Snapping centres instead would
  put a 100px node and a 120px one half a square apart in the same column.
- **Vertically**, a node is 30px tall, so a gap in whole squares between two
  nodes cannot have both centres on the grid. The pitch is rounded up instead:
  `rowPitch = ceil((nodeHeight + spacingY) / grid) * grid` = 80 and the
  component step `ceil((nodeHeight + componentGap) / grid) * grid` = 100.
  Between two sequences that leaves 70px: three whole empty squares, and the
  half square each node's centre line cuts off. The first row's centre is
  `startY + nodeHeight / 2` rounded up the same way.
- Every pass that moves something vertically moves it in **whole squares**:
  `settleCollisions` rounds each push up, `ensureCanvasMargins` its shift,
  the band push in `placeAddedNodesNearNeighbors` its `dy`; a node placed
  between neighbours takes the grid line nearest their average.
- `snapToGrid` then catches what arrived off the grid (an older layout, a
  flow placed by hand): everything the edit **placed or moved** is snapped.
  What the edit left exactly where it was stays there, off the grid or not —
  a property edit moves nothing. A caption already in the column of the node
  it heads keeps that column (off the grid only when the node was left there);
  any other caption goes onto the grid itself. A caption ON its node (whole
  node heights above it) moves up or down with the node so it stays touching;
  one further off rounds its y **up** onto the grid. Junctions are not snapped: a junction stays where its
  wires put it.
- A **reposition** puts the subset back at its old top-left to the nearest
  square, not exactly: the reflow placed it on the grid, and an exact shift back
  to a corner that was off the grid left the node at that corner off it — the
  one place a "tidy up" left something to line up by hand.
- `settleCollisions` reads group membership from **either half** (`g` on the
  member, or the group's `nodes` list), like everything else here. Read from
  `g` alone, a member listed only on the group was outside its own box: every
  push moved both, and the flow went tens of thousands of pixels down. A pair
  that no push can part (both move with the pushed one) is left as it is.

### `ensureCanvasMargins` — the same gap above and beside

The only margin guard, on both edges at once and counting **boxes** as well as
nodes: a box is drawn `groupPadding` outside its members, so measuring nodes
alone leaves it nearer the edge than they are, or off the canvas entirely. A
caption stacked above a node near the top is caught here too. Everything slides
by one shared delta per axis, so relative geometry is untouched.

**Both origins are edges.** `startX` is the left edge of the first column and
`startY` is the top edge of the first row; the row's centre is half a node
further down, rounded onto the grid. They used to mean different things
(`startY` was the centre), which put a flow 15px nearer the top of the canvas
than its left side, and the box around it nearer still. Equal origins now
produce gaps equal up to the 5px the grid rounding leaves — for a plain flow
and for a boxed one.

## Width changes keep the left edge

`node.x` is a **centre**, so a rename moves both of the node's edges — and left
edges are what this engine aligns. A renamed node therefore slid out of its
column, stranded the caption above it, and with a long enough name pushed its
own left edge (and any box around it) towards negative x.

`keepLeftEdges(nodes, widthsBefore, options)` corrects that before the placement
passes: for every node whose width changed it re-derives `x` from the left edge
it had. It returns those ids, and the importer hands them to
`placeAddedNodesNearNeighbors` as `options.reflowIds` — a node that grew reaches
further right than it did, so its component is reflowed exactly as it would be
around an insertion, and the chain after it moves over instead of being
overlapped.

The caption side matches: `applyCommentAnchors` gives a caption its target's
**left edge** rather than replaying the centre offset it was captured with.
Replaying that offset kept a caption aligned only while both widths stayed the
same.

A caption **touches** what it heads: it sits one `nodeHeight` (30 px) above
its node, and a stack of captions rises by the same step, with no gap anywhere.
Since 30 is not a grid multiple, a caption's y is half a square off the grid;
it is a heading that moves with its node, not something to line up on its own.
A stack close enough to be recognised as its node's captions (each gap within
`touchingTol`, one grid-rounded step plus a square) is always re-spaced onto
the node — including the 40 px an older layout left — and one placed further
off stays where it is.
Comments are placed so their **left edge** matches the anchor target's
left edge (`commentX = target.leftEdge + commentWidth / 2`) — no extra
snap — so a wide caption visibly aligns under the column it heads
rather than drifting off-axis.

Every layout function accepts an `options` object overriding any of
these. `placeAddedNodesNearNeighbors` also accepts `bandGap` (defaults
to `componentGap`) for the orphan-band offset, and either function
takes `options.isCanvasNode` for a custom canvas-node predicate
(default keeps everything that is not a `tab` or `subflow:*`
definition).

## Width-aware spacing

```
distance(a, b) = (width(a) + width(b)) / 2 + edgeGap
```

The pass that turns this into coordinates — `computeLeftEdges` — is shared.
The converter runs it keyed by alias (it has no node ids yet), the reflow
keyed by id, and both have to land on the same numbers: converting a schema
and then reflowing it must not move anything. It was written twice before,
with a comment on the second copy asking it to mirror the first.

Width comes from `getNodeWidth` (caller hook → `options.getNodeWidth` →
`estimateNodeWidth`). With exact widths every adjacent pair ends up with
exactly `edgeGap` (2 grid squares) of visible clearance regardless of label
length; a width off by one grid square leaves a 3-square gap, or puts a
comment's left edge off its node's.

The editor sizes a node like this (red.js, `redrawNode`, checked against
Node-RED 5.0.8):

```
w = max(node_width, 20 * ceil((labelTextWidth + 50 + (inputs > 0 ? 7 : 0)) / 20))
```

and draws a node with a hidden label (link nodes by default, or `l: false`)
`node_height` (30 px) wide. The same formula holds for comment nodes, which
have no input. `labelTextWidth` is the label's rendered width in the
editor's label font (14 px Helvetica Neue / Arial), and the label is not
always the name: an unnamed debug node reads `msg.payload`, an unnamed
inject node `timestamp`, and a repeating inject node adds a tab and `↻`
after its name.

- **In the editor**, the importer passes `getNodeWidth`: a node already drawn
  with the same label returns its `w`; any other node (new, or renamed) is
  measured the way the editor will draw it. Its label comes from
  `RED.utils.getNodeLabel` on the node's own definition, with the
  definition's defaults for properties the reply left out, and is measured
  in a hidden span with the editor's `red-ui-flow-node-label` class. Whether
  it has an input comes from the definition (`options.hasInput`).
- **Without an editor** (tests, the converter), `estimateNodeWidth` applies
  the same formula with the label's width summed per character from Arial's
  advance widths (full-width CJK / kana: 14 px), the default labels above,
  the inject suffix (15 px for `↻`, 8 px for `¹`), and a list of core types
  without an input (inject, comment, catch, status, complete, link in,
  http in, mqtt in, tcp in, udp in, websocket in, watch). Default labels are
  the English ones; the editor path follows the user's language.

Before, the estimate counted every character at 14 px once the label had
one full-width character, added the 7 px input stub to every type, and used
the type as the label, and gave comments a 24 px chrome. A switch named
"30度より高いか" came out 180 px against a drawn 160 px, an unnamed debug
node 100 px against 140 px, and the comment "温度センサーの値を記録する"
220 px against 240 px, so new nodes were left with 3-square gaps (or
touching their neighbour) and captions off their node's left edge.

With the importer's default `edgeGap = 40` two default-named 100 px nodes
sit 140 px centre-to-centre, leaving 2 grid squares of visible clearance
between them — close to the spacing Node-RED itself produces when you drag
nodes onto the canvas one at a time.

## Group boxes

A group's box is **stored on the group** (`x` / `y` / `w` / `h`) and Node-RED
recomputes it only when the user drags a member into or inside it. So whoever
moves the members owns the box: a group imported with a `0 × 0` box is one the
user sees at `0 × 0`, and a member pushed down by a layout pass leaves the box
behind. `fitGroups` runs after the layout passes and settles it:

- The box is the members' bounding box grown by `groupPadding` (25) on all four
  sides — the same clearance `RED.group.addToGroup` applies, so a box the plugin
  fits and one the editor fits look the same.
- A node's edges come from its centre and `getNodeWidth` / `nodeHeight`; a
  **nested** group's `x` / `y` is already its top-left corner, so inner boxes
  are fitted first (deepest first) and the outer one then contains them.
- **Every** box is fitted tightly, including one the user made larger: a box
  bigger than its contents cannot be lined up or spaced by what is in it.
- Groups are not laid out as nodes (`isLayoutNode` excludes them), so they never
  displace anything — which also means nothing keeps two boxes apart. The node
  layout spaces MEMBERS: `componentGap` minus two paddings leaves 20px
  between two boxed sequences, but a caption that joined a group grows its box
  40px further up, so the boxes overlap. `separateGroups` runs after
  `fitGroups` and is the guarantee that a box clears what is outside it.

### `separateGroups` — lining the boxes up, and keeping them apart

- Stacked sequences read as a column, so they **share a left edge**. What is
  aligned is the SEQUENCE: the members' own left edges. Alignment is per
  box, not per block: two sequences wired to each other are one block, and a
  `reposition` leaves exactly that pair stepped in and out.
- A box moves with everything it holds — members, their members, and the
  captions heading them. It is **not** moved when its block holds a node that
  is in no box at all, such as the chain feeding a box drawn around its middle,
  or a node hanging off its end. Only the box would move, and the wire between
  them would shear. Routing that serves only the box is not such a node: it
  moves with the box. Boxes never block each other.
- Only sequences that are STACKED are aligned. Two boxes whose rows overlap
  are side by side, or interlocked because a node in one is wired to a node in
  the other; pulling those into one column drops one sequence onto the other.
- Every stacked box is aligned, whoever drew it, to the **leftmost** sequence.
  The canvas margin is restored afterwards by `ensureCanvasMargins`, for
  everything at once.
- Every box ends up clear of anything outside it: `groupGap` (10) from another
  box and one padding more (35) from a plain node, and with pushes rounded up
  to the grid, stacked sequences are 100px apart centre to centre (three empty
  squares between members) whether they are boxed or not — removing a box does
  not leave a wider gap behind. Routing
  serving a box keeps only `groupGap`. That is `settleCollisions`' job: it moves each box with everything it holds, so two
  boxes interlocked by a wire are still pulled apart.
- Pushes only ever go **down**, so the pass is idempotent: a canvas that
  already clears settles with nothing moved, and running it again does not
  drift.
- Only blocks that overlap horizontally are compared. Two sequences side by side
  do not push each other down.

## Routing follows what it serves

Junctions and link nodes are the user's routing, and the layout does not place
them. But a routing point the user put between two boxes belongs to the flow it
leads into: when a node added to the box above pushes the one below down, a
junction left where it was ends up inside the grown box, and a `link in` beside
the lower box is left behind.

So routing outside a box **travels with what it serves**
(`routingAnchors`): a junction or a `link in` with the nodes it leads to, a
`link out` with the nodes feeding it, followed through further routing. A
junction with nothing downstream follows what feeds it.

- After the node passes, each routing node that was already on the canvas goes
  back to where it was, **shifted by as much as what it serves moved**. When
  those moved by different amounts there is no one place it belongs, and it
  stays where it was. A junction inside one sequence (what feeds it in the same
  box as what it serves, or both in none) also counts what feeds it: when a
  chain is reflowed around it, its two sides move differently and it stays;
  one moving with only the side it serves would land on the side feeding it.
- `settleCollisions` and the box alignment move routing along with the box or
  chain it serves, when everything it serves is moving. In a collision it counts
  as part of that thing, so it is never pushed apart from it on its own.
- A junction is still never moved on its own account, and routing inside a box
  moves with the box as a member. The one exception: an unboxed junction that
  serves only things below a box, and has ended up inside that box (the box
  grew over the spot it stayed at), counts as a collision with it. What it
  serves goes down whole, junction and all, until the junction clears the box,
  so it keeps its place beside its target.

## Comment placement

A caption is found by what it TOUCHES, and the tolerance is deliberately
tight: a standalone annotation gets no anchor and is left where the user put
it. **Sharing a box overrides that.** When a caption and the node below it are
members of the same group, any horizontal overlap is enough — the schema put
them in one box and the editor draws one border round them, which is a stronger
statement about belonging together than a column they may have drifted out of.
Without it a caption was orphaned the moment its node moved, and a reposition
left it behind. The box itself counts its caption members like any other
member, so `fitGroups` fits around them too.

Two rules follow from that, and both are about the boundary:

- **The search never crosses it.** A caption in a box only ever heads a node in
  the same box. The caption at the bottom of one sequence sits within touching
  distance of the top of the next, and anchoring across tied the two groups
  into one block — a block cannot be pushed apart from itself, so the boxes
  overlapped by the height of the caption that bridged them.
- **A caption in a box that touches nothing is re-stacked** above that box's
  first member, in reading order. It is the sequence's heading; a layout pass
  that moves the members without it can leave it below the row it names, where
  nothing touches it and no later pass would find it again.

Each comment is placed directly above its target canvas node:

- **Vertically**: touching the target's top edge with **zero grid gap**
  (centre-to-centre delta = `nodeHeight` = 30 px).
- **Horizontally**: the comment's **left edge** matches the target's
  left edge (`commentX = target.leftEdge + commentWidth / 2`), so a
  wide caption sits in the same column as the node it heads instead
  of being centred on the target's narrow centre.

Target selection per comment:

1. **Explicit** — schema sets `above: <alias>`. The importer resolves
   the alias to a real node id and stores it on `node._llmAboveId`;
   `repositionCommentsByLlmOrder` uses it directly. The target may be a
   new node in this schema or an existing node on the live canvas.
2. **Fallback** — for comments without `above`, the layout
   uses `node._llmOrder` (set by `FlowConverterCore.toNodeRed`) to find
   the next canvas node in declaration order.

Multiple comments sharing the same target stack upward (each touching
the comment beneath it). The stack also accounts for any **existing**
comment nodes already directly above the target on the canvas — new
comments land above the existing stack rather than overlapping it.

**Trailing comments without an explicit `above` are dropped.**
`FlowConverterCore.toNodeRed` strips any comment that has no `above`
AND no canvas node later in declaration order, so by the time a comment
reaches the layout engine it is guaranteed to have a resolvable target.
Comments that DO set `above` are kept regardless of where they appear
in the `nodes` map.

## Pass details

### `layoutNodes` — topological positions

1. **Components** — undirected BFS over `outgoing ∪ incoming`.
2. **Columns** — directed BFS from each component's roots:
   `col[next] = col[cur] + 1`.
3. **Rows** — first column: sequential rows from `globalRowOffset`.
   Later columns: target row = mean of parents' rows; conflicts are
   resolved by incrementing until an unused row is found.
4. **Stack** — components are packed back-to-back via `globalRowOffset`;
   pixel offsets are added later by `computeComponentYOffsets`.

### `reflowCanvasNodes` — full layout

1. Filter through `options.isCanvasNode`.
2. `buildWireAdjacency` from each node's `wires`.
3. `layoutNodes` → `{ col, row, comp }`.
4. **Per-predecessor left edges** — iterate each component in column order
   (preds first). For each node, `leftEdge = max(pred.rightEdge) + edgeGap`
   if it has placed predecessors, otherwise `leftEdge = startX`.
   - Column-0 nodes of EVERY component share `startX`, so the first node
     of each flow lines up at the canvas's left margin.
   - Branch siblings that share a predecessor share that predecessor's
     `rightEdge + edgeGap`, so they line up too.
   - Downstream nodes in a chain advance by THIS chain's widths only, so
     a wide label in a parallel flow does not drag this chain right.
   - Then, last column first, each node moves right until it sits
     `edgeGap` before the nearest node it feeds (never left). Two inputs of
     different widths into one node thus both end `edgeGap` before it: the
     narrower one is right-aligned, and column-0 nodes no longer share
     `startX` in that case. Every wire is `edgeGap` long.
5. `computeComponentYOffsets` stacks components with at least
   `componentGap` of edge-to-edge clearance (component step =
   `nodeHeight + componentGap`, rounded up to the grid).
6. `node.x = leftEdge + width(node) / 2`,
   `node.y = row * rowPitch + componentYOffset[comp]`.
7. `repositionCommentsByLlmOrder` for any leading comments.

#### Worked example: parallel flows of different widths

`edgeGap = 40`, `spacingY = 40`, `componentGap = 60`, `startX = 200`,
`startY = 200`. Flow A has a wide label; Flow B is narrow.

| Node | width | leftEdge | x (centre) | y |
|------|------:|---------:|----------:|--:|
| `a1` (inject, "Sensor")                | 100 | 200 | 250 | 220 |
| `a2` (function, "Compute aggregated…") | 300 | 340 | 490 | 220 |
| `a3` (debug)                           | 140 | 680 | 750 | 220 |
| `b1` (inject)                          | 120 | 200 | 260 | 320 |
| `b2` (function, "fn")                  | 100 | 360 | 410 | 320 |
| `b3` (debug)                           | 140 | 500 | 570 | 320 |

`b3` lands at leftEdge 500 (= 360 + 100 + 40), not at 680 — it follows
Flow B's own width, not Flow A's. `a1` and `b1` share leftEdge 200; from
there each chain advances by its own widths (`a2` at 340 after the 100 px
"Sensor", `b2` at 360 after the 120 px unnamed inject, which reads
"timestamp"). The first row's centre is `200 + 15` rounded up to
220; Flow B is one component step (`30 + 60` rounded up to 100) below, so
the gap between Flow A's bottom (235) and Flow B's top (305) is 70px.

### `placeAddedNodesNearNeighbors` — incremental layout

`rightEdge(p) = p.x + width(p)/2`, `leftEdge(s) = s.x - width(s)/2`.

| Step | What it does |
|------|--------------|
| 1 | Restore `basePositions[id]` for every id in `existingIdMap`. |
| 2 | `buildWireAdjacency` over the canvas-node set. |
| 3 | Iteratively place each new node next to its positioned neighbours: both → `x = max(rightEdge(pred)) + edgeGap + width(N)/2`, `y = mid(avg(pred.y), avg(succ.y))` on the nearest grid line. Only preds → above, right of preds. Only succs → above, left of succs. |
| 3.4 | For each `(new node N, existing succ S)` pair, if `rightEdge(N) + edgeGap > leftEdge(S)`, BFS forward through `outgoing` from S and shift every reachable node's x by `needed`. Max shift wins on converging paths. IDs touched here are recorded as "shifted" and feed into Step 3.5b. |
| 3.5a | **Within-component nudge** — push any newly placed node down by one row pitch (`nodeHeight + spacingY` rounded up to the grid) if its horizontal centre is within `(width(cur)+width(other))/2 + edgeGap*0.5` of a **same-component** positioned node AND their Y centres are within `nodeHeight`. Re-runs until stable. Cross-component collisions are deliberately ignored here (handled by 3.5b). |
| 3.6 | **Insertion reflow** — for every component containing a node from `newlyPlaced` (i.e. a NEW node that `tryPlace` successfully wired to a positioned neighbour), call `reflowComponentInPlace`: `reflowCanvasNodes` pinned to the component's current top-left. The pre-existing user-placed nodes in that component move too, which is the only way to give the inserted node a uniform width-aware cadence. Orphan-band new nodes (no positioned neighbour) are excluded — they get a fresh layout from Step 4 and have no chain to honour. The reflow stays out of boxes the insertion did not touch: a node in another box keeps its place (its box moves whole in 3.5b), and routing is kept in only while the chain runs through it, with something laid out on both sides. Laying a neighbouring box's node or a junction out with the chain gave it a row of its own and pushed the new branch a row further down. The "always reflow on connection" trigger is the user-specified contract; the cheaper directional pushes in 3.4 / 3.5a still run first so 3.6 always operates on a sane starting point. |
| 3.5b | **Cross-component push-down** — group nodes by connected component over the live wire adjacency. A component is "modified" if it contains a new node or a Step 3.4-shifted node. For each modifier `M`, collect every unmodified component `O` whose bbox overlaps `M` in both axes and whose `O.minY ≥ M.minY`. Compute one **uniform** `dy = (M.maxY + bandGap) − min(O.minY across the collected set)`, rounded up to the grid (bboxes use edges, so at least `bandGap` is delivered edge-to-edge) and shift every collected `O` by that same `dy`. **Comments are never moved by this pass** — they ride along with their target via the comment-anchor mechanism, or stay put if they are standalone. Pushed components become propagators for the next pass (cascade). Components that started entirely above `M` are never pushed — we only ever move things down. |
| 4 | Orphans (new nodes with no positioned neighbour): a fresh `layoutNodes` lays them out as their own graph below all positioned nodes. The first orphan row's centre is `maxBottomEdge + bandGap + nodeHeight/2` rounded up to the grid, so there is at least `bandGap` of edge-to-edge clearance between the previous flow's bottom and the orphan's top — matching the formula Step 3.5b uses. Horizontally, orphan column 0 starts at the **leftmost left edge** of the positioned set (not the leftmost centre). **Comments are always excluded** from the orphan band — captions keep whatever x/y they came in with, or are placed onto their schema-named target by the final comment pass. |
| 5 | `applyCommentAnchors`: re-glue each comment that was *directly touching* a canvas node (or another comment in such a stack) to that node's new position, preserving the original offset. Standalone comments — anything beyond `stackStep + gridSize` below the nearest target, or outside its rendered bbox + one grid square — are NOT anchored and stay where the user put them. |
| 6 | Final `repositionCommentsByLlmOrder`: position every new schema comment, and every existing one the reply gave an `above`, over its resolved target (now that all targets, including orphan-band ones, have final coordinates). |

#### Guarantee: unmodified flows translate only

A connected component that contains **no** added node (and no Step 3.4
horizontally-shifted node) is never reflowed and never sheared — it can only
be **translated as a rigid whole**. Only the edited component is reflowed
(Step 3.6); every other flow is moved down as a unit by the cross-component
push (Step 3.5b) or, for any residual overlap, by `settleCollisions` at the
end of the import, which also moves a chain whole. This keeps a user's carefully arranged flow intact when an edit
to a neighbouring flow happens to overlap it — the neighbour just slides down.

#### Worked examples

Default-named nodes (inject=120, function=120, debug=140), `edgeGap = 40`:

| State | A (inject, 120) | N (function, 120) | B (debug, 140) |
|-------|---|---|---|
| Before | (100, 100) | — | (280, 100) |
| Step 3 | (100, 100) | (260, 100) ← leftEdge=200 | (280, 100) ← overlap |
| Step 3.4 | (100, 100) | (260, 100) | (430, 100) ← leftEdge=360 |

`A→N: leftEdge(N) = A.rightEdge + 40 = 160 + 40 = 200`, `x(N) = 200 + 60 = 260`.
`N→B (Step 3.4): leftEdge(B) = N.rightEdge + 40 = 320 + 40 = 360`, `x(B) = 360 + 70 = 430`.

Wide N (label "Compute aggregated rolling average" → 300 px):

| State | A (inject, 120) | N (300) | B (debug, 140) |
|-------|---------|---------|---------|
| Step 3 | (100, 100) | (350, 100) ← leftEdge=200 | (280, 100) |
| Step 3.4 | (100, 100) | (350, 100) | (610, 100) ← leftEdge=540 |

Cross-component push (Step 3.5b), `bandGap = 60`, `nodeHeight = 30`:

Flow 1 (component M, edited): `A(100,100) → B(280,100) → C-new(460,100)`.
Flow 2 (component O, untouched): `D(100,180) → E(280,180)`.

- `M.bbox = {x:[40, 520], y:[85, 115]}`, `O.bbox = {x:[40, 340], y:[165, 195]}`.
- Bboxes overlap horizontally; `O.minY (165) > M.minY (85)`; no vertical
  overlap → no shift required. `D`/`E` stay at `y=180`.

Now insert a tall stack so M grows downward to `y=200`:
- `M.bbox.maxY = 215`, `O.minY = 165` → `dy = 215 + 60 − 165 = 110`,
  rounded up to 120.
- `D`/`E` both shift by `+120` → `y=300`. O's shape (its internal
  horizontal layout) is preserved exactly.
