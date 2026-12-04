/* Copyright (c) 2013-2026 Richard Rodger, MIT License */

/*  tabnas.ts
 *  The Tabnas class — core parsing engine. The package ships no
 *  grammar of its own: every grammar arrives via a plugin (the BNF
 *  plugin in this repo, plus whatever a consumer brings).
 */

import type {
  AltAction,
  AltCond,
  AltError,
  AltMatch,
  AltModifier,
  AltSpec,
  Config,
  Context,
  Counters,
  EagerRegExp,
  FuncRef,
  GrammarSetting,
  GrammarSpec,
  Lex,
  LexCheck,
  LexMatcher,
  LexSub,
  MakeLexMatcher,
  NormAltSpec,
  TabnasOptions,
  Parser,
  Plugin,
  Point,
  Rule,
  RuleDefiner,
  RuleSpec,
  RuleSpecMap,
  RuleState,
  RuleStep,
  RuleSub,
  RuleDone,
  RuleDoneSub,
  StateAction,
  Tin,
  Token,
} from './types'

import {
  OPEN, CLOSE, BEFORE, AFTER, EMPTY, MAX_RULE_HISTORY, SKIP,
} from './types'

import {
  keyOrder,
  recordKeyOrder,
  KEY_ORDER,
  S,
  assign,
  badlex,
  charset,
  clean,
  clone,
  configure,
  deep,
  defprop,
  entries,
  escre,
  filterRules,
  findTokenSet,
  keys,
  makelog,
  mesc,
  omap,
  parserwrap,
  regexp,
  resolveFuncRefs,
  validateOptions,
  rejectReservedNames,
  srcfmt,
  str,
  tokenize,
  values,
  isMatcherToken,
} from './utility'

import { BUILTIN_REFS, BUILTIN_SCHEMA_VERSION } from './builtins'

import {
  TabnasError,
  errdesc,
  errinject,
  errmsg,
  errsite,
  prop,
  strinject,
  trimstk,
} from './error'

import { defaults } from './defaults'

import type { Reader, WindowSizes } from './lexer'

import {
  SourceWindow,
  WINDOW_SIZES,
  readWhole,
  makeCommentMatcher,
  makeFixedMatcher,
  makeLex,
  makeLineMatcher,
  makeNumberMatcher,
  makePoint,
  makeSpaceMatcher,
  makeStringMatcher,
  makeTextMatcher,
  makeToken,
  // Lex scan primitives — re-exposed via util for plugin authors.
  guardedMatcher,
  scan,
  buildCharRunSpec,
  buildLineRunSpec,
  buildStringBodySpec,
  CONSUME,
  IS_ROW,
  CI_RESET,
  STOP,
  STATE_MASK,
} from './lexer'

import { makeParser, makeRule, makeRuleSpec } from './parser'
import { validateAlt, validateAlts, validateGrammar, continuationTins } from './rules'

import { mergeInstances, deshareMatchTokens } from './merge'


// Utility bag re-exported on Tabnas.util for plugin convenience.
const util: Record<string, any> = {
  keyOrder,
  recordKeyOrder,
  KEY_ORDER,
  badlex,
  charset,
  clean,
  clone,
  configure,
  deep,
  entries,
  errdesc,
  errinject,
  errmsg,
  errsite,
  escre,
  keys,
  makelog,
  mesc,
  omap,
  parserwrap,
  prop,
  regexp,
  srcfmt,
  str,
  strinject,
  tokenize,
  trimstk,
  values,

  // Which token names belong to a lexer matcher and so cannot be bound
  // to a fixed literal. Exposed for grammar compilers that need the same
  // distinction when deciding how to compile a production of that name.
  isMatcherToken,

  // Lex scan primitives. Plugin authors writing custom matchers can
  // reuse the same state-machine driver and spec builders the core
  // matchers use. See the matchers in src/lexer.ts for examples.
  guardedMatcher,
  scan,
  buildCharRunSpec,
  buildLineRunSpec,
  buildStringBodySpec,
  CONSUME,
  IS_ROW,
  CI_RESET,
  STOP,
  STATE_MASK,
}


// Internal state held by every Tabnas instance.
type Internal = {
  parser:  Parser                                // Live parser instance.
  config:  Config                                // Resolved configuration.
  plugins: Plugin[]                              // Plugins applied, in order.
  sub:     { lex?: LexSub[]; rule?: RuleSub[]; ruleDone?: RuleDoneSub[] }  // Event subscribers, by kind.
  mark:    number                                // Random per-instance stamp.
  merged:  Record<string, any>                   // Merged option tree.
}


// Construction options now live in types.ts as TabnasOptions —
// including the optional `plugins` array. Nothing extra is added here.


// Core parsing engine; grammar arrives only via plugins.
class Tabnas {
  // Index signature exposes plugin-attached properties and methods to TS.
  [key: string]: any

  // Public API surface — see types.ts for documentation.
  token!: ((ref: string | Tin) => any) & { [k: string]: any }    // Token lookup/create, also a map.
  tokenSet!: ((ref: string | Tin) => any) & { [k: string]: any } // Token-set lookup, also a map.
  fixed!: ((ref: string | Tin) => any) & { [k: string]: any }    // Fixed-token lookup, also a map.
  // `options` is both callable (set/get) and an indexable map of the merged
  // option tree: read settings via `tn.options.<name>`, apply via `tn.options({...})`.
  options!: ((change?: Record<string, any>) => Record<string, any>) & Record<string, any>
  id!: string                                                    // Stamped per-instance identifier.
  parent?: Tabnas                                                // Parent instance, if forked.

  // Hash-private internal state, invisible to for...in / Object.keys /
  // JSON.stringify / tests. Read it through the public `internal()` method.
  #internal!: Internal

  // Lazy fail-fast sibling used by continuations() — recovery must be
  // off there so the parse stops exactly at the query point. Rebuilt
  // whenever #gen changes (any grammar/options mutation).
  #continst?: Tabnas
  #continstGen = -1
  #gen = 0
  // Continuation set captured at end-of-source by the sibling's
  // permanent lex subscriber (see continuations()).
  #contAtEnd = null as Tin[] | null

  // Static utility / constants for plugin code that holds the class.
  // They are assigned after the class. With useDefineForClassFields off,
  // an es2022 static initializer is emitted as a class static block, and
  // older parsers (such as browserify 17's) cannot read one.
  declare static util: Record<string, any>  // Shared utility bag.
  declare static S: typeof S                // Interned string constants.
  declare static OPEN: RuleState            // Rule-state: open phase.
  declare static CLOSE: RuleState           // Rule-state: close phase.
  declare static BEFORE: RuleStep           // Rule-step: before the match.
  declare static AFTER: RuleStep            // Rule-step: after the match.
  declare static EMPTY: string              // Empty-string constant.
  declare static SKIP: symbol               // Skip marker (Symbol).


  constructor(options?: TabnasOptions, parent?: Tabnas) {
    let plugins: Plugin[] = []
    let opts: TabnasOptions = {}

    if (options) {
      if (Array.isArray((options as any).plugins)) {
        plugins = (options as any).plugins
        const { plugins: _ignored, ...rest } = options as any
        opts = rest
      } else {
        opts = options
      }
    }

    this.parent = parent

    const internal: Internal = {
      parser: undefined as unknown as Parser,
      config: undefined as unknown as Config,
      plugins: [],
      sub: { lex: undefined, rule: undefined, ruleDone: undefined },
      mark: Math.random(),
      merged: undefined as unknown as Record<string, any>,
    }
    this.#internal = internal

    // Typed before it is merged (#143), as tn.options(o) is.
    if (opts) validateOptions(opts, defaults)
    const merged_options = deep(
      {},
      parent
        ? { ...parent.#internal.merged }
        : false === (opts as any).defaults$
          ? {}
          : defaults,
      opts || {},
    )
    internal.merged = merged_options

    // Stamped identifier (carries through child instances via tag).
    this.id =
      'Tabnas/' +
      Date.now() +
      '/' +
      ('' + Math.random()).substring(2, 8).padEnd(6, '0') +
      (null == merged_options.tag ? '' : '/' + merged_options.tag)

    // token / tokenSet / fixed are dual-shape: callable for lookup-or-create
    // and indexable as a map. The map portion is filled by configure().
    this.token = ((ref: string | Tin) =>
      internal.config.fixed.token[ref as any] ??
      tokenize(ref, internal.config, this)) as any

    this.tokenSet = ((ref: string | Tin) =>
      findTokenSet(ref, internal.config)) as any

    this.fixed = ((ref: string | Tin) =>
      internal.config.fixed.ref[ref as any]) as any

    // Build a callable+indexable `options` member up front so use()
    // and any plugin code below can rely on `this.options` already
    // existing and working.
    const optionsFn = ((change?: Record<string, any>): Record<string, any> => {
      if (null != change) this.#gen++
      return Tabnas.#setOptions(this, change)
    }) as ((change?: Record<string, any>) => Record<string, any>) & Record<string, any>
    deep(optionsFn, internal.merged)
    defprop(this, 'options', {
      value: optionsFn,
      writable: true,
      enumerable: true,
      configurable: true,
    })

    if (parent) {
      // Inherit config + carry parent properties (plugin decorations
      // etc), build a fresh parser, then re-run parent plugins on this
      // instance so option-conditional rule alts (e.g. `list.child`)
      // get re-evaluated against the child's merged options.
      const parentInternal = parent.#internal
      internal.config = configure(this, undefined, merged_options)
      assign(this.token, internal.config.t)

      for (const k of Object.keys(parent)) {
        if (undefined === (this as any)[k]) {
          (this as any)[k] = (parent as any)[k]
        }
      }

      internal.parser = makeParser(merged_options, internal.config, this)
      const inherited = parentInternal.plugins
      internal.plugins = []
      for (const plugin of inherited) {
        this.use(plugin)
      }
      // After plugins re-register their rules with the child's
      // options, apply rule.include / rule.exclude filtering. The
      // alts we re-evaluated may include groups the user wanted to
      // strip (e.g. `make({ rule: { exclude: 'tabnas' } })`).
      const rsm: RuleSpecMap = internal.parser.rule() as RuleSpecMap
      const filtered: RuleSpecMap = Object.create(null)
      for (const rn of Object.keys(rsm)) {
        filtered[rn] = filterRules(rsm[rn], internal.config) as RuleSpec
      }
      ; (internal.parser as any).rsm = filtered
        ; (internal.parser as any).norm()
    } else {
      internal.config = configure(this, undefined, merged_options)
      internal.parser = makeParser(merged_options, internal.config, this)
      assign(this.token, internal.config.t)
    }

    for (const plugin of plugins) {
      this.use(plugin)
    }
  }


  // Hash-private options setter. Public callers go through `options(change)`.
  // Static, as is `#startOpeners`: older parsers (such as browserify
  // 17's) read static private methods but not private instance methods.
  static #setOptions(inst: Tabnas, change?: Record<string, any>): Record<string, any> {
    if (null != change) {
      // An ill-typed leaf is a load fault here, with the leaf named,
      // rather than a raw TypeError from inside configure() (#143).
      validateOptions(change, defaults)
      deep(inst.#internal.merged, change)
      configure(inst, inst.#internal.config, inst.#internal.merged)
      inst.#internal.parser = inst.#internal.parser.clone(
        inst.#internal.merged,
        inst.#internal.config,
        inst,
      )
      // Refresh the indexable view on `options` so subsequent
      // property reads see the latest merged tree.
      deep(inst.options, inst.#internal.merged)
    }
    return { ...inst.#internal.merged }
  }


  // Parse `src` and return the resulting JS value. Strings are parsed;
  // non-string inputs are returned as-is (matches the upstream contract).
  parse(src: any, meta?: any, parent_ctx?: any): any {
    if (S.string === typeof src) {
      const internalParser = this.#internal.parser
      const optsParser: any = (this.#internal.merged as any).parser
      const parser = optsParser?.start
        ? parserwrap(optsParser)
        : internalParser
      return parser.start(src, this, meta, parent_ctx)
    }
    return src
  }


  // Parse a source read from `reader`, a synchronous pull reader of bytes:
  // `reader.read(buf)` writes up to `buf.length` bytes into the Uint8Array
  // `buf` and returns how many, 0 at the end of the input, as Node's
  // `fs.readSync(fd, buf)` does. The bytes are decoded as UTF-8 (admin
  // ADR-30, doc/chunked-source.md).
  //
  // A grammar that declares `lex.window` is read a window at a time: the
  // parse holds the text from the oldest token it may cut again to 64 KiB
  // or so past its cursor, rather than all of it, and gives the same
  // value, rule passes and errors as `parse` of the same text, but for an
  // error's excerpt, which shows a line only as far back as the window
  // reaches. Any other grammar, and one with a `parser.start` or error
  // recovery, reads the reader whole first and parses the text.
  //
  // In a parse a window at a time, `ctx.src()` is empty, and a matcher
  // reads the window: `lex.src` is the window's text and `lex.pnt` counts
  // from its start while a token is cut, and `lex.window()` and
  // `lex.fill(n)` read on. A reader that throws, or bytes that are not
  // UTF-8, fail the parse with the code `unreadable`, where the source
  // failed, error recovery or not.
  parseReader(reader: Reader, meta?: any, parent_ctx?: any): any {
    return this.parseReaderWithSizes(reader, WINDOW_SIZES, meta, parent_ctx)
  }


  // `parseReader` with the window's sizes given. Not an option: the sizes
  // are fixed (admin ADR-30), and only the differential test makes them a
  // few units, so that every matcher meets the window's edge
  // (rs/src/lib.rs `parse_reader_with_sizes`).
  parseReaderWithSizes(
    reader: Reader,
    sizes: WindowSizes,
    meta?: any,
    parent_ctx?: any,
  ): any {
    if (null == reader || S.function !== typeof (reader as any).read) {
      throw new TypeError(
        'Tabnas.parseReader: the first argument must be a reader, ' +
        'an object with a read(buffer) method.',
      )
    }
    const internal = this.#internal
    const cfg = internal.config
    const optsParser: any = (internal.merged as any).parser
    if (!cfg.lex.window || optsParser?.start || cfg.parse.recover.enabled) {
      const { text, failure } = readWhole(reader, sizes.chunk)
      if (undefined !== failure) {
        throw internal.parser.unreadable(failure, text, this, meta)
      }
      return this.parse(text, meta, parent_ctx)
    }
    return internal.parser.start(
      EMPTY, this, meta, parent_ctx, new SourceWindow(reader, sizes),
    )
  }


  config(): Config {
    return deep(this.#internal.config)
  }


  // Register and apply a plugin. Plugin is `(tn, opts) => void | tn`.
  // If the plugin returns a Tabnas-like value (e.g. a Proxy wrapping
  // the instance), that's what `use()` returns — matches the upstream
  // contract and lets plugins decorate or wrap the instance.
  use(plugin: Plugin, plugin_options?: Record<string, any>): Tabnas {
    this.#gen++
    if (S.function !== typeof plugin) {
      throw new Error(
        'Tabnas.use: the first argument must be a function ' +
        'defining a plugin.',
      )
    }

    const plugin_name = plugin.name.toLowerCase()
    const full_options = deep(
      {},
      plugin.defaults || {},
      plugin_options || {},
    )

    this.options({
      plugin: {
        [plugin_name]: full_options,
      },
    })

    const merged_plugin_options =
      (this.#internal.merged as any).plugin[plugin_name]
    this.#internal.plugins.push(plugin)
    plugin.options = merged_plugin_options

    return (plugin(this, merged_plugin_options) || this) as Tabnas
  }


  // Get the rule map (no args), get/define a rule by name, or delete a
  // rule (define === null).
  rule(
    name?: string,
    define?: RuleDefiner | null,
  ): RuleSpec | RuleSpecMap | this | undefined {
    if (undefined !== define) this.#gen++
    const result = this.#internal.parser.rule(name, define)
    return result === undefined ? this : result
  }


  // Create a child instance that inherits config, plugins, and rules
  // from this instance. Use to fork and customize without touching the
  // parent.
  make(options?: TabnasOptions): Tabnas {
    return new Tabnas(options, this)
  }


  // Combine this instance's grammar with another's, returning a new
  // instance (both originals are unmodified). Commutative: options are
  // conflict-checked rather than overridden, shared rules interleave
  // their alternates deterministically, and each side's named actions
  // are renamed with its tag as prefix. Both instances must have
  // distinct `tag` options. See src/merge.ts for the exact semantics.
  merge(other: Tabnas): Tabnas {
    return mergeInstances(
      this,
      other,
      (options: TabnasOptions) => new Tabnas(options),
    )
  }


  // Create a fresh standalone instance (no parent) with no defaults, no
  // standard tokens, and no grammar — for tests and for plugins that build
  // everything from scratch.
  empty(options?: TabnasOptions): Tabnas {
    return new Tabnas({
      defaults$: false,
      standard$: false,
      grammar$: false,
      ...(options || {}),
    } as TabnasOptions)
  }


  toString(): string {
    return this.id
  }


  // Subscribe to lexer / rule events. Multiple subscriptions are allowed
  // and fire in registration order. `rule` fires before each rule pass;
  // `ruleDone` fires after it, with matched tokens recorded (RuleDoneSub).
  sub(spec: { lex?: any; rule?: any; ruleDone?: any }): this {
    if (spec.lex) {
      this.#internal.sub.lex = this.#internal.sub.lex || []
      this.#internal.sub.lex.push(spec.lex)
    }
    if (spec.rule) {
      this.#internal.sub.rule = this.#internal.sub.rule || []
      this.#internal.sub.rule.push(spec.rule)
    }
    if (spec.ruleDone) {
      this.#internal.sub.ruleDone = this.#internal.sub.ruleDone || []
      this.#internal.sub.ruleDone.push(spec.ruleDone)
    }
    return this
  }


  // Legal-continuation tokens after parsing `src` as a prefix: the
  // completion surface of the unified-LSP design. Parses src on a
  // fail-fast sibling; when the parse fails (the usual case for a
  // mid-edit prefix), returns the failing rule's collated lookahead
  // tins at the deepest matched position, widened by the pop-closure
  // over empty-close ancestors. A prefix that parses completely
  // returns an empty set. The set is an over-approximation:
  // conditions and counters may still reject a listed token.
  continuations(src: string): { tins: Tin[]; tokens: string[] } {
    if (null == this.#continst || this.#continstGen !== this.#gen) {
      const sib = this.make({
        parse: { recover: { enabled: false } },
      }) as Tabnas
      // make() re-runs plugins but drops rules installed through the
      // public rule()/grammar() APIs — transplant any missing specs so
      // the sibling parses the same language as this instance.
      const srcRsm: any = this.#internal.parser.rsm
      const sibParser: any = sib.internal().parser
      let transplanted = false
      for (const rn of Object.keys(srcRsm)) {
        if (null == sibParser.rsm[rn]) {
          sibParser.rsm[rn] = filterRules(srcRsm[rn], sib.internal().config)
          transplanted = true
        }
      }
      if (transplanted) sibParser.norm()

      // Permissive grammars (jsonic and friends) PARSE most mid-edit
      // prefixes — `{a:` is a complete document with an implicit null,
      // `[1,` a list with a trailing comma. Reporting nothing for a
      // successful parse would leave completion empty exactly where an
      // editor asks for it. So capture the continuation set at the
      // moment the lexer reaches end-of-source, while the rule stack is
      // still live (after the parse returns it has unwound).
      //
      // One permanent subscriber, installed once with the sibling: the
      // engine has no unsubscribe, and a per-parse subscription would
      // mutate the instance's shared list.
      const ZZ = sib.token('#ZZ')
      sib.sub({
        lex: (tkn: Token, rule: Rule, ctx: Context) => {
          // EVERY end-of-source fetch contributes. The first one can
          // belong to an alternate that is later rejected, so pinning
          // it would drop the continuations of the branch that actually
          // made the prefix parse; each capture is itself path-aware,
          // so the union stays meaningful. `rule` is the rule that
          // ASKED for the token — the one whose alternates say what
          // could have appeared here instead of the end.
          if (ZZ === tkn.tin) {
            try {
              // Lookahead position being fetched: the count of slots
              // already filled in the buffer. A rule that matched a
              // separator and is peeking past it must be asked what is
              // legal at THAT position.
              let pos = 0
              const buf = ctx.t
              const NOTOKEN = ctx.NOTOKEN
              while (
                pos < buf.length &&
                null != buf[pos] &&
                NOTOKEN !== buf[pos]
              ) {
                pos++
              }
              const got = continuationTins(ctx, rule, pos)
              const acc = this.#contAtEnd
              this.#contAtEnd = null == acc ? got : [...new Set([...acc, ...got])]
            } catch (e) {
              // Leave whatever was already accumulated.
            }
          }
        },
      })

      this.#continst = sib
      this.#continstGen = this.#gen
    }
    const inst = this.#continst

    this.#contAtEnd = null

    let err: any = undefined
    try {
      inst.parse(src)
    } catch (e) {
      if (e instanceof TabnasError) err = e
      else throw e
    }

    // The prefix parsed: answer with what the grammar could still have
    // accepted at end-of-source, captured while the stack was live.
    if (null == err) {
      // Annotated read: the write happens inside the lex subscriber,
      // which TypeScript cannot see from here.
      const atEnd = this.#contAtEnd as Tin[] | null
      if (null != atEnd) {
        // The prefix parsed, so stopping here is itself a legal
        // continuation — add #ZZ unconditionally. Capturing only lexer
        // FETCHES of #ZZ misses the rule that consumes an
        // already-buffered end token (fetched while testing an earlier
        // alternate, then reused from ctx.t without a second event).
        //
        // An EMPTY capture is a real answer, not a missing one: it says
        // the end is all that is legal. Falling through to the start
        // rule's openers here would offer tokens that restart the
        // document — for `top.open([{s:['#A']}]).close([{s:[]}])`,
        // `#A` after `a`, even though `aa` is trailing content.
        const set = new Set<Tin>(atEnd)
        set.add(inst.token('#ZZ') as Tin)
        const tins = [...set].sort((a: Tin, b: Tin) => a - b)
        return { tins, tokens: tins.map((tin: Tin) => String(inst.token(tin))) }
      }
      // Empty source with lex.empty enabled returns before a lexer
      // exists, so no end-of-source event ever fires: answer with the
      // start rule's own openers.
      const startTins = Tabnas.#startOpeners(inst)
      return {
        tins: startTins,
        tokens: startTins.map((tin: Tin) => String(inst.token(tin))),
      }
    }

    const ctx = err.internal?.ctx
    let rule = err.internal?.rule ?? ctx?.rule
    let tins = null != ctx ? continuationTins(ctx, rule) : []

    // Empty/whitespace-only prefix: the parse fails before the start
    // rule is built (ctx carries the NORULE sentinel), so offer the
    // start rule's own opening tokens.
    if (0 === tins.length) {
      tins = Tabnas.#startOpeners(inst)
    }

    const tokens = tins.map((tin: Tin) => String(inst.token(tin)))
    return { tins, tokens }
  }


  // The start rule's own opening tokens — the answer for a prefix so
  // short that no rule ever ran.
  static #startOpeners(inst: Tabnas): Tin[] {
    const cfg = inst.internal().config
    const startspec: any = (inst.internal().parser as any).rsm[cfg.rule.start]
    const at = startspec?.def?.tcol?.[0]?.[0]
    return Array.isArray(at) ? [...at].sort((a: Tin, b: Tin) => a - b) : []
  }


  // Internal accessor used by parser, plugins, and debug code.
  internal(): Internal {
    return this.#internal
  }


  // Apply a GrammarSpec (declarative rule definition) to this instance.
  grammar(gs: GrammarSpec, setting?: GrammarSetting): this {
    this.#gen++

    // Install works on a private copy: the caller's spec is theirs, and
    // must read the same after this call as before it.
    //
    // Normalisation is destructive by design — `normalt` rewrites `g` into
    // a sorted array, nulls an empty `s`, and `resolveFunctionRef` replaces
    // each `@name$` string with the function it resolves to. Run directly
    // on the caller's object that turned a declarative, serialisable
    // grammar into one full of functions. Serialising after installing
    // therefore produced a spec with every action silently missing: it
    // still installed, still parsed, and returned undefined. The docs
    // carried a warning telling people to serialise first, which is a
    // workaround for a defect rather than a design.
    //
    // Go has always copied here (`Grammar` leaves the caller's
    // *GrammarSpec untouched), so this is also a TS/Go parity fix.
    //
    // `deep` is the right clone: it copies plain objects and arrays but
    // passes functions and class instances through by reference, so a spec
    // carrying real action functions or RegExps still works.
    // BEFORE the clone. `deep()` skips `__proto__`, `constructor` and
    // `prototype` as its prototype-pollution guard, so a spec carrying a
    // caller-keyed entry under one of those names arrives at validation
    // already stripped and loads without a word -- while the same options
    // through the constructor or `options()` are a load fault. Refusing
    // here is what makes the three doors answer alike.
    rejectReservedNames(gs.options)

    gs = deep({}, gs)

    // Lex matchers are the one thing that must be de-shared rather than
    // carried by reference. configure() annotates each matcher IN PLACE with
    // this instance's token number (`matcher.tin$ = +tin`, utility.ts), so a
    // RegExp or function matcher is instance-specific state wearing the
    // costume of a plain value. Install one spec into two engines that number
    // tokens differently and the second silently rewrites the first's
    // annotation — the first engine then matches on the wrong token, with
    // nothing to say why. It would also write tin$ onto the caller's own
    // RegExp, breaking the guarantee the clone above exists to make.
    // merge.ts already solves this for merged instances; reuse it rather
    // than grow a second copy.
    if (gs.options) {
      deshareMatchTokens(gs.options as Record<string, any>)
    }

    const altG = setting?.rule?.alt?.g
    const altGArr: string[] | null =
      null == altG
        ? null
        : Array.isArray(altG)
          ? [...altG]
          : String(altG)
            .split(/\s*,\s*/)
            .filter((s) => s.length > 0)

    const applyG = (alts: any): any => {
      if (null == altGArr || 0 === altGArr.length || !Array.isArray(alts)) {
        return alts
      }
      return alts.map((a: any) => {
        if (null == a || S.object !== typeof a) return a
        const existing: string[] =
          null == a.g
            ? []
            : Array.isArray(a.g)
              ? [...a.g]
              : String(a.g)
                .split(/\s*,\s*/)
                .filter((s: string) => s.length > 0)
        return { ...a, g: [...existing, ...altGArr] }
      })
    }

    // Refuse a grammar that requires a newer builtin config-schema than
    // this engine implements (absent ⇒ current). The version field is a
    // forward-compatibility hatch for the `$`-builtin wire format, so it
    // must be a well-formed positive integer (a relational compare alone
    // would silently accept a malformed/NaN/string `v`).
    if (null != gs.v) {
      if ('number' !== typeof gs.v || !Number.isInteger(gs.v) || gs.v < 1) {
        throw new Error(
          `Grammar: invalid builtin schema version: ${gs.v} ` +
          `(expected a positive integer)`)
      }
      if (gs.v > BUILTIN_SCHEMA_VERSION) {
        throw new Error(
          `Grammar: requires builtin schema version ${gs.v}, but this ` +
          `engine supports up to ${BUILTIN_SCHEMA_VERSION}`)
      }
    }

    // The `$` ref-namespace is reserved for engine builtins; a user
    // ref key may not contain `$` (it would silently shadow, or be
    // shadowed by, a builtin in the merge below).
    if (gs.ref) {
      for (const key of Object.keys(gs.ref)) {
        if (key.includes('$')) {
          throw new Error(
            `Grammar: '$' is reserved for engine builtins; user ref ` +
            `key '${key}' may not contain '$'`)
        }
      }
    }

    // Merge the standard `$`-suffixed builtins UNDER any spec-supplied
    // refs (the spec wins on collision, though `$` is reserved above).
    // This lets a serialized, function-free GrammarSpec reference engine
    // builtins (e.g. `@probeInit$`) by name. See builtins.ts.
    const ref: Record<string, any> =
      Object.assign(Object.create(null), BUILTIN_REFS, gs.ref || {})

    // Wipe first, so one spec can clear and rebuild in a single pass.
    // Rules and fixed-token bindings are grammar and go; the lexer
    // matchers are not, and stay — a grammar cannot put them back, and
    // without them there would be no tokens to write rules against.
    if (true === gs.clear) {
      const rsm = this.#internal.parser.rule() as RuleSpecMap
      for (const rulename of keys(rsm)) {
        this.rule(rulename, null)
      }

      const fixed = this.#internal.config.fixed.token
      const token: Record<string, null> = {}
      for (const src of keys(fixed)) {
        const name = this.token(fixed[src])
        if (null != name) token[name] = null
      }
      if (0 < keys(token).length) {
        this.options({ fixed: { token } })
      }
    }

    if (gs.options) {
      const resolved = resolveFuncRefs(gs.options, ref)
      this.options(resolved)
    }

    if (gs.rule) {
      for (const rulename of Object.keys(gs.rule)) {
        const rulespec = gs.rule[rulename]

        // `null` removes the rule. Removing one that is not present is a
        // no-op, so a spec can prune defensively.
        if (null === rulespec) {
          this.rule(rulename, null)
          continue
        }

        this.rule(rulename, (rs: RuleSpec) => {
          rs.fnref(ref)
          if (rulespec.open) {
            const isarr = Array.isArray(rulespec.open)
            const alts = isarr
              ? rulespec.open
              : (rulespec.open as any).alts
            const inject = isarr ? {} : (rulespec.open as any).inject
            rs.open(applyG(alts), inject)
          }
          if (rulespec.close) {
            const isarr = Array.isArray(rulespec.close)
            const alts = isarr
              ? rulespec.close
              : (rulespec.close as any).alts
            const inject = isarr ? {} : (rulespec.close as any).inject
            rs.close(applyG(alts), inject)
          }
        })
      }
    }
    return this
  }


  // Convenience: util bag accessible per-instance too.
  get util(): Record<string, any> {
    return util
  }
}

// The static utility and constants declared in the class.
Tabnas.util = util
Tabnas.S = S
Tabnas.OPEN = OPEN
Tabnas.CLOSE = CLOSE
Tabnas.BEFORE = BEFORE
Tabnas.AFTER = AFTER
Tabnas.EMPTY = EMPTY
Tabnas.SKIP = SKIP


// Re-export everything plugins might need.
export type {
  AltAction,
  AltCond,
  AltError,
  AltMatch,
  AltModifier,
  AltSpec,
  Config,
  Context,
  Counters,
  EagerRegExp,
  FuncRef,
  GrammarSetting,
  GrammarSpec,
  Lex,
  LexCheck,
  LexMatcher,
  LexSub,
  MakeLexMatcher,
  NormAltSpec,
  TabnasOptions,
  Parser,
  Plugin,
  Point,
  Rule,
  RuleDefiner,
  RuleSpec,
  RuleSpecMap,
  RuleState,
  RuleSub,
  RuleDone,
  RuleDoneSub,
  StateAction,
  Tin,
  Token,
}

export type { ScanSpec, ScanOut, Reader, WindowSizes } from './lexer'

export type { BuiltinRef } from './builtins'

export type { TabnasErrorJSON } from './error'

export {
  VERSION,
  keyOrder,
  Tabnas,
  TabnasError,
  BUILTIN_REFS,
  BUILTIN_SCHEMA_VERSION,
  OPEN,
  CLOSE,
  BEFORE,
  AFTER,
  EMPTY,
  MAX_RULE_HISTORY,
  SKIP,
  S,
  util,
  makeCommentMatcher,
  makeFixedMatcher,
  makeLex,
  makeLineMatcher,
  makeNumberMatcher,
  makeParser,
  makePoint,
  makeRule,
  makeRuleSpec,
  makeSpaceMatcher,
  makeStringMatcher,
  makeTextMatcher,
  makeToken,
  validateAlt,
  validateAlts,
  validateGrammar,
}

// VERSION is this package's version. It MUST equal package.json "version":
// the release orchestrator rewrites both, and the version test fails the
// build if they drift. Mirrors `const VERSION` in go/tabnas.go.
const VERSION = '0.12.22'
