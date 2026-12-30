import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const digest = value => createHash('sha256').update(value).digest('hex')
const sameHash = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))

export function deviceRegistry(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, name TEXT NOT NULL,
    hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, lastSync INTEGER)`)
  const list = db.prepare('SELECT id,owner,name,created,lastSync FROM devices ORDER BY id DESC')
  const lookup = db.prepare('SELECT id,owner FROM devices WHERE hash=?')
  const remove = db.prepare('DELETE FROM devices WHERE id=?')
  const touch = db.prepare('UPDATE devices SET lastSync=? WHERE id=?')
  let challenge
  return {
    issue(owner, name) {
      if (![owner,name].every(s=>typeof s==='string' && s.trim() && s.length<=128 && !/[\x00-\x1f]/.test(s))) return
      const code = randomBytes(16).toString('hex')
      challenge = {hash:digest(code),owner:owner.trim(),name:name.trim(),expires:Date.now()+120000,failures:0}
      return {code,expires:challenge.expires}
    },
    redeem(code, owner) {
      if (!challenge || challenge.expires<=Date.now()) return
      if (challenge.owner!==owner || typeof code!=='string' || !sameHash(digest(code), challenge.hash)) {
        if (++challenge.failures >= 5) challenge = undefined
        return
      }
      const token = randomBytes(32).toString('hex')
      db.prepare('INSERT INTO devices(owner,name,hash,created) VALUES(?,?,?,?)')
        .run(owner,challenge.name,digest(token),Date.now())
      challenge = undefined
      return {token}
    },
    find(header) {
      if (/^Bearer [a-f0-9]{64}$/.test(header)) return lookup.get(digest(header.slice(7)))
    },
    list:()=>list.all(),
    revoke:id=>remove.run(id),
    synced:id=>touch.run(Date.now(),id)
  }
}
