/* Copyright (c) 2026 Richard Rodger, MIT License */
'use strict'

// The package must load in older tools.
//
// Tools that do not read package.json "exports" (jest 27, browserify 17,
// webpack 4, TypeScript's node10 resolution) look for each subpath as a
// file at the package root, so each one has a root .js and .d.ts that
// point into dist.
//
// Older JavaScript parsers reject some syntax that TypeScript emits as
// written at the es2022 target. Browserify 17 reads with acorn 7 at
// ES2020, plus class fields and static private members. It rejects class
// static blocks, private instance methods and accessors, `#x in obj`, and
// the logical assignment operators. The source avoids them, and this test
// keeps dist free of them. The target stays es2022 for native private
// fields (see src/tsconfig.json).

const { describe, it } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const pkg = require('../package.json')

const UNREADABLE = [
  ['class static block', /^\s*static\s*\{/],
  ['private instance method or accessor', /^\s*(?:async\s+)?\*?\s*(?:get\s+|set\s+)?#[\w$]+\s*\(/],
  ['private brand check', /#[\w$]+\s+in\s/],
  ['logical assignment', /(?:\?\?|\|\||&&)=/],
]

describe('compat', function () {
  it('each exports subpath resolves without exports', () => {
    const subs = Object.keys(pkg.exports).filter((k) => '.' !== k)
    assert.ok(0 < subs.length)
    for (const sub of subs) {
      const name = sub.slice(2)
      const target = pkg.exports[sub]
      assert.equal(target, './dist/' + name + '.js')
      for (const file of [name + '.js', name + '.d.ts']) {
        assert.ok(fs.existsSync(path.join(root, file)), file + ' is missing')
        assert.ok(pkg.files.includes(file), file + ' is not in files')
      }
      assert.equal(require(path.join(root, name + '.js')), require(path.join(root, target)))
    }
  })

  it('dist has no syntax older parsers reject', () => {
    const dist = path.join(root, 'dist')
    const found = []
    for (const file of fs.readdirSync(dist).filter((f) => f.endsWith('.js'))) {
      const lines = fs.readFileSync(path.join(dist, file), 'utf8').split('\n')
      lines.forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '')
        if (/^\s*(\*|\/\*)/.test(code)) return
        for (const [what, re] of UNREADABLE) {
          if (re.test(code)) found.push(file + ':' + (i + 1) + ' ' + what + ': ' + line.trim())
        }
      })
    }
    assert.deepEqual(found, [])
  })
})
