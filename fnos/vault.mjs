import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'

export function vault(db,dir) {
  db.exec('CREATE TABLE IF NOT EXISTS secrets(name TEXT PRIMARY KEY, value BLOB)')
  const keyFile=dir+'/service.key'
  if (!existsSync(keyFile) && !db.prepare('SELECT 1 FROM secrets LIMIT 1').get())
    writeFileSync(keyFile,randomBytes(32),{flag:'wx',mode:0o600})
  const key=readFileSync(keyFile)
  return {
    get(name) {
      const row=db.prepare('SELECT value FROM secrets WHERE name=?').get(name)
      if (!row) return
      const b=Buffer.from(row.value)
      const cipher=createDecipheriv('aes-256-gcm',key,b.subarray(0,12))
      cipher.setAAD(Buffer.from(name))
      cipher.setAuthTag(b.subarray(12,28))
      return JSON.parse(Buffer.concat([cipher.update(b.subarray(28)),cipher.final()]).toString())
    },
    set(name,data) {
      if (data==null) return db.prepare('DELETE FROM secrets WHERE name=?').run(name)
      const iv=randomBytes(12)
      const cipher=createCipheriv('aes-256-gcm',key,iv)
      cipher.setAAD(Buffer.from(name))
      const payload=Buffer.concat([cipher.update(JSON.stringify(data)),cipher.final()])
      db.prepare('INSERT OR REPLACE INTO secrets VALUES(?,?)').run(name,Buffer.concat([iv,cipher.getAuthTag(),payload]))
    }
  }
}
