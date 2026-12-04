/* Copyright (c) 2013-2026 Richard Rodger, MIT License */

/*  parser.ts
 *  Parser implementation, converts the lexer tokens into parsed data.
 */

import type {
  Config,
  TabnasOptions,
  ParsePrepare,
  Rule,
  RuleDefiner,
  RuleSpec,
  RuleSpecMap,
  Tabnas,
} from './types'

import { EMPTY } from './types'

import { Context } from './context'

import {
  S,
  deep,
  filterRules,
  srcfmt,
  tokenize,
  // log_stack,
  values,
} from './utility'

import { TabnasError } from './error'

import { makeNoToken, makeLex, makePoint, makeToken } from './lexer'
import type { SourceWindow, Unreadable } from './lexer'

import {
  makeRule,
  makeRuleSpec,
  publishedHistoryChildSnapshot,
  refreshHistoryChild,
} from './rules'


// Rule-driven parser: start() parses from scratch, clone() makes a child sibling.
class Parser {
  options: TabnasOptions    // Raw user options.
  cfg: Config               // Resolved configuration.
  // Keyed by rule name, so allocated without a prototype. On a plain literal
  // a rule named __proto__ is not an ordinary key: `this.rsm[name]` reads back
  // Object.prototype, the `||` guard below adopts it as the RuleSpec, and
  // `rs.name = name` then writes onto Object.prototype - polluting every
  // object in the process. Rule names reach here from grammar text (abnf/bnf
  // compile user-supplied grammars), so this is not only a developer-typo
  // path. `constructor` and `toString` hit the same read and threw instead.
  rsm: RuleSpecMap = Object.create(null)  // Rule specs keyed by rule name.
  ji: Tabnas                // Owning Tabnas instance.

  // Per-Parser caches for per-parse setup that depends only on cfg.
  // options()/make() build a fresh Parser (makeParser/clone), so these
  // never outlive the configuration they were built from.
  #nrspec?: RuleSpec              // Empty spec backing the NORULE sentinel.
  #srcfmt?: (s: any) => string    // Debug source formatter.

  constructor(options: TabnasOptions, cfg: Config, j: Tabnas) {
    this.options = options
    this.cfg = cfg
    this.ji = j
  }

  // TODO: ensure chains properly, both for create and extend rule
  // Multi-functional get/set for rules.
  rule(
    name?: string,
    define?: RuleDefiner | null,
  ): RuleSpec | RuleSpecMap | undefined {
    // If no name, get all the rules.
    if (null == name) {
      return this.rsm
    }

    // Else get a rule by name.
    let rs: RuleSpec = this.rsm[name]

    // Else delete a specific rule by name.
    if (null === define) {
      delete this.rsm[name]
    }

    // Else add or redefine a rule by name.
    else if (undefined !== define) {
      rs = this.rsm[name] = this.rsm[name] || makeRuleSpec(this.ji, this.cfg, {})
      rs.name = name
      rs = this.rsm[name] = define(this.rsm[name], this) || this.rsm[name]

      // Ensures tabnas.rule can chain
      return undefined
    }

    return rs
  }

  // Parse `src`, or, given `win`, the source a reader gives a window at a
  // time (admin ADR-30, `Tabnas.parseReader`): `src` is then empty, as
  // `ctx.src()` is, and the lexer reads the source through the window.
  start(
    src: string,
    tabnas: Tabnas,
    meta?: any,
    parent_ctx?: any,
    win?: SourceWindow,
  ): any {
    let root: Rule

    let endtkn = makeToken(
      '#ZZ',
      tokenize('#ZZ', this.cfg),
      undefined,
      EMPTY,
      makePoint(-1),
    )

    let bdtin = tokenize('#BD', this.cfg)

    let notoken = makeNoToken()

    // Build the per-parse Context. NORULE is patched in once we have
    // the actual no-rule sentinel — the constructor uses NOTOKEN as a
    // placeholder so the class invariants (rule != null) hold.
    let ctx = new Context({
      opts: this.options,
      cfg: this.cfg,
      meta: meta || {},
      // Avoid printing src. In a parse a window at a time there is no
      // whole text to give: a grammar that declares lex.window reads the
      // source through the lexer's window (Lex.window, Lex.fill).
      src: undefined === win ? () => src : () => EMPTY,
      root: () => root,
      plgn: () => tabnas.internal().plugins,
      inst: () => tabnas,
      sub: tabnas.internal().sub,
      rsm: this.rsm,
      F: (this.#srcfmt ?? (this.#srcfmt = srcfmt(this.cfg))),
      NOTOKEN: notoken,
      NORULE: {} as Rule,
    })

    // Merge in any caller-supplied parent_ctx (plugin tests use this
    // to seed `meta` or other fields). `deep` mutates the class
    // instance in place, so getters/setters and methods survive.
    if (null != parent_ctx) {
      deep(ctx, parent_ctx)

      // The error list is strictly per-parse: a parent context's
      // recorded errors must not leak into this parse's list (the
      // deep merge above would otherwise seed them).
      ctx.errs = []
    }

    // The no-rule sentinel Rule is per-parse, but its (empty) spec is
    // immutable and cfg-scoped, so build the spec once per Parser.
    let norule = makeRule((this.#nrspec ?? (this.#nrspec = makeRuleSpec(this.ji, this.cfg, {}))), ctx)
    ctx.NORULE = norule
    ctx.rule = norule

    // makelog(ctx, meta)
    if (meta && S.function === typeof meta.log) {
      ctx.log = meta.log
    }

    this.cfg.parse.prepare.forEach((prep: ParsePrepare) =>
      prep(tabnas, ctx, meta),
    )

    // Opt-in error recovery: parse returns { value, errors } instead of
    // throwing, collecting multiple errors via sync-point recovery
    // (rules.ts attemptRecover; see ts/doc/lsp-feasibility.md).
    const recovering = this.cfg.parse.recover.enabled

    // Special case - avoids extra per-token tests in main parser rules.
    const empty = () => {
      if (this.cfg.lex.empty) {
        return recovering
          ? { value: this.cfg.lex.emptyResult, errors: ctx.errs }
          : this.cfg.lex.emptyResult
      } else {
        const emptyErr = new TabnasError(
          S.unexpected,
          { src },
          ctx.t0,
          norule,
          ctx,
        )
        if (recovering) {
          return { value: undefined, errors: ctx.errs }
        }
        throw emptyErr
      }
    }
    if (undefined === win && '' === src) {
      return empty()
    }

    // Bad tokens are converted to throws by the engine's own token
    // consumers (the parse_alts fetch loop, and the trailing-content
    // check below) rather than by wrapping lex.next in a closure — the
    // old badlex wrapper cost a bind + closure + Lex shape transition
    // per parse and an extra call frame per token. The exported badlex
    // helper remains for standalone-lexer users.
    let lex = makeLex(ctx, win)

    // Stash lex on ctx so ctx.rewind can push tokens back onto the
    // lexer's pending-token queue.
    ctx.lex = lex

    // A source read from a reader is empty only once a read says so.
    if (undefined !== win && lex.isEmptySource()) {
      return empty()
    }

    let startspec = this.rsm[this.cfg.rule.start]

    if (null == startspec) {
      return recovering ? { value: undefined, errors: ctx.errs } : undefined
    }

    let rule = makeRule(startspec, ctx)

    root = rule

    // Maximum rule iterations (prevents infinite loops). Allow for
    // rule open and close, and for each rule on each char to be
    // virtual (like map, list), and double for safety margin (allows
    // lots of backtracking), and apply a multipler option as a get-out-of-jail.
    let rsmCount = 0
    for (let _rn in this.rsm) rsmCount++

    // A non-positive (or NaN) multiplier is a nonsense SETTING, not a
    // nonsense document, so it falls back to the default rather than
    // producing a zero or negative budget. Honoured literally, it made
    // this guard reject valid input with `unexpected` — a syntax code
    // for a configuration value. Measured at 0, -1 and NaN, each of
    // which rejected `[1,2,3]`. Audit item P7.
    let maxmul = ctx.cfg.rule.maxmul
    if (!(0 < maxmul)) maxmul = 3

    // Floored, as go/parser.go floors it, so a budget can never be too
    // small to complete a short parse. The two computations are now the
    // same expression in both ports; they diverged because they were
    // not. Go needs a saturating multiply here and this does not:
    // float64 saturates at Infinity instead of wrapping negative.
    //
    // A window knows only what it has read, so the budget is measured
    // again as it reads more, as rs/src/parser.rs measures it.
    const budget = (read: number) => {
      const maxr = 2 * rsmCount * read * 2 * maxmul
      return maxr < 100 ? 100 : maxr
    }
    let maxr = budget(lex.lengthRead())

    // Process rules on tokens
    let kI = 0

    // Opt-in parse budget: invoke onCheck every checkEveryN rule
    // iterations; a false return cancels the parse. Off (0) by
    // default, costing one falsy test per iteration.
    const budgetN = this.cfg.parse.budget.checkEveryN
    const onCheck = this.cfg.parse.budget.onCheck

    try {

    // This loop is the heart of the engine. Keep processing rule
    // occurrences until there's none left.
    while (
      norule !== rule &&
      (kI < maxr ||
        (undefined !== win && kI < (maxr = budget(lex.lengthRead()))))
    ) {
      ctx.kI = kI
      ctx.rule = rule

      if (budgetN && null != onCheck && 0 === kI % budgetN && 0 < kI) {
        if (false === onCheck(ctx)) {
          throw new TabnasError('cancel', {}, ctx.t0, rule, ctx)
        }
      }

      ctx.log && ctx.log(S.step, ctx.kI + ':')

      if (ctx.sub.rule) {
        ctx.sub.rule.map((sub) => sub(rule, ctx))
      }

      const prev = rule
      const prevState = rule.state
      // A pass that begins inside a probe is the probe's, even when error
      // recovery closes the probe before the pass is reported.
      const probeAtStart = 0 < ctx.probeDepth()

      rule = rule.process(ctx, lex)

      // Read after every pass, subscribed or not, so that the pass that
      // opened or closed a probe is the only one its flag covers.
      const probe = ctx.probeTake() || probeAtStart

      // Post-process event: fires with the pass's matched tokens
      // recorded on prev.o / prev.c and the state transition applied.
      // Unlike the pre-process `rule` event, this one can see what the
      // pass actually did (RuleDone: matched alternate's b/g/p/r).
      if (ctx.sub.ruleDone) {
        const publishedBefore = publishedHistoryChildSnapshot(prev, ctx)
        const dalt: any = (ctx as any)._dalt
        const done = {
          state: prevState,
          probe,
          alt:
            null == dalt
              ? null
              : {
                  b: (dalt.b as number) || 0,
                  // Snapshot: the alternate's own g array is live
                  // grammar configuration and must not be mutable
                  // through the event payload.
                  g: dalt.g ? (dalt.g as string[]).slice() : [],
                  p: (dalt.p as string) || EMPTY,
                  r: (dalt.r as string) || EMPTY,
                  err: dalt.e,
                },
        }
        ctx.sub.ruleDone.map((sub) => sub(prev, ctx, done))
        refreshHistoryChild(prev, ctx, publishedBefore)
      }

      ctx.log && ctx.log(S.stack, ctx, rule, lex)

      kI++
    }

    // No option turns this check off. `rule.finish` is not it: that is
    // the grammar's end-of-source switch, which jsonic's `@finish` reads
    // to close or refuse an unterminated structure and which the engine
    // stores for the grammar without reading (#250).

    // First check the lookahead buffer. A token that an alt fetched and
    // then backtracked past (b:1) is still sitting in ctx.t[0] and was
    // never consumed by any rule — asking the lexer for a *new* token
    // here would skip straight over it and silently discard input.
    // The Go port has always checked this first (go/parser.go:321-326);
    // TS did not, which is why `[1] 2` parsed as `[1]` in TS and errored
    // in Go. Go is the correct side.
    const buffered = ctx.t[0]
    if (
      null != buffered &&
      notoken.tin !== buffered.tin &&
      endtkn.tin !== buffered.tin
    ) {
      if (bdtin === buffered.tin) {
        let details: any = {}
        if (null != buffered.use) {
          details.use = buffered.use
        }
        throw new TabnasError(
          buffered.why || S.unexpected,
          details,
          buffered,
          rule,
          ctx,
        )
      }
      throw new TabnasError(S.unexpected, {}, buffered, norule, ctx)
    }

    // Skip ignorable trivia (space/line/comment) exactly as the rule
    // fetch loop does (rules.ts parse_alts): Go's Lex.Next skips them
    // internally, and a trailing space is not trailing content — without
    // this, a grammar whose rules consume everything before a trailing
    // ignorable would report the ignorable itself as unexpected.
    const IGNORE = this.cfg.tokenSetTins.IGNORE
    let endtry = lex.next(rule)
    while (IGNORE[endtry.tin]) {
      endtry = lex.next(rule)
    }
    if (bdtin === endtry.tin) {
      // A bad token in trailing content carries its own error code
      // (e.g. unterminated_string), matching the old badlex wrapper.
      let details: any = {}
      if (null != endtry.use) {
        details.use = endtry.use
      }
      throw new TabnasError(endtry.why || S.unexpected, details, endtry, rule, ctx)
    }
    if (endtkn.tin !== endtry.tin) {
      // Raise with the trailing token just fetched — ctx.t0 is a stale
      // NOTOKEN here (the lookahead buffer was empty, which is why the
      // lexer was asked for more), and reporting it placed the error at
      // 1:1 with an empty token instead of at the trailing content.
      throw new TabnasError(S.unexpected, {}, endtry, norule, ctx)
    }

    // A history bound changes retention only. The original root identity and
    // result are part of the public parse contract in every mode.
    const result = ctx.root().node

    if (this.cfg.result.fail.includes(result)) {
      throw new TabnasError(S.unexpected, {}, ctx.t0, norule, ctx)
    }

    return recovering ? { value: result, errors: ctx.errs } : result

    } catch (err) {
      // A throwing pass never reached the post-process dispatch: emit
      // the failure event so structural consumers observe the final
      // attempted pass (fail-fast and recovery give-up alike).
      if (ctx.sub.ruleDone && err instanceof TabnasError) {
        try {
          const frule = ctx.rule
          if (null != frule && norule !== frule) {
            const publishedBefore = publishedHistoryChildSnapshot(frule, ctx)
            const dalt: any = (ctx as any)._dalt
            const done = {
              state: frule.state,
              probe: ctx.probeTake(),
              alt:
                null == dalt
                  ? null
                  : {
                      b: (dalt.b as number) || 0,
                      g: dalt.g ? (dalt.g as string[]).slice() : [],
                      p: (dalt.p as string) || EMPTY,
                      r: (dalt.r as string) || EMPTY,
                      err: dalt.e ?? (err as any).internal?.token,
                    },
            }
            ctx.sub.ruleDone.map((sub) => sub(frule, ctx, done))
            refreshHistoryChild(frule, ctx, publishedBefore)
          }
        } catch (subErr) {
          // Subscriber failures must not mask the parse error.
        }
      }

      // In recovery mode a terminal error (recovery gave up, trailing
      // content, result.fail) has already been recorded on ctx.errs by
      // the TabnasError constructor — convert to the { value, errors }
      // result, keeping whatever partial value exists.
      if (recovering && err instanceof TabnasError) {
        let value: any = undefined
        try {
          value = ctx.root()?.node
          // When the root never closed, the most complete partial
          // container is the outermost active rule's node.
          if (null == value) {
            for (let d = 0; d < ctx.rsI; d++) {
              const n = ctx.rs[d]?.node
              if (null != n) {
                value = n
                break
              }
            }
            if (null == value) {
              value = ctx.rule?.node ?? undefined
            }
          }
        } catch (rootErr) {
          // No root yet: the error preceded the first rule.
        }
        return { value, errors: ctx.errs }
      }
      throw err
    }
  }

  // The error a parse from a reader fails with when the reader, read whole
  // before the parse began, failed or gave bytes that are not UTF-8:
  // `unreadable`, the reason as its token's text, at the character after
  // the last one read, its line shown from the text read
  // (rs/src/parser.rs `read_whole`).
  unreadable(failure: Unreadable, text: string, tabnas: Tabnas, meta?: any): TabnasError {
    const ctx = new Context({
      opts: this.options,
      cfg: this.cfg,
      meta: meta || {},
      src: () => text,
      root: () => undefined,
      plgn: () => tabnas.internal().plugins,
      inst: () => tabnas,
      sub: tabnas.internal().sub,
      rsm: this.rsm,
      F: (this.#srcfmt ?? (this.#srcfmt = srcfmt(this.cfg))),
      NOTOKEN: makeNoToken(),
      NORULE: {} as Rule,
    })
    const norule = makeRule((this.#nrspec ?? (this.#nrspec = makeRuleSpec(this.ji, this.cfg, {}))), ctx)
    ctx.NORULE = norule
    ctx.rule = norule
    const tkn = makeToken(
      '#BD',
      tokenize('#BD', this.cfg),
      undefined,
      failure.reason,
      makePoint(failure.pos, failure.pos, failure.row, failure.col),
      undefined,
      S.unreadable,
    )
    return new TabnasError(S.unreadable, {}, tkn, norule, ctx)
  }

  clone(options: TabnasOptions, config: Config, j: Tabnas) {
    let parser = new Parser(options, config, j)

    // Inherit rules from parent, filtered by config.rule
    parser.rsm = Object.keys(this.rsm).reduce(
      (a, rn) => ((a[rn] = filterRules(this.rsm[rn], this.cfg)), a),
      Object.create(null) as any,
    )

    parser.norm()

    return parser
  }

  norm() {
    values(this.rsm).map((rs: RuleSpec) => rs.norm())
  }
}

const makeParser = (...params: ConstructorParameters<typeof Parser>) =>
  new Parser(...params)

export { Parser, makeRule, makeRuleSpec, makeParser }
