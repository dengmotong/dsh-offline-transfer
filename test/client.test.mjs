import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const CLIENT = path.join(process.cwd(), 'client.js')

function loadClient() {
  const source = fs.readFileSync(CLIENT, 'utf8')
  let definition
  const fakeDocument = {
    createElement() {
      return { setAttribute() {}, remove() {}, style: {}, textContent: '' }
    },
    head: { appendChild() {} },
  }
  const fakeReact = {
    createElement() { return null },
    useCallback(fn) { return fn },
    useEffect() {},
    useRef(value) { return { current: value } },
    useState(initial) { return [initial, () => {}] },
  }
  const context = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    document: fakeDocument,
  }
  vm.runInNewContext(source, context, { filename: 'client.js' })
  assert.ok(definition)
  assert.equal(definition.id, 'dsh-offline-transfer')
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  return { module, source }
}

test('client module registers dictionaries, sidebar entry and main page', () => {
  const { module, source } = loadClient()
  assert.deepEqual(Array.from(module.inject), ['slots', 'locale'])
  const locales = []
  const slots = []
  const effects = []
  const ctx = {
    effect(effect, label) {
      const cleanup = effect()
      effects.push({ label, cleanup })
      return cleanup
    },
    locale: {
      register(ns, language, dictionary) {
        locales.push({ ns, language, dictionary })
        return () => {}
      },
      bind() {
        return (key) => key
      },
      getSnapshot() { return { active: 'zh' } },
      subscribe() { return () => {} },
    },
    slots: {
      inject(name, callback) { return callback() },
      register(options, component) {
        slots.push({ options, component })
        return () => {}
      },
    },
  }
  module.apply(ctx)

  assert.equal(locales.length, 2)
  const zh = locales.find((item) => item.language === 'zh').dictionary
  const en = locales.find((item) => item.language === 'en').dictionary
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.equal(zh['nav.label'], '离线资源')
  assert.equal(en['nav.label'], 'Offline resources')

  const usedKeys = new Set()
  for (const match of source.matchAll(/\bt\('([A-Za-z0-9_.]+)'/g)) usedKeys.add(match[1])
  for (const key of usedKeys) {
    assert.ok(Object.hasOwn(zh, key), `missing zh key: ${key}`)
    assert.ok(Object.hasOwn(en, key), `missing en key: ${key}`)
  }
  for (const status of ['complete', 'partial', 'failed', 'imported', 'processing', 'error', 'waiting', 'received']) {
    assert.ok(Object.hasOwn(zh, `status.${status}`))
    assert.ok(Object.hasOwn(en, `status.${status}`))
  }
  for (const status of ['downloaded', 'failed']) {
    assert.ok(Object.hasOwn(zh, `itemStatus.${status}`))
    assert.ok(Object.hasOwn(en, `itemStatus.${status}`))
  }

  const sidebar = slots.find((entry) => entry.options.name === 'sidebar.panellist')
  const main = slots.find((entry) => entry.options.name === 'main')
  assert.ok(sidebar)
  assert.equal(sidebar.options.id, 'offline-transfer')
  assert.ok(main)
  assert.equal(main.options.key, 'offline-transfer')
  assert.ok(effects.some((entry) => entry.label.includes('styles')))
})
