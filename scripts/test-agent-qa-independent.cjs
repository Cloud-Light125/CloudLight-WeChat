'use strict'

// Run the current QA tools end to end with synthetic storage and no external services.
require('./register-test-ts.cjs')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { withAgentProgress } = require('../electron/services/agent/progress.ts')

function fixture(t, name, exports) {
  const file = require.resolve('../electron/services/' + name + '.ts')
  const previous = require.cache[file]
  require.cache[file] = { loaded: true, filename: file, exports }
  t.after(() => {
    if (previous) require.cache[file] = previous
    else delete require.cache[file]
  })
}

test('search_messages → get_context preserves evidence, sender and message identity', async t => {
  const message = id => ({
    localId: id, sortSeq: 100 + id, createTime: 1700000000 + id,
    senderUsername: 'alice', parsedContent: 'Falcon ' + id, isSend: 0,
  })
  const anchor = message(2)
  const events = []
  let complete = false
  fixture(t, 'search/chatSearchIndexService', { chatSearchIndexService: {
    async searchSession({ query, sessionId }) {
      assert.equal(query, 'Falcon')
      assert.equal(sessionId, 's1')
      return { indexComplete: complete, indexedCount: 10,
        hits: complete ? [{ sessionId, score: 1, message: anchor }] : [] }
    },
    async deepenSessionIndex(sessionId) {
      assert.equal(sessionId, 's1')
      complete = true
    },
  } })
  fixture(t, 'contactNameResolver', {
    resolveContactNames: async () => new Map([['alice', { displayName: 'Alice' }]]),
  })
  fixture(t, 'ai/rerankService', {
    rerankCandidates: async (_, candidates) => ({ items: candidates.map(c => c.item), meta: {} }),
  })
  fixture(t, 'chatService', { chatService: {
    getMessagesBefore: async () => ({ success: true, messages: [anchor, message(1)] }),
    getMessagesAfter: async () => ({ success: true, messages: [message(3), anchor] }),
    getMessageByLocalId: async () => ({ success: true, message: { ...anchor, sortSeq: 999 } }),
  } })

  const { searchMessages } = require('../electron/services/agent/tools/searchMessages.ts')
  const { getContext } = require('../electron/services/agent/tools/getContext.ts')
  assert.throws(() => searchMessages.inputSchema.parse({ sessionId: 's1' }))
  assert.throws(() => searchMessages.inputSchema.parse({ query: 'x', limit: 51 }))
  const query = searchMessages.inputSchema.parse({ query: 'Falcon', sessionId: 's1' })
  assert.equal(query.limit, 10)
  const result = await withAgentProgress(e => events.push(e), () => searchMessages.execute(query))
  assert.equal(result.error, undefined)
  assert.deepEqual(events.map(e => e.stage), ['searching', 'indexing'])
  assert.equal(result.coverage, 'session_full')
  assert.equal(result.hits.length, 1)
  assert.equal(result.evidence[0].sender, 'Alice')
  assert.equal(result.evidence[0].text, 'Falcon 2')
  const ref = result.hits[0].anchor
  assert.deepEqual(ref, { sessionId: 's1', localId: 2, sortSeq: 102, createTime: 1700000002 })
  assert.throws(() => getContext.inputSchema.parse({ localId: 2 }))
  assert.throws(() => getContext.inputSchema.parse({ ...ref, radius: 31 }))
  const input = getContext.inputSchema.parse(ref)
  assert.equal(input.radius, 6)
  const context = await getContext.execute(input)
  assert.equal(context.error, undefined)
  assert.match(context.note, /冲突/)
  assert.deepEqual(context.messages.map(m => m.sortSeq), [101, 102, 103])
  assert.deepEqual(context.evidence[1], result.evidence[0])
  assert.equal(Object.keys(require.cache).some(file => /[\\/]services[\\/]mcp[\\/]/.test(file)), false)
})
