declare module 'adm-zip' {
  class AdmZip {
    constructor(path?: string)
    getEntries(): Array<{ entryName: string; isDirectory: boolean; getData(): Buffer; header: { size: number } }>
    readAsText(name: string): string
    addLocalFolder(localPath: string, zipPath?: string): void
    writeZip(targetPath: string): void
  }

  export = AdmZip
}
