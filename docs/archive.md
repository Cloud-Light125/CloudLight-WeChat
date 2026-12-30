# 桌面导出与离线归档

## 导出页

PDF 使用系统字体和 A4 排版，已有同名 PDF 会保留并报告失败。Word 输出可编辑的 DOCX。两种格式只排版时间、发送者和消息文本，不嵌入原媒体，也不提供司法鉴定。同一批次的重名会话会自动编号。不同批次请使用新目录，防止旧导出被覆盖。

ShareGPT 和 Alpaca 输出 JSONL。相邻两条均为文本、前一条来自他人、后一条为本人在十分钟内回复时产生一条样本。群聊可能错配。请先取得授权并复核、脱敏。工具不会上传训练数据。

## 在项目根目录运行

使用项目 Node 22 的近期维护版本（建议 22.18 以上）。归档命令面向源码用户，独立于桌面进程。仅处理本人有权访问且已完成导出的文件。原始微信库不参与写入。先从各设备按会话分别导出 ChatLab JSON 或 JSONL，保留每台设备自己的目录。

~~~powershell
npm run archive -- merge merged.json laptop/chat.json desktop/chat.jsonl
npm run archive -- catalog timeline.sqlite merged.json family/group.json
npm run archive -- index media media.jsonl
npm run archive -- search "会议" timeline.sqlite media.jsonl
~~~

- merge 只合并同一账号、同一会话。旧私聊文件缺 sessionId 时需重新导出。以服务端 ID 和时间去重，冲突停止。没有 ID 时用发送者、时间、类型、内容和重复序号匹配，无法判别完全相同的独立事件。保留原件。合并结果不重写媒体路径。
- catalog 从多个会话生成独立明文 SQLite 索引，source 为该会话的候选来源文件名列表。搜索按时间返回，跨账号查询会显示账号。JSON 和 JSONL 输入按文件读入内存，超大历史请分批。合并及索引均要求新文件名，异常退出后的未完成输出不可作为备份。
- index 扫描图片和音频。优先读取同名附加文本，如 a.png.txt 或 a.wav.txt。缺失时调用 PATH 内的 tesseract（chi_sim、eng）或 whisper-cli（以 CLOUDLIGHT_WHISPER_MODEL 指定本地模型）。音频支持取决于本机解码器。索引、输出和终端检索结果均含明文。
- search 支持 ChatLab、上述 SQLite 和媒体索引的关键词匹配。一次可指定多个文件。未接入桌面聊天搜索框。

## 加密快照

备份前停止写入源目录。选用已导出的独立目录，包含原始导出与媒体，不要直接复制正在写入的 SQLite、WAL 或微信数据目录。密文库放在源目录之外。通过密码管理器向当前进程设置 CLOUDLIGHT_BACKUP_PASSWORD，使用独立长随机口令，至少 12 位。请离线保存口令和快照编号。

~~~powershell
npm run archive -- backup exports vault
npm run archive -- restore vault <快照编号> restored-new
~~~

将尖括号占位符换成命令输出的 64 位编号。恢复只写入不存在的新目录。校验失败会中止，已恢复的部分文件可能保留。确认完整恢复后再另作清理。源目录内的链接会被拒绝，空目录、文件权限和时间戳不参与归档。

每次读取全部源文件，按 4 MiB 分块。scrypt 从口令和库随机盐派生两把密钥，HMAC-SHA256 生成块名，AES-256-GCM 分别加密块和清单。相同块复用，远端可观察块大小与重复关系。快照不自动删除。不同口令应使用不同库。请保留 salt、snapshot-* 和所有 data-*，定期检查容量和抽样恢复。

本地目录或已挂载的 NAS 均可作为 vault。WebDAV 和 S3 通过可选的 rclone 远端同步。需先在本机配置独立的空远端目录，每个远端只对应一份密文库，不要并发写入。以下命令仅在主动执行时传输数据。

~~~powershell
npm run archive -- upload vault myremote:cloudlight
npm run archive -- download new-vault myremote:cloudlight
~~~

同步按盐、数据块、快照的顺序复制，不删除远端历史。下载到新目录后执行 restore 校验。只上传专用密文库。以上示例未对真实云端或 NAS 执行。

## 桌面安全与兼容

- 手机网关默认仅监听回环地址，WebRTC 网桥保留。旧 HTTP 测试地址失效。仅在可信隔离网络中可通过进程变量 CIPHERTALK_REMOTE_LAN=1 显式开启局域网测试，仍为明文 HTTP。测试页从片段读取令牌后清除地址，后续请求使用 Bearer 头。网关及 MCP 请求体上限为 4 MiB。
- 远程设备、配对配置和工具审批凭据在应用就绪后用 Electron safeStorage 迁移。机器人会话在成功加载旧文件后尝试迁移。系统密钥库不可用可能导致启动或凭据保存失败。旧版不识别新格式，升级前保留受保护的原配置备份。SQLite 历史页和既有备份不做擦除。Windows 下账号密钥、模型服务配置和独立 MCP 共享令牌使用当前用户的 [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) 保护，迁移前先在事务内校验能否读回。换机或更换 Windows 用户需重新配置。非 Windows 平台的跨进程共享凭据尚未迁移。
- 窗口启用 webSecurity，证书错误按 Chromium 默认处理。通用文件 IPC 的写操作需要当前窗口保存对话框的一次授权。调整审批权限请使用助手工具栏。SQL 兜底只支持 SELECT、WITH 和有限表信息查询，数据库最多返回指定条数加一行用于判断截断，复杂计算和大字段仍可能消耗资源。
- 验证命令为 npm run test:archive、npm run typecheck:electron 和 npx tsc --noEmit。测试仅使用临时合成数据及模拟系统存储。正式升级前需验证打包版播放与拖动视频、桌宠、插件、PDF 打印、配对及旧配置迁移。

参考 [Electron 安全建议](https://www.electronjs.org/docs/latest/tutorial/security) 和 [safeStorage 接口](https://www.electronjs.org/docs/latest/api/safe-storage)。
