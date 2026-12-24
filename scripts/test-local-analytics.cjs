/** node scripts/test-local-analytics.cjs — real SQL against two in-memory shards. */
const { DatabaseSync } = require('node:sqlite')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { build } = require('esbuild')

async function test() {
  const databases = { a: new DatabaseSync(':memory:'), b: new DatabaseSync(':memory:') }
  const friend = 'Msg_' + createHash('md5').update('alice').digest('hex')
  const group = 'Msg_' + createHash('md5').update('team@chatroom').digest('hex')
  const start = new Date(2025, 0, 1).getTime() / 1000
  for (const db of Object.values(databases)) {
    db.exec(`CREATE TABLE Name2Id(user_name TEXT);
      INSERT INTO Name2Id VALUES ('me'), ('alice'), ('team@chatroom');
      CREATE TABLE ${friend}(create_time INTEGER, real_sender_id INTEGER, local_type INTEGER, message_content TEXT);`)
  }
  databases.a.exec(`INSERT INTO ${friend} VALUES
    (${start - 1}, 1, 1, '去年'), (${start}, 2, 1, '早上好'), (${start + 30}, 1, 10000, '系统'),
    (${start + 86400}, 1, 3, NULL);
    CREATE TABLE ${group}(create_time INTEGER, real_sender_id INTEGER, local_type INTEGER);
    INSERT INTO ${group} VALUES (${start}, 2, 34);`)
  databases.b.exec(`INSERT INTO ${friend} VALUES (${start + 60}, 1, 1, '早上好'), (${start + 172800}, 2, 1, '范围外');`)
  const dbAdapter = {
    async all(kind, path, sql, params = []) {
      if (kind !== 'message') return []
      return databases[path].prepare(sql).all(...params)
    },
    async get(...args) { return (await this.all(...args))[0] },
  }
  const result = await build({
    entryPoints: ['electron/services/localAnalytics.ts'], platform: 'node', bundle: true, write: false,
    external: ['./dbAdapter', './dbStoragePaths'], packages: 'external',
  })
  const api = {}
  const imports = id => {
    if (id === './dbAdapter') return { dbAdapter }
    if (id === './dbStoragePaths') return { findMessageDbPaths: () => Object.keys(databases) }
    return require(id)
  }
  new Function('module', 'require', result.outputFiles[0].text)({ set exports(value) { Object.assign(api, value) } }, imports)
  const run = (filter = {}) => api.analyzeLocal('me', {
    start, end: start + 172800, session: '', scope: 'all', excluded: [], ...filter,
  }, () => {})
  assert.equal((await api.reportContacts('me')).length, 2)
  const all = await run()
  assert.deepEqual([all.total, all.sent, all.received, all.streak], [4, 2, 2, 2])
  assert.equal((await run({ excluded: ['alice'] })).total, 1)
  const dual = await run({ session: 'alice' })
  assert.deepEqual(dual.dual, { starts: [1, 1], median: [null, 60] })
  assert.deepEqual(dual.phrases, [{ id: '早上好', count: 2 }])
  assert.deepEqual((await run({ session: 'team@chatroom' })).members, [{ id: 'alice', count: 1 }])
  assert.equal((await run({ scope: 'private' })).total, 3)
  await assert.rejects(run({ end: start }), /日期/)
  databases.a.exec(`WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i < 4100)
    INSERT INTO ${friend} SELECT ${start}+i, 1, 3, NULL FROM series;`)
  assert.equal((await run()).total, 4104)
  assert.equal((await run({ session: 'alice' })).total, 4103)
  assert.equal((await run({ excluded: ['alice', 'team@chatroom'] })).total, 0)
  for (const db of Object.values(databases)) db.close()
  console.log('Local analytics passed')
}

test().catch(error => { console.error(error); process.exitCode = 1 })
