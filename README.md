# tabnas

<!-- tabnas-badges -->
[![npm](https://tabnas.github.io/status/badges/parser-npm.svg)](https://www.npmjs.com/package/@tabnas/parser)
[![CI](https://github.com/tabnas/parser/actions/workflows/ci.yml/badge.svg)](https://github.com/tabnas/parser/actions/workflows/ci.yml)
[![go](https://tabnas.github.io/status/badges/parser-go.svg)](https://pkg.go.dev/github.com/tabnas/parser/go)
[![crates.io](https://tabnas.github.io/status/badges/parser-crate.svg)](https://crates.io/crates/tabnas-parser)
[![tabnas standard](https://tabnas.github.io/status/badges/parser-standard.svg)](https://tabnas.github.io/status/)
<!-- /tabnas-badges -->


A **pluggable parsing engine**: a configurable rule-based parser running
over a configurable matcher-based lexer. The engine ships **no grammar**
of its own: you bring the grammar as a plugin. tabnas grew out of the
[jsonic](https://github.com/tabnas/jsonic) plugin: lenient JSON for
humans (unquoted keys, implicit objects, comments, trailing commas, path
diving), which is now just one grammar built on this engine.

Docs, guides, the error reference and the playground: **[tabnas.dev](https://tabnas.dev)**.

```
a:1, b:2          →  {"a": 1, "b": 2}
[x y z]           →  ["x", "y", "z"]
a:b:c:1           →  {"a": {"b": {"c": 1}}}
```

## What kind of parser is this?

tabnas is a **rule-based parser** driven by a **matcher-based lexer**, and
it is **grammar-agnostic**:

- **Lexer**. Tokens are produced by an ordered list of matchers (fixed
  strings, spaces, lines, strings, comments, numbers, free text). Add or
  replace matchers to recognise new tokens.
- **Parser**. A small rule machine. Each rule has `open` and `close`
  alternatives that match token sequences, push child rules, and build the
  result node. There is no fixed grammar baked in.
- **Plugins**. A grammar is a plugin that registers tokens and rules.
  Compose several plugins to parse a dialect.

Here is a declarative grammar for integer
addition expressions (`1+2+3`). And if you prefer [ABNF syntax](https://datatracker.ietf.org/doc/html/rfc5234), 
[Tabnas supports that too](https://github.com/tabnas/parser#define-grammars-in-abnf).

```js
const { Tabnas } = require('@tabnas/parser')

// Create a new parser.
const tn = new Tabnas()

// Define the grammar.
tn.grammar({

  options: {

    // Define a new token named #PL, a "+" character.
    fixed: { token: { '#PL': '+' } },

    // Start parsing at the 'val' rule.
    rule: { start: 'val' },
  },
  
  rule: {
  
    // The 'val' rule holds the running total.
    // Each rule instance has a 'node' representing its value.
    val: {
    
      // Define the "opening" phase of the rule.
      open:  [
      
        // This is an "alternate", it matches any tokens.
        { 
          // "push" down into an 'add' rule.
          p: 'add', 
          
          // An "action" - set the counter to 0.
          a: (r) => { r.node = 0 } 
        }
       ],
       
      // Define the "closing" phase of the rule.
      close: [
        {} // Ending "alternate" - does nothing.
      ]
    },
    
    // The 'add' rule performs the addition.
    add: {
      open:  [
        { 
          // Match a number - #NR is a built-in token for numbers.
          s: '#NR',
          
          // Add the number to the total.
          a: (r) => { 
            r.parent.node +=  // The parent is the 'val'. 
              r.o[0].val      // Get the value of the first opening token. 
          } 
        }
      ],
      close: [
        // If there is a "+" following the number, keep going.
        { 
          s: '#PL', // This is our "+" token, #PL
          r: 'add'  // 'Repeat" the 'add' rule
        }, 
        
        // Else end the rule.
        {}
      ]
    }
  }
})

tn.parse('1+2+3')   // => 6
tn.parse('10+20')   // => 30
```

That grammar as a railroad/syntax diagram, generated from the live parser
with [`@tabnas/railroad`](https://github.com/tabnas/railroad):

![tabnas addition-grammar railroad diagram](ts/doc/grammar.svg)

A vertical ASCII version is in [`ts/doc/grammar.txt`](ts/doc/grammar.txt).


You can debug the parser using the  [`@tabnas/debug`](https://github.com/tabnas/debug)) plugin:


```
========= ABNF =========
val = add
add = NR [ PL add ]

NR = <number>
PL = "+"

    
========= RULES =========
  val:
    op: add        ← val OPEN pushes `add`
  add:
    cr: add        ← add CLOSE replaces with `add`  (the `+` loop)

========= ALTS =========
  val:
    OPEN:   0 []                p=add   A      ← push add, run action (init node=0)
    CLOSE:  0 []
  add:
    OPEN:   0 [#NR]             A             ← match a number, run action (+= number)
    CLOSE:  0 [#PL]             r=add         ← on `+`, replace with add
            1 []                              ← else, end
```


Here is how `1+2+3` is parsed, step by step. **Push** (`p`) descends into
the `add` loop; **replace** (`r`) loops within a single stack frame; the
running total accumulates on the `val` node:

```mermaid
flowchart TD
    Start(["parse('1+2+3')"]):::io --> V0

    subgraph S0a ["stack depth 0 · 'val' OPEN — running total starts at 0"]
      direction TB
      V0["val · OPEN<br/>node = 0"]:::open
    end

    subgraph S1 ["stack depth 1 · 'add' loop — replace reuses ONE stack slot"]
      direction TB
      A2["add · OPEN<br/>lex #NR '1'<br/>parent.node += 1 ⇒ 1"]:::open
      A2c{{"add · CLOSE"}}:::close
      A3["add · OPEN<br/>lex #NR '2'<br/>parent.node += 2 ⇒ 3"]:::open
      A3c{{"add · CLOSE"}}:::close
      A4["add · OPEN<br/>lex #NR '3'<br/>parent.node += 3 ⇒ 6"]:::open
      A4c{{"add · CLOSE"}}:::close
    end

    subgraph S0b ["stack depth 0 · 'val' CLOSE — running total returned"]
      direction TB
      Vc["val · CLOSE<br/>node = 6"]:::done
    end

    V0 -. "p: push 'add'" .-> A2
    A2 --> A2c
    A2c == "'+' (#PL) → r: replace" ==> A3
    A3 --> A3c
    A3c == "'+' (#PL) → r: replace" ==> A4
    A4 --> A4c
    A4c -- "end (#ZZ) → close & pop" --> Vc
    Vc --> Result(["result ⇒ 6"]):::io

    classDef open fill:#e3f2fd,stroke:#1565c0,color:#0d47a1;
    classDef close fill:#fff3e0,stroke:#e65100,color:#bf360c;
    classDef done fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20;
    classDef io fill:#f3e5f5,stroke:#6a1b9a,color:#4a148c;
```

- **Dotted edge** = `p` push: `val` descends into the `add` loop (depth 0 → 1).
- **Thick edges** = `r` replace: each `+` swaps `add` for the next `add` at the
  *same* depth, since the whole loop lives in one stack frame (no growth).
- **Plain edge** = close & pop: end-of-source (`#ZZ`) ends the loop, popping
  back to `val`, which closes returning the total.


## Define grammars in ABNF

The same grammar can be written in standard
[ABNF](https://www.rfc-editor.org/rfc/rfc5234) (RFC 5234) with the
[`@tabnas/abnf`](https://github.com/tabnas/abnf) plugin, which compiles ABNF
into engine rules. Not a similar grammar, but *this* grammar: the same four
productions the `describe()` dump above prints for the hand-written version.

```js
const { Tabnas } = require('@tabnas/parser')
const { abnf } = require('@tabnas/abnf')

const tn = new Tabnas({ plugins: [abnf] })
tn.abnf(`
  val = add
  add = NR [ PL add ]
  NR  = <number>
  PL  = "+"
`, {
  actions: {
    // `val` holds the running total.
    '@val:o:add': (r) => { r.node.value = 0 },

    // Each number adds to it.
    '@add:o:NR': (r) => { r.parent.node.value += r.o[0].val },
  },
})

tn.parse('1+2+3').value    // => 6
tn.parse('12+3+45').value  // => 60
```

The same two actions, on the same two rules, as the hand-written grammar
above, because the compiler emits the same shape. The tail self-reference
`[ PL add ]` compiles to the `r: 'add'` close-phase repeat the hand-written
grammar declares, so `r.parent` is `val` for every repetition and the total
lands on `val`'s node, where `parse` returns it.

Each line compiles to what the hand-written grammar declares explicitly:
`PL = "+"` becomes the `#PL` fixed token, and `NR = <number>` compiles to
nothing, because `#NR` is already the engine's built-in number token. See
[`@tabnas/abnf`'s reference](https://github.com/tabnas/abnf/blob/main/ts/doc/reference.md#the-abnf-dialect)
for the rules behind both.

Because both notations describe the same grammar, it round-trips.
[`@tabnas/debug`](https://github.com/tabnas/debug) renders the live engine
back to ABNF, and what comes out is what went in, character for character,
re-compilable rather than merely readable:

```js
const { Tabnas } = require('@tabnas/parser')
const { abnf } = require('@tabnas/abnf')
const { Debug } = require('@tabnas/debug')

const GRAMMAR = `val = add
add = NR [ PL add ]

NR = <number>
PL = "+"`

const tn = new Tabnas({ plugins: [abnf] })
tn.abnf(GRAMMAR)
tn.use(Debug, { print: false })

// The whole grammar back, character for character.
tn.debug.model().abnf === GRAMMAR  // => true
```

And yes, [left recursion](https://github.com/tabnas/abnf#left-recursion) is
supported, though a left-recursive rule is *rewritten* into iterative form to
run on the push-down engine, so unlike the grammar above it does not render
back to the source it was written in.

## How extensibility works

The engine ships no grammar, so everything (including JSON itself) arrives
by extension. There are two composition mechanisms: **plugins** grow one
instance's grammar in place, and **merging** combines two finished instances
into a new one.

### Grammar plugins

A grammar plugin is a plain function that receives the instance (and its
resolved options):

```js
const Csv = (tn, opts) => {
  // define tokens and rules here
}

const tn = new Tabnas().use(Csv, { header: true })
```

Inside, a plugin builds its grammar through the same three surfaces used in
the addition example above:

- **Options**. Declare tokens: fixed strings (`fixed.token`), regex or
  function lexer matchers, custom lex matchers. Plugin-specific options are
  auto-namespaced under `plugin.<name>` and merged over the plugin's declared
  defaults.
- **Rules**. `tn.rule(name, (rs) => ...)` creates a rule *or modifies an
  existing one*: append open/close alternates, attach actions and conditions,
  or clear what earlier plugins contributed. Alternates carry group tags
  (`g:`), so a later plugin can insert before/after (or replace) a named
  group instead of blindly appending.
- **Declarative grammars**. `tn.grammar({...})` applies a whole grammar
  spec at once; function-free specs are serializable and can reference
  engine builtins by name.

Plugins compose in sequence: each `use()` sees the grammar left by its
predecessors. That is how the ecosystem is layered: `jsonic` extends the
strict `json` grammar, and `csv`, `toml`, `yaml` extend `jsonic`. To
customize without disturbing a shared instance, `tn.make()` forks a child
that inherits config, plugins, and rules.

### Grammar merging

Plugins compose *vertically*: each extends what came before. `merge()`
composes *horizontally*: `const ab = a.merge(b)` returns a **new** instance
combining two independently built grammars, leaving both originals
untouched.

The merge is **commutative**: `a.merge(b)` and `b.merge(a)` produce the same
options, the same rule-alternate order, and the same parse behavior.

- **Options** are reconciled, not overridden. A value set on one side (or
  equal on both) merges cleanly; a side still at the engine default yields;
  two conflicting non-default values throw, naming the option path.
- **Rules** defined by both sides interleave their alternates in a
  deterministic order (token signature, then alternate complexity, group
  tags, and finally each instance's `tag` as the tie-break).
- **Tokens** are re-resolved in the merged instance's own token space, so
  both grammars' tokens and matchers coexist; two fixed tokens claiming the
  same source string is a genuine conflict and is refused.

Both instances must carry distinct `tag` options so merged artifacts stay
attributable. The exact semantics live in
[`ts/src/merge.ts`](ts/src/merge.ts).

## Parser Plugins

Every package depends only on others above it. Runtime (`prod`) dependencies on
other tabnas packages are declared as **peerDependencies** (npm ≥ 7 / Node ≥ 20
installs them automatically). `@tabnas/debug` (structured-output tests) and
`@tabnas/railroad` (diagram generation) are **dev-only** in every package:
except `jsonic-cli`, which has no grammar to diagram (no `railroad`) and uses
`@tabnas/debug` at runtime for its `--debug` flag (a prod peer).

| Package | Description | Prod (peer) | Dev-only |
| ------- | ----------- | ----------- | -------- |
| [parser](https://github.com/tabnas/parser) | Pluggable parsing engine (rule machine and matcher lexer) | (none) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [debug](https://github.com/tabnas/debug) | Trace logging and structured `describe()` / `model()` helpers | [parser](https://github.com/tabnas/parser) | [railroad](https://github.com/tabnas/railroad) |
| [json](https://github.com/tabnas/json) | Strict-JSON grammar plugin | [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [jsonic](https://github.com/tabnas/jsonic) | Relaxed-JSON (jsonic) grammar. The callable façade | [debug](https://github.com/tabnas/debug), [json](https://github.com/tabnas/json), [parser](https://github.com/tabnas/parser) | [railroad](https://github.com/tabnas/railroad) |
| [jsonic-cli](https://github.com/tabnas/jsonic-cli) | The `jsonic` command-line interface (parses relaxed-JSON from args, files or stdin) | [debug](https://github.com/tabnas/debug), [jsonic](https://github.com/tabnas/jsonic) | [parser](https://github.com/tabnas/parser) |
| [abnf](https://github.com/tabnas/abnf) | Compiles ABNF into engine rules (`@tabnas/abnf`) | [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [hoover](https://github.com/tabnas/hoover) | Whitespace / block-text lexer helper | [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [path](https://github.com/tabnas/path) | Path / segment utilities | [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [directive](https://github.com/tabnas/directive) | `@`-directive processing plugin | [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [railroad](https://github.com/tabnas/railroad) | Railroad / syntax-diagram generator | [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [json](https://github.com/tabnas/json) |
| [csv](https://github.com/tabnas/csv) | CSV grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [expr](https://github.com/tabnas/expr) | Pratt expression-operator plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [json5](https://github.com/tabnas/json5) | JSON5 grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [jsonc](https://github.com/tabnas/jsonc) | JSONC (JSON-with-comments) grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [toml](https://github.com/tabnas/toml) | TOML grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [xml](https://github.com/tabnas/xml) | XML grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [yaml](https://github.com/tabnas/yaml) | YAML grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [zon](https://github.com/tabnas/zon) | Zig Object Notation grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [ini](https://github.com/tabnas/ini) | INI grammar plugin | [hoover](https://github.com/tabnas/hoover), [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [feed](https://github.com/tabnas/feed) | RSS / Atom feed grammar (built on xml) | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser), [xml](https://github.com/tabnas/xml) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [markdown](https://github.com/tabnas/markdown) | Markdown record/field grammar plugin | [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |
| [multisource](https://github.com/tabnas/multisource) | Multi-source / include resolution plugin | [directive](https://github.com/tabnas/directive), [jsonic](https://github.com/tabnas/jsonic), [parser](https://github.com/tabnas/parser), [path](https://github.com/tabnas/path) | [debug](https://github.com/tabnas/debug), [railroad](https://github.com/tabnas/railroad) |

## TypeScript is canonical; ports follow

The **TypeScript implementation is the original and canonical** engine.
it defines the behaviour, the API shape, and the conformance fixtures. The
**Go port follows that functionality**: same engine model, same grammar-free
design, same layout, validated against the same shared fixtures. The Rust
crate is an early native slice covering the lexer, core rule transitions,
structured diagnostics, and strict-JSON conformance; it does not yet claim the
full plugin/recovery surface. When ports differ, TypeScript behaviour is
authoritative unless a recorded decision says otherwise.

## Choose your runtime

| Runtime | Package / module | Start here |
|---|---|---|
| **TypeScript / JavaScript**. Original & canonical | `@tabnas/parser` (npm) | [`ts/README.md`](ts/README.md) |
| **Go**. Port that follows the TS engine | `github.com/tabnas/parser/go` | [`go/README.md`](go/README.md) |
| **Rust**. Native engine slice | `tabnas-parser` on crates.io | [`rs/README.md`](rs/README.md) |

## Documentation

The docs are organised by what you are trying to do, symmetrically for the
TypeScript and Go runtimes:

- **Learning the basics**. Tutorials walk you from an empty file to a
  working parse: [TypeScript tutorial](ts/doc/tutorial.md) ·
  [Go tutorial](go/doc/tutorial.md).
- **Getting a specific job done**. How-to recipes:
  [TypeScript guides](ts/doc/guide.md) · [Go guides](go/doc/guide.md);
  plugin authoring [TS](ts/doc/plugins.md) · [Go](go/doc/plugins.md).
- **Looking something up**. Reference for every option, method, and rule:
  the shared [syntax reference](doc/syntax.md), plus per-language API
  ([TS](ts/doc/api.md) · [Go](go/doc/api.md)) and options
  ([TS](ts/doc/options.md) · [Go](go/doc/options.md)).
- **Understanding how it works**. The shared
  [architecture](doc/architecture.md), and per-language concept notes
  ([TS](ts/doc/concepts.md) · [Go](go/doc/concepts.md)). Porting from TS to
  Go? See [differences](go/doc/differences.md).

## Repository layout

| Path | What it is |
|---|---|
| [`ts/`](ts/) | The canonical TypeScript engine (the `@tabnas/parser` npm package). |
| [`go/`](go/) | The Go port (`github.com/tabnas/parser/go`). Grammar-free, same layout as TS. |
| [`rs/`](rs/) | The Rust lexer/rule-engine slice (`tabnas` crate); see its README for current scope. |
| [`test/spec/`](test/spec/) | Shared `.tsv` conformance fixtures, run by all three runtimes. |
| [`doc/`](doc/) | Language-neutral docs: the [syntax reference](doc/syntax.md) and the [architecture explanation](doc/architecture.md). |

Working on the codebase itself? Start with [`AGENTS.md`](AGENTS.md) for
build, test, and contribution notes. `ts/`, `go/` and `test/` add one of
their own for the detail specific to them.

## Legacy version

The original project was [`jsonicjs/jsonic`](https://github.com/jsonicjs/jsonic)
It is now the **legacy version**. Its engine has been generalised into tabnas,
and the relaxed-JSON grammar lives on as the
[jsonic](https://github.com/tabnas/jsonic) plugin. New work should target
tabnas and the `@tabnas/*` plugins.

## Sponsored by

This open source module is sponsored and supported by
[Voxgig](https://www.voxgig.com).

## License

MIT. Copyright (c) 2013-2026 Richard Rodger.


## Tábla na nAistrithe: “The Table of Transitions.” - (tabnas)

Is é Tábla na nAistrithe ainm an innill seo. Is gléas é déanta d’adhmad, de rothaí fiaclacha, de luamháin, agus de phionnaí. Tá stiall phár ann, agus comharthaí scríofa uirthi. Léann lámh bheag an innill comhartha amháin, féachann sí ar staid an innill, agus de réir rialacha Tábla na nAistrithe scríobhann sí comhartha nua, athraíonn sí a staid, agus bogann sí cearnóg amháin ar chlé nó ar dheis. Nuair nach bhfuil riail eile le leanúint aici, tagann Tábla na nAistrithe chun suaimhnis.
