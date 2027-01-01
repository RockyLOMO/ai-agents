#!/usr/bin/env node
// relay-retry-proxy.mjs — 中转入口守卫 / 重试代理（零依赖，Node 内置模块）
// 背景：公司中转 new-api 对 kimi 等通道有并发限制，超限返回
//   403 "You've reached your concurrent request limit"
// Claude Code 把 403 当鉴权失败直接终止回合，用户得手动"继续"。
// 本代理挂在客户端与中转之间：
//   1) 403 且 body 含 concurrent → 按退避序列休眠后自动重试；
//   2) 重试耗尽 → 改回 429 + Retry-After，交给 Claude Code 原生限流重试循环（不会终止回合）；
//   3) 本地并发整形（max_concurrent，0 = 不限制）+ FIFO 排队，从源头减少撞限；
//   4) 其余状态（含真鉴权 403）原样透传；SSE 流式逐块透传，不整包缓冲；
//   5) 经正向代理到达的"绝对 URL"请求行（http://127.0.0.1:6015/path）先归一成 /path 再比对/转发，
//      否则原样转给中转会被入口以 421 拒绝（2026-12-05 用 curl -x 实测）；
//   6) 跨模型兜底链：fallbacks 表里源模型对应的值是一个有序链，如 "glm-5.4": ["kimi-k3"]。
//      某一级返回"兜底错误"（HTTP 429 且 body 命中 fallback_error_pattern，默认含 MiniMax 的 2056 Token Plan
//      和 glm 的 1308/1310 使用上限等）时，同一请求体只改 model 字段改用链上下一个重发，直到成功或走完整条链
//      （2026-12-05 实测：这类错误在流开始之前以 429 返回，重发没有副作用）。熔断按"key × 模型"记：命中后冷却
//      时间内跳过这个组合，到期后先回去试，仍失败再熔断一个周期。优先级是：源模型 > 链上各级，链尾（如 kimi-k3）
//      只是临时兜底 —— 某一级所有 key 都熔断后，每 fallback_probe_ms 放一个请求回去探，一成功就切回，不会一直停在链尾。
//      响应体里带"YYYY-MM-DD HH:mm:ss 后可继续使用"时，熔断到那个时刻为止，但单次最长 30 分钟（到期再探）。
//   7) key 池（按权重分担 + 不可用自动切换）：客户端出示的凭证在 keys.json 的 keys ∪ allow 里时，由池子代为出 key
//      （改写 Authorization / x-api-key）。两级分担：先在组间按组权重平滑加权轮询（如 a:b = 7:3），再在组内选 key
//      （组内有带 weight 的按权重分，都没有 weight 就随机）。2026-12-16e 起多了第二种组内策略，配置 key_pick = "sticky"：一个组盯住一个 key 连续用满
//      key_hold_seconds（默认 300 秒）才换下一个，盯住的那个被熔断（限流）了马上换别的 key；组间照旧按组权重（见 pickSticky）。某个 key 不可用时（401 无效、被封禁、自身额度 /
//      频率限额、分组下没有这个模型）自动切到其余可用的 key；某个组的 key 对这个模型都不可用时，这个组自动退出，
//      流量全落到其它组。不写 weight 的 key 只在同组带 weight 的都不可用时才用（备用）。
//      keys.json：{ "group_weights": { "a": 70, "b": 30 }, "group_notes": { "a": "rocky", "b": "hxj" },
//                  "keys": [ { "key": "sk-…", "group": "a" }, … ], "allow": ["sk-…", …] }，改完 2 秒内热加载。
//      group_notes = 组的备注（谁的组），只用来显示：分组表、用量图的图例里跟在组名后面，鼠标停在组徽章上也能看到。
//      allow = 额外接受的客户端凭证（本身不参与分担）。只接管 keys ∪ allow 里的凭证：入口在公网上，
//      不能变成"谁来都能用池里的 key"。一次请求在同一个模型上换 key 去试，最多 key_probes_per_level 个、且这些失败
//      累计耗时不超过 key_probe_budget_ms：失败回得快（key 自己的限额）就多试几个，力争一次请求内找到能用的；
//      失败回得慢（整条通道被限）就不多试，尽快换下一级模型。
//      中转的提示语跟着请求的语言走，同一件事有中文也有英文（2026-12-11：「该令牌无权访问模型 X」/「This token has no access to model X」），两样都要认。
//   7b) 503 也兜底（2026-12-11）：模型在中转那头回 503（"无可用渠道" = 上游通道下线，或只是这个 key 的分组没有这个模型；报文有中文也有英文）
//      时不再原样交回客户端：先换一个 key 再试（和额度错误共用 key_probes_per_level / key_probe_budget_ms 的额度）；报文里的分组名记下来，
//      同一分组的 key 一起熔断 30 分钟；短时间内有 2 个不同的分组都回 503（自带凭证的请求 1 次）就按整个模型不可用处理——链上还有下一级时
//      直接走下一级，这一级每 fallback_probe_ms 放一个请求回去探，一成功就切回。没有下一级可退时照旧换 key。
// 配置：同目录 relay-proxy.config.json；命令行可覆盖 --port= --upstream= --max-concurrent= --retry-waits=500,1000
//       --fallback-cooldown-ms=300000 --fallback-force=glm-5.4（仅联调：强制走兜底模型）--key-pool-file=<路径>
//       fallbacks / fallback_error_pattern / fallback_cooldown_ms / retry_waits_ms / key_* / persist_* 改完保存 2 秒内热加载，
//       不用重启；upstream / port / max_concurrent 仍需重启。
//       2026-12-16h：recent_refresh_s（页面刷新间隔）、night_opencode_*（夜间规则）、claude_session_routing（会话分流开关）也热加载，
//       查询页面右上角的"设置"里能改（连同一部分路由配置，见 15）；model_upstreams 改了要重启代理。
// 自检：GET /__relay_proxy_health（仅限本机直连；build = 代码版本；fallbacks = 当前兜底链；fallbackOpen = 熔断中的级；
//       keyPool = 各 key 的末 4 位 / 权重 / 状态，不含 key 本身）
//       每个转发出去的响应都带 x-relay-proxy: <build> 头，用来确认请求经过了代理；由 key 池出 key 时另带
//       x-relay-proxy-key: <序号(末 4 位)>。
//   8) 查询页面 GET /__dashboard（加 ?json=1 得 JSON）：各分组的权重 / 成员 / 状态，以及最近 recent_page_count 条
//      /v1/messages 调用（时间、分组、key 的"序号(末 4 位)"、模型、正常 / 兜底 / 错误、耗时、换 key 次数、失败原因）。
//      recent_page_count（默认 20，最大 500，热加载）从 2026-12-16d 起也是"会话"tab 保留的会话个数上限：最近调用和会话共用这一个数，超出的最久没活动的先淘汰。
//      记录只放内存，重启即清空（配了 persist_file 就落盘、重启后读回，见 12）。本机直连不用口令；经入口访问要在配置里给 recent_page_user + recent_page_pass_sha256
//      （sha256("用户名:口令") 的十六进制）并通过 Basic Auth；没配口令 = 不对外提供，请求照常转给中转。
//      页面上组、key、模型各用写死的固定颜色（PALETTE / GROUP_COLORS / MODEL_COLORS；改了颜色就跑 tools/palette-check.mjs 复核），
//      同一种里面互不相近，扫一眼就能按颜色归堆。页面分四个 tab（网址里 ?tab=usage|recent|groups，默认 usage）：
//      ① "近 24 小时用量"（JSON 里是 usage）：走势图，每 10 分钟一个点、每个组一条线；按实际应答上游和免费身份计费；内存里只有
//      144 个 10 分钟桶，重启清零（配了 persist_file 的不丢，见 12）。上游用 2xx 开始应答才算一次，记在应答的那个组、请求开始的那个 10 分钟；没成功的只计个数，
//      不算任何组。2026-12-11 起下面再按模型画一张（JSON 里是 usage.models，每格带 m / fb）：记在实际应答的那个模型上（被兜底的算在兜底模型上，
//      fb = 其中是别的模型兜底过来的次数）；常用模型用 MODEL_COLORS 的固定颜色，别的模型按名字哈希取主盘里没人用、且色盲模拟下分得开的一个；
//      一天里超过 8 个模型时剩下的并成 (other)；图例里标出模型当前的状态（因 503 整级不请求 / 熔断中）。
//      不算任何组。② "最近 N 条"调用。③ "分组与权重"。
//      两张走势图并排（按组在左、按模型在右），图例各在图的下面；窗口不够宽（< 1040 px）时上下排。图的高度跟着窗口高度走：
//      脚本量出图例和下面"额度限制"那一块的高度，图最高到"窗口高度减去页头、图例和它"，窗口矮一点图就矮一点，整页不用滚动（窗口实在太小才滚）。
//      两张图例各有一栏"并发"（2026-12-16d 起；原来在页头"实时并发"一行）：按模型那栏 = 此刻记在实际应答的模型上的在途请求数，
//      按组那栏 = 这个组里正在用的 key 和各自的在途请求数（key 后面的 × 数字），合计行是全部在途请求数。排队、退避和后台探测不计（JSON 里是 concurrency）。
//      两张图下面是"额度限制"（2026-12-12 起，JSON 里是 usage.quota）：近 24 小时哪个组 / key / 模型被中转以额度 / 限额拒过。一项 = 一个 key × 模型
//      （组徽章 + 备注 · key · 中转分组 · 模型 · 错误码 × 次数 · 最近一次的时刻 · 24 根小条 = 24 个小时各几次）；按组 → key → 模型的固定顺序排，
//      排满一行换下一列；每项记下最新 1 条报错原文（脱敏，2026-12-14d/e），鼠标移上去预览、点击固定弹出对话框可复制；
//      "最近 N 条"里的错误行（500 / 502 / 4xx 等）同样记下当次报错原文，点击该行即可弹出对话框查看与复制。
//      只记两种：额度类 429（fallback_error_pattern）和这个 key 自身的额度 / 频率限额（key_error_pattern 里带"额度 / 请求数限制"的 429、403）；
//      503、403 并发限流、401 不算。每次上游报错算一次（同一个请求换 key 再试、每 30 秒一次的回探都各算各的）。
//      数据和用量共用同一圈 10 分钟槽位（只留 24 小时、重启清零），最多记 400 个 key × 模型。
//   10) token 用量（2026-12-14，JSON 里是 usage.tokens、usage.models[].tokens，单条是 recent[].tokens）：从上游应答的 usage 里读出
//      cache_read_input_tokens（缓存读）、cache_creation_input_tokens（写进缓存）、input_tokens（没走缓存的输入）、output_tokens（输出），
//      按模型汇总记在实际应答的模型上（和调用次数同一格），单条记在最近记录里。读法见 noteUsage（每块响应只做一次 indexOf，不动转发）；口径见 normTok。
//      "按模型"的图例和"最近 N 条"表各带一列"计费 tokens"（2026-12-16c 起；原先是"非缓存读 / 缓存读"两列）= 输入（非缓存读 + 缓存读）+ 输出，
//      悬停看四项明细；"最近 N 条"的格子里灰色的是其中的输出，旁边一列"请求大小"（原"大小"）是 HTTP 请求体的 KB（压缩前 → 后），只是传输量、不是 token。
//      三部分单价不同（缓存读最便宜），这一列是 token 数、不是费用。
//      2026-12-16d："最近 N 条"里上游后面多一列"会话摘要"（和"会话"tab 里的同一个），"中转分组""组"两列并成"组 - 中转分组"（没有中转分组的只写组）；
//      "会话"tab 的行和它一个样式（时间灰色、圆角、悬停高亮、左侧色条 = 上游的颜色）。16e 再调：「调用」tab 的列序改成 时间 / 会话摘要 / 上游 / 模型 / key / …，
//      「计费 tokens」格子里灰色部分列出 非缓存读 / 缓存读 / 输出 三样；「会话」tab 第一列改名「时间」只写时刻，token 数带 K / M（悬停看精确数）。
//      另带输出速率（tokens/s）：图表 tab 的"按模型"图例是近 24 小时流式加权平均速率（走势图悬停读数也带该 10 分钟格速率），"最近 N 条"是单条输出速率。
//   11) 每个 key 在中转那边的分组和能用的模型清单（2026-12-14）：池子加载后代理在后台自己问（见 probeKeys），只放内存、只用于显示。
//      健康检查和 JSON 的 keyPool.keys[] / groups[].keys[] 里是 relayGroup / models / infoAt，单条最近记录里带 relayGroup；
//      "分组与权重"里每个 key 后面跟着它的中转分组，"最近 N 条"里单列"中转分组"（鼠标停上去可看可用模型清单）。
//      页面不再整页刷新（会白屏闪）：内联脚本每 5 秒取一次 ?ajax=1（JSON，里面是拼好的 head / tabs / pane 三段 HTML），哪段变了
//      才换哪段；切 tab 也不整页跳转。没有脚本时退回 <noscript> 里的整页刷新（30 秒）。
//   12) 落盘（2026-12-16d）：配置里写 persist_file（状态文件的路径，放同步目录之外，和日志一个目录最省事）才开，不写 = 和以前一样只在内存里。
//      开了以后：最近记录、144 个 10 分钟格的各项计数（按上游 / 组 / 模型、兜底、token、输出速率）、额度限制、会话的绑定和统计，
//      有变化时每隔 persist_interval_s 秒（默认 60，最小 2）写一次盘（先写 .tmp 再改名，不留写了一半的文件）；重启时文件在就先读回来，
//      所以发布、崩溃、重启都不丢，已经绑定 GLM 的会话重启后也还在 GLM 上。不落盘的：熔断 / 回探状态、key 在中转那边的分组和模型清单
//      （启动后重新问）、官方额度。发布前想立刻存一份：本机直连 GET /__dashboard?save=1（只认本机直连）；
//      正常退出（Ctrl+C、SIGTERM）时也存。文件里没有 key 明文（和页面、JSON 一样只有"序号(末 4 位)"，报错原文已脱敏）。
//      健康检查和 JSON 里的 persist 是它的状态（文件、上次保存时间、字节数、这次启动读回了什么）。读的时候逐项检查，哪项不合法只丢那一项；
//      整个文件坏了就另存成 .bad、从空开始，不影响启动。两项配置都能热加载：运行中打开 / 关闭 / 换文件都不用重启（只在启动时读文件：
//      运行中才打开、或换到一个已经存在的文件，不去读它，下一次保存按本实例内存里的数据覆盖）。
//      停计划任务是强杀、走不到退出时存盘：发布脚本在停之前先调 ?save=1。第一次从没有落盘的旧版本（16b）换过去时旧版本存不了，
//      发布脚本改把它本机的 ?json=1 原样存成状态文件，启动时认出来转成统计（stateImport：逐格的数和最近记录是准的；会话的统计也原样放回来，
//      绑定页面 JSON 里没有 —— 按每个会话最近的一条成功记录补：请求的是 Flash、记在 glm-5.4 上的（或说明里写着"GLM 全池限额，回到 Flash"的）还绑 GLM，其余绑 Flash。
//      会话先按 12 位的会话摘要当键，下一条请求来了换成完整的键、统计接着数）。之后正常落盘再重启，统计和绑定一起存、一起读，都在。
//   13) 强制模型（2026-12-16f）：在查询页面"会话"tab 每一行最后一个下拉框里给这个会话指定模型（页面脚本 POST /__dashboard?force=1，
//      {"session":"<12 位会话摘要>","model":"<模型名，空 = 取消>"}，口令和看页面是同一套）。之后这个会话的请求（count_tokens 也算）都改用它发，
//      再走这个模型原本的路由 —— 上游、key 池、兜底链全部复用（DeepSeek → OpenCode；glm-5.4 → New API，兜底 kimi-k3），不另写一套。
//      强制优先于时段分流（不再按时段 / 空闲切 GLM，也不因 GLM 全池限额回 Flash）；取消后回到规则。兜底链：配置里给它写了的照用，
//      没写、但它是某条链上的成员的，用它在那条链里排在后面的部分（见 computeHot 的 CHAINS）。被强制的会话不被会话上限淘汰；
//      强制跟着落盘（会话记录的第四项；读回时只核对"像个模型名"，不核对可选清单——刚启动时清单还不全）。配置 claude_session_force = false
//      可以整个关掉（热加载；已经设置的强制留着、不生效）。模型名按上游那边的原文写（见 forceModelList 的 as）：中转报出来的模型名带大小写
//      （Kimi-K2.6、MiniMax-M3.1-Flash），写成小写不保证它认；[1m] 这类后缀归一时去掉了、对上游却有意义（glm-5.4[1m]）—— 选路、统计用归一名字，
//      写进请求体用原文。请求体里见过的模型名原文也跟着落盘（状态文件的 models，2026-12-16g），重启后下拉框里照样有；强制记录里的写法也算进清单（forceModelList ④）。
//   14) 夜间规则（2026-12-16h）：配置 night_opencode_enabled（默认 true）、night_opencode_from / night_opencode_to（默认 "23:00" / "08:59"；to 那一分钟算在内，
//      "从"晚于"到"就是跨零点，两头相同 = 全天），都热加载。生效时段内（按北京时间算）不调用主站 New API：按模型本来要发主站的请求（没配专用上游的）
//      改发 model_upstreams 里叫 opencode 的那一站 —— OpenCode 配了同名模型的原样（那本来就走它），没配的把请求体里的 model 换成它配置里的第一个模型
//      （线上是 deepseek-v4.1-flash：OpenCode 没有 glm / kimi）。这条规则优先于会话分流和"强制模型"（那两样管的是"走主站的哪个模型"），本就走 OpenCode 的
//      请求（Flash）不受影响；时段过了，会话的绑定和强制原样接着用。改发的前提是客户端凭证在许可名单里（keys ∪ allow）—— OpenCode 的 token 是代理自己的，
//      不拿去给别人用：不在名单里的请求、和不是 Anthropic 格式的请求（/v1/messages、/v1/messages/count_tokens 以外的），时段内一律回 503、不转发。
//      时段内也不问 key 在中转那边的分组和模型清单（probeKeys）。handle 一进来就把 clientReq.destination 记成 opencode：万一兜底 / 池子那一段出了异常，
//      emergencyForward 只会回 502，不会退化成拿客户端的凭证去调主站。最近记录里这类请求带 recent[].night（1 普通；2 这个会话强制了别的模型；3 这个会话按规则该走 GLM），
//      "调用"tab 的说明里写"glm-5.4 → deepseek-v4.1-flash（夜间规则…）"；规则此刻的样子在 JSON 顶上的 night、健康检查的 night 和页头多出来的"夜间规则"那一行里。
//      没有叫 opencode 的模型上游时这条规则不生效（JSON 的 night.upstream 是空的）。
//   15) 设置对话框（2026-12-16h）：查询页面 tab 栏右边的"设置"按钮。GET /__dashboard?settings=1 是对话框里的那一份数据（只列下面这些项，
//      不带口令的哈希；文件路径只有 model_upstreams 里自己配的 token_file / key_pool_file）；POST 同一个网址、JSON：{ refreshS, night: { enabled, from, to }, session: { routing, force, idleMinutes }, pool: { pick, holdSeconds }, groups: { weights: { 组: 权重 } }, routing: { … } }
//      （都可以只带一部分）。routing 是"路由配置"那块的原样 JSON，只认 ROUTING_KEYS 白名单里的项（兜底链、兜底 / key 自身问题的匹配、熔断和回探间隔、重试间隔、
//      换 key 的次数和耗时上限、model_upstreams），某一项写 null = 删掉它、回到默认。pool = New API 分组里选 key 的策略（key_pick：random 随机 / sticky 最小时长）
//      和那个时长（key_hold_seconds），是表单上的两个控件（不在 routing 里：一项只留一个入口）。
//      groups.weights = New API 各分组的组间权重（key 池文件 keys.json 的 group_weights，0 = 不单设、按 1 算）：写回 key 池文件时只改这一项，key、allow、停用的组、
//      注释原样留着（写之前读回来核对），文件还是"2 个空格缩进"的老样子；写完直接换进正在用的池子（setWeights），不重新加载 —— 重新加载会清掉熔断和 sticky 盯住的 key。
//      接口和页面里只有组名、key 的把数、权重、占比，没有 key（GET ?settings=1 里是 groups 和拼好的 groupsHtml）。保存 = 合并进配置文件里现有的内容（别的项、注释项 _…_comment 原样留着，新项加在最后）→ 整份校验（checkConfig：
//      热加载会查的那几项 + model_upstreams 重启后起不起得来 + 兜底链不能跨上游 + glm-5.4 不能离开主站）→ 写文件（先写 .tmp 再改名）→ 立刻热加载；
//      热加载没通过就把原来的文件内容写回去。校验不通过时配置文件一个字节都不动，错误文字回给页面。命令行覆盖着的项页面上改不了。
//      model_upstreams 是启动时才读的：改了以后 restartNeeded = true，对话框里提示"要重启代理才生效"（页面上没有重启按钮）。每次保存都写一行日志。
//   16) 页面自动刷新的间隔（2026-12-16h）：recent_refresh_s（默认 10 秒，3 ~ 300，热加载）。ajax 的 JSON 里带 refreshS，页面脚本用它定下一次取数的时间，
//      改了以后不用重新打开页面。页面标题叫「relay-hub 中转看板」；2026-12-29a 起看板网址改为 GET /__dashboard（原 /__relay_proxy_recent 停用、回 404 不转发），响应头 / 文件名 / Basic Auth realm 不变。
//      官方额度那一栏的标签：数据超过 75 秒（刚打开页面、正在重新查）写「更新中…」，上一次没查成写「更新失败，显示上次数据」（以前两种都写「旧数据」）。
//   17) 会话备注（2026-12-16h）："会话"tab 的会话摘要后面有个 ✎，点开是输入框（回车保存、Esc 取消）。POST /__dashboard?note=1，
//      {"session":"<12 位会话摘要>","note":"<最长 40 个字符；空字符串 = 删除>"}。备注单独记（notes：会话摘要 → 文字），会话被上限淘汰了备注还留着，
//      同一个会话再出现照样显示；跟着落盘（状态文件的 notes）；"调用"tab 的会话摘要一栏也跟着显示。JSON 里是 sessions[].note 和顶上的 notes。
//   9) 不拖慢请求（2026-12-10 实测 AnZhi-PC：到中转的上行只有约 8 Mbps，传 1 MB 要 1 秒；新建连接 205 ms、复用连接 76 ms）：
//      ① 到中转的连接是 keep-alive 连接池（agent，最多 64 条），用完放回池里复用；
//      ② 发给中转的 JSON 请求体 ≥ upstream_gzip_min_bytes（默认 2 KB）时先 gzip（upstream_gzip_level，默认 6；0 = 不压缩），
//         中转前面的 Envoy 会解开；万一没解开（回 400/415，像是"请求体不是 JSON"），同一个请求改不压缩重发，10 分钟内不再压缩；
//      ③ 兜底改 model 只换请求体开头那一个值（字节拼接），不解析整个请求体；
//      ④ 查询页面的"最近 N 条"多两列：大小（请求体 → gzip 后）、首字节（中转多久开始应答，从请求到达代理算起），成功日志行里也有。
//      ⑤ 边收边压边发（2026-12-10 晚加上，upstream_stream，默认开）：要 gzip 的大请求第一次发的时候不等客户端发完，收到多少就压多少、
//         发多少（不带 Content-Length 的分块上传，中转实测收），收和传两程重叠；请求体仍整份留在内存里，换 key / 换模型重发时用完整的
//         Buffer 走老路。中转哪天不收分块上传（回 400 / 411 / 415，像是"请求体不是 JSON"、"要求 Content-Length"），同一个请求改回
//         "收完再发"重发，10 分钟内不再边收边发；成功日志行里带"边收边发"字样。

// =====================================================================================================================
// 2026-12-17a 起的结构（实施计划 docs/2026-12-17-relay-claude-routing-plan.md）：本文件是 Composition Root —— 读配置、组装模块、管理鉴权与 HTTP 入口、
// handle 编排、看板、持久化。选路 / 选 key / 协议 / 网络 / 会话状态 / 统计都在同目录 core/ 下（原生 ESM，启动时加载，不增加逐请求 IO，仍然只有一个进程、零依赖）：
//   core/config-store.mjs      配置默认值 / 校验 / 热加载状态 / 原子写        core/model-router.mjs     逻辑模型、能力注册表、统一路由规则、安全点、跨模型校验
//   core/provider-router.mjs   逻辑模型 → provider×wire model、夜间准入复核   core/key-pool.mjs         key 池、组权重、session-sticky、熔断 / 回探
//   core/session-store.mjs     会话状态（绑定 / 强制 / 待切换 / 上限）         core/provider-adapter.mjs Anthropic 协议层（model、认证头、错误分类、usage、SSE）
//   core/transport.mjs         连接池 / 并发槽 / gzip / 边收边发 / Buffer 预算  core/telemetry.mjs        最近记录、24 小时格、attempt 汇总、快照
// 和文件头前面各段的说法不一样的地方（以这里为准）：
//   · 8) / 15) key_pick 不再有 random（旧配置写了 random 的按 session-sticky 处理，启动时提示一次）；默认 session-sticky = 一个会话一直用它第一次分到的那把 key。
//   · 8) / 12) / 15) 管理端点（health、recent、json / ajax / settings、force、note、save、reset）一律要 Basic Auth，没有"本机直连不用口令"；没配口令 = 管理端点关闭。
//     ?save=1 改成 POST（GET 回 405，不写盘）；新增 POST ?reset=1 清空熔断（key 池热加载不再清熔断）。
//   · 12) 会话的路由状态和"最近调用"分开：上限是 session_max（2026-12-22b 起默认 100；更早是 10000）、过期 session_ttl_minutes（默认 72 小时），不再跟 recent_page_count 走。状态文件 v = 2（16h 的 v1 照样读）。
//   · 13) 强制模型仍优先于时段分流，但和别的跨模型切换一样要过硬限制（能力 / 上下文 / 工具循环），夜间硬规则照样压过它。
//   · 14) 夜间规则不再"一到点立刻换模型"：新会话和安全点立刻走夜间模型；窗口开始前就绑在主站上的会话有 night_switch_grace_seconds（默认 300 秒）宽限，
//     截止之后一个 New API 请求都不发（含排队后、重试、count_tokens、后台探测）。工具循环中的跨模型切换要验证过才做（见 model_switch_policy），不然回明确的错误。
//   · handle 里不再有夜间 / GLM / 供应商名字的特例和递归：意图 → 候选 → 选 key → 发送 → 分类 是一条循环；路由 / 池子自己出异常时回 502，不退化成原样转发。
//   · 新增的配置项和默认值只有 core/config-store.mjs 里 DEFAULTS 一份：model_switch_policy、night_switch_grace_seconds、night_model / night_providers、routing_rules、
//     model_capabilities、session_max / session_ttl_minutes、max_request_bytes / max_buffered_bytes / max_queued / queue_timeout_ms / upload_idle_timeout_ms、
//     retry_budget_ms / max_attempts / retry_jitter。
// =====================================================================================================================
// 2026-12-17b（收口计划 docs/2026-12-17-relay-core-routing-release-plan.md）：在 17a 的结构上只收路由合同，八个模块不变。
//   和 17a 那一段说法不一样的地方以这里为准（13 的"强制 vs 分流"先后、14 的"截止后的行为"）：
//   · 规则优先级：夜间 1000 > 高峰分流 900 > 手动指定 800 > 已有绑定 700 > 原始模型 0（17a 是手动 900 > 绑定 800 > 高峰 700）。
//     高峰规则的条件成立时（新会话，或既有 Flash 会话空闲满 idleMinutes 而且到了安全点）排在手动指定前面；其余时候手动指定照常。
//   · 规则的 switch 统一成 { mode, idleMinutes, forceAfterSeconds }（core/model-router.mjs 的 evaluateSwitchPolicy）：
//       idleMinutes       已有绑定的会话要空闲满多久才主动迁（从最后一次请求结束算起，不在途才算；新会话不等）。旧的 claude_session_idle_minutes 就是 weekday-peak 的这一项
//       forceAfterSeconds 强制截止，从时间窗这一轮的开始算（不随请求 / 会话重置）；只能写在带时间窗、mode = force 的规则上。
//                         旧的 night_switch_grace_seconds / switch.graceSeconds 就是夜间规则的这一项
//     夜间的两条规则用同一个截止（routing_rules 里改哪一条都行；两条写得不一样 = 配置冲突，拒绝保存）。以后加"什么时段、哪些会话、等多久再强制"的规则只改配置。
//   · 夜间：宽限期内优先在安全点切换；截止后即使还在工具循环里也强制改发（forcedByDeadline：发送前的 crossCheck 只越过"等安全点 / 没验证过"两道门槛，
//     上下文 / 输出上限 / 视觉 / 工具 / thinking 这些硬校验照旧，过不了回明确的 400，不删改历史）。截止落在排队 / 退避 / 换 key 中间的请求：拿到发送机会时
//     复核准入不通过 → 用当前时刻把意图重算一次（每个请求最多一次），改发夜间 provider；重算不了回标准夜间 503。已经在输出的 SSE 不打断、不重放。
//   · 高峰分流（工作日 09:00–12:00、14:00–18:00）：新的 DeepSeek Flash 会话直接 GLM-5.4；既有会话空闲满 10 分钟并且到了安全点才迁（在途的、工具循环没结束的
//     保持原模型，没有强制截止）；迁过去以后高峰结束也不切回。GLM 额度耗尽走普通的兜底链（fallbacks 里 glm-5.4 的那一项，如 → kimi-k3）；
//     17a 的 peak-glm-exhausted（退回 Flash）停用。
//   · fallbacks 可以双向写（glm-5.4 → kimi-k3、kimi-k3 → glm-5.4）：每一项是有序、有限的直接候选，不顺着链往下拼，一次请求里每个模型最多走一遍（不会 A → B → A）。
//   · 403 并发限流：本地退避还没等完时，如果后面还有能用的候选（兜底规则给的别的模型、同模型的别的 provider），再等就要吃掉给下一层留的预算
//     （至少 1 次尝试 + 10 秒）→ 不等了，直接换下一层；退避序列等完也一样。没有下一层照旧等完整个序列再回 429。并发限流不记熔断、不算额度耗尽。
//   · 兜底那一层过不了激活条件 / 跨模型硬校验时整层跳过，不再被当成"回探"打一遍（17a 的漏洞）。
// 2026-12-17c（最小发布收口计划 docs/2026-12-17-relay-core-routing-17c-minimal-release-plan.md）：只修 P1-01～P1-05。
//   · 正常透传的并发槽由 passThrough 持有到响应流结束 / 客户端断开（不在响应头到达时提前释放）。
//   · Transport.send 的 admitted 回调：最后一次异步准备之后、真正创建 request 之前同步复核夜间硬准入；被拒不计上游尝试，未输出时最多重算一次意图。
//   · 403 并发限流在所有最终透传路径归一成 429 rate_limit_error（x-relay-proxy: concurrent-limit-exhausted）；真正的 403 鉴权不动。
//   · 夜间宽限只认同一 requested 在窗口前确认的实际绑定（actualBinding），不拿别的 requested 的绑定；同一 Session 不串。
//   · 恢复目标（binding.restore，按 requested 隔离）和实际绑定 / 历史来源（fromModel）分开：只有目标真的成功接管（generation / CAS）才清掉；
//     count_tokens 只读；状态文件 v2 的绑定数组多一个可选的第九项，不再写会话顶上的 night。
// 2026-12-17d（上线阻断项最小修复 docs/2026-12-18-relay-core-routing-17d-fast-release-plan.md）：只修入口里的三处，core 模块不变。
//   · forwardPlain：只有真的占到并发槽（acquire 正常返回）才 release；排队满 / 排队超时 / 排队时断开没有槽位，不碰别人的在途计数（计数不会变负）。
//   · 会话绑定 / 恢复目标只在确实拿到有效应答之后才确认（passThrough）：非流式等 HTTP 完整结束（res.complete，之前没有 abort / error / 客户端先断开）；
//     流式等一个被空行完整结束、data 能解析成 type = message_start 的有效事件（end / error 时补 flush 出来的半截事件不算）。只回了 2xx 响应头不算。
//   · handle 的重试预算只数真正发出去的上游请求（sends）：排队、跳过候选、换 key、发送前被准入拒绝都不占次数；重算 / 重试之后每次再发之前都再看一眼总预算。
// 2026-12-17e（P1 修复收口 docs/2026-12-18-relay-core-routing-17e-p1-fix-release-plan.md）：修 17d Review 的四项 P1 和"回探 500 被当成回探成功"；core 改了两个模块（transport、model-router）。
//   · 夜间硬约束只有一份（core/model-router.mjs 的 nightConstraint）：时间窗、允许的 provider、宽限 / 强制截止从编译好的规则里取，ModelRouter 和
//     ProviderRouter.checkAdmission 不再各看各的。routing_rules 里对夜间两条规则只认 enabled / match.timeWindows / action / switch（forceAfterSeconds、
//     graceSeconds、mode），写别的、两条规则的时间窗不一样、改成两个窗口 → 整份配置拒绝（热加载保留上一次有效的那份）。配置文件 / 命令行里显式写了
//     night_providers、里面却没有现在就有的 provider → 启动 / 热加载都拒绝，夜间规则不会因为名字写错而失效；没显式写、也没有叫 opencode 的 provider 的
//     老配置照旧不生效，日志里提示一次。
//   · 统一最终准入（Transport.send 的 admitted，handle 和 forwardPlain 共用一套判断）：所有异步准备之后、创建 HTTP request 之前同步复核 ① 客户端已取消
//     ② 最新的夜间硬约束 ③ 这把 key 还在当前的池子里、还可用 ④ 真实尝试次数没用完 ⑤ 重试时间预算没用完。被拒的不发、不占真实尝试次数：key 那一项是
//     本地重新选 key（这把 key 在这个请求里不再选），夜里那项是重算一次意图（每个请求最多一次），其余回结构化 503 + Retry-After —— 不会无限重新选路。
//   · KeyPool 热加载一致性：key 按稳定 keyId 认；拿到并发槽之后、每次发送前都按当前池子重新找这把 key（排队 / 退避 / 压缩期间池子重载过、这把 key 被删了 /
//     停用了 / 被熔断了 → 不再发）；它专属的写入（冷却 / 限额）只在这把 key 还在当前池子里时写。session-sticky 不变。
//   · 有效应答才确认（passThrough 的 confirm）：回探成功、清限额证据、确认会话绑定 / 恢复目标都在同一个点做 —— 非流式要 2xx 且 HTTP 完整结束，
//     流式要一个完整、合法的 message_start 事件；HTTP 500、只有响应头、半截 SSE 都不算回探成功。
//   · 请求资源生命周期（core/transport.mjs）：预算 release 之后关闭（之后的 add 直接拒绝、不记账、不计数）—— gzip 期间客户端取消时压缩副本不再漏账；
//     代理提前应答而请求体还没收完 → StreamBody.discard：剩下的上传只排空、一块都不留。
//   · 提前应答 + Connection: close（入口的 lingerClose）：请求体没收完就要应答、而这条连接是客户端要求"回完即关"的 → 应答改成 keep-alive 的。Node 对这类
//     连接是应答一写完就关，客户端还在往里写时带着没读走的数据关连接 = 对端复位，这个应答可能丢（本机 Windows 实测：上传 8 MiB 的途中回 401，
//     300 次丢 10 次，17d 同样会丢）；改完 300 / 300 完整。发完的由客户端自己关，发到一半不发的由 upload_idle_timeout_ms 断开。
// 2026-12-17f（17e Review 的两个已复现问题，docs/2026-12-18-relay-core-routing-17f-review-fix-release-plan.md）：改了入口和 core/key-pool.mjs，其余七个 core 模块不变。
//   · 上游的错误原样交回（passThrough 里不读错误体、直接交回的那些状态）：请求体还没收完的时候，同 replyJson / passError 一样走 dropUpload / lingerClose ——
//     剩下的上传只排空、不保留、不记账。17e 只在 passError 那条路上做了：这一条路上请求体还在整份留着（8 MiB 的请求记账涨到 8 MiB），预算被别的在途请求
//     占着的时候会多出一次 Buffer 拒绝，并把已经开始交回的错误应答掐断（客户端只拿到前半段 + ECONNRESET）；Connection: close 的连接也还会被复位弄丢应答。
//   · 这个请求不再选的 key（shunned）：正常选 key、额度错误后的 key 轮换、half-open 回探统一带着这份名单（KeyPool 的 candidates / earliestKey / tryProbe 多一个
//     skip）。17e 只在正常选 key 那一处过滤，同一个请求刚说过"不再用它发送"，转头又拿它回探 / 重发。池里的 key 都被这个请求放弃过 → 它不回探，也不占
//     回探的名额（probing、回探节奏都不动）—— 别的请求照常回探、恢复。
// 2026-12-25c（统一 5 档思考级别 + OpenCode 目录驱动按模型限制与就近映射）：
//   ① FORCE_EFFORTS / bodyEffort / recentOf 扩至 5 档（low / medium / high / xhigh / max），修复 cloudcli ultracode（--effort xhigh）无法识别与强制选择的问题；
//   ② 按规范模型名统一匹配 OpenCode /inference/go/v1/models 的 capabilities.reasoning.effort（go_free 开启复用 GoFreePool，关闭时看板懒加载刷新；支持 model_capabilities.efforts 覆盖，查不到兜底 5 档）；
//   ③ POST ?force=1 按模型限制合法思考级别；强制请求发送前按实际目标模型就近映射（xhigh→max、medium→high），未强制请求保持客户端原样透传；
//   ④ 「会话」tab table.ts 附带 data-efmap，切换强制模型时前端立即同步思考下拉并就近映射（附 toast 提示）。
// 2026-12-25b（强制模型立即切换 + 强制/高优会话并发额度保护与排队提权）：
//   ① entry.force 新增 immediate（默认 false = 安全点切，true = 立即切，持久化省略默认）；POST ?force=1 校验并保存 immediate，会话 tab .fwrap 新增第 4 个下拉 .fi（保持 14 列），
//      开启「立即切」后跨模型在工具循环中也立即切换（仍受上下文/输出/能力硬上限与夜间硬规则约束）；
//   ② 并发触顶溢出保护（isOverflowEligible）：强制了当前模型（哪怕空闲满 5 分钟）或并发优先级设为「优先」的会话，一律不溢出分流到兜底模型（如 glm-5.4），留在目标模型队列里优先等待；
//      高优会话（priority > 0）在并发溢出绑定满 5 分钟后也不再被目标触顶阻塞回切；
//   ③ AdaptiveConcurrency 支持 priorityOf(sid, scopeKey) 与 [-2, 2] 优先级；入口 effectivePriorityOf 为命中强制模型的会话自动 +1 排队优先级（优先+强制=2 > 优先=1 == 普通+强制=1 > 普通=0 > 低优=-1）。
// 2026-12-25a（上游不可达实时区红色提醒 + 60s 轻量 DNS/TCP 探针 + 点击重测）：
//   ① 新增 upstreamHealth 状态跟踪（被动：请求遇 ENOTFOUND/ECONNREFUSED/ETIMEDOUT 等立刻标 down，收到响应头立刻恢复；主动：每 60s 轻量 DNS+TCP 握手探测，夜间跳过 new-api）；
//   ② 看板实时条 .rt-strip 在上游不可达时显示红色告警胶囊（原因 + 排查提示 + 持续分钟，点击 POST ?upstream_check=1 立即重测）；上游详情抽屉同步展示不可达标记与探测 RTT；
//   ③ /__relay_proxy_health 与 ?json=1 透出 upstreamHealth；502 错误文案对常见网络错误附带中文排查提示。
// 2026-12-24i（识别 kimi-k3.2-flash 403/429 "Concurrency limit triggered: ..." 并发限流走重试）：
//   ① core/provider-adapter.mjs：RE.concurrent 与 RE.concLimit 统一覆盖 concurrent / concurrency（如 "Concurrency limit triggered: ..."）及中文并发限流文案；
//   ② 其余 403 处理链路（跨中转分组快切、动态并发队列、退避耗尽归一 429、forwardPlain）自动复用，不冷却 key、不记额度。
// 2026-12-24h（Go 免费模型能力展示 + 不兼容子原因透传 + go-free 兜底链起点）：
//   ① core/go-free-pool.mjs + 入口：summary({ detail: true }).candidates 透出 vision / reasoning / structuredOutput / maxOutput，Go 免费模型表「能力」列显示 看图 / 纯文本 / 看图?、思考、结构化 标签（悬停看最大输出）；
//   ② buildFreeSegment 的 400 go-free-incompatible 透出具体子原因（如 vision / context / output），写进 tr.reason / tr.err 与响应正文，响应头 x-relay-proxy-reject 保持精确 go-free-incompatible；
//   ③ core/config-store.mjs + 入口：允许 fallbacks["go-free"] 作为兜底链起点（go-free-chat 仍仅允许直接调用），当免费池不可用/不兼容或候选均失败时自动转入配置的兜底模型（如 MiniMax-M3.1-Flash）。
// 2026-12-24g（修复 Go 免费池探针连锁死锁 + 单线程 1s 完成间隔 + 探针日志 + 候选排序）：
//   ① core/provider-adapter.mjs：GO_MODEL_429_RE 识别 OpenCode 429 "The inference service is overloaded. Please try again later." 为模型级过载（go-model-429，保留工作区头/配额词/HTML/截断保护）；
//   ② core/go-free-pool.mjs：PROBE_SPACING_MS 调为 1000ms 且改为从目录 GET / 探针完成时刻起严格串行间隔；probe_on_change 下先探 unverified 再探曾失败项，瞬时失败（429/503/timeout/transport-error/delivery-unknown）满 refresh_minutes 允许定时重试；遇到未知工作区 429 跳过剩余 unverified 时按冷却到期+1s 自动补探；探针通过/失败输出脱敏单行日志；不可用免费候选排到 paid/non-chat 前面；
//   ③ 入口：refreshQuotas 多 key 之间串行间隔 1s。
// 2026-12-24f（看板精简美化）：实时监控条 + 可折叠上游详情抽屉 + 设置改为独立 tab + 会话单行 + 手机端适配。
// 2026-12-24e（并发触顶溢出兜底 + 全部设置热加载 + 模型兜底可视化 + 强制模型兜底开关）：
//   ① core/config-store.mjs + 入口：新增热加载 concurrent_overflow_fallback（默认 false）/ concurrent_overflow_idle_minutes（默认 5），
//      并将 model_upstreams / model_providers / idle_timeout_ms / max_concurrent / upstream 全部纳入热加载（差量增删/替换 endpoint，旧连接池待在途归零再 destroy）；
//   ② core/transport.mjs + 入口：AdaptiveConcurrency 新增 isAtCeiling() / shouldOverflow() / noteOverflow()；触顶时新对话或空闲满阈值且安全点的旧对话
//      不排队不熔断原模型、直接溢出兜底（策略 A：空闲满阈值 + 原模型未触顶 + 安全点再回切），进行中热会话保留原模型；
//   ③ core/session-store.mjs + core/model-router.mjs + 会话 tab：entry.force 新增 fallback（默认 true，持久化省略默认）；关闭后同模型换 key 保留，
//      遇到任何跨模型兜底节点（额度耗尽 / 503 / 并发触顶溢出）直接报错返回；
//   ④ 设置对话框新增「模型兜底」可视化编辑器（与高级 JSON 双向同步）+ 并发触顶溢出开关与空闲阈值，移除“需重启代理”提示。
// 2026-12-24c（new-api 精简 4 模型 + 补齐 kimi-k3.2-flash 能力表 + API速率/实际速率改名 + 用量按实际速率 + 默认上限 40/50 + 日志优化）：
//   ① core/model-router.mjs：内置 CAPABILITIES 补齐 kimi-k3.2-flash@new-api（修复安全点切回报 400 跨模型被拒：unknown）；
//   ② core/config-store.mjs + 入口：新增热加载 primary_models（可选，默认 []；配置后强制模型下拉与 forceModels 中 new-api 只列这些模型，直连其他模型照常透传）；
//   ③ deny() 拒单前补填 tr.upstream；MODEL_COLORS 用 kimi-k3.2-flash 替换旧 kimi-k3；
//   ④ 调用 tab 列名「速率 / 真实速率」→「API速率 / 实际速率」；core/telemetry.mjs noteRequest 改传 rec.ms，用量 tab 平均速率改按「实际速率」计算并改名；
//   ⑤ 默认上限：recent_page_count 20 → 40、session_max 100 → 50；
//   ⑥ 24b 线上 15 分钟日志压榨微调：饿态 boostPacesMs 扩至 [800, 1500, 2500, 4000]；allowBoost 保留次数由 >2 降为 >1（消除末次重试 27s 干等）。
// 2026-12-24b（压缩等待与 TTFB：小体超发保队头 + 饱和单探针 + 修 boost 误判 + 惰性校验 + 排队预 gzip）：
//   ① core/transport.mjs：超发挑队跳过公平队头并优先挑最小请求体（bodyBytes），避免大请求反复被踢去上传必败 403；单人大请求（>512 KiB）在饱和态也不踢去超发；
//   ② 双态超发节流与封顶：饿态/恢复期维持 full boost、节流 0.8s→1.5s→2.5s；饱和态（limit≥2 且 confirmed≥limit 且连续超发失败≥1）封顶 1 个探针、节流 2s→4s→6s；
//   ③ 修复 releaseOnLimit 在 boosted=true 但 otherInFlight<limit 时误入超发节流的 bug（回落基准毛刺保护/缩容），并把毛刺暂停从 1s 降到 0.5s；
//   ④ 403 并发重试改为惰性 nextCandidate()（仅接近预算/次数保留线或本地重试耗尽时才校验下一层），消除热路径 JSON 解析与刷屏日志；
//   ⑤ 新增 AdaptiveConcurrency.wouldQueue()，排队前在后台非阻塞预热 preLive.full()+gzipFor()（不改 live/rawBody 引用），命中 gzCache 缩短放行后上传耗时；
//   ⑥ 调用 tab「速率」旁新增「真实速率」列（输出 token ÷ 总耗时 r.ms，含排队/限流重试/上传与首字节等待），纯展示现算，历史记录即刻生效且不改落盘结构。
// 2026-12-24a（压榨并发：探测基准 + 可配超发槽位 + 移除 23b 改留 23c 稳态模式）：
//   ① 新增热加载项 adaptive_concurrency_boost（0–16，默认 2）；adaptive（压榨，默认）把探测基准 limit 与放行上限 limit+boost 拆开，baseProbeMs=8s / maxProbeMs=30s / idleResetMs=120s；
//   ② 超发槽位撞 403 不压低基准、仅对超发带短节流（1.5s→3s→5s，500ms 合并），超发证实真并发 2xx 立刻拉升基准并清节流；低剩余重试（≤2 次）只走安全基准槽；
//   ③ 稳态基准槽抗单次毛刺（10s 内第 2 次才降 1）且连续成功无队列时自动回弹至已证实峰值；
//   ④ smooth 改为 23c 稳态公平排队（移除 23b 策略：fair=true / timerProbe=true / boost=0 / 15s–60s–300s），看板和设置对话框同步显示超发槽位与「放行/基准+超发」。
// 2026-12-23c（公平动态并发 + 短 Retry-After 防 Claude CLI 停机 + 设置页切换新旧限流策略）：
//   ① 修复 23b 线上 120s 排队超时返回 Retry-After: 120 导致 Claude CLI/SDK 停机的 bug（adaptive-timeout 固定回短 Retry-After ≤ 5s，并保留会话原排队 t0 信用 30s）；
//   ② 新增 probeTimer 定时上探（队列非空且当前在途已确认 2xx 满 probeIntervalMs 即触发），避免长流独占时卡死在 limit=1；baseProbeMs 调为 15s、maxProbeMs 调为 60s；
//   ③ 动态并发改为按会话公平排队（无在途槽会话优先，再按带半衰期忙时惩罚的 t0 排序）；canQuickSwitch 保留 modelSlot 不再提前释放；modelSlot 提升到循环外防泄漏；
//   ④ 排队超时前写入 pool key/group，避免看板误显示“客户端自带 / 无”；
//   ⑤ 新增 concurrent_limit_mode（adaptive / smooth / legacy）与 adaptive_queue_timeout_s（1–600，默认 90）热加载设置项，在「设置 → New API」提供三种限流策略切换：公平排队（23c）、稳态少错（23b）、传统换 key 退避（22e）。
// 2026-12-23b（修复 23a 线上抓到的两个 AIMD 上探时序细节）：① _canProbeUp 改用 now - max(lastLimitAt, lastChangeAt) >= probeIntervalMs，防止上探确认后 1s 内连探 1→2→3；② releaseOnLimit 接收 probedUp，避免先结束的普通请求清掉 probingUp 后漏翻倍上探退避间隔。
// 2026-12-23a（动态并发控制 AIMD + EAF 排队，修复 kimi 并发限流雪崩与 sticky 抖动）：
//   ① 按 provider|model 维护 AdaptiveConcurrency（未限流不介入、零开销）；撞 403/429 并发限流后立即收紧到真实在途数并按最早到达时间 t0 排队放行；
//      持续成功满 20s 且 ≥ max(2, limit) 小步上探（<12 加 1，≥12 加 2），仅真并发 2xx（confirmed > prevLimit）算确认；连续 5 分钟无限流或探至 32 确认后自动解除；
//      在途归零且队列非空时启用共享 pauseUntil 退避门控（防 0ms 乒乓）。② 并发限流临时换 key 改为非 sticky 的 KeyPool.pickAlternate()（最多 1 次，且不再改写 sticky hold 或刷“不可用了”日志），
//      配合 3s 共享软繁忙提示 rgBusyUntil 优先避开刚限流的中转分组。③ 修复 403-concurrent 在 sends === maxAttempts 时仍白睡退避再报 429 的 bug。④ 健康检查/看板透出 adaptiveConcurrency，POST ?reset=1 一并清空。
// 2027-01-01a（上游 /v1/messages 的 413 → 400 prompt is too long 触发客户端自动压缩）：公司 new-api 前 Istio/Envoy 网关限制请求体线上字节 ≤ 10 MiB（relay-hub 默认 gzip 压缩后按压缩字节计），
// 超限回 413 纯文本 Payload Too Large；Claude Code 收到 413 只显示 Request too large 不自动压缩。现在非免费池的 /v1/messages 上游 413 由 provider-adapter.promptTooLongFor413 生成
// 400 + invalid_request_error + 精确 message（N = 模型 context_window + 1，未知窗口回退 200000），CC 实测会走 Reactive Compact 压缩后自动重发且自带防循环；上游只打 1 次、不换 key 不换模型；
// 代理自己的 max_request_bytes 413、count_tokens 的 413、普通 400 均保持原契约不变。响应头 x-relay-proxy-upstream-status: 413 / x-relay-proxy-rewrite: 413-to-prompt-too-long，看板 reason/err 写明来源。
// 2027-01-02a（看板延迟与中转损耗可视：浏览器→服务平均 RTT + 首字节三段分解 + 客户端上行网速）：
//   ① 页头「版本」旁新增「浏览器延迟」pill：每次页面加载与每次数据刷新（load 完成）后，经 GET /__dashboard?ping=1 做 1 次热身 + 3 次正式取样求平均往返延迟（不轮询、不实时），
//      ?ping=1 走原 Basic Auth，立即回 11 字节 {"ok":true}，不算 recentData、不读写盘、不碰上游；show() 重绘 head 后自动回填上次结果，不会闪回。
//   ② 「首字节」拆成严格相加 = ttfb 的三段：pre（到达代理 → 首次真实创建上游请求：含客户端上传/路由/排队/gzip）+ rty（首次发出 → 末次发出的重试/换 key 段）
//      + uph（末次发出 → 上游响应头开始应答：含 relay→上游网络与模型 prefill），并记 cw（动态并发排队累计 ms）；传输层在 request() 创建处打点，noteRecent 用减法补齐 rty 保证三段和恒等于 ttfb。
//   ③ 「调用」tab 首字节列悬停显示本次分段与客户端上行网速（kb*8.192/read Mbps），表上方加汇总条（均值分解、排队+重试均值、按总字节÷总时长加权的客户端上行 Mbps）。
//      注意：服务端无法直接测出 Claude CLI 的纯网络 RTT（应用层看不到 TCP ACK，且公网入口经 frp/nginx 转发，本机 socket 是对端本地连接）——浏览器延迟走同一入口可作 RTT 参考。
// 2026-12-22e（纯展示：模型名右边显示思考级别）：「调用」tab 每条记录的模型名右边加一个小标签显示这次请求的思考级别（会话强制的用强制的值并高亮，没强制的读客户端 output_config.effort）；
// 「会话」tab 模型名右边也显示（优先当前强制思考，否则最近一次请求的思考级别）。只在请求结束时用 Buffer.lastIndexOf 读一次，不在热路径解析整份 JSON。不改路由 / 重试 / 选 key。
// 2026-12-24d（Claude CLI Session ID 展示 + 会话并发优先级 + 强制模型加入 go-free）：① 展示原始 x-claude-code-session-id（前 8 位，悬停全量、点击复制完整 36 位 UUID），保留内部 12 位摘要兼容历史会话/备注/强制/接口；② 「会话」tab 增加「优先级」列（优先 > 普通 > 低优），POST ?priority=1 落盘并即时作用于动态并发排队（含超发槽）；③ go_free.enabled 时「强制模型」加入 OpenCode 逻辑模型 go-free。
// 2026-12-22d（403 并发限流也跨中转分组立即换 key）：线上 18:40 实测发现 new-api 对 kimi 并发限流有时回的是 HTTP 403（正文同样是 "concurrent request limit"），
// 22c 只接管了 429，403 仍走老分支（只按 WAITS 退避 75s，且 sticky 下反复落在少数组盯着的 key 上，耗尽后 concurrent429）。现在 403 并发也在本请求内先换到
// 非空 relayGroup 且不同的可用 key（避开本请求刚限流的 key）立即重试；没有跨组可换的 key 时原样走老的 403 退避 / 让给下一层 / concurrent-limit-exhausted 归一，旧契约不变。
// 2026-12-22c（强制思考级别 + 429 并发限流自动重试）：① 会话可强制思考级别（force.effort ∈ low/medium/high/max，POST ?force=1 多收 effort，
// 「会话」tab 最后一列多一个思考下拉框）：发给上游的请求体写 output_config.effort（thinking 非 adaptive 的改成 adaptive），不再走第一块流式快路径；
// ② HTTP 429 且报文是并发数限流（如 kimi-k3.2-flash 的 "You've reached your concurrent request limit"）→ classifyError 归 concurrent（reason 带 429），
//    入口先换别的 key（优先换中转分组不同的 key，本次请求内短时避开刚 429 的 key）立即重试，没有别的 key 再按 retry_waits_ms 退避重试；不熔断 key、不记额度限制、
//    不因它切到兜底模型；重试预算 / 次数用完回上游 429 原文并补 Retry-After（交给 Claude Code 原生 429 重试），不丢请求。
// 2026-12-22b（费用保留 2 位小数、会话上限默认 100）：用量 tab 金额 usd 改为 2 位小数；DEFAULTS.session_max 10000 -> 100（session_ttl_minutes 默认仍是 4320 = 3 天）。
// 2026-12-22a（"最小时长"到点换 key）：只改了 core/key-pool.mjs 的 choose()，入口只动版本号和这段注释，其余模块不变。
//   · key_pick = "sticky"（设置里叫"最小时长"）下不再认会话绑定。Claude Code 的请求成功一次就有会话绑定，而 17a 起 KeyPool.choose() 不管 KEY_PICK 都优先
//     返回绑定着的那把 key —— 所以"最小时长"的会话实际和"会话粘住"一样一直用同一把 key，key_hold_seconds 到了也不换（一把 key 连用好几个小时的来源）。
//     现在 sticky 下每条请求都按 组权重 → 组里此刻盯着的那把 来，用满 key_hold_seconds 之后来的第一条请求换下一把；盯着的被熔断立即换（16e 的设计，没变）。
//   · "会话粘住"（session-sticky，默认）不变。会话绑定照常记（记录 / 页面 / 夜间恢复用它），只是 sticky 下不参与选 key；热加载在两种策略之间切换后，下一条请求就按新策略来。
//   18) 对话能力 /api/llm/**（2026-12-29a 从 xiaofan-home-hub 迁入，见 core/chat-*.mjs 十个模块）：
//      POST /api/llm/chat（SSE：meta → context* → thinking* → delta* → done | error；流开始前失败回 HTTP 200 JSON {code:2,msg,data:null}）、
//      GET /api/llm/chats（最近 200 个会话）、GET /api/llm/chats/{id}（全部原始消息）、DELETE /api/llm/chats/{id}（连同摘要/索引删除）。
//      鉴权用 Bearer 凭证（在 keys ∪ allow 里，同 /v1/messages 的 clientKeyAllowed），不带 Basic Auth。会话与上下文在 SQLite（chat.db_file，
//      默认入口同目录 data/relay-chat.sqlite）持久化；上下文预算、滚动摘要压缩（V1）、关键词召回（V2）与小凡原实现同一套契约。
//      模型候选与全部上下文参数在 relay-proxy.config.json 的 chat 段（chat.models / chat.context，热加载）；chat.models 默认 [{model:"go-free-chat",...}]，
//      请求里的 providerIndex 选 chat.models 的第几个（只试它不切）；上游调用走本机回环 /v1/messages 复用代理选路与 key 池。
// =====================================================================================================================
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCli, validateConfig, validateGoFreeConfig, validateUpstreamWeights, validateUpstreamSchedules, validateExtraGroupWeights, validateExtraGroupNotes, validateGroupSchedules, validateKeyWeights, validateKeySchedules, validateScheduleSwitches, ConfigStore, readPoolConfig, writeFileAtomic, hasOwn, DEFAULTS, HOT_KEYS, GO_FREE_DEFAULTS } from './core/config-store.mjs';
import { ALL_DAYS, normalizeDays, compileWindows, inScheduledWindow, inScheduledWindows, canon, parseModelRef, formatModelRef, legacyWindow, ModelRegistry, ModelRouter, builtinRules, compileRules, nightConstraint, capOverrides, historyNeeds, estimateContext, validateSwitch, inspectHistory, CAPABILITIES, FLASH, GLM, FORCE_EFFORTS, normalizeEfforts, mapEffort } from './core/model-router.mjs';
import { ProviderRouter } from './core/provider-router.mjs';
import { KeyPool, NO_KEY, coolUntil, safeGroupName, pairKey } from './core/key-pool.mjs';
import { SessionStore, noteText } from './core/session-store.mjs';
import { Transport, AdaptiveConcurrency, StreamBody, TransportError, CLIENT_ABORTED, NET_RETRYABLE, ERR_MAX, makeEndpoint } from './core/transport.mjs';
import { MODEL_HEAD, bodyModel, swapModel, applyEffort, bodyEffort, parseRequest, classifyError, promptTooLongFor413, classifyGoFailure, parseRetryAfterMs, quotaMsg, logError, makeRedactor, UsageTracker, normalizeUsage, sseDecoder, streamOutcome, getAdapter, RE } from './core/provider-adapter.mjs';
import { Telemetry, STATE_V, OTHER, useZone } from './core/telemetry.mjs';
import { isFreeAlias, GO_CHAT_ALIAS } from './core/config-store.mjs';
import { isRetiredModel, usesGoProxy, GoFreePool, GO_FREE_ALIAS, GO_PROVIDER, isTrustedGoBaseUrl, extractCatalogEfforts, parseCatalog, CATALOG_MAX_BYTES } from './core/go-free-pool.mjs';
import { validateChatConfig } from './core/chat-config.mjs';
import { ChatStore } from './core/chat-store.mjs';
import { Compactor } from './core/chat-compactor.mjs';
import { RecallService } from './core/chat-recall.mjs';
import { ChatService, ChatInputError } from './core/chat-service.mjs';
import { createChatHttpHandler } from './core/chat-http.mjs';
import { createModelCaller } from './core/chat-upstream.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfgPath = path.join(__dirname, 'relay-proxy.config.json');
const BUILD = '2027-01-02a';
const START = new Date();
const PRIMARY = 'new-api';                                // 主站（New API）的 provider 名
const UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

// ---- 启动：读配置、建连接池和 key 池、编译规则 ----
// 端口 / 监听地址 / 日志路径在这里读一次；2026-12-24e 起所有设置项（含 model_upstreams / model_providers / idle_timeout_ms / max_concurrent / upstream）都支持热加载。
const cli = parseCli(process.argv.slice(2));              // 命令行覆盖项：热加载配置文件后要重新套用
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); // 配置文件原样 + 命令行覆盖
if (!isObj(cfg)) throw Error('配置文件里不是一个 JSON 对象');
for (const [k, v] of Object.entries(cli)) cfg[k] = v;
const PORT = cfg.port ?? 6015;
const HOST = cfg.host ?? '127.0.0.1';                     // 只绑回环，绝不暴露到外网
const config = new ConfigStore({ file: cfgPath, cli, log: () => {} });
let IDLE_MS = cfg.idle_timeout_ms ?? 600000;              // 上游 socket 空闲超时：防挂死请求永久占用并发槽（可热加载）
let MAXC = Number(cfg.max_concurrent ?? 3) > 0 ? Number(cfg.max_concurrent ?? 3) : Infinity;   // 同时打到主站的请求数上限；0 = 不限制（可热加载）

// ---- /api/llm/** 对话能力（2026-12-29a 从 xiaofan-home-hub 迁入 relay-hub）----
// 会话、原始消息、滚动摘要、召回倒排索引存在 relay-hub 本机 SQLite（node:sqlite，单文件）里；上游模型调用走本机回环
// 请求 relay-hub 自己的 /v1/messages（go-free-chat 等），免费池 / key 池 / 兜底 / 并发整形全部复用代理自身选路。
// 对外契约与旧 hub 一致（Bearer 凭证取 keys ∪ allow，SSE meta/context/thinking/delta/done/error，非 SSE 错误 JSON code=2）。
// chat.*（除正在占用的旧 db 文件句柄）随配置热加载；chat.db_file 改了会关旧库重开新库。
let chatStore = null, chatStoreFile = '', chatService = null, chatHttp = null;
const loopbackChatKey = () => {
  // 内部回环调 /v1/messages 出示池子 / 许可名单里的当前凭证（不记日志）；池子热加载换 key 后自动跟着换
  const allow = primary?.pool?.allow || [];
  if (allow.length && allow[0]) return allow[0];
  const keys = primary?.pool?.KEYS || [];
  for (const k of keys) if (k && k.key) return k.key;
  return '';
};
const needChatService = () => {
  if (!chatService || !SNAP?.chat?.enabled) throw new ChatInputError('聊天服务未启用');
  return chatService;
};
const chatServiceProxy = {
  stream: (a, l) => needChatService().stream(a, l),
  listChats: () => needChatService().listChats(),
  messages: id => needChatService().messages(id),
  deleteChat: id => needChatService().deleteChat(id),
  cancelActiveTurn: id => chatService?.cancelActiveTurn(id),
};
chatHttp = createChatHttpHandler({ service: chatServiceProxy, isAuthorized: req => clientKeyAllowed(req), build: BUILD, log });

function syncChatRuntime(chatCfg) {
  if (!chatCfg || !chatCfg.enabled) return;
  if (chatStore && chatStoreFile === chatCfg.dbFile) return;   // 同一个 SQLite 文件：直接复用，配置由 settingsProvider 读 SNAP.chat 实时生效
  try {
    if (chatService) chatService.close();
    if (chatStore) chatStore.close();
    const store = new ChatStore(chatCfg.dbFile);
    const callModel = createModelCaller({ port: PORT, getApiKey: loopbackChatKey });
    const compactor = new Compactor({ store, callModel, log });
    const recall = new RecallService({ store, settingsProvider: () => SNAP.chat, log });
    chatService = new ChatService({ store, compactor, recall, callModel, settingsProvider: () => SNAP.chat, log });
    chatStore = store;
    chatStoreFile = chatCfg.dbFile;
    log(`对话能力已就绪（存储 ${chatStoreFile}，候选模型 ${chatCfg.models.map(m => m.model).join(',')}）`);
  } catch (e) {
    chatStore = null; chatStoreFile = ''; chatService = null;
    log('对话存储初始化失败（/api/llm/** 暂不可用）：' + (e && e.message));
  }
}

// 日志默认写在脚本目录；如果脚本目录在同步盘上（如 D:\home\.app），用配置里的 log_file 指到同步目录之外
const logFile = cfg.log_file ? path.resolve(cfg.log_file) : path.join(__dirname, 'relay-proxy.log');
// 写入串行化，磁盘慢时合并相邻日志。待写缓存有上限，不让日志拖住转发。
let logPending = '', logWriting = false, logSize = null;
function log(msg) {
  if (logPending.length >= 262144) return;
  logPending += new Date().toISOString() + ' ' + msg + '\n';
  if (!logWriting) void flushLogs();
}
async function flushLogs() {
  logWriting = true;
  try {
    if (logSize === null) {
      await fs.promises.mkdir(path.dirname(logFile), { recursive: true });
      logSize = (await fs.promises.stat(logFile).catch(() => null))?.size || 0;
    }
    while (logPending) {
      if (logSize > 1048576) {
        await fs.promises.rename(logFile, logFile + '.old').catch(() => fs.promises.truncate(logFile));
        logSize = 0;
      }
      const batch = logPending;
      logPending = '';
      await fs.promises.appendFile(logFile, batch);
      logSize += Buffer.byteLength(batch);
    }
  } catch { logSize = null; logPending = ''; }
  finally { logWriting = false; }
}
config.log = log;

// model_upstreams 这份配置重启以后起不起得来：名字、令牌文件、models、base_url、key 池文件读不读得了、模型不重复、兜底链不跨上游、会话分流要求 glm-5.4 走主站。
// c = 合并以后的那份完整配置。启动时和设置页保存时共用（热加载不查它：这两项要重启才生效）
function checkModelUpstreams(c) {
  const models = new Map();                               // 归一后的模型名 → 配了它的上游（同一个模型配给几个上游，必须在 model_providers 里明确写出顺序）
  const ups = isObj(c.model_upstreams) ? c.model_upstreams : {}, mp = isObj(c.model_providers) ? c.model_providers : {};
  for (const [name, spec] of Object.entries(ups)) {
    const why = s => Error('model_upstreams.' + name + '：' + s);
    if (name === PRIMARY || !/^[a-z0-9_-]+$/i.test(name)) throw why('名字只能用字母、数字、_ 和 -，也不能叫 ' + PRIMARY);
    if (!isObj(spec) || (!spec.token_file && !spec.key_pool_file)) throw why('要带 token_file（或 key_pool_file）');
    if (!Array.isArray(spec.models) || !spec.models.length) throw why('models 至少要写一个模型');
    if (!spec.key_pool_file && (typeof spec.token_file !== 'string' || !spec.token_file.trim())) throw why('token_file 要是令牌文件的路径');
    let d = null;
    try { d = makeEndpoint(name, spec.base_url, spec.max_concurrent); } catch { throw why('base_url 不合法（要 http / https 的地址，不带账号、口令、查询参数）'); }
    try { new KeyPool({ providerId: name, isPrimary: false }).load(readPoolConfig(spec), null); }   // 和 refreshPool 一样的读法；内容不合法的（JSON 坏了、没有 key、组名带 /）在这里抛出来
    catch { throw why('key 池 / 令牌文件读不了或者内容不合法（' + (spec.key_pool_file || spec.token_file) + '）'); }
    d.agent.destroy();                                    // 只检查：建出来的连接池马上销毁
    if (spec.adapter_id !== undefined && spec.adapter_id !== 'anthropic') throw why('adapter_id 现在只能是 anthropic');
    for (const id of spec.models) {
      const m = canon(id);
      if (!m) throw why('models 里有空的模型名');
      if (isFreeAlias(m)) throw why('不能把保留别名 go-free 写进 models');
      if ((models.get(m) || []).includes(name)) throw why('模型 ' + m + ' 重复了（归一以后同名，比如 glm-5.4 和 glm-5.4[1m]）');
      models.set(m, [...(models.get(m) || []), name]);
    }
    if (isObj(spec.wire_models)) {
      for (const [wk, wv] of Object.entries(spec.wire_models)) {
        if (isFreeAlias(canon(wk)) || isFreeAlias(canon(wv))) throw why('不能把保留别名 go-free 写进 wire_models');
      }
    }
  }
  for (const [m, names] of models) if (names.length > 1) {   // 同一个模型配给了几个上游：必须用 model_providers 写明顺序，否则当作写错了
    const order = mp[m];
    if (!Array.isArray(order) || order.length !== names.length || !names.every(n => order.includes(n))) throw Error('模型 ' + m + ' 配给了多个上游（' + names.join('、') + '）：要在 model_providers 里写明它们的顺序，如 "' + m + '": ["' + names.join('", "') + '"]');
  }
  for (const [m, list] of Object.entries(mp)) {
    if (isFreeAlias(canon(m))) throw Error('model_providers.' + m + '：不能配置保留别名 go-free');
    if (!Array.isArray(list) || !list.length || list.some(p => typeof p !== 'string' || (p !== PRIMARY && !ups[p]))) throw Error('model_providers.' + m + '：要是由 provider 名组成的非空数组（' + PRIMARY + ' 或 model_upstreams 里的名字）');
  }
  const gf = isObj(c.go_free) ? c.go_free : null;
  if (gf?.enabled) {
    const goSpec = ups[GO_PROVIDER];
    if (!goSpec) throw Error('go_free.enabled：必须先配置 model_upstreams.' + GO_PROVIDER);
    if (!isTrustedGoBaseUrl(goSpec.base_url)) throw Error('go_free.enabled：model_upstreams.' + GO_PROVIDER + '.base_url 必须是可信的 OpenCode Go 端点');
  }
  const pinnedSet = new Set(Array.isArray(gf?.pinned_ids) ? gf.pinned_ids.map(x => canon(x)) : []);
  for (const pid of pinnedSet) {
    if (Object.hasOwn(CAPABILITIES, pid) || models.has(pid) || Object.keys(mp).some(k => canon(k) === pid)) {
      throw Error('go_free.pinned_ids：' + pid + ' 与静态路由模型冲突');
    }
  }
  if (isObj(c.fallbacks)) for (const [src, chain] of Object.entries(c.fallbacks)) {
    const srcRef = parseModelRef(src);
    if (srcRef.model === GO_CHAT_ALIAS) throw Error('fallbacks.' + src + '：go-free-chat 只允许直接调用');
    if (srcRef.provider && srcRef.provider !== PRIMARY && !Object.hasOwn(ups, srcRef.provider)) throw Error('fallbacks.' + src + '：没有配置叫 ' + srcRef.provider + ' 的上游');
    const targets = [chain].flat();
    for (const id of targets) {
      const ref = parseModelRef(id);
      if (ref.model !== GO_FREE_ALIAS && pinnedSet.has(ref.model)) throw Error('fallbacks.' + src + '：不能把点名免费 ID ' + ref.model + ' 作为兜底节点');
      if (ref.provider && ref.provider !== PRIMARY && !Object.hasOwn(ups, ref.provider)) throw Error('fallbacks.' + src + '：目标 ' + id + ' 引用了未配置的上游 ' + ref.provider);
    }
  }
  if (Array.isArray(c.schedule_switches)) for (let i = 0; i < c.schedule_switches.length; i++) {
    const it = c.schedule_switches[i];
    if (!isObj(it)) continue;
    for (const f of ['from_provider', 'to_provider']) {
      const p = String(it[f] ?? '').trim();
      if (p && p !== PRIMARY && !Object.hasOwn(ups, p)) throw Error(`schedule_switches[${i}].${f}：没有配置叫 ${p} 的上游`);
    }
  }
  if (c.claude_session_routing && models.get(GLM) && !(mp[GLM] || []).includes(PRIMARY)) throw Error('glm-5.4 被配到了专用上游：会话分流要求它走主站（New API）。去掉 model_upstreams 里的 glm-5.4，或者关掉会话分流（claude_session_routing = false）');
}
function registryFor(c) {                                 // 逻辑模型 → provider 的登记处（2026-12-24e 起 model_upstreams / model_providers / model_capabilities 全部支持热加载）
  const ups = isObj(c.model_upstreams) ? c.model_upstreams : {}, mp = isObj(c.model_providers) ? c.model_providers : {};
  return new ModelRegistry({ primaryId: PRIMARY, upstreams: ups, modelProviders: mp, overrides: capOverrides(c.model_capabilities) });
}
let GEN = 0;
// 原始配置（已套上命令行覆盖）→ 不可变的一份快照。启动、热加载、设置页保存三处都走这里；任何一项不合法都抛错，调用方保留旧的
function compile(c, reg = registryFor(c)) {
  const n = validateConfig(c);
  const fb = Object.create(null);
  for (const [k, v] of Object.entries(n.fallbacks)) { const r = parseModelRef(k); fb[formatModelRef(r.model, r.provider)] = v; }
  // 有效兜底链（2026-12-16f，"强制模型"用）：支持 model@provider 键
  const chains = Object.create(null);
  for (const chain of Object.values(fb)) chain.forEach((m, i) => { const ref = parseModelRef(m), k = formatModelRef(ref.model, ref.provider); if (ref.model === GO_FREE_ALIAS) return; if (!(k in chains)) chains[k] = chain.slice(i + 1); });
  Object.assign(chains, fb);
  if (n.go_free.proxy_models.length && typeof http.setGlobalProxyFromEnv !== 'function') throw Error('go_free.proxy_models 需要支持 proxyEnv 的 Node.js（安智使用 Node 24.22）');
  if (n.go_free.enabled) {
    if (!reg.hasProvider(GO_PROVIDER)) throw Error('go_free.enabled：启动时未配置 model_upstreams.' + GO_PROVIDER);
    const goBase = reg.providers.get(GO_PROVIDER)?.spec?.base_url;
    if (!isTrustedGoBaseUrl(goBase)) throw Error('go_free.enabled：启动生效的 ' + GO_PROVIDER + ' base_url 不是可信的 OpenCode Go 端点');
  }
  if (n.go_free.subscription_fallback && (!reg.hasProvider(GO_PROVIDER) || !reg.providersOf(n.go_free.subscription_fallback).includes(GO_PROVIDER))) {
    throw Error('go_free.subscription_fallback：' + n.go_free.subscription_fallback + ' 必须已在启动生效的 ' + GO_PROVIDER + ' 模型清单中');
  }
  for (const pid of n.go_free.pinned_ids) {
    const pc = canon(pid);
    if (reg.known(pc) || Object.hasOwn(fb, pc) || Object.values(fb).some(ch => ch.some(x => parseModelRef(x).model === pc))) {
      throw Error('go_free.pinned_ids：' + pid + ' 与静态路由或兜底链冲突');
    }
  }
  const nightWindow = legacyWindow(n.night_opencode_from, n.night_opencode_to);
  const nightProviders = n.night_providers.filter(p => reg.hasProvider(p));   // 没有叫这些名字的 provider 时夜间规则不生效
  // 2026-12-17e：night_providers 在配置文件 / 命令行里显式写了、里面却没有现在就有的 provider（名字写错了，或者新加的 provider 还没重启）→ 整份拒绝，
  // 不能悄悄把名单滤空、让夜间规则"不生效"。夜间规则明确关着的时候不拦（本来就不生效）
  const unknownNight = c.night_providers === undefined || c.night_providers === null ? [] : n.night_providers.filter(p => !reg.hasProvider(p));
  if (unknownNight.length && n.night_opencode_enabled) throw Error('invalid night_providers（没有叫这些名字的 provider：' + unknownNight.join('、') + '）。夜间规则不会因为名单写错而失效：名字要是现在就有的 provider（新加的要重启代理之后才认），或者把 night_opencode_enabled 明确设成 false');
  const nightModel = canon(n.night_model || reg.providers.get(nightProviders[0])?.spec?.models?.[0] || FLASH);
  // 夜间的强制截止只有一个值：routing_rules 里显式写了 night-limit / night-switch 的 switch.forceAfterSeconds（旧写法 graceSeconds）就以它为准、两条夜间规则都用它；
  // 两条都写了而且不一样 = 配置冲突，整份拒绝；都没写 = 旧的 night_switch_grace_seconds
  const nightForce = id => { const o = (Array.isArray(n.routing_rules) ? n.routing_rules : []).find(r => r && isObj(r) && r.id === id); if (!o || !isObj(o.switch)) return undefined; return o.switch.forceAfterSeconds !== undefined ? o.switch.forceAfterSeconds : o.switch.graceSeconds; };
  const forceLimit = nightForce('night-limit'), forceSwitch = nightForce('night-switch');
  if (forceLimit !== undefined && forceSwitch !== undefined && forceLimit !== forceSwitch) throw Error('routing_rules：night-limit 和 night-switch 的 switch.forceAfterSeconds 写得不一样（' + forceLimit + ' 和 ' + forceSwitch + '）。夜间的强制截止只能有一个值：两条写成一样，或者只改其中一条');
  const grace = forceSwitch !== undefined ? forceSwitch : forceLimit !== undefined ? forceLimit : n.night_switch_grace_seconds;
  const rules = compileRules(builtinRules(n, { nightWindow, nightDays: n.night_opencode_days, nightProviders, nightModel, grace, scheduleSwitches: n.schedule_switches, allProviders: [...reg.providers.keys()] }), n.routing_rules, reg);
  if (!Number.isInteger(grace) || grace < 0 || grace > 600) throw Error('routing_rules：夜间规则的 switch.forceAfterSeconds 要是 0 ~ 600 之间的整数（夜间必须有一个硬截止，不接受 null）');
  const peakRule = rules.intent.find(r => r.id === 'weekday-peak');   // 高峰分流的空闲门槛以规则里的为准：routing_rules 里显式写了 weekday-peak 的 switch.idleMinutes 就盖过旧的 claude_session_idle_minutes   // 旧字段只在这里编译一次；routing_rules 按 id 归并覆盖
  // 夜间硬约束只从编译后的 night-limit 规则里读（2026-12-17e）：规则评估和发送前的准入复核（ProviderRouter.checkAdmission）用的是同一份时间窗 / provider / 截止
  const night = nightConstraint(rules, n.routing_rules, { window: nightWindow, days: n.night_opencode_days, providers: nightProviders, model: nightModel, graceMs: grace * 1000, forceAfterSeconds: grace, hm: [n.night_opencode_from, n.night_opencode_to] });
  if (n.night_opencode_enabled && !night.on && !nightProviders.length) n.warnings.push('夜间规则开着，但没有叫 ' + n.night_providers.join('、') + ' 的 provider，夜间规则不生效（night_providers 没写时默认找叫 opencode 的 model_upstreams；新加的 provider 要重启代理之后才认）');   // 没有显式写 night_providers、也没有这个 provider 的老配置：照旧不生效，但说一声
  const compiledUpstreamSchedules = {};
  for (const [p, sc] of Object.entries(n.upstream_schedules || {})) {
    compiledUpstreamSchedules[p] = { enabled: sc.enabled, windows: compileWindows(sc.windows, 'upstream_schedules.' + p) };
  }
  const restrictConstraints = [];
  for (const item of n.schedule_switches || []) {
    if (!item.enabled || !item.restrict_source || !item.from_provider) continue;
    restrictConstraints.push({
      id: item.id,
      blockedProvider: item.from_provider,
      toModel: item.to_model,
      toProvider: item.to_provider,
      windows: compileWindows(item.windows, 'schedule_switches.' + item.id),
      graceMs: (item.switch_mode === 'immediate' ? 0 : item.max_wait_seconds) * 1000,
    });
  }
  return {
    generation: ++GEN, raw: n, warnings: n.warnings,
    routerOn: n.claude_session_routing, forceOn: n.claude_session_force, idleMinutes: peakRule ? peakRule.switch.idleMinutes ?? 0 : n.claude_session_idle_minutes, policy: n.model_switch_policy,
    fallbacks: fb, chains, rules, PRIMARY_MODELS: n.primary_models || [], PRIMARY_MODEL_SET: new Set((n.primary_models || []).map(canon)),
    night,                                                   // { on, window, days, providers, model, graceMs, forceAfterSeconds, hm }：规则没启用时是旧字段那一份（给页面显示）+ on = false
    restrictConstraints,
    upstreamWeights: n.upstream_weights || {},
    upstreamSchedules: compiledUpstreamSchedules,
    upstreamSchedulesRaw: n.upstream_schedules || {},
    extraGroupWeights: n.extra_group_weights || {},
    extraGroupNotes: n.extra_group_notes || {},
    groupSchedules: n.group_schedules || {},
    keyWeights: n.key_weights || {},
    keySchedules: n.key_schedules || {},
    scheduleSwitches: n.schedule_switches || [],
    REFRESH_S: n.recent_refresh_s, RECENT_MAX: n.recent_page_count, RECENT_USER: n.recent_page_user, RECENT_HASH: n.recent_page_pass_sha256,
    SESSION_MAX: n.session_max, SESSION_TTL_MS: n.session_ttl_minutes * 60000,
    FB_PATTERN: n.FB_PATTERN, KEY_PATTERN: n.KEY_PATTERN, FB_COOLDOWN_MS: n.fallback_cooldown_ms, WAITS: n.retry_waits_ms,
    fallbackForce: new Set(n.fallback_force.map(canon)),
    KEY_PROBES: n.key_probes_per_level, KEY_PROBE_BUDGET_MS: n.key_probe_budget_ms, PROBE_MS: Math.max(1000, n.fallback_probe_ms),
    GZIP_LEVEL: n.upstream_gzip_level, GZIP_MIN: n.upstream_gzip_min_bytes, STREAM: n.upstream_stream, KEY_PICK: n.key_pick, KEY_HOLD_MS: n.key_hold_seconds * 1000,
    CONC_MODE: n.concurrent_limit_mode, CONC_QUEUE_TIMEOUT_MS: n.adaptive_queue_timeout_s * 1000, CONC_BOOST: n.adaptive_concurrency_boost,
    CONC_OVERFLOW: n.concurrent_overflow_fallback, CONC_OVERFLOW_IDLE_MIN: n.concurrent_overflow_idle_minutes, concOverflowIdleMs: n.concurrent_overflow_idle_minutes * 60000,
    CONC_OVERFLOW_FORCE: n.concurrent_overflow_force_fallback, CONC_OVERFLOW_WAIT_S: n.concurrent_overflow_wait_s, CONC_OVERFLOW_WAIT_MS: n.concurrent_overflow_wait_s * 1000,
    IDLE_MS: n.idle_timeout_ms, MAXC: n.max_concurrent > 0 ? n.max_concurrent : Infinity, UPSTREAM: n.upstream || cfg.upstream,
    modelUpstreams: n.model_upstreams, modelProviders: n.model_providers,
    limits: { maxRequestBytes: n.max_request_bytes, maxBufferedBytes: n.max_buffered_bytes, maxQueued: n.max_queued, queueTimeoutMs: n.queue_timeout_ms, uploadIdleTimeoutMs: n.upload_idle_timeout_ms },
    retry: { budgetMs: n.retry_budget_ms, maxAttempts: n.max_attempts, jitter: n.retry_jitter, finalRetryAfterS: n.final_retry_after_s },
    PERSIST: { file: n.persist_file, everyMs: n.persist_interval_s * 1000 },
    goFree: n.go_free,
    chat: validateChatConfig(c.chat, { defaultDbFile: path.join(__dirname, 'data', 'relay-chat.sqlite') }),
  };
}
// 一份完整的配置能不能用：热加载校验 + model_upstreams 校验。只检查、不动任何全局状态；不合法就抛错（错误文字给页面看）
function checkConfig(c) {
  try {
    validateConfig(c);
    checkModelUpstreams(c);
    compile(c);
  } catch (e) { throw Error(/^invalid fallback_error_pattern|^invalid key_error_pattern/.test(e.message) ? e.message + '。可以在设置的"路由配置"里改回来' : '有一项不合法：' + e.message); }
}

// ---- 模块组装 ----
const transport = new Transport({ log, idleMs: IDLE_MS });
// 独立连接池。只代理 OpenCode 的指定模型，目录、额度及其他上游始终使用原连接池。
let goProxyAgent;
// Go 对没有会话标识的普通订阅请求也会返回 MissingSessionID。只在发往 Go 时补，并在重试时复用。
function ensureGoSession(headers, tr) {
  if (!headers['x-claude-code-session-id'] && !headers['x-opencode-session']) {
    headers['x-opencode-session'] = tr.goSession ||= crypto.randomUUID();
  }
}
function agentFor(dest, model, wireModel) {
  if (dest.name !== GO_PROVIDER || !SNAP.goFree.proxy_models.length ||
      (!usesGoProxy(SNAP.goFree, model) && !usesGoProxy(SNAP.goFree, canon(wireModel)))) return undefined;
  if (!isTrustedGoBaseUrl(dest.url.href)) throw Error('代理模型需要可信的 OpenCode Go 端点');
  return goProxyAgent ||= new dest.transport.Agent({ keepAlive: true, maxSockets: dest.sockets,
    proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:1080' } });
}
const store = new SessionStore({ primaryId: PRIMARY });
const sessions = store.map;                               // 页面和健康检查直接读这一份（键 = 会话 ID 的 sha256；顺序 = 最久没活动 → 最近）
const notes = store.notes;                                // 会话备注：12 位会话摘要 → { text, at }
const seenNames = new Set();                              // 请求体里见过的模型名原文。最多 200 个；跟着落盘（状态文件的 models）
let redact = makeRedactor([]);                            // 日志 / 页面 / 状态文件的脱敏：池子重新加载后重做（认得池子里真实的 key 值）
const tele = new Telemetry({ redact: s => redact(s), primaryName: PRIMARY });
const RECENT = tele.RECENT;
const modelRouter = new ModelRouter({ registry: null });
const providerRouter = new ProviderRouter({ registry: null, getSnapshot: () => SNAP });
let goFreePool = null;
const GO_EFFORT_TTL_MS = 60 * 60e3, GO_EFFORT_RETRY_MS = 5 * 60e3;
const goEffortCache = { map: new Map(), models: [], at: 0, nextTry: 0, busy: false };
const nestedFreeStatusFn = b => goFreePool?.nestedFreeStatus(b);
let SNAP = null;                                          // 此刻生效的配置快照（不可变；热加载整份替换，进行中的请求继续用它开始时那一份）
let HOT = null;                                           // key 池每一步都要用的几个参数（指向当前快照里的值）
let RECENT_MAX = 40, RECENT_USER = '', RECENT_HASH = '', REFRESH_S = 10;   // 页面拼 HTML 时直接读的几个值（和 SNAP 里的相同）
const FLASH_PROVIDER = 'zhipu', FLASH_MODEL = 'glm-4-flash';
function flashTarget() {
  if (!SNAP.goFree?.enabled || SNAP.goFree.deny?.some(id => canon(id) === FLASH_MODEL)) return null;
  const dest = transport.endpoint(FLASH_PROVIDER);
  if (dest?.spec?.base_url !== 'https://open.bigmodel.cn/api/anthropic' || !dest.pool?.KEYS.length) return null;
  const target = registry.target(FLASH_MODEL, FLASH_PROVIDER);
  return target?.wireModel === FLASH_MODEL && target.adapterId === 'anthropic' ? target : null;
}
function plainChat(h, body) {
  const text = content => typeof content === 'string' ||
    (Array.isArray(content) && content.every(block => block?.type === 'text' && typeof block.text === 'string'));
  return h?.ok && h.safe && body.messages.every(m => (m.role === 'user' || m.role === 'assistant' || m.role === 'system') && text(m.content)) &&
    (body.system == null || text(body.system)) && !body.container && !body.tool_choice && !h.tools && !h.toolChoice && !h.toolUse && !h.toolResult &&
    !h.mcp && !h.toolRef && !h.thinking && !h.signed && !h.redacted && !h.images &&
    !h.documents && (!body?.thinking || h.thinkingOff) && !body?.mcp_servers?.length;
}
let primary = transport.addEndpoint(PRIMARY, cfg.upstream, cfg.max_concurrent);   // 主站 New API
primary.spec = cfg;
const effectivePriorityOf = (sid, scopeKey = '') => {
  const base = store.priorityOf(sid);
  if (!SNAP.forceOn || !sid) return base;
  const f = store.forceOf(sid);
  if (!f) return base;
  const sep = scopeKey.indexOf('|');
  const scopeModel = sep >= 0 ? scopeKey.slice(sep + 1) : scopeKey;
  const forcedMatch = !scopeKey || scopeModel === f.model;
  return forcedMatch ? 3 + base : base;
};
const adaptive = new AdaptiveConcurrency({ now: () => Date.now(), log, priorityOf: effectivePriorityOf });
const rgBusyUntil = new Map();                            // 2026-12-23a：共享 3 秒软繁忙提示（provider|model|relayGroup → 到期毫秒），只用来优先挑没刚撞限流的中转分组，不熔断
let UP = primary.url;
const upstreams = [primary];                              // 页面和健康检查按这个顺序列各上游（主站永远排第一）
checkModelUpstreams(cfg);
for (const [name, spec] of Object.entries(cfg.model_upstreams || {})) { const d = transport.addEndpoint(name, spec.base_url, name === FLASH_PROVIDER ? 1 : spec.max_concurrent); d.spec = spec; upstreams.push(d); }
const PERSIST = { file: '', everyMs: 60000, dirty: false, savedAt: 0, savedBuild: '', bytes: 0, saves: 0, loadedAt: 0, loadedBuild: '', error: '' };   // dirty = 上次保存之后又有新记录；savedAt / loadedAt = 时间戳（0 = 还没有）
const pools = new Map();                                  // provider 名 → 此刻的那一份 key 池
const keyInfo = new Map();                                // key → { group, models, at }：这个 key 在中转那边的分组和能用的模型清单（见 probeKeys）
const newPool = dest => new KeyPool({ providerId: dest.name, isPrimary: dest === primary, log, hot: () => HOT, chainOf: src => SNAP.chains[src] || [], keyInfoOf: k => keyInfo.get(k), models: dest.spec?.models || null });
const poolOf = providerId => pools.get(providerId) || primary.pool;   // 此刻的那一份池子（在途请求晚到的错误记到"同一把真实 key"上，不碰新池里别的 key）
function rebuildRedactor() {
  redact = makeRedactor(upstreams.flatMap(d => d.pool ? [...d.pool.KEYS.map(k => ({ key: k.key, label: k.label })), ...d.pool.allow.map((key, i) => ({ key, label: `(备用${i + 1}…${key.slice(-4)})` }))] : []));
}
// key 池：keys.json { "group_weights": { "a": 70, "b": 30 }, "group_notes": {…}, "keys": [ { "key": "sk-…", "group": "a", "weight": 5, "account": "可选" }, … ], "allow": ["sk-…"], "disabled_groups": {…} }，改完 2 秒内热加载。
//   group / group_weights = 两级分担：先在"对这个模型还有可用 key 的组"之间按组权重平滑加权轮询（a:b = 7:3），某个组的 key 都不可用时它自动退出，流量全落到其它组。
//   weight = 组内权重：组里有带 weight 的就按平滑加权轮询分，都没有 weight 就按顺序轮询；不写 weight 的 key 只在同组带 weight 的都不可用时才用（备用）。
//   account = 这个 key 属于哪个账户（同一账户的多个 key 共用一份额度，不当成额外的额度）。
// 重新加载以稳定 ID 合并：还存在的 key 的熔断 / 绑定 / 学到的分组都保留，删掉的 key 立即不可选。日志 / 健康检查 / 响应头里只出现"序号(末 4 位)"，不出现 key 本身。
function refreshPool(dest) {
  if (!dest.spec?.key_pool_file && !dest.spec?.token_file) { dest.pool ??= newPool(dest).load({}, null); pools.set(dest.name, dest.pool); return; }
  const file = dest.spec.key_pool_file || dest.spec.token_file;
  try {
    const stat = fs.statSync(file), version = stat.mtimeMs + '/' + stat.size;
    if (version === dest.version) return;
    const pool = newPool(dest).load(readPoolConfig(dest.spec), dest.pool || null);   // token_file（一行令牌）在 ConfigStore.readPoolConfig 里归一成只有一把 key 的池
    if (SNAP) applyResourceControlsToPool(dest.name, pool, SNAP);
    dest.pool = pool; pools.set(dest.name, pool); dest.version = version; dest.failed = false; dest.nextCheck = 0;
    log(dest.name + ' key 池已加载：' + pool.KEYS.length + ' 个 key，组权重 ' + JSON.stringify(pool.GROUP_WEIGHTS) + '；组备注 ' + JSON.stringify(pool.GROUP_NOTES) + '；备用凭证 ' + pool.allow.length + ' 个');
    if (dest === primary) scheduleKeyInfo();
    if (dest.name === GO_PROVIDER) { goEffortCache.nextTry = 0; if (goFreePool) goFreePool.onKeysChange(); }
    rebuildRedactor();
  } catch (e) {
    if (!dest.pool && dest !== primary) throw Error('cannot open pool for ' + dest.name);
    dest.pool ??= newPool(dest).load({}, null);
    pools.set(dest.name, dest.pool);
    if (!dest.failed) log(dest.name + ' key 池读取失败，沿用现有池 ' + (e.code || 'invalid config'));
    dest.failed = true;
  }
}
const warned = new Set();                                 // 只提示一次的几句话（旧写法 random、管理端点没配口令）
// 2026-12-24e：差量热同步所有上游 endpoint 与连接池（新增建池、改 URL 优雅替换并待在途归零后销毁旧 Agent、删上游优雅回收、改上限立即生效）
function syncUpstreams(next, { first = false } = {}) {
  IDLE_MS = next.IDLE_MS; MAXC = next.MAXC;
  if (first) return;
  const prevPrimary = primary.spec || {};
  const nextUpUrl = new URL(next.UPSTREAM).href;
  if (nextUpUrl !== primary.url.href) {
    const oldP = primary;
    primary = transport.replaceEndpoint(PRIMARY, next.UPSTREAM, MAXC);
    primary.pool = oldP.pool; primary.version = oldP.version;
    UP = primary.url;
  } else {
    transport.updateEndpointLimit(primary, MAXC);
  }
  primary.spec = next.raw;
  if ((next.raw.key_pool_file || '') !== (prevPrimary.key_pool_file || '')) { primary.version = ''; }
  refreshPool(primary);
  const oldByName = new Map(upstreams.slice(1).map(d => [d.name, d]));
  const nextList = [primary];
  let goChanged = false;
  for (const [name, spec] of Object.entries(next.modelUpstreams || {})) {
    const effMax = name === FLASH_PROVIDER ? 1 : spec.max_concurrent;
    const old = oldByName.get(name);
    if (!old) {
      const d = transport.addEndpoint(name, spec.base_url, effMax);
      d.spec = spec;
      refreshPool(d);
      nextList.push(d);
      if (name === GO_PROVIDER) goChanged = true;
    } else {
      oldByName.delete(name);
      const prevSpec = old.spec || {};
      const urlChanged = new URL(spec.base_url).href !== old.url.href;
      const d = urlChanged ? transport.replaceEndpoint(name, spec.base_url, effMax) : old;
      if (urlChanged) {
        d.pool = old.pool; d.version = old.version;
        if (name === GO_PROVIDER) { goProxyAgent = null; goChanged = true; }
      } else {
        transport.updateEndpointLimit(d, effMax);
        if (name === GO_PROVIDER && (prevSpec.max_concurrent ?? 0) !== (spec.max_concurrent ?? 0)) goProxyAgent = null;
      }
      d.spec = spec;
      if (d.pool) d.pool.specModels = spec.models || null;
      if ((spec.key_pool_file || spec.token_file) !== (prevSpec.key_pool_file || prevSpec.token_file)) d.version = '';
      refreshPool(d);
      nextList.push(d);
    }
  }
  for (const [name] of oldByName) {
    transport.removeEndpoint(name);
    pools.delete(name);
    upstreamHealth.delete(name);
    if (name === GO_PROVIDER) { goProxyAgent = null; goChanged = true; }
  }
  for (const d of nextList) {
    const prev = d === primary ? prevPrimary : oldByName.get(d.name)?.spec;
    const prevUrl = prev ? (d === primary ? prev.upstream : prev.base_url) : '';
    if (prevUrl && new URL(prevUrl).href !== d.url.href) upstreamHealth.delete(d.name);
  }
  upstreams.splice(0, upstreams.length, ...nextList);
  rebuildRedactor();
  if (goChanged) { goEffortCache.nextTry = 0; if (goFreePool) goFreePool.onKeysChange(); }
}
function applyResourceControlsToPool(name, pool, snap = SNAP) {
  if (!pool || !snap) return;
  pool.setResourceControls({
    upstreamWeight: hasOwn(snap.upstreamWeights || {}, name) ? snap.upstreamWeights[name] : 1,
    upstreamSchedule: snap.upstreamSchedulesRaw?.[name] || null,
    extraGroupWeights: snap.extraGroupWeights || {},
    extraGroupNotes: snap.extraGroupNotes || {},
    groupSchedules: snap.groupSchedules || {},
    keyWeights: snap.keyWeights || {},
    keySchedules: snap.keySchedules || {},
  });
}
function syncResourceControls(snap = SNAP) {
  for (const d of upstreams) if (d.pool) applyResourceControlsToPool(d.name, d.pool, snap);
}
// 换上新的快照（整份替换），再按"实际改了什么"只失效受影响的那部分状态
function applyConfig(next, reg, { first = false } = {}) {
  const prev = SNAP;
  registry = reg; modelRouter.registry = reg; providerRouter.registry = reg; SNAP = next;
  HOT = { KEY_PICK: next.KEY_PICK, KEY_HOLD_MS: next.KEY_HOLD_MS, PROBE_MS: next.PROBE_MS, KEY_PROBES: next.KEY_PROBES, KEY_PROBE_BUDGET_MS: next.KEY_PROBE_BUDGET_MS, FB_COOLDOWN_MS: next.FB_COOLDOWN_MS };
  syncUpstreams(next, { first });
  syncResourceControls(next);
  if (next.CONC_MODE !== 'legacy') adaptive.setMode(next.CONC_MODE, { boost: next.CONC_BOOST });
  modelRouter.setSnapshot(next);
  transport.update({ limits: next.limits, gzip: { level: next.GZIP_LEVEL, minBytes: next.GZIP_MIN }, idleMs: IDLE_MS });
  store.setLimits({ max: next.SESSION_MAX, ttlMs: next.SESSION_TTL_MS });
  tele.recentMax = next.RECENT_MAX; RECENT_MAX = next.RECENT_MAX; RECENT_USER = next.RECENT_USER; RECENT_HASH = next.RECENT_HASH; REFRESH_S = next.REFRESH_S;
  if (RECENT.length > RECENT_MAX) RECENT.splice(0, RECENT.length - RECENT_MAX);
  store.sweep();                                          // 上限调小了：多出来的会话马上淘汰（最久没活动的先走；强制了模型的最后走）
  if (next.PERSIST.file !== PERSIST.file) {
    PERSIST.file = next.PERSIST.file; PERSIST.savedAt = 0; PERSIST.dirty = RECENT.length > 0 || sessions.size > 0 || notes.size > 0 || seenNames.size > 0 || tele.touched;
    const goBase = PERSIST.file ? path.dirname(PERSIST.file) : path.dirname(cfgPath);
    const goDir = path.join(goBase, `go-free-${PORT}`);
    if (goFreePool && goFreePool.stateDir !== goDir) goFreePool.setStateDir(goDir);
  }   // 手里有数据才要写；空着起步的不写空文件   // 刚打开或换了文件：新文件里还没有手里的数据，下一秒就写过去（不受"离上次保存的间隔"限制）；关掉就不再写（文件留着）
  PERSIST.everyMs = next.PERSIST.everyMs;
  for (const w of next.warnings) if (!warned.has(w)) { warned.add(w); log('提示：' + w); }
  if (goFreePool) goFreePool.onConfigChange(next.goFree);
  if (!RECENT_USER || !RECENT_HASH) { if (!warned.has('admin')) { warned.add('admin'); log('管理端点没有配置口令（recent_page_user / recent_page_pass_sha256）：health / recent 等一律关闭，不对外提供。要用的话在配置里补上这两项（热加载）'); } }
  else warned.delete('admin');
  syncChatRuntime(next.chat);
  if (!first) invalidate(prev, next);
}
let registry = null;                                      // 逻辑模型 → provider（启动时按 model_upstreams 建；model_capabilities 热加载时重建）
// 热加载以后只动"确实受这次改动影响"的状态：改 UI、备注、刷新间隔、夜间开关、会话参数都不清熔断；两份错误匹配变了 = 分类口径变了 → 全部重来；兜底链变了 → 只重排那几个模型
function invalidate(prev, next) {
  if (!prev) return;
  if (prev.CONC_MODE !== next.CONC_MODE && next.CONC_MODE === 'legacy') { adaptive.reset(); rgBusyUntil.clear(); }
  if (prev.KEY_PATTERN.source !== next.KEY_PATTERN.source || prev.FB_PATTERN.source !== next.FB_PATTERN.source) { for (const p of pools.values()) p.reset(); return; }
  if (JSON.stringify(prev.fallbacks) === JSON.stringify(next.fallbacks)) return;
  const touched = [];
  for (const n of new Set([...Object.keys(prev.fallbacks), ...Object.keys(next.fallbacks)])) {
    if (JSON.stringify(prev.fallbacks[n]) === JSON.stringify(next.fallbacks[n])) continue;
    touched.push(parseModelRef(n).model);
    for (const m of [...(prev.fallbacks[n] || []), ...(next.fallbacks[n] || [])]) touched.push(parseModelRef(m).model);
  }
  for (const p of pools.values()) p.reset(touched);
}
function hotReload() {                                    // 返回 true = 内存里的配置已经是文件里最新的一份；false = 文件里的配置不合法，仍用旧的（文件没再改之前一直如实报告"没生效"）
  return config.poll(c => {
    validateConfig(c);
    checkModelUpstreams(c);
    const reg = registryFor(c), next = compile(c, reg);   // 先全部算完、都合法了才换：任何一项不合法都在这里抛出，这时内存里的配置一样都还没动
    applyConfig(next, reg);
    log(`配置已热加载 policy=${next.policy} sessionIdle=${next.idleMinutes}min fallbacks=${JSON.stringify(next.fallbacks)} cooldown=${next.FB_COOLDOWN_MS}ms waits=${next.WAITS.join('/')} keyProbes=${next.KEY_PROBES}/${next.KEY_PROBE_BUDGET_MS}ms probe=${next.PROBE_MS}ms gzip=${next.GZIP_LEVEL ? `level ${next.GZIP_LEVEL}（≥ ${next.GZIP_MIN} 字节）` : 'off'} stream=${next.STREAM ? 'on' : 'off'} persist=${PERSIST.file ? `${PERSIST.file}（有变化时每 ${PERSIST.everyMs / 1000} 秒存）` : 'off'} keyPick=${next.KEY_PICK}${next.KEY_PICK === 'sticky' ? `（每个组盯住一个 key 用满 ${next.KEY_HOLD_MS / 1000} 秒再换）` : ''} concMode=${next.CONC_MODE}${next.CONC_MODE === 'adaptive' ? `(+${next.CONC_BOOST}/${next.CONC_QUEUE_TIMEOUT_MS / 1000}s)` : next.CONC_MODE === 'smooth' ? `(${next.CONC_QUEUE_TIMEOUT_MS / 1000}s)` : ''}${next.CONC_OVERFLOW ? ` overflow=${next.CONC_OVERFLOW_IDLE_MIN}m` : ''}${next.CONC_OVERFLOW_FORCE ? ` forceOverflow=${next.CONC_OVERFLOW_WAIT_S}s` : ''}${next.forceOn ? '' : ' 强制模型=关'}${next.routerOn ? '' : ' 会话分流=关'} refresh=${next.REFRESH_S}s night=${next.night.on ? `夜间规则 ${nightLabel()}` : '夜间规则=关'} sessions=${next.SESSION_MAX}/${next.SESSION_TTL_MS / 60000}min upstreams=${Object.keys(next.modelUpstreams || {}).join(',') || '-'}`);
  });
}
for (const d of upstreams) refreshPool(d);
{ const reg = registryFor(cfg); applyConfig(compile(cfg, reg), reg, { first: true }); rebuildRedactor(); }
{
  const goStateBase = PERSIST.file ? path.dirname(PERSIST.file) : path.dirname(cfgPath);
  const goStateDir = path.join(goStateBase, `go-free-${PORT}`);
  goFreePool = new GoFreePool({
    agentFor,
    transport,
    getGoEndpoint: () => transport.endpoint(GO_PROVIDER),
    getPool: () => pools.get(GO_PROVIDER) || null,
    getConfig: () => SNAP?.goFree || GO_FREE_DEFAULTS,
    isAdmitted: () => providerRouter.checkAdmission({ providerId: GO_PROVIDER, logicalModel: '' }, null).ok,
    stateDir: goStateDir,
    log,
    build: BUILD,
    staticKnown: id => registry.known(id) || Object.hasOwn(SNAP?.fallbacks || {}, id) || Object.values(SNAP?.fallbacks || {}).some(ch => ch.some(x => canon(x) === id)),
    isGoStatic: id => registry.dedicated(id) && registry.providersOf(id).includes(GO_PROVIDER),
  });
}
setInterval(() => { hotReload(); for (const dest of upstreams) refreshPool(dest); }, 2000).unref();
setInterval(() => store.sweep(), 60000).unref();          // 会话：每 60 秒扫一遍过期 / 超出上限的
const DAY_NAMES = Object.freeze({ 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 0: '日' });
function daysLabel(days) {
  if (!Array.isArray(days) || !days.length || days.length >= 7) return '';
  const k = days.join(',');
  if (k === '1,2,3,4,5') return '工作日 ';
  if (k === '6,0') return '周末 ';
  return '周' + days.map(d => DAY_NAMES[d]).join('、') + ' ';
}
const nightLabel = () => daysLabel(SNAP.night.days) + (SNAP.night.window.from === SNAP.night.window.to ? '全天' : SNAP.night.hm[0] + '–' + SNAP.night.hm[1]);   // "23:00–08:59" 或 "工作日 23:00–08:59"
const nightActive = (now = Date.now()) => modelRouter.nightActive(now);

// ---- 每个 key 在中转那边的分组和它能用的模型清单：只给查询页面看，不参与选 key ----
// 池子加载完在后台逐个问一遍（每个 key 两个不产生 token 消耗的小请求，一个问完再问下一个，不给中转添并发）：
//   ① 拿一个不存在的模型名发一个最小的 /v1/messages，503 的报文里带着分组名（「分组 X 下模型 …」/「under group X」）；令牌限定了模型范围时这一步是 403，分组读不到；
//   ② GET /v1/models 就是这个令牌能用的模型清单。
// 结果按 key 本身记（不按下标），只放内存；过了 6 小时在下一轮检查时重问。连不上中转问不到的每 5 分钟重试，别的 key 都是新的、不会再发请求。
// 每个小请求发出去之前都过一遍夜间准入（和转发是同一个检查）：夜间规则生效时不问主站，已经问到的照旧显示。失败只影响页面显示，不影响转发。
const KEY_INFO_TTL_MS = 6 * 3600e3, KEY_INFO_RETRY_MS = 5 * 60e3, KEY_INFO_BODY = '{"model":"no-such-model-probe","max_tokens":1,"messages":[{"role":"user","content":"hi"}]}';
let keyInfoBusy = false, keyInfoAgain = false;
const primaryAdmitted = () => providerRouter.checkAdmission({ providerId: PRIMARY, logicalModel: '' }, null).ok;   // 主站此刻能不能发（夜间白名单）
async function probeKeys() {
  if (keyInfoBusy) { keyInfoAgain = true; return; }       // 上一轮还没问完（池子又加载了）：等它结束再补一轮
  keyInfoBusy = true;
  try {
    for (const k of primary.pool.KEYS) {                        // 信息按 key 记：问的过程中池子重新加载、排序变了都没关系
      const old = keyInfo.get(k.key);
      if (old && Date.now() - old.at < KEY_INFO_TTL_MS) continue;
      if (!primary.pool.isKeyActive(k, Date.now())) continue;
      if (!primaryAdmitted()) break;                           // 夜间：不问主站。时段过了，下一次定时接着问
      const ask = (path, body) => transport.requestSmall(primary, { method: body ? 'POST' : 'GET', path, body,
        headers: { authorization: 'Bearer ' + k.key, 'x-api-key': k.key, 'anthropic-version': '2023-06-01', 'x-relay-proxy-probe': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, admitted: primaryAdmitted });
      const info = { group: '', models: null, at: 0 };
      const g = await ask('/v1/messages', KEY_INFO_BODY), gm = g && !g.blocked && /分组\s*(\S+?)\s*下模型|under\s+group\s+(\S+)/i.exec(g.text);
      if (gm) info.group = gm[1] || gm[2];
      const m = await ask('/v1/models');
      try { if (m && !m.blocked && m.status === 200) info.models = JSON.parse(m.text).data.slice(0, 100).map(x => String(x.id)); } catch { /* 没拿到清单就只显示分组 */ }
      if (info.group || info.models) { info.at = Date.now(); keyInfo.set(k.key, info); }   // 两个都没拿到（中转连不上）不记，下一轮再试
    }
  } finally { keyInfoBusy = false; if (keyInfoAgain) { keyInfoAgain = false; probeKeys().catch(() => {}); } }
}
function scheduleKeyInfo() { setTimeout(() => probeKeys().catch(() => {}), 20).unref(); }   // 等这一轮加载落定（同步盘一次保存可能连着触发几次加载）
setInterval(scheduleKeyInfo, KEY_INFO_RETRY_MS).unref();

// ---- 上游连通性监测（2026-12-25a）：被动即时告警 + 每 60s 轻量 DNS+TCP 探针（不耗 API 额度，夜间严守准入跳过 new-api）----
const UPSTREAM_PROBE_MS = 60e3, UPSTREAM_PROBE_TIMEOUT_MS = 3000;
const UPSTREAM_NET_ERRS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE']);
const upstreamHealth = new Map();
const upstreamName = id => id === 'new-api' ? 'New API' : id === 'opencode' ? 'OpenCode' : id === FLASH_PROVIDER ? '智谱 Flash' : esc(id);
const upstreamErrHint = (name, code) => {
  const c = String(code || '').toUpperCase();
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return name === PRIMARY ? '域名无法解析，请检查内网/VPN' : '域名无法解析，请检查网络/DNS';
  if (c === 'ECONNREFUSED') return '连接被拒绝，请检查上游服务';
  if (c === 'ETIMEDOUT' || /TIMEOUT/.test(c)) return '连接超时，请检查网络/VPN';
  if (c === 'EHOSTUNREACH' || c === 'ENETUNREACH') return '网络不可达，请检查内网/VPN';
  return '连接失败，请检查网络或上游';
};
const upstreamErrSuffix = (name, code) => code && UPSTREAM_NET_ERRS.has(String(code).toUpperCase()) ? ` (${upstreamErrHint(name, code)})` : '';
function noteUpstreamOk(name, rttMs = null, source = 'traffic') {
  const now = Date.now(), cur = upstreamHealth.get(name);
  if (cur && cur.state === 'ok' && rttMs === null) { cur.checkedAt = now; return; }
  const wasDown = cur?.state === 'down';
  upstreamHealth.set(name, { state: 'ok', code: '', hint: '', rttMs: Number.isFinite(rttMs) ? Math.max(0, Math.round(rttMs)) : (cur?.rttMs ?? null), checkedAt: now, since: cur?.state === 'ok' ? cur.since : now, failCount: 0, source });
  if (wasDown) log(`上游已恢复连通 [${name}]（${Number.isFinite(rttMs) ? rttMs + 'ms，' : ''}来源 ${source}）`);
}
function noteUpstreamDown(name, code, source = 'traffic') {
  const now = Date.now(), cur = upstreamHealth.get(name);
  const norm = String(code || 'ERROR').trim().slice(0, 40) || 'ERROR';
  const hint = upstreamErrHint(name, norm);
  const wasDown = cur?.state === 'down';
  upstreamHealth.set(name, { state: 'down', code: norm, hint, rttMs: null, checkedAt: now, since: wasDown ? cur.since : now, failCount: (wasDown ? cur.failCount : 0) + 1, source });
  if (!wasDown || cur.code !== norm) log(`上游不可达 [${name}] ${norm}（${hint}，来源 ${source}）`);
}
function probeTcpEndpoint(url, timeoutMs = UPSTREAM_PROBE_TIMEOUT_MS) {
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const host = url.hostname;
  return new Promise(resolve => {
    let settled = false, sock = null, timer = null;
    const t0 = Date.now();
    const finish = r => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sock) { try { sock.destroy(); } catch { /* ignore */ } }
      resolve(r);
    };
    timer = setTimeout(() => finish({ ok: false, code: 'ETIMEDOUT' }), timeoutMs);
    timer.unref?.();
    dns.promises.lookup(host).then(({ address }) => {
      if (settled) return;
      sock = net.createConnection({ host: address, port });
      sock.once('connect', () => finish({ ok: true, rttMs: Date.now() - t0 }));
      sock.once('error', e => finish({ ok: false, code: e?.code || 'ERROR' }));
      sock.setTimeout(Math.max(100, timeoutMs - (Date.now() - t0)), () => finish({ ok: false, code: 'ETIMEDOUT' }));
    }).catch(e => finish({ ok: false, code: e?.code || 'ENOTFOUND' }));
  });
}
async function probeOneUpstream(dest, { confirmRetry = true } = {}) {
  if (!dest) return { skipped: true };
  if (dest.name === PRIMARY && !primaryAdmitted()) return { skipped: true };
  let r = await probeTcpEndpoint(dest.url);
  if (!r.ok && confirmRetry && upstreamHealth.get(dest.name)?.state !== 'down') {
    await new Promise(res => setTimeout(res, 800));
    if (dest.name === PRIMARY && !primaryAdmitted()) return { skipped: true };
    r = await probeTcpEndpoint(dest.url);
  }
  if (r.ok) noteUpstreamOk(dest.name, r.rttMs, 'probe');
  else noteUpstreamDown(dest.name, r.code, 'probe');
  return r;
}
let upstreamProbeBusy = null;
function probeUpstreams({ force = false } = {}) {
  if (upstreamProbeBusy) return upstreamProbeBusy;
  upstreamProbeBusy = (async () => {
    try {
      await Promise.all([...upstreams].map(d => probeOneUpstream(d, { confirmRetry: !force })));
    } finally { upstreamProbeBusy = null; }
    return upstreamHealthList();
  })();
  return upstreamProbeBusy;
}
function upstreamHealthList() {
  return upstreams.map(d => {
    const h = upstreamHealth.get(d.name);
    return { name: d.name, label: d.name === PRIMARY ? 'New API' : d.name === 'opencode' ? 'OpenCode' : d.name === FLASH_PROVIDER ? '智谱 Flash' : d.name,
      state: h?.state || 'unknown', ok: h ? h.state === 'ok' : null, code: h?.code || '', hint: h?.hint || '',
      rttMs: h?.rttMs ?? null, checkedAt: h?.checkedAt || 0, since: h?.since || 0, failCount: h?.failCount || 0, source: h?.source || '' };
  });
}
setTimeout(() => { probeUpstreams().catch(() => {}); }, 1500).unref();
setInterval(() => { probeUpstreams().catch(() => {}); }, UPSTREAM_PROBE_MS).unref();

function presentedKey(req) {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x) return x.trim();
  const a = req.headers.authorization;
  const m = /^Bearer\s+(.+)$/i.exec(typeof a === 'string' ? a : '');
  return m ? m[1].trim() : '';
}
// 常量时间比较，避免按字符逐位短路
function secretEq(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  if (A.length !== B.length) return false;
  let d = 0;
  for (let i = 0; i < A.length; i++) d |= A[i] ^ B[i];
  return d === 0;
}
// 只有客户端出示的凭证在 keys ∪ allow 里才由池子接管（入口在公网上，不能变成"谁来都能用池里的 key"）
function clientKeyAllowed(req) {
  const p = presentedKey(req);
  if (!p) return false;
  for (const k of primary.pool.KEYS) if (secretEq(p, k.key)) return true;
  for (const k of primary.pool.allow) if (secretEq(p, k)) return true;
  return false;
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
// 管理端点的鉴权（health、recent、json / ajax / settings、force、note、save、reset 都走它）：Basic Auth，用户名 = recent_page_user、口令的 sha256("用户名:口令") = recent_page_pass_sha256。
// 没有"本机直连不用口令"这回事（Host 头是客户端说了算的）；没配口令 = 管理端点关闭。
function adminAllowed(req) {
  if (!RECENT_USER || !RECENT_HASH) return false;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  const plain = Buffer.from(m[1], 'base64').toString('utf8'), i = plain.indexOf(':');
  return i > 0 && secretEq(plain.slice(0, i), RECENT_USER) && secretEq(sha256(plain), RECENT_HASH);
}
const kbOf = n => (n >= 102400 ? Math.round(n / 1024) : Math.round(n / 102.4) / 10);   // 字节数 → KB：大了取整，小的留一位小数（不然几百字节会显示成 0）
const mins = ms => `${Math.round(ms / 60e3)} 分钟`;
const perfTag = tr => (tr && tr.model ? ` body=${Math.round((tr.bytes || 0) / 1024)}KB${tr.gzBytes ? `(gz ${kbOf(tr.gzBytes)}KB)` : ''}${tr.stream ? ' 边收边发' : ''} read=${tr.readMs || 0}ms ttfb=${tr.headAt ? tr.headAt - tr.t0 : 0}ms` : '');
const GLM_BACK = 'GLM 全池限额，回到 Flash';              // 16h ～ 17a 的说明文字：绑在 GLM 上的会话、GLM 全池限额时那一条回到 Flash 的记录（2026-12-17b 起不再产生；只留着认旧版本的页面 JSON / 状态文件 —— 靠它认出这个会话还绑在 GLM 上）


// ---- 实时并发（页面图例里那一栏）：按实际发送的尝试计数。只在查询时聚合，重试退避、排队和后台探测不占用计数 ----
const active = new Set();
const scoped = (name, id) => name === PRIMARY ? id : name + '/' + id;
function concurrency() {
  const models = Object.create(null), keys = Object.create(null), ups = Object.create(null);
  for (const tr of active) {
    const model = tr.via || tr.model, key = scoped(tr.upstream, tr.key || '自带凭证');
    models[model] = (models[model] || 0) + 1;
    keys[key] = (keys[key] || 0) + 1;
    ups[tr.upstream] = (ups[tr.upstream] || 0) + 1;
  }
  return { models, keys, upstreams: ups };
}
const FORCE_LIST_MAX = 60;                                // 下拉框里最多列几项
const forceNameOk = m => typeof m === 'string' && !isRetiredModel(m) && m.length > 0 && m.length <= 120 && !/[\s"\\\x00-\x1f\x7f]/.test(m);   // 像个模型名：非空、没有空白 / 控制字符 / 引号 / 反斜杠（要原样写进 JSON 的字符串值里）、不超过 120 个字符
const fbOpenNow = () => Object.assign({}, ...upstreams.map(d => poolOf(d.name).fbOpenNow()));   // 各源模型此刻的走法（健康检查的 fallbackOpen、页面模型状态）
const modelExhausted = (m, now) => poolOf(PRIMARY).modelExhausted(canon(m), now);             // 主站全池对这个模型都有仍然有效的限额证据
function chainOrder() {                                   // 模型的固定顺序：兜底链上的按"源模型、它的兜底模型"排（链长的主力链在前）
  const order = [];
  for (const [src, ch] of [...Object.entries(SNAP.fallbacks)].sort((a, b) => b[1].length - a[1].length)) for (const n of [src, ...ch]) { const c = canon(n); if (!order.includes(c)) order.push(c); }
  return order;
}
function effortsForModel(model, viaProvider = '') {
  const m = canon(model);
  if (!m) return FORCE_EFFORTS.slice();
  const p = viaProvider || (m === GO_FREE_ALIAS ? GO_PROVIDER : (registry.providersOf(m)[0] || PRIMARY));
  const cap = registry.caps(m, p);
  if (Array.isArray(cap.efforts) && cap.efforts.length) return cap.efforts.slice();
  const oc = SNAP.goFree?.enabled ? goFreePool?.effortsFor(m) : (goEffortCache.map.get(m) || null);
  if (Array.isArray(oc) && oc.length) return oc.slice();
  return FORCE_EFFORTS.slice();
}
function forceModelList() {                               // 能强制成哪些模型和各自的走法，常用的排在前面 → [{ model, as, via, chain, efforts }]（没截断；页面和 POST 认前 FORCE_LIST_MAX 项）
  // 同一个归一名字有几种写法的各算一项（glm-5.4、glm-5.4[1m]），归一名字相同的挨着、不带后缀的在前。via = 这个模型走哪个 provider（配了几个的取第一个）
  const via = new Map(), names = new Map();               // names：原文 → 归一后的名字
  for (const [m, ids] of registry.byModel) via.set(m, ids[0]);
  const add = raw => { const m = canon(raw); if (!m || !forceNameOk(raw) || m === OTHER || isFreeAlias(m) || goFreePool?.knownFreeIds?.has(m)) return; const p = via.get(m) || PRIMARY; if (p === PRIMARY && SNAP.PRIMARY_MODEL_SET?.size > 0 && !SNAP.PRIMARY_MODEL_SET.has(m)) return; if (!via.has(m)) via.set(m, PRIMARY); if (!names.has(raw)) names.set(raw, m); };
  if (SNAP.PRIMARY_MODELS?.length) SNAP.PRIMARY_MODELS.forEach(add);                                      // ⓪ 配置了 primary_models 时优先按配置顺序放入
  for (const d of upstreams) for (const k of d.pool.keysOpenNow()) for (const raw of k.models || []) add(raw);   // ① key 清单里读到的真实写法（没探测过的上游 = 配置里写的）
  for (const chain of Object.values(SNAP.fallbacks)) chain.forEach(add);                                      // ② 兜底链里写的
  seenNames.forEach(add);                                                                                // ③ 请求体里见过的
  for (const e of sessions.values()) if (e.force && e.force.as !== e.force.model) add(e.force.as);       // ④ 强制记录里的写法：和归一名字不同的，一定是当初从清单里选的真实写法（不然 forceAs 会把 glm-5.4[1m] 换成 glm-5.4）
  const known = new Set(names.values());
  for (const s of [...Object.keys(SNAP.fallbacks), ...primary.pool.knownSources, ...tele.useByModel.keys()]) if (!known.has(s)) { add(s); known.add(s); }   // ⑤ 只知道归一名字的：已经有真实写法的不重复列
  if (goFreePool && SNAP.goFree?.enabled && registry.hasProvider(GO_PROVIDER)) {
    via.set(GO_FREE_ALIAS, GO_PROVIDER);
    names.set(GO_FREE_ALIAS, GO_FREE_ALIAS);
  }
  const pref = ['deepseek-v4.1-flash', GO_FREE_ALIAS, 'kimi-k3.2-flash', 'glm-5.4', 'minimax-m3.1-flash', 'glm-5.3-flash', 'kimi-k3'], rank = m => { const i = pref.indexOf(m); return i < 0 ? 99 : i; };
  return [...names].map(([as, model]) => {
    const v = via.get(model);
    return { model, as, via: v, chain: (Object.hasOwn(SNAP.chains, model) ? SNAP.chains[model] : []).slice(), efforts: effortsForModel(model, v) };
  })
    .sort((x, y) => rank(x.model) - rank(y.model) || x.model.localeCompare(y.model) || x.as.localeCompare(y.as));
}
function forceAs(f, list) {                               // 这个强制的请求体里该写的原文：记下的原文还在清单里就用它；不在了、而清单里有同一个归一名字的别的写法，就用清单里排最前的那种
  const l = list || forceModelList();                     //（比如设置的时候 key 清单还没探测回来、只知道归一名字）。清单里一种都没有 = 这个模型已经不在可选范围：照记下的发
  const hit = l.find(x => x.as === f.as) || l.find(x => x.model === f.model);
  return hit ? hit.as : f.as;
}
const forceEffortOf = f => (f && FORCE_EFFORTS.includes(f.effort) ? f.effort : '');   // 2026-12-22c：合法强制思考级别原样返回，没设 / 不认识的（状态文件被改坏）一律当没设

// ---- 一次请求：鉴权 / 准入 → 请求摘要 → ModelRouter.resolveIntent → ProviderRouter.levels → KeyPool 选 key → 发送 → 分类 → 成功透传或统一回退 ----
// 没有供应商 / 模型名字的特例，也不递归调用自己。每次真正发送（含重试、回探、count_tokens、排队拿到槽位之后）都用最新的配置复核一次夜间准入。
const isMessages = req => req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(req.url);
const isCountTokens = req => req.method === 'POST' && /^\/v1\/messages\/count_tokens(\?|$)/.test(req.url);
// 要 gzip 的大请求：不等收完就开始往上游发。只处理"本来就要 gzip 的那种请求"：客户端声明了长度、JSON、自己没压缩过
const streamable = req => SNAP.STREAM && SNAP.GZIP_LEVEL && (registry.byModel.size || transport.canStream(primary)) && isMessages(req)
  && Number(req.headers['content-length']) >= Math.max(1, SNAP.GZIP_MIN) && /json/i.test(String(req.headers['content-type'] || '')) && !req.headers['content-encoding'] && !req.headers.expect;
const NEXT_RESERVE_MS = 10000;                           // 并发限流的本地退避要给下一层候选留的时间（至少 1 次尝试 + 这么多毫秒，见 handle 的 concurrent 分支）
const errorBody = (type, message) => ({ type: 'error', error: { type, message } });
// 代理要提前应答了、而客户端的请求体还没收完（2026-12-17e）：剩下的上传只排空、一块都不留、不再记账（StreamBody.discard）。
// 代理自己生成的应答（replyJson）和原样交回的上游错误（passError；passThrough 里不读错误体、直接交回的那些状态也是，2026-12-17f）都从这里走；
// onRequestError 的那几种（413 / 408 / 预算）收请求体的那一层已经自己排空了
const dropUpload = clientRes => { try { clientRes.req?.trace?.live?.discard(); } catch { /* ignore */ } };
// 同样的场合（请求体还没收完就要应答），而这条连接是客户端要求"回完即关"的（Connection: close）：应答改成 keep-alive 的，不急着关（2026-12-17e）。
// Node 对这类连接是应答一写完就关；客户端还在往里写，带着没读走的数据关连接 = 对端复位，它手里这个应答可能就丢了（本机 Windows 实测：上传 8 MiB 的途中
// 回 401，300 次里 10 次客户端只拿到 ECONNRESET）。改成 keep-alive 以后连接留到客户端发完、自己来关（发了 Connection: close 的客户端读完应答就关）；
// 上传卡住不发的，由 drainRest 到 upload_idle_timeout_ms 断开。只对"声明了请求体、而且还没收完"的请求生效，没带请求体的请求照旧回完即关
const lingerClose = clientRes => {
  const req = clientRes.req;
  if (!req || clientRes.headersSent || clientRes.destroyed || clientRes.shouldKeepAlive || req.readableEnded) return;
  if (!(Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined)) return;
  clientRes.shouldKeepAlive = true;
};
function replyJson(clientRes, status, body, headers = {}) {   // 代理自己生成的应答（结构化错误 / 过载）
  dropUpload(clientRes); lingerClose(clientRes);
  if (clientRes.headersSent || clientRes.destroyed) { try { clientRes.destroy(); } catch { /* ignore */ } return; }
  clientRes.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD, ...headers });
  clientRes.end(JSON.stringify(body));
}
const errTextOf = e => e && e.body != null ? (Buffer.isBuffer(e.body) ? e.body.toString('utf8') : String(e.body)) : '';
const isConcurrentErr = e => {                             // 403 + concurrent（复用 classifyError 的识别；别的 403 不动）
  if (!e || e.status !== 403) return false;
  try { return classifyError({ status: 403, body: errTextOf(e) }).kind === 'concurrent'; } catch { return false; }
};
function concurrentReply(clientRes, retryAfterS, text = '', tr = null) {   // 并发限流最终归一成 429；不把原始 403 交给客户端
  if (tr) tr.errMsg = quotaMsg(text || 'Upstream concurrent limit', redact);
  return replyJson(clientRes, 429, errorBody('rate_limit_error', 'Upstream concurrent limit still hit after local retries (relay-retry-proxy).'), { 'retry-after': String(retryAfterS), 'x-relay-proxy': 'concurrent-limit-exhausted' });
}
function passError(clientRes, e, tr, extra) {              // 把上游的错误响应原样交还客户端（已经读完上游 body；解开过 gzip 的不再带 content-encoding）。extra = 上游没带时补上的响应头（如 Retry-After）
  dropUpload(clientRes); lingerClose(clientRes);
  if (tr && e.status >= 400 && e.body) tr.errMsg = quotaMsg(errTextOf(e), redact);
  if (isConcurrentErr(e)) return concurrentReply(clientRes, SNAP.retry.finalRetryAfterS, errTextOf(e), null);
  if (clientRes.headersSent || clientRes.destroyed) { try { clientRes.destroy(); } catch { /* ignore */ } return; }
  const h = transport.filterHeaders(e.headers, !!e.decoded);
  for (const [k, v] of Object.entries(extra || {})) if (h[k] === undefined) h[k] = v;
  h['x-relay-proxy'] = BUILD;
  clientRes.writeHead(e.status, h);
  clientRes.end(e.body);
}
function recordQuota(pool, k, model, kind, body, idx = -1) {   // 记进"额度限制"（近 24 小时哪个 key × 模型被额度拒过；客户端自带凭证的请求记成一项）
  try { tele.recordQuota({ relayGroupOf: (kk, i) => pool.relayGroupOf(kk, i), k: k || null, model, kind, body, idx }); } catch { /* ignore */ }
}
const tail4 = label => label.slice(label.lastIndexOf('(') + 2, -1);
const OWN = '(own)';                              // 不经池子、用客户端自带凭证成功的那一类（JSON 里不能拿空字符串当名字）   // "#1(…TOK4)" → "TOK4"

// 正常透传（含 SSE 流式）：并发槽持有到响应流结束。x = { req, res, status, model, via, providerId, key, probing, live(): { pool, keyIdx }（此刻的池子和这把 key 在里面的下标；客户端自带凭证的请求 key 为空、下标 NO_KEY）, isMsg, sends, finish, tag, bind, tr, lv: lv(model) }
// 会话绑定 / 恢复目标只在确实拿到有效应答之后才确认（2026-12-17d R-02）：非流式要等 HTTP 完整结束（res.complete，而且此前没有 abort / error / 客户端先断开）；
// 流式要等到一个被空行完整结束、data 能解析成 type = message_start 的有效事件（sseDecoder 在 end / error 时补 flush 出来的半截事件不算）。
// 只收到 2xx 响应头不算：之后断流 / 出错 / 客户端先断开的，实际绑定、gen、恢复目标都保持原样，也不重放（已经输出过了）
// 2026-12-17e：回探成功、清限额证据也走同一个确认点（confirm）—— 回探拿到 500 / 不完整的流不算成功。非 /v1/messages 的应答（count_tokens、非 Anthropic 请求）
// 同样等 HTTP 完整结束（它们没有绑定回调，这里只关系到"清这把 key 的限额证据"）
const validStart = (ev, d) => {                               // 一个完整事件是不是有效的 message_start：event 名（有的话）必须是 message_start；data 要能解析成 JSON、type === 'message_start'、message 是非 null 的对象（不要求 id / usage）
  if (ev && ev !== 'message_start') return false;
  let j; try { j = JSON.parse(d); } catch { return false; }
  return !!j && typeof j === 'object' && !Array.isArray(j) && j.type === 'message_start' && !!j.message && typeof j.message === 'object' && !Array.isArray(j.message);
};
function passThrough(clientReq, clientRes, x) {
  const { req, res, status, tr } = x;
  const ok = status >= 200 && status < 300;
  let confirmed = false;                                      // 这次应答已经确认过是"有效应答"（只确认一次）
  let pending = x.isMsg && ok && !!x.bind, events = true;     // /v1/messages：绑定等有效应答（非流式等 HTTP 完整结束，流式等有效的 message_start 事件）；流式应答还在正常收事件时 end / error 补 flush 出来的事件不能再确认
  const confirm = () => {                                     // 统一的有效应答确认（2026-12-17e）：回探成功（解除这把 key × 模型的熔断）、清这把 key 的限额证据、确认会话绑定 / 恢复提交 —— 只在这里做，拿到有效应答之前一样都不做（和这个请求有没有会话绑定无关）
    if (confirmed || !ok) return;                             // 不是 2xx：回探不算成功（500 也原样交给客户端），绑定和恢复目标都不动
    confirmed = true;
    const { pool, keyIdx } = x.live();                      // 这期间 key 池可能热加载过：按稳定 ID 到此刻的那一份池子里找这把 key（已经被删掉的就不记）
    if (x.probing && (!x.key || keyIdx >= 0)) pool.probeSuccess(keyIdx, x.model, x.lv);   // 回探成功：解除这把 key × 模型的冷却和整级的冷却。客户端自带凭证的回探（key 为空、下标 NO_KEY）也要解除整级冷却（test_chain D7 / D8）
    if (x.isMsg && x.key && keyIdx >= 0) pool.clearQuota(keyIdx, x.model);
    if (pending) { pending = false; const f = x.bind; x.bind = null; try { f(); } catch { /* 统计 / 绑定失败不影响转发 */ } }
  };
  const dropBind = () => { pending = false; };               // 这次应答不算数：实际绑定、gen、恢复目标都保持原样
  const outHeaders = transport.filterHeaders(res.headers, false);
  if (x.via) outHeaders['x-relay-proxy-model'] = x.model;
  if (x.key) outHeaders['x-relay-proxy-key'] = x.key.tag;  // 只有序号和末 4 位，而且必须是 ASCII（头里不能有非 Latin-1 字符）
  outHeaders['x-relay-proxy'] = BUILD;                     // 版本标记：任意客户端都能据此确认请求经过了代理（不含任何敏感信息）
  tr.served = status;                                     // 上游用这个状态码开始应答了（查询页面的 24h 用量按它判断这次调用算不算数）
  tr.upstream = x.providerId; tr.headAt = Date.now();     // 上游开始应答的时刻（查询页面的"首字节"）
  tr.isSse = /event-stream/i.test(String(res.headers['content-type'] || ''));
  if (!ok) { dropUpload(clientRes); lingerClose(clientRes); }   // 上游的错误原样交回（2026-12-17f，同 passError）：请求体还没收完 → 剩下的只排空、不保留、不记账（不去挤 Buffer 预算）；这条连接是回完即关的 → 改成 keep-alive，应答不被连接复位弄丢
  clientRes.writeHead(status, outHeaders);                 // 非流式：收到响应头时不确认绑定，等 body 完整结束（见下面 res 的 end）
  res.pipe(clientRes);
  let usage = null, outcome = null, push = null, priceBody = null, priceBytes = 0;
  // Go 订阅返回累计标价，不能把多个 SSE 事件相加。套餐内的顶层 cost 通常为 0。
  const goPrice = x.providerId === GO_PROVIDER && tr.billing !== 'free';
  const readPrice = u => {
    const price = u?.opencode?.list_cost;
    if (Number.isFinite(price) && price >= 0) tr.listCost = price;
  };
  if (x.isMsg && status >= 200 && status < 300) {          // /v1/messages 2xx：顺手从响应流里读 token 用量、看是正常结束还是 error / 断流（都只看不动，转发的是原字节）
    usage = new UsageTracker();
    if (goPrice && !tr.isSse) priceBody = [];
    if (tr.isSse) { outcome = streamOutcome(goPrice ? readPrice : undefined); push = sseDecoder((ev, d) => { outcome.event(ev, d); if (events && validStart(ev, d)) confirm(); }); }   // 完整（空行结束）的有效 message_start：立刻确认（回探成功 / 清限额证据 / 绑定），不用等 message_stop
  } else if (x.isMsg && status >= 400) { tr.errBufs = []; tr.errLen = 0; res.on('data', c => { if (tr.errLen < 4096) { tr.errBufs.push(c); tr.errLen += c.length; } }); }   // 4xx / 5xx：顺手收前 4KB 报错原文供日志和页面点击查看
  res.on('data', c => {
    if (usage) { usage.push(c); if (push) push(c); }
    // 只接受完整非流式 JSON 根节点的 usage，工具参数中的同名字段不参与计费。
    if (priceBody) {
      if ((priceBytes += c.length) > 1024 * 1024) priceBody = null;
      else priceBody.push(c);
    }
  });
  res.on('aborted', dropBind);                             // 上游的应答没发完就断了：这次不算有效应答
  res.on('end', () => {
    tr.endAt = Date.now();
    if (usage) { tr.tok = usage.tok; tr.firstTokAt = usage.firstTokAt || 0; }
    if (priceBody && res.complete) {
      try { readPrice(JSON.parse(Buffer.concat(priceBody, priceBytes).toString('utf8'))?.usage); } catch { /* 未报价 */ }
      priceBody = null;
    }
    if (push) { events = false; push.end(); }               // 先停止"事件可以确认绑定"再补 flush（统计照旧）：没有空行结束的半截事件不算有效的 message_start
    else if (ok && res.complete && !clientRes.destroyed) confirm();   // 非流式（含 count_tokens、非 Anthropic 请求）：HTTP 完整结束才算有效应答（在释放槽 / 收尾之前）；中断的不算（pending 留给 dropBind 清）
    else pending = false;
    tr.outcome = outcome ? (outcome.error ? 'error' : outcome.complete ? 'complete' : 'incomplete') : status < 300 ? 'complete' : '';
    if (tr.errBufs?.length) { tr.errMsg = quotaMsg(Buffer.concat(tr.errBufs, Math.min(tr.errLen, 4096)).toString('utf8'), redact); tr.errBufs = null; }
    x.finish();
    log(`${status} ${clientReq.method} ${clientReq.url} ${Date.now() - tr.t0}ms${x.tag()}${x.probing ? (confirmed ? '(回探成功)' : '(回探未成功)') : ''}${x.sends > 1 ? `(含重试${x.sends - 1}次)` : ''}${perfTag(tr)}${status >= 400 && tr.errMsg ? ` err=「${tr.errMsg.slice(0, 120)}」` : ''} inFlight=${transport.inFlight} queued=${transport.queued}`);
  });
  res.on('error', e => {                                    // 上游的流中途断了（连接被掐、空闲超时）：应答已经开始（200），重放不了，把断开原样交给客户端；客户端还在的话这次记成"不完整"
    tr.endAt = Date.now();
    if (usage) { tr.tok = usage.tok; tr.firstTokAt = usage.firstTokAt || 0; }
    if (push) { events = false; push.end(); }
    dropBind();                                             // 还没确认的绑定作废（补 flush 出来的半截事件也不算）
    if (!clientRes.destroyed) tr.outcome = outcome?.error ? 'error' : 'incomplete';
    x.finish(); log(`上游流错误 ${e.message} ${clientReq.url}`); clientRes.destroy();
  });
  clientRes.on('close', () => { if (!clientRes.writableEnded) { req.destroy(); dropBind(); } x.finish(); });   // 客户端在应答结束之前断开：还没确认的绑定作废
}

// 不是 Anthropic 格式的请求（别的路径、GET…）：带着客户端自己的凭证原样发主站。只保留 403 并发限流的退避重试和 gzip / 分片被拒的降级重发，不选 key、不走兜底链。
async function forwardPlain(clientReq, clientRes, body) {
  const tr = clientReq.trace, snap = SNAP, dest = primary, t0 = tr.t0;
  let lastErr = null, sends = 0;
  const nightBlock = () => {                               // 非 Anthropic 请求没有夜间宽限：23:00 起任何新增发送都按夜间规则回 503
    const now = Date.now(), end = providerRouter.windowEnd(now), left = Number.isFinite(end) ? Math.max(1, Math.ceil((end - now) / 1000)) : snap.retry.finalRetryAfterS;
    log(`夜间规则：不转发 ${clientReq.method} ${clientReq.url}（不是 Anthropic 格式的请求，此刻不允许发往主站），回 503`);
    return replyJson(clientRes, 503, errorBody('api_error', `夜间规则生效中（${nightLabel()}）：这段时间不调用 New API，这个请求没能转发`), { 'retry-after': String(left) });
  };
  for (let attempt = 0; ; attempt++) {
    if (clientRes.destroyed) return;
    if (!primaryAdmitted()) return nightBlock();           // 循环顶部也查一次：原来在日间进队列 / 退避的请求跨过 23:00 后不再新增
    if (attempt >= snap.retry.maxAttempts || (attempt > 0 && Date.now() - t0 > snap.retry.budgetMs)) break;   // 代理内部重试的总次数 / 总时长
    let released = false, slot = false;                      // slot = 这个请求真的占到了并发槽（acquire 被拒 = 队列满 / 排队超时 / 排队时断开 时没有占到，不能 release，不然会把别人占着的槽放掉、把排队中的请求放进去）（同 handle）
    const finish = () => { if (!released) { released = true; if (slot) transport.release(dest); } };
    try {
      await transport.acquire(dest, clientReq.relaySignal);
      slot = true;
      if (clientRes.destroyed || clientReq.uploadFailed) { finish(); return; }   // 客户端断开了，或上传中途出了问题（入口已经应答了）
      if (!primaryAdmitted()) { finish(); return nightBlock(); }
      const headers = transport.filterRequestHeaders(clientReq.headers);
      getAdapter('anthropic').authHeaders('anthropic', true, headers, null);
      const admitted = () => {                             // 统一最终准入（同 handle，2026-12-17e）：Transport.send 在异步 gzip 之后、创建 request 之前同步调用；返回 '' = 可以发，否则是原因
        if (!primaryAdmitted()) return 'night';
        if (sends + 1 > snap.retry.maxAttempts) return 'attempts';          // 这时 sends 还没把这一次算进去
        if (sends && Date.now() - t0 > snap.retry.budgetMs) return 'budget';   // 第一次发送不受总时长限制（上传 / 排队各有自己的超时），重发的才看
        return '';
      };
      const { req, res } = await transport.send(dest, { method: clientReq.method, path: clientReq.url, headers, clientHeaders: clientReq.headers, body, signal: clientReq.relaySignal, admitted }, tr);
      noteUpstreamOk(dest.name, null, 'traffic');
      sends++;
      const status = res.statusCode;
      if (!(status === 403 || (req.gzipped && (status === 400 || status === 415)))) {       // 其余状态（含真鉴权 403、SSE）原样透传
        clientRes.setHeader('x-relay-proxy-upstream', dest.name);
        return passThrough(clientReq, clientRes, { req, res, status, model: '', via: '', providerId: dest.name, key: null, probing: false, live: () => ({ pool: null, keyIdx: NO_KEY }), isMsg: false, sends, finish, tag: () => '', tr });
      }
      const raw = await transport.readAll(res, { signal: clientReq.relaySignal, maxBytes: ERR_MAX, truncate: true });
      finish();                                           // 错误响应已收完，连接结束
      const dec = transport.decodeBody(res.headers, raw), text = dec.body.toString('utf8');
      if (status === 403 && RE.concurrent.test(text)) {
        if (attempt < snap.WAITS.length) {
          const w = snap.WAITS[attempt];
          log(`403-concurrent ${clientReq.method} ${clientReq.url} → 重试第 ${attempt + 1} 次，休眠 ${w}ms`);
          if (!(await transport.sleep(w, clientReq.relaySignal)) || clientRes.destroyed) return;
          continue;
        }
        log(`403-concurrent ${clientReq.method} ${clientReq.url} → 本地重试耗尽(${snap.WAITS.length}次)，转 429 交给客户端重试`);
        return concurrentReply(clientRes, snap.retry.finalRetryAfterS, text, tr);
      }
      lastErr = { status, headers: res.headers, body: dec.body, decoded: dec.decoded };
      if (req.gzipped && (status === 400 || status === 415) && RE.gzipReject.test(text)) {   // 上游没解开 gzip：同一个请求改用不压缩重发，10 分钟内不再压缩
        dest.gzipUntil = Date.now() + 10 * 60e3;
        log(`上游没解开 gzip 压缩的请求体（${status}「${logError(text, redact)}」），改用不压缩重发 ${clientReq.url}；10 分钟内不再压缩`);
        continue;
      }
      break;
    } catch (e) {
      finish();
      if (e === CLIENT_ABORTED || e?.code === 'client-aborted' || e?.code === 'aborted' || clientRes.destroyed) return;
      if (e instanceof TransportError && e.code === 'admission-denied') {   // 统一最终准入没有通过（这次一个字节都没发）
        if (e.reason === 'night') return nightBlock();
        if (e.reason !== 'client') { log(`重试${e.reason === 'attempts' ? '次数' : '预算'}用完，不再重试 ${clientReq.url}`); break; }   // 次数 / 总时长用完：按循环走完的收尾（有上游错误原样交回，否则 429）
        return;
      }
      if (e instanceof TransportError && ['queue-full', 'queue-timeout', 'budget'].includes(e.code)) {
        log(`过载（${e.code}）：${clientReq.method} ${clientReq.url} inFlight=${transport.inFlight} queued=${transport.queued} buffered=${transport.buffered}`);
        return replyJson(clientRes, 503, errorBody('overloaded_error', `relay-retry-proxy overloaded (${e.code}); retry later`), { 'retry-after': String(e.retryAfter || snap.retry.finalRetryAfterS) });
      }
      if (UPSTREAM_NET_ERRS.has(e?.code) || /idle timeout/i.test(String(e?.message || ''))) noteUpstreamDown(dest.name, e?.code || 'ETIMEDOUT', 'traffic');
      if (attempt < snap.WAITS.length && (NET_RETRYABLE.has(e.code) || /idle timeout/.test(e.message))) {
        log(`网络错误 ${e.code || e.message} ${clientReq.url} → 休眠 ${snap.WAITS[attempt]}ms 后重试`);
        if (!(await transport.sleep(snap.WAITS[attempt], clientReq.relaySignal)) || clientRes.destroyed) return;
        continue;
      }
      if (lastErr) return passError(clientRes, lastErr, tr);
      log(`失败 ${e.code || e.message} ${clientReq.method} ${clientReq.url}`);
      return replyJson(clientRes, 502, errorBody('api_error', `relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(dest.name, e?.code)}`));
    }
  }
  if (lastErr) return passError(clientRes, lastErr, tr);
  log(`重试预算用完，不再重试 ${clientReq.url}`);
  replyJson(clientRes, 429, errorBody('rate_limit_error', 'relay-retry-proxy: local retries exhausted.'), { 'retry-after': String(snap.retry.finalRetryAfterS) });
}

const makeFreeMeta = (seg, { direct, entry, parentIntent }) => ({
  segmentId: seg?.segmentId || '',
  direct, entry, parentIntent: parentIntent || '',
  entered: false, settled: false, outcome: '',
  hadRealSend: false,
  unverifiedExists: !!seg?.unverifiedExists,
  allModelTransientOr429: true,
  sawAccountStop: false, sawTerminalClient: false, nonRateTerminal: false,
  lastReject: seg?.reject || null,
  cooling: [...(seg?.cooling || [])],
  skipped: { ...(seg?.skipped || {}) },
  attempted: new Map(), // modelId -> { kind, coolUntil }
  budgetExhausted: false,
});
const leaveFreeOutcome = meta => {
  if (!meta) return 'skipped';
  if (!meta.hadRealSend) return 'skipped';
  if (meta.budgetExhausted) return 'budget';
  if (meta.sawAccountStop || meta.sawTerminalClient || meta.nonRateTerminal) return 'blocked';
  return 'exhausted';
};
const freeRateLimitInfo = (meta, now) => {
  if (!meta || meta.budgetExhausted || meta.sawAccountStop || meta.sawTerminalClient || meta.nonRateTerminal) return { ok: false };
  const attempts = [...meta.attempted.entries()];
  const cooling = meta.cooling || [];
  if (!attempts.length && !cooling.length) return { ok: false };
  const deadlines = [];
  for (const [, info] of attempts) {
    if (info.kind !== 'rate-limit') return { ok: false };
    if (Number.isFinite(info.coolUntil)) deadlines.push(info.coolUntil);
  }
  for (const c of cooling) {
    if (c.coolKind !== 'rate-limit') return { ok: false };
    if (Number.isFinite(c.coolUntil)) deadlines.push(c.coolUntil);
  }
  if (!deadlines.length) return { ok: false };
  const earliest = Math.min(...deadlines);
  return { ok: true, earliest, retryAfterS: Math.max(1, Math.ceil((earliest - now) / 1000)) };
};

async function handle(clientReq, clientRes, rawBody) {
  const tr = clientReq.trace, t0 = tr.t0, snap = SNAP;    // 这个请求从头到尾用它开始时那一份配置快照（夜间硬约束除外：每次发送前用最新的那份复核）
  const isMsg = isMessages(clientReq), count = isCountTokens(clientReq), anthropic = isMsg || count;
  let live = rawBody instanceof StreamBody ? rawBody : null;      // 还没收完的请求体：第一次发的时候边收边压边发
  let [src, requestedRaw] = anthropic ? bodyModel(live ? await live.head() : rawBody, canon) : ['', ''];   // src = 请求的模型（归一）；requestedRaw = 上游那边的写法
  if (live && isMsg && !src) { rawBody = await live.full(); live = null; [src, requestedRaw] = bodyModel(rawBody, canon); }   // model 不在开头：等整份请求体再找，按老路发
  const clientModelRaw = requestedRaw;                     // 客户端请求体里的原文（rewrite / 校验用）
  const goClass = anthropic && goFreePool ? goFreePool.classifyRequest(requestedRaw, src) : { kind: 'normal', requested: src, requestedRaw };
  const isGoDirect = goClass.kind === 'pool', isGoPinned = goClass.kind === 'pinned', isGoSpecial = isGoDirect || isGoPinned;
  if (goClass.kind === 'invalid' || goClass.kind === 'unknown-prefixed' || goClass.kind === 'collision' || goClass.kind === 'blocked') {
    if (!clientKeyAllowed(clientReq)) return replyJson(clientRes, 401, errorBody('authentication_error', 'Invalid relay credential'));
    const errType = goClass.status === 400 ? 'invalid_request_error' : goClass.status === 404 ? 'not_found_error' : goClass.status === 403 ? 'permission_error' : 'api_error';
    return replyJson(clientRes, goClass.status, errorBody(errType, goClass.message), { 'x-relay-proxy-reject': goClass.code });
  }
  if (goClass.strippedPrefix) { src = goClass.requested; requestedRaw = goClass.requestedRaw; }
  const requested = isGoSpecial ? goClass.requested : src, allowed = anthropic && clientKeyAllowed(clientReq), dedicated = anthropic && (isGoSpecial || registry.dedicated(requested));
  const isGoChat = isGoDirect && requested === GO_CHAT_ALIAS;
  let nightNow = nightActive(t0);
  if (nightNow && !dedicated && !allowed) {               // 夜间规则生效、本来要发主站的请求：改发夜间 provider 的前提是客户端凭证在许可名单里；不在名单里的、和不是 Anthropic 格式的，时段内一律不转发
    const now = Date.now(), end = providerRouter.windowEnd(now), left = Number.isFinite(end) ? Math.max(1, Math.ceil((end - now) / 1000)) : snap.retry.finalRetryAfterS;
    log(`夜间规则：不转发 ${clientReq.method} ${clientReq.url}（${anthropic ? '凭证不在许可名单里' : '不是 Anthropic 格式的请求'}）`);
    return replyJson(clientRes, 503, errorBody('api_error', `夜间规则生效中（${nightLabel()}）：这段时间不调用 New API，这个请求没能转发`), { 'retry-after': String(left) });
  }
  if (dedicated && !allowed) return replyJson(clientRes, 401, errorBody('authentication_error', 'Invalid relay credential'));
  if (!isGoSpecial && requestedRaw && seenNames.size < 200 && forceNameOk(requestedRaw)) seenNames.add(requestedRaw);   // 记下这个模型在上游那边的写法（强制模型的可选清单用）
  if (!isGoSpecial && isMsg && requested) primary.pool.knownSources.add(requested);   // 处理过的源模型：健康检查的 fallbackOpen 按它们列此刻的走法
  let wholeBuf = null, parsed = null, origFirst = null, swappedFirst = null;
  const bufferBody = async () => { if (live) { rawBody = await live.full(); live = null; } return rawBody; };
  const whole = async () => {                              // 完整的、没改过 model 的请求体（换 key / 换模型重发时用）
    if (wholeBuf) return wholeBuf;
    const b = await bufferBody();
    wholeBuf = swappedFirst && b.length >= swappedFirst.length ? Buffer.concat([origFirst, b.subarray(swappedFirst.length)]) : b;
    return wholeBuf;
  };
  if (!anthropic) return forwardPlain(clientReq, clientRes, await bufferBody());
  // ---- 路由：意图 ----
  const sKey = tr.session, isCli = /^claude-cli\//i.test(String(clientReq.headers['user-agent'] || ''));
  const tracked = !!(isMsg && sKey && isCli);              // 带合法会话 ID 的 Claude Code 请求才建会话状态（count_tokens 只读已有的，不新建、不刷新活跃时间）
  if (tracked) store.adopt(sKey);                   // 这个会话是旧版本的页面 JSON 转来的（只有 12 位的键）：下一条请求到了就换成完整的键，路由先按它已有的绑定判
  const hasSession = tracked || !!(sKey && isCli && store.peek(sKey));
  const preEntry = hasSession ? store.peek(sKey) : null;
  const preBinding = preEntry?.bindings.get(requested) || null;
  const preActive = preEntry?.active || 0;
  const preLastCompleted = preEntry?.lastCompleted || 0;
  const force = !isGoSpecial && snap.forceOn && allowed && sKey ? store.forceOf(sKey) : null;   // 这个会话的强制记录（优先级 800：高峰分流 900 的条件成立时排在它前面，夜间 1000 更高；其余时候强制优先于已有绑定）
  const forceEffort = isMsg && force ? forceEffortOf(force) : '';                                // 2026-12-22c：会话强制思考级别（只改 /v1/messages 的请求体，count_tokens 不动）
  let desiredEffort = forceEffort;                                                               // 时段切模型规则可指定思考级别（noteDecision 中随 decision 更新）
  const needsFor = h => { const n = h ? { ...historyNeeds(h) } : {}; if (desiredEffort) n.thinkingOff = false; return n; };   // 强制了思考级别后发送前会把 thinking 改成 adaptive，原来的 thinking: disabled 不再当"关了 thinking"校验
  tr.getEffort = () => {                                  // 2026-12-22e：只在请求结束记 recent 时调一次 —— 强制的写强制值（forced=true），没强制的读原请求体的 output_config.effort
    if (desiredEffort) return { effort: tr.appliedEffort || desiredEffort, forced: true };
    const src = wholeBuf || (Buffer.isBuffer(rawBody) ? rawBody : null) || (live && live.buf ? live.buf : null) || (live && live.over && live.cs && live.cs.length ? Buffer.concat(live.cs, live.len) : null);
    const e = bodyEffort(src);
    return e ? { effort: e, forced: false } : null;
  };
  const loadHistory = async () => { if (!parsed) parsed = parseRequest(await whole()); return parsed; };   // 只在要跨模型 / 判断安全点 / 是不是新会话时才解析请求体
  if (isGoSpecial) {
    const fullObj = await loadHistory();
    if (!fullObj || typeof fullObj.model !== 'string' || !fullObj.model.trim() || fullObj.model.trim() !== clientModelRaw) {
      return replyJson(clientRes, 400, errorBody('invalid_request_error', 'Invalid or inconsistent model field in request body.'), { 'x-relay-proxy-reject': 'go-free-bad-request' });
    }
    if (!count && !Array.isArray(fullObj.messages)) {
      return replyJson(clientRes, 400, errorBody('invalid_request_error', 'messages array is required.'), { 'x-relay-proxy-reject': 'go-free-bad-request' });
    }
  }
  const modelAtCeiling = (m, ts) => (snap.CONC_OVERFLOW || snap.CONC_OVERFLOW_FORCE) && snap.CONC_MODE !== 'legacy' && adaptive.isAtCeiling((registry.providersOf(m)[0] || PRIMARY) + '|' + canon(m), ts);
  const decide = async now => {
    if (isGoSpecial) {
      const h = inspectHistory(await loadHistory());
      const curB = (tracked || hasSession) ? store.peek(sKey)?.bindings.get(requested) || null : null;
      return modelRouter.resolveGoIntent({ now, mode: goClass.kind, pinnedId: goClass.pinnedId || '', requested, requestedRaw, hasSession, binding: curB, history: h, providerId: GO_PROVIDER, count });
    }
    return modelRouter.resolveIntent({ now, requested, requestedRaw, hasSession, session: hasSession ? store.peek(sKey) : null, force, count, modelExhausted, modelAtCeiling, loadHistory, nestedFreeStatus: nestedFreeStatusFn });
  };
  let decision = await decide(t0);
  if (tracked) {                                          // 这一次请求在途：会话 + 逻辑模型各记各的，结束的时候 store.end
    store.begin(sKey, t0);
    clientRes.once('close', () => store.end(sKey, Date.now()));
  }
  const entryNow = tracked || hasSession ? store.peek(sKey) : null;
  const binding = entryNow?.bindings.get(requested) || null;
  const noteDecision = () => {                            // 把这次的决定记到会话和这条记录上（第一次、夜间截止后的重算各调用一次）
    const d = decision;
    const ruleEffort = isMsg && d.intentEffort ? d.intentEffort : '';
    desiredEffort = d.intentRuleId === 'manual-force' ? forceEffort : (ruleEffort || (force && d.intentRuleId !== 'night-switch' ? forceEffort : ''));
    if (entryNow && isMsg) { if (d.pendingSwitch) entryNow.pendingSwitch = { ...d.pendingSwitch }; else delete entryNow.pendingSwitch; }
    if (entryNow && isMsg && tracked) { if (d.deferred) entryNow.deferred = { rule: d.deferred.ruleId, reason: d.deferred.reason, at: t0 }; else delete entryNow.deferred; }   // 跨模型的意图这次让步了（工具循环中没验证过…）：会话列表里看得到"在等安全点"，到安全点自动切
    if (d.deferred) tr.reason = ((d.deferred.ruleId?.startsWith('sched-') ? '时段切换' : ({ 'manual-force': '强制', 'weekday-peak': '分流' }[d.deferred.ruleId] || '切回')) + '等安全点：' + d.deferred.reason).slice(0, 60);
    tr.requested = d.recordRequested;                     // 夜间规则改发、会话又强制了别的模型时，记录里"要的是哪个"写强制的那个
    if (goClass.strippedPrefix) tr.requested = String(clientModelRaw).trim().slice(0, 60);   // 保留原请求名用于审计
    tr.night = d.night;                                   // 1 普通；2 这个会话强制了别的模型；3 这个会话按规则该走 GLM（页面"调用"tab 的说明里写）
    tr.forced = d.night || d.intentRuleId === 'manual-force' ? d.forced : '';
    tr.model = isMsg ? d.intentModel : ''; tr.cross = d.crossModel;
    if (d.reason && d.reason !== '时段分流') tr.reason = d.reason.slice(0, 60);
    if (d.intentRuleId === 'weekday-peak' && d.intentModel !== requested && binding?.by !== 'weekday-peak') tr.reason = '时段分流';
  };
  noteDecision();
  let lastCheck = '';                                     // 最近一次跨模型校验没通过的原因（页面"说明"和日志用）
  const crossCheck = (to, h = decision.history, { forceMidLoop = false } = {}) => {                    // 跨模型：目标的能力、上下文 / 输出上限、历史里的视觉 / 工具 / 推理块、工具循环 —— 硬校验，过不了就不发
    const fm = decision.fromModel, st = entryNow?.stats;
    const fromProv = binding?.model === fm ? binding.providerId : registry.providersOf(fm)[0];
    const fromCaps = binding?.via === GO_FREE_ALIAS && binding.model === fm
      ? (goFreePool?.snapshot.byModel.get(fm)?.caps || goFreePool?.snapshot.unavailable.find(u => u.id === fm)?.caps || registry.caps(fm, fromProv))
      : registry.caps(fm, fromProv);
    const v = validateSwitch({ to, from: { logicalModel: fm, providerId: fromProv, caps: fromCaps }, policy: snap.policy, forced: !!(decision.forcedByDeadline || decision.forceImmediate || concOverflowForced || forceMidLoop),
      midLoop: isMsg && !!h && !h.safe, estimate: h ? estimateContext(h, st) || 0 : 0, maxTokens: count ? 0 : (h?.maxTokens || 0), needs: count ? {} : needsFor(h), toolChoice: count ? '' : (h?.toolChoice || ''), imageMimes: count ? [] : (h?.imageMimes || []) });
    if (!v.ok) { lastCheck = (v.code + '：' + v.reason).slice(0, 160); log(`跨模型校验没有通过：${fm} → ${to.logicalModel}@${to.providerId}（${v.code}）${v.reason} ${clientReq.url}`); }
    return v;
  };
  const deny = v => {                                     // 跨模型被拒：明确的 400（不是瞬时错误，不该无限重试），说清楚原因和办法
    if (!tr.upstream) tr.upstream = registry.providersOf(decision.intentModel)[0] || PRIMARY;
    const why = decision.nightApplied ? `夜间规则生效中（${nightLabel()}）：这段时间不调用 New API。` : '';
    const how = { history: '这一轮工具调用还没结束，而中途切换到别的模型没有验证过。请新开一个会话；或者等这一轮工具调用结束后再继续（到时会在安全点切换）。验证过之后可以在 model_capabilities 里给目标打开 midloop_verified / history_compat_group。',
      strict: '当前是 strict 模式：已建立的会话不在工具循环中跨模型。可以在设置里把 model_switch_policy 改成 compatible / aggressive，或者新开一个会话。',
      context: '请先 /compact 或新开一个会话。', unknown: '目标模型的上下文 / 输出上限还没有依据，不允许跨模型。核对之后可以在 model_capabilities 里补上。' }[v.code] || '请新开一个会话，或换一个模型。';
    tr.reason = ('跨模型被拒：' + v.code).slice(0, 60);
    log(`请求被拒（${v.code}）：${v.reason} ${clientReq.url}`);
    return replyJson(clientRes, 400, errorBody('invalid_request_error', `${why}${v.reason}。${how}`), { 'x-relay-proxy-reject': v.code });
  };
  // ---- 候选：每个逻辑模型一层，层内按 provider 顺序（会话绑定的 provider 排最前；新会话 / 安全点回到配置里的首选顺序） ----
  const wireHints = {};
  if (force) wireHints[force.model] = force.as;
  let levels = [], units = [], fbOn = false, rerouted = false;
  const quotaGaveUp = new Set();                          // 这个请求因为额度错误放弃了的模型（放弃之后才轮到"只在这种情况下才用"的兜底，见规则的 match.failureKinds）
  const yielded = new Set();                              // 意图那一层在这个请求里因为别的失败放弃过（现在只有"并发限流退避耗尽"）：只在这种失败之后才用的兜底这时才算数
  let visitedSegments = null;                             // 已展开过的 go-free 逻辑段（一次请求最多展开一次；惰性创建）
  let attemptedFreeIds = null;                            // 本次请求已实际尝试过的免费模型 ID（惰性创建）
  let freePathSteps = null;                               // 审计路径：['go-free', 'alpha-free', ...]（惰性创建）
  let routeSteps = null;                                  // 完整路径（含外层与 go-free 段），仅在有 go-free 参与的请求上惰性创建
  let goFreeEntered = false, goFreeSucceeded = false, goFreeExhausted = false, goFreeSubUsed = false;
  let goFreeSegmentMeta = null;                           // 免费段状态（见 makeFreeMeta）
  let outerExhausted = false, outerConcurrent = false;
  const swapped = new Map();                              // 改过 model 的整份请求体（每种写法只做一份，都记进 Buffer 预算）
  const shunned = new Set();                              // 发送前发现已经不可用 / 被删掉的 key 的稳定 ID：这个请求里不再选它（2026-12-17e）。每被拒一次就少一把可选的，所以"本地重新选 key"的次数是有限的
  const concSkip = new Map();                             // 2026-12-22c：429 并发限流时本请求内短时避开的 key（key.id → 到期毫秒）。只存在这个请求里，不写池子冷却、不影响别的请求
  let concSwitches = 0, concWaitMs = 0;                   // 2026-12-23a：单请求内快速跨组换 key 次数上限 1；在动态并发队列里累计等待的毫秒数
                                                          // 正常选 key、额度错误后的 key 轮换、half-open 回探都带着它（KeyPool 的 candidates / earliestKey / tryProbe 的 skip，2026-12-17f）
  let ui = 0, haveKey = false, keyIdx = NO_KEY, key = null, probing = false, probeChain = false, waits = 0, clearWaits = false, body = null, bodyFor = null, sentOnce = false, via = '', sends = 0, attempted = false, lastErr = null;
  let freeKeyRetried = null;                                // 已为某个真实 ID 用过一次 401 换 key 机会（惰性创建）
  let keyRetryPermit = null;                              // { model, keyId }：本次创建只允许该组合越过去重，创建请求时消费
  let outerAttemptedAfterFree = false;                    // 离开免费段后是否真的发过外层目标
  let goFreeFallbackReject = null;                        // go-free 无可用免费模型转兜底前的原始拒绝（兜底也未发出时交回）
  let fatalFreeReject = null;                             // 嵌套段全组认证拒绝时终止整条请求
  let halfOpenTokens = null;                              // 本请求持有的半开冷却令牌（惰性分配，finish 幂等释放）
  let wsProbeTokens = null;                               // 本请求持有的工作区 429 恢复试请求令牌（惰性分配，finish 幂等释放）
  let concurrentGaveUp = false, lastErrConcurrent = false, concurrentMsg = '', concOverflowed = false, concOverflowForced = false, forceOverflowBlocked = false;   // 并发限流：这一层是不是因为退避耗尽让给了下一层；最近一次上游报错是不是并发限流的 403；是否触发触顶溢出兜底/超额强切兜底
  const isOverflowEligible = async model => {
    if (force && decision.intentRuleId === 'manual-force' && force.model === model) return false;
    if (hasSession && sKey && store.priorityOf(sKey) > 0) return false;
    if (hasSession && preBinding && preBinding.model === model) {
      if (preActive > 0 || !preLastCompleted) return false;
      if (Math.max(0, t0 - preLastCompleted) < snap.concOverflowIdleMs) return false;
    } else if (hasSession && preBinding && preActive > 0) {
      return false;
    }
    const h = decision.history || (() => null)();
    const hist = h || inspectHistory(await loadHistory());
    if (!decision.history) decision.history = hist;
    return !!hist?.safe;
  };
  const lv = model => decision.intentModel + '|' + model; // "级"的键：整级 503 下线 / 回探节奏按"源模型|这一级的模型"记（同一条链上的位置，和直接请求这个模型互不影响）
  const crossCheckNow = async (to, opts) => { const o = parseRequest(await whole()); return crossCheck(to, o ? inspectHistory(o) : inspectHistory(null), opts); };
  const graceBinding = () => { const g = decision.grace, b = g && store.peek(sKey)?.bindings.get(requested); return b && b.providerId === g.provider && b.model === g.model && b.trusted ? { provider: b.providerId, model: b.model, since: b.since, trusted: b.trusted } : null; };   // 夜间宽限：同一 requested 在窗口开始前确认过的那个不在名单里的实际绑定
  // 由池子出 key 的请求：/v1/messages 一律是；count_tokens 只在"这个请求被规则改了道"的时候是（改发专用上游、夜间改发、会话分流 / 强制改到别的模型），
  // 客户端直接要主站模型的 count_tokens 照旧用它自己的凭证（同 16h：pooled = … && (isMsg || target || night)）
  const pooledFor = u => allowed && poolOf(u.t.providerId).KEYS.length > 0 && (isMsg || u.t.isGoFree || (count && (u.t.providerId !== PRIMARY || nightNow || decision.intentModel !== requested)));
  const buildGoReply = (reject) => {
    const code = reject?.status || 503;
    const rejectCode = reject?.code || 'go-free-empty';
    const hdr = { 'x-relay-proxy-reject': rejectCode };
    if (reject?.retryAfterS) hdr['retry-after'] = String(reject.retryAfterS);
    else if (code === 503 || code === 429) hdr['retry-after'] = String(snap.retry.finalRetryAfterS);
    tr.rejectCode = rejectCode;
    tr.reason = (reject?.detail ? `${rejectCode} (${reject.detail})` : rejectCode).slice(0, 60);
    if (reject?.detail && !tr.err) tr.err = String(reject.message || '').slice(0, 200);
    return replyJson(clientRes, code, errorBody(code === 400 ? 'invalid_request_error' : code === 429 ? 'rate_limit_error' : code === 404 ? 'not_found_error' : code === 403 ? 'permission_error' : 'api_error', reject?.message || 'No eligible OpenCode Go free model is available.'), hdr);
  };
  const addRouteStep = step => {
    if (!routeSteps) routeSteps = [];
    if (!step) return;
    if (routeSteps.length && routeSteps[routeSteps.length - 1] === step) { tr.routePath = routeSteps.join(' → '); return; }
    if (routeSteps.length >= 100) return;
    routeSteps.push(step);
    tr.routePath = routeSteps.join(' → ');
  };
  const settleFreeSegment = outcome => {
    const meta = goFreeSegmentMeta;
    if (count || !meta || meta.settled) return;
    meta.settled = true; meta.outcome = outcome;
    if (isGoPinned) return;                               // 点名不增加逻辑池成功 / 耗尽计数
    if (outcome === 'succeeded') { goFreeSucceeded = true; tr.goFreeSucceeded = true; }
    else if (outcome === 'exhausted') { goFreeExhausted = true; tr.goFreeExhausted = true; }
    try {
      goFreePool?.recordTrace({ at: Date.now(), requested: tr.requested || requested, entry: isGoDirect ? 'direct' : 'fallback', path: routeSteps?.length ? routeSteps.join(' → ') : GO_FREE_ALIAS, result: outcome, sends, skipped: meta.skipped || {} });
    } catch { /* ignore */ }
  };
  const noteFreeFailure = (modelId, kind, coolUntil) => {
    const meta = goFreeSegmentMeta;
    if (!meta || isGoPinned) return;
    meta.attempted.set(modelId, { kind, coolUntil });
    if (kind !== 'rate-limit' && kind !== 'transient') meta.allModelTransientOr429 = false;
  };
  // §6 直调 go-free 套餐末级严格评估：任一证据不齐即拒发，默认 subscription_fallback=null
  const trySubscriptionFallback = async () => {
    const subModel = snap.goFree?.subscription_fallback;
    if (!isGoDirect || isGoChat || !subModel || count || clientRes.headersSent || clientRes.destroyed) return { ok: false };
    if (!decision.history?.safe) return { ok: false };
    if (!goFreeSegmentMeta?.hadRealSend || !goFreeSegmentMeta.allModelTransientOr429 || goFreeSegmentMeta.sawAccountStop || goFreeSegmentMeta.sawTerminalClient) return { ok: false };
    if (goFreeSegmentMeta.unverifiedExists) return { ok: false };
    if (sends >= snap.retry.maxAttempts || Date.now() - t0 > snap.retry.budgetMs) return { ok: false };
    const goEp = transport.endpoint(GO_PROVIDER);
    if (!goEp || !providerRouter.checkAdmission({ providerId: GO_PROVIDER, logicalModel: subModel }, null, Date.now()).ok) return { ok: false };
    const gPool = poolOf(GO_PROVIDER);
    const kObj = gPool.KEYS.find(k => gPool.groupWeight(k.group) > 0 && k.quota && !k.quota.stale && Date.now() - k.quota.at <= 60000);
    if (!kObj) return { ok: false };
    const meters = kObj.quota?.meters;
    if (!meters || !['rolling', 'weekly', 'monthly'].every(w => meters[w] && meters[w].remaining > 0 && !meters[w].limited)) return { ok: false };
    // B-02 门禁：必须有可靠证据确认服务端已禁用余额透支（Use balance = false），否则拒发
    if (kObj.quota.balanceDisabled !== true) {
      log(`go-free 套餐末级 ${subModel} 被拒：未确认禁用余额透支（balance-unverified）`);
      return { ok: false, reject: { status: 503, code: 'balance-unverified', message: 'Subscription fallback blocked: unable to verify overage balance is disabled (balance-unverified).' } };
    }
    const target = registry.target(subModel, GO_PROVIDER);
    if (!target) return { ok: false };
    const v = validateSwitch({
      to: target, from: target, policy: snap.policy, forced: false, midLoop: false,
      estimate: estimateContext(decision.history, entryNow?.stats), maxTokens: decision.history.maxTokens || 0, needs: needsFor(decision.history),
      toolChoice: decision.history.toolChoice || '', imageMimes: decision.history.imageMimes || [],
    });
    if (!v.ok) return { ok: false };
    const reqBuf = swapModel(await whole(), target.wireModel);
    const headers = transport.filterRequestHeaders(clientReq.headers);
    getAdapter(target.adapterId).authHeaders(target.adapterId, false, headers, kObj.key);
    ensureGoSession(headers, tr);
    let slot = false;
    try {
      await transport.acquire(goEp, clientReq.relaySignal);
      slot = true;
      sends++; tr.attempts = sends; tr.billing = 'subscription'; tr.viaNode = GO_FREE_ALIAS; tr.routePath = `${GO_FREE_ALIAS} -> ${subModel}@${GO_PROVIDER}`;
      goFreeSubUsed = true;
      const { req, res } = await transport.send(goEp, {
        agentFor, logicalModel: subModel, wireModel: target.wireModel,
        method: clientReq.method, path: clientReq.url, headers, clientHeaders: clientReq.headers, body: reqBuf, signal: clientReq.relaySignal,
        admitted: () => (!clientRes.destroyed && !clientReq.uploadFailed && providerRouter.checkAdmission({ providerId: GO_PROVIDER, logicalModel: subModel }, null, Date.now()).ok) ? '' : 'night',
      }, tr);
      tr.via = subModel; tr.key = kObj.tag; tr.group = kObj.group; tr.keyRaw = kObj.key; tr.caps = target.caps;
      tr.relayGroup = poolOf(GO_PROVIDER).relayGroupOf(kObj, poolOf(GO_PROVIDER).indexOf(kObj.id)) || '';
      const finSub = () => { if (slot) { slot = false; transport.release(goEp); } };
      clientRes.setHeader('x-relay-proxy-upstream', GO_PROVIDER);
      clientRes.setHeader('x-relay-proxy-model', subModel);
      clientRes.setHeader('x-relay-proxy-billing', 'subscription');
      passThrough(clientReq, clientRes, { req, res, status: res.statusCode, model: subModel, via: subModel, providerId: GO_PROVIDER, key: kObj, probing: false, live: () => ({ pool: poolOf(GO_PROVIDER), keyIdx: poolOf(GO_PROVIDER).indexOf(kObj.id) }), isMsg, sends, finish: finSub, tag: () => ` [${GO_PROVIDER}] [套餐末级 ${subModel}]`, bind: null, tr, lv: lv(subModel) });
      return { ok: true };
    } catch {
      if (slot) { slot = false; transport.release(goEp); }
      return { ok: false };
    }
  };
  const plan = async (now, ready = null) => {             // ready = 已经算好的决定（第一次用请求进来时那一份，不重复算）
    concOverflowed = false;
    decision = ready || await decide(now);
    noteDecision();
    nightNow = nightActive(now);
    const nestedCount = decision.nestedFreeCount;
    const isForcedGoFree = !isGoSpecial && decision.intentModel === GO_FREE_ALIAS && decision.intentRuleId === 'manual-force';
    if (isGoSpecial || isForcedGoFree || nestedCount) {
      if (!allowed) { replyJson(clientRes, 401, errorBody('authentication_error', 'Invalid relay credential')); return false; }
      if (isForcedGoFree && (!goFreePool || !snap.goFree?.enabled)) { buildGoReply({ status: 503, code: 'go-free-disabled', message: 'go-free pool is disabled.' }); return false; }
      if (nestedCount && !nestedCount.valid) { buildGoReply({ status: 503, code: 'go-free-binding-unavailable' }); return false; }
      if (!decision.providerAllowed) {
        const end = providerRouter.windowEnd(now), left = Number.isFinite(end) ? Math.max(1, Math.ceil((end - now) / 1000)) : snap.retry.finalRetryAfterS;
        tr.reason = (`夜间规则生效中（${nightLabel()}）`).slice(0, 60);
        replyJson(clientRes, 503, errorBody('api_error', `夜间规则生效中（${nightLabel()}）：当前不允许访问 ${GO_PROVIDER}`), { 'retry-after': String(left) });
        return false;
      }
      attemptedFreeIds ||= new Set();
      const chat = isGoChat && plainChat(decision.history, parsed);
      const flash = chat && (!decision.allowedProviders || decision.allowedProviders.includes(FLASH_PROVIDER)) ? flashTarget() : null;
      const seg = goFreePool.buildFreeSegment({
        chat, mode: (nestedCount || isForcedGoFree) ? 'pool' : goClass.kind, pinnedId: isForcedGoFree ? '' : (goClass.pinnedId || ''), entry: nestedCount ? 'fallback' : isForcedGoFree ? 'forced' : 'direct',
        history: count ? null : decision.history, calib: entryNow?.stats,
        policy: snap.policy, binding: nestedCount?.binding || ((isGoDirect || (isForcedGoFree && binding?.via === GO_FREE_ALIAS)) ? binding : null),
        fromCaps: binding?.model ? (binding.via === GO_FREE_ALIAS ? (goFreePool.snapshot.byModel.get(binding.model)?.caps || goFreePool.snapshot.unavailable.find(u => u.id === binding.model)?.caps) : registry.caps(binding.model, binding.providerId)) || null : null,
        attemptedFreeIds, now, count, forced: !!(isForcedGoFree && decision.forceImmediate),
      });
      if (chat && !seg.stop && SNAP.goFree?.enabled) {
        if (count && (binding?.providerId === FLASH_PROVIDER || (flash && !binding && seg.reject?.code === 'go-free-empty'))) {
          buildGoReply({ status: 501, code: 'go-free-count-unsupported', message: 'Flash does not support count_tokens.' });
          return false;
        }
        // 只把官方免费 Flash 追加在所有 Go 候选之后，使用独立密钥池与并发槽。
        if (!count && flash && !attemptedFreeIds.has(FLASH_MODEL) && !goFreePool.chatRestriction(now) &&
            (seg.units.length || ['go-free-empty', 'go-free-rate-limited', 'go-free-exhausted'].includes(seg.reject?.code))) {
          seg.units.push({ ...flash, isZhipu: true, actualId: FLASH_MODEL, innerIndex: seg.units.length,
            eligibleKeyIds: new Set(poolOf(FLASH_PROVIDER).KEYS.map(k => k.id)) });
        }
      }
      const goFbModels = (!isGoChat && !isGoPinned && !count && (isGoDirect || (isForcedGoFree && !decision.forceFallbackDisabled)))
        ? (snap.fallbacks[GO_FREE_ALIAS] || []) : [];
      const goFbLevels = goFbModels.length
        ? providerRouter.levels({
            ...decision,
            orderedModels: goFbModels.map(canon).filter(m => m && m !== GO_FREE_ALIAS && m !== GO_CHAT_ALIAS),
            fallbacks: goFbModels.map(m => ({ model: canon(m), ruleId: 'configured-model-chain', kinds: ['any'] })),
          }, {
            binding: binding?.via === GO_FREE_ALIAS ? null : binding,
            preferRegistry: !binding || decision.history?.safe === true,
            wireHints: Object.fromEntries(goFbModels.map(m => [canon(m), m])),
          })
        : [];
      if (!seg.units.length) {
        if (goFbLevels.length > 0) {
          goFreeFallbackReject = seg.reject || { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go free model is available.' };
          levels = goFbLevels;
          units = goFbLevels.flatMap(l => l.targets.map(t => ({ lv: l, t, fails: 0, failMs: 0, done: false })));
          fbOn = isMsg;
          tr.viaNode = GO_FREE_ALIAS;
          routeSteps ||= []; addRouteStep(GO_FREE_ALIAS);
          tr.reason = `${goFreeFallbackReject.detail ? `${goFreeFallbackReject.code} (${goFreeFallbackReject.detail})` : goFreeFallbackReject.code} → 兜底 ${goFbLevels[0].model}`.slice(0, 60);
          log(`${GO_FREE_ALIAS} 无可用免费模型（${goFreeFallbackReject.code}${goFreeFallbackReject.detail ? ':' + goFreeFallbackReject.detail : ''}），转兜底 ${goFbLevels.map(l => l.model).join(' → ')} ${clientReq.url}`);
          quotaGaveUp.clear();
          return true;
        }
        tr.viaNode = isForcedGoFree ? GO_FREE_ALIAS : (isGoDirect ? requested : '');
        tr.routePath = isForcedGoFree ? `${GO_FREE_ALIAS} -> none` : (isGoDirect ? `${requested} -> none` : `${goClass.pinnedId} -> none`);
        buildGoReply(seg.reject || { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go free model is available.' });
        return false;
      }
      if (count) {
        const target = seg.units[0];
        const lvCount = { model: target.actualId, isGoFree: true, checked: true, targets: [{ ...target, logicalModel: target.actualId }] };
        levels = [lvCount];
        units = [{ lv: lvCount, t: lvCount.targets[0], fails: 0, failMs: 0, done: false }];
        fbOn = false;
        return true;
      }
      goFreeEntered = isGoDirect || isForcedGoFree;
      goFreeSegmentMeta = makeFreeMeta(seg, { direct: isGoDirect, entry: isForcedGoFree ? 'forced' : 'direct', parentIntent: decision.intentModel });
      goFreeSegmentMeta.entered = true;
      if (!isGoPinned && !count) {
        tr.goFreeEntered = true;
        if (isGoDirect || isForcedGoFree) { routeSteps ||= []; addRouteStep(isForcedGoFree ? GO_FREE_ALIAS : requested); }
      }
      tr.viaNode = isForcedGoFree ? GO_FREE_ALIAS : (isGoDirect ? requested : '');
      const freeLv = { model: isForcedGoFree ? GO_FREE_ALIAS : (isGoDirect ? requested : goClass.pinnedId), kind: (isGoDirect || isForcedGoFree) ? 'pool' : 'pinned', isGoFree: true, checked: true, ruleId: decision.intentRuleId, kinds: ['any'], ...(isForcedGoFree ? { entry: 'forced' } : {}), targets: seg.units.map(u => ({ ...u, logicalModel: u.actualId, isGoFree: true })) };
      levels = [freeLv, ...goFbLevels];
      units = [...freeLv.targets.map(t => ({ lv: freeLv, t, fails: 0, failMs: 0, done: false })), ...goFbLevels.flatMap(l => l.targets.map(t => ({ lv: l, t, fails: 0, failMs: 0, done: false })))];
      fbOn = isMsg && (isGoDirect || isForcedGoFree);
      quotaGaveUp.clear();
      return true;
    }
    if (decision.nestedFreeBinding) {
      if (!allowed) { replyJson(clientRes, 401, errorBody('authentication_error', 'Invalid relay credential')); return false; }
      const nb = decision.nestedFreeBinding;
      attemptedFreeIds ||= new Set();
      const seg = goFreePool.buildFreeSegment({
        mode: 'pool', entry: 'fallback', history: decision.history, calib: entryNow?.stats,
        policy: snap.policy, binding: nb.binding, fromCaps: nb.entry.caps, attemptedFreeIds, now, count,
      });
      if (!seg.units.length) {
        if (seg.stop) { buildGoReply(seg.reject); return false; }
        buildGoReply(seg.reject || { status: 400, code: 'history', message: 'Cannot continue nested go-free tool loop.' });
        return false;
      }
      goFreeEntered = true;
      goFreeSegmentMeta = makeFreeMeta(seg, { direct: false, entry: 'fallback', parentIntent: nb.parentIntent || decision.intentModel });
      goFreeSegmentMeta.entered = true;
      tr.goFreeEntered = true;
      routeSteps ||= []; addRouteStep(GO_FREE_ALIAS);
      tr.viaNode = GO_FREE_ALIAS;
      levels = [{ model: GO_FREE_ALIAS, kind: 'pool', isGoFree: true, checked: true, ruleId: 'existing-binding', kinds: ['any'], entry: 'fallback', targets: seg.units.map(u => ({ logicalModel: u.actualId, wireModel: u.wireModel, providerId: u.providerId, adapterId: u.adapterId, keyPoolRef: u.keyPoolRef, caps: u.caps, eligibleKeyIds: u.eligibleKeyIds, isGoFree: true, generation: u.generation, segmentId: u.segmentId, innerIndex: u.innerIndex, halfOpen: false, halfOpenKeyObj: null, compat: u.compat })) }];
      units = levels[0].targets.map(t => ({ lv: levels[0], t, fails: 0, failMs: 0, done: false }));
      fbOn = isMsg;
      quotaGaveUp.clear();
      return true;
    }
    if (decision.nestedFreeRevoked?.catalogBlocked) {
      tr.rejectCode = 'go-free-catalog'; tr.reason = 'go-free-catalog';
      replyJson(clientRes, 503, errorBody('api_error', 'OpenCode Go catalog authorization was rejected for all keys.'), { 'x-relay-proxy-reject': 'go-free-catalog', 'retry-after': String(snap.retry.finalRetryAfterS) });
      return false;
    }
    if (decision.nestedFreeRevoked && decision.midLoop) {
      tr.rejectCode = 'history';
      tr.reason = 'nested go-free revoked mid-loop';
      replyJson(clientRes, 400, errorBody('invalid_request_error', `Nested go-free binding is no longer eligible (${decision.nestedFreeRevoked.reason}); cannot switch mid-loop.`), { 'x-relay-proxy-reject': 'history' });
      return false;
    }
    for (const raw of [...(snap.fallbacks[decision.intentModel] || []), ...(snap.chains[decision.intentModel] || [])]) {
      const cRaw = canon(raw);
      if (cRaw !== GO_FREE_ALIAS) wireHints[cRaw] ??= raw;
    }
    if (binding?.via === GO_FREE_ALIAS && (count || decision.orderedModels.includes(binding.model) || decision.intentModel === binding.model)) {
      buildGoReply({ status: 503, code: 'go-free-binding-unavailable' });
      return false;
    }
    levels = providerRouter.levels(decision, { binding, preferRegistry: !binding || decision.history?.safe === true, wireHints });
    if (!levels.length) { deny({ code: 'unknown', reason: `没有能发 ${decision.intentModel} 的 provider（${decision.allowedProviders ? '夜间只允许 ' + decision.allowedProviders.join('、') : '没有配置'}）` }); return false; }
    if (levels.some(l => l.isGoFree) || decision.fallbacks?.some(f => f.model === GO_FREE_ALIAS)) routeSteps ||= [];
    if (levels.length > 1 && snap.fallbackForce.has(decision.intentModel)) { levels.shift(); log(`联调（fallback_force）：${decision.intentModel} 的请求直接从兜底模型 ${levels[0].model} 开始发 ${clientReq.url}`); }   // 仅供联调：强制从第 1 级兜底模型开始发（同 16h 的 --fallback-force），跨模型的硬校验照做
    if (levels[0].isGoFree) { deny({ code: 'unknown', reason: 'go-free 不能作为外层首层' }); return false; }
    if (decision.crossModel || levels[0].targets[0].logicalModel !== decision.fromModel) {
      if (count && levels[0].targets[0].caps?.count_tokens === false) { replyJson(clientRes, 501, errorBody('not_found_error', `${levels[0].targets[0].providerId} 没有 count_tokens 接口`), { 'x-relay-proxy-reject': 'count-tokens' }); return false; }
      const v = crossCheck(levels[0].targets[0]);       // 第一层要跨模型：硬校验过不了就不发（夜间强制截止的例外由 crossCheck 自己带进去）
      if (!v.ok) { deny(v); return false; }
      decision.crossModel = true;
    }
    levels[0].checked = true;
    if (isMsg && live && !sentOnce && !desiredEffort && levels[0].targets[0].wireModel !== requestedRaw) {   // 要改 model 而请求体还在收：只换第一块，后面的上传照旧边收边发（强制思考级别要改整份 JSON，不能走这条流式快路径）
      const first = live.cs[0];
      if (first && MODEL_HEAD.test(first.subarray(0, 256).toString('utf8'))) {
        swappedFirst = swapModel(first, levels[0].targets[0].wireModel); origFirst = first;
        live.cs[0] = swappedFirst; live.len += swappedFirst.length - first.length;
      }
    }
    units = [];
    for (const l of levels) {
      if (l.isGoFree) units.push({ lv: l, t: { logicalModel: GO_FREE_ALIAS, wireModel: '', providerId: GO_PROVIDER, isGoFreePoolNode: true }, fails: 0, failMs: 0, done: false });
      else for (const t of l.targets) units.push({ lv: l, t, fails: 0, failMs: 0, done: false });
    }
    fbOn = isMsg && (levels.length > 1 || units.some(pooledFor));   // 能换 key / 能兜底的请求才接管 429 / 503（和 16h 的 fbOn 同义）
    quotaGaveUp.clear();
    return true;
  };
  // 夜间截止跨在了排队 / 退避 / 换 key 的中间：这个请求手里还是截止前的决定（宽限里"继续用原绑定"），而原上游现在一个请求都不许发了。
  // 客户端还没收到任何内容 → 用最新的时刻重算一次意图（现在按夜间规则改发，工具循环中也强制），候选从头再走。
  // 每个请求最多一次、不递归；重算后没有能发的候选 / 第一层过不了硬校验 → 明确的错误，绝不退回原候选
  const reroute = async () => {                            // → 'again'（候选重算好了，从头再走）| 'replied'（重算后没有能发的 / 过不了硬校验，已经回了明确错误）| 'no'（不满足重算的条件）
    if (rerouted || clientRes.headersSent || clientRes.destroyed || clientReq.uploadFailed) return 'no';
    if (count && units[ui]?.t.isGoFree) {
      buildGoReply({ status: 503, code: 'go-free-binding-unavailable' });
      return 'replied';
    }
    rerouted = true;
    log(`夜间截止落在这个请求中间：按当前时刻重算意图，改发夜间规则允许的候选 ${clientReq.method} ${clientReq.url}`);
    if (!(await plan(Date.now()))) return 'replied';
    ui = 0; haveKey = false; key = null; probing = false; probeChain = false; waits = 0; body = null; bodyFor = null;
    return 'again';
  };
  // 第一次走到某一层（兜底模型）：这一层的激活条件（规则的 match.failureKinds：只在上一层因为某种失败放弃之后才用）+ 跨模型的硬校验。
  // checked = 这一层判过了；返回这一层还能不能用。普通请求到这一步才读请求体（平时不解析）：按真实历史校验，读不出来按不安全处理。过不了的整层跳过，也不回探
  const activate = async l => {
    if (l.checked) return units.some(x => x.lv === l && !x.done);
    if (l.isGoFree && l.entry === 'fallback') {
      if (visitedSegments?.has(GO_FREE_ALIAS)) { l.checked = true; for (const x of units) if (x.lv === l) x.done = true; return false; }
      const fb = decision.fallbacks.find(f => f.model === GO_FREE_ALIAS);
      const on = !fb || fb.kinds.includes('any') || fb.kinds.some(k => k === 'exhausted' ? quotaGaveUp.has(decision.intentModel) || outerExhausted || modelExhausted(decision.intentModel, Date.now()) : (k === 'concurrent' && outerConcurrent) || yielded.has(k));
      l.checked = true;
      if (!on || !allowed || !goFreePool || !snap.goFree?.enabled) {
        for (const x of units) if (x.lv === l) x.done = true;
        log(`${GO_FREE_ALIAS} 这次不用作兜底（${!on ? '激活条件不成立' : !allowed ? '客户端未授权专用渠道' : '功能未开启'}） ${clientReq.url}`);
        return false;
      }
      visitedSegments ||= new Set();
      visitedSegments.add(GO_FREE_ALIAS);
      attemptedFreeIds ||= new Set();
      goFreeEntered = true;
      const o = decision.history ? null : parseRequest(await whole());
      const h = decision.history || (o ? inspectHistory(o) : inspectHistory(null));
      const fm = decision.fromModel;
      const fromProv = binding?.model === fm ? binding.providerId : registry.providersOf(fm)[0];
      const seg = goFreePool.buildFreeSegment({
        mode: 'pool', entry: 'fallback', history: h, calib: entryNow?.stats,
        policy: snap.policy, forced: !!(decision.forcedByDeadline || decision.forceImmediate || concOverflowForced), binding: binding?.via === GO_FREE_ALIAS ? binding : null,
        fromCaps: registry.caps(fm, fromProv), attemptedFreeIds, now: Date.now(), count,
      });
      const idx = units.findIndex(x => x.lv === l);
      if (idx >= 0) {
        if (!seg.units.length) {
          units[idx].done = true;
          if (seg.stop) { fatalFreeReject = seg.reject || { status: 503, code: 'go-free-catalog', message: 'OpenCode Go catalog authorization was rejected for all keys.' }; return false; }
          log(`${GO_FREE_ALIAS} 嵌套段无可用免费模型（${seg.reject?.code || 'empty'}），继续外层 ${clientReq.url}`);
          return false;
        }
        goFreeEntered = true;
        goFreeSegmentMeta = makeFreeMeta(seg, { direct: false, entry: 'fallback', parentIntent: decision.intentModel });
        goFreeSegmentMeta.entered = true;
        tr.goFreeEntered = true;
        tr.viaNode = GO_FREE_ALIAS;
        routeSteps ||= []; addRouteStep(GO_FREE_ALIAS);
        const expanded = seg.units.map(u => ({ lv: l, t: { logicalModel: u.actualId, wireModel: u.wireModel, providerId: u.providerId, adapterId: u.adapterId, keyPoolRef: u.keyPoolRef, caps: u.caps, eligibleKeyIds: u.eligibleKeyIds, isGoFree: true, generation: u.generation, segmentId: u.segmentId, innerIndex: u.innerIndex, halfOpen: u.halfOpen, halfOpenKeyObj: u.halfOpenKeyObj, compat: u.compat }, fails: 0, failMs: 0, done: false }));
        l.targets = expanded.map(e => e.t);
        units.splice(idx, 1, ...expanded);
        return true;
      }
      return false;
    }
    l.checked = true;
    const model = l.model, fb = decision.fallbacks.find(f => f.model === model);
    const on = !fb || fb.kinds.includes('any') || fb.kinds.some(k => k === 'exhausted' ? quotaGaveUp.has(decision.intentModel) || outerExhausted || modelExhausted(decision.intentModel, Date.now()) : (k === 'concurrent' && outerConcurrent) || yielded.has(k));
    if (on && (model === decision.fromModel || (decision.history ? crossCheck(l.targets[0]) : await crossCheckNow(l.targets[0])).ok)) return true;
    for (const x of units) if (x.lv === l) x.done = true;
    log(`${model} 这次不用作兜底（${on ? '跨模型校验没有通过：' + lastCheck : '激活条件不成立'}） ${clientReq.url}`);
    return false;
  };
  // 当前这一层之后还有没有能用的候选：同一层的别的 provider，或者后面某一层（纯预看，不消耗槽位/不修改 visitedSegments/不永久置 checked）
  const nextCandidate = async ({ forceMidLoop = false } = {}) => {
    if (units.slice(ui + 1).some(x => x.lv === units[ui].lv && !x.done)) return true;
    const hasConcurrent = yielded.has('concurrent') || outerConcurrent;
    for (const l of levels.slice(levels.indexOf(units[ui].lv) + 1)) {
      if (l.isGoFree && l.entry === 'fallback') {
        if (visitedSegments?.has(GO_FREE_ALIAS) || !allowed || !goFreePool || !snap.goFree?.enabled) continue;
        const fb = decision.fallbacks.find(f => f.model === GO_FREE_ALIAS);
        const on = !fb || fb.kinds.includes('any') || fb.kinds.some(k => k === 'exhausted' ? quotaGaveUp.has(decision.intentModel) || outerExhausted || modelExhausted(decision.intentModel, Date.now()) : (k === 'concurrent' || hasConcurrent || yielded.has(k)));
        if (on && goFreePool.snapshot.ranked.length > 0) return true;
        continue;
      }
      if (l.checked) { if (units.some(x => x.lv === l && !x.done)) return true; continue; }
      const model = l.model, fb = decision.fallbacks.find(f => f.model === model);
      const on = !fb || fb.kinds.includes('any') || fb.kinds.some(k => k === 'exhausted' ? quotaGaveUp.has(decision.intentModel) || outerExhausted || modelExhausted(decision.intentModel, Date.now()) : (k === 'concurrent' || hasConcurrent || yielded.has(k)));
      if (on && (model === decision.fromModel || (decision.history ? crossCheck(l.targets[0], decision.history, { forceMidLoop }) : await crossCheckNow(l.targets[0], { forceMidLoop })).ok)) return true;
    }
    return false;
  };
  // 并发限流退避耗尽、下一层又没能应答时交还客户端的 429（同 16h：Claude Code 拿到 429 会按 Retry-After 自己重试，回合不会被 403 杀死）
  const concurrent429 = () => concurrentReply(clientRes, snap.retry.finalRetryAfterS, concurrentMsg || 'Upstream concurrent limit', tr);

  const kLabel = () => (key ? ` [key ${key.label}]` : '');
  const tag = () => ` [${ui < units.length ? units[ui].t.providerId : PRIMARY}]${via ? ` [模型 ${decision.intentModel}→${via}]` : ` [模型 ${decision.intentModel}]`}${tr.forced ? ' [会话强制]' : ''}${tr.night ? ' [夜间规则]' : ''}${kLabel()}`;
  const giveUp = async (why, noReroute = false) => {       // 链走完 / 预算用完 / 一个能发的都没有。返回 true = 已经给客户端回了（调用方直接结束）；false = 没回 —— 候选按当前时刻重算过了，调用方从头再走
    if (goFreeEntered && !isGoPinned) {
      const meta = goFreeSegmentMeta;
      const hadSend = !!meta?.hadRealSend;
      if (isGoDirect && !outerAttemptedAfterFree) {
        settleFreeSegment(leaveFreeOutcome(meta));
        if (hadSend) {
          const sub = await trySubscriptionFallback();
          if (sub.ok) return true;
          if (sub.reject) { buildGoReply(sub.reject); return true; }
        }
      }
      if (!hadSend) {
        if (isGoDirect && !outerAttemptedAfterFree) {
          buildGoReply(meta?.wsReject || meta?.lastReject || { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go free model is available.' });
          return true;
        }
        settleFreeSegment(leaveFreeOutcome(meta));
      } else {
        if (!meta.settled) settleFreeSegment(leaveFreeOutcome(meta));
        if (!outerAttemptedAfterFree) {
          const rl = freeRateLimitInfo(meta, Date.now());
          if (rl.ok) {
            buildGoReply({ status: 429, code: 'go-free-rate-limited', retryAfterS: rl.retryAfterS, message: 'All eligible OpenCode Go free models are rate limited.' });
            return true;
          }
          if (isGoDirect || meta.allModelTransientOr429) {
            buildGoReply({ status: 503, code: 'go-free-exhausted', message: 'All eligible OpenCode Go free models are temporarily unavailable.' });
            return true;
          }
        }
      }
    }
    // 夜间硬规则：整条链上此刻没有任何一个 provider 允许发 → 标准夜间错误（Retry-After = 距离窗口结束），不能把截止前那次上游错误原样带回（403 会被 Claude Code 当成鉴权失败）。
    // 截止落在这个请求中间（排队 / 退避 / 换 key）的先按当前时刻重算一次意图（reroute），重算不了 / 已经重算过才回错误
    if (nightActive() && units.length && units.every(x => !providerRouter.checkAdmission({ providerId: x.t.providerId, logicalModel: x.t.logicalModel }, graceBinding(), Date.now()).ok)) {
      const r = noReroute ? 'no' : await reroute();
      if (r === 'again') return false;
      if (r === 'replied') return true;
      const now = Date.now(), end = providerRouter.windowEnd(now);
      const left = Number.isFinite(end) ? Math.max(1, Math.ceil((end - now) / 1000)) : snap.retry.finalRetryAfterS;
      tr.reason = (`夜间规则生效中（${nightLabel()}）`).slice(0, 60);
      log(`夜间规则：此刻不允许发往任何候选（${why}），回 503${lastErr ? `（截止前的上游错误 ${lastErr.status} 不交回）` : ''} ${clientReq.url}${tag()}`);
      replyJson(clientRes, 503, errorBody('api_error', `relay-retry-proxy: 此刻没有可用的上游渠道（夜间规则生效中（${nightLabel()}），这段时间不调用 New API）`), { 'retry-after': String(left) });
      return true;
    }
    if (concurrentGaveUp && (!lastErr || lastErrConcurrent)) { concurrent429(); return true; }   // 并发限流退避耗尽后让给了下一层，而下一层没报自己的错（没轮到 / 都在熔断 / 它也是并发限流）：按并发限流耗尽回 429，不回 503、更不把 403 交回去
    if (lastErr) {
      log(`优先级链走完（${levels.map(l => l.model).join(' → ')}），把最后一次上游错误 ${lastErr.status}${isConcurrentErr(lastErr) ? '（并发限流归一为 429）' : ' 原样'}带回 ${clientReq.url}${tag()}`);
      passError(clientRes, lastErr, tr, lastErr.status === 429 && (lastErrConcurrent || tr.reason.includes('并发限流')) ? { 'retry-after': String(snap.retry.finalRetryAfterS) } : undefined);
      return true;
    }
    const coolEnd = u => { const p = poolOf(u.t.providerId), m = u.t.logicalModel; return pooledFor(u) ? p.earliestCool(m) : p.pairT(NO_KEY, m); };   // 这一层最早什么时候又有可用的候选（自带凭证的请求看它自己那一格的冷却）
    let remembered = null;                                // 一次都没打到上游、全在熔断：不再"强制试一次"。把这个模型最近一次的上游报错原样带回（有的话）
    if (!attempted && !isGoSpecial) for (const u of units) { const e = poolOf(u.t.providerId).lastErr.get(u.t.logicalModel); if (e) remembered = e; }
    if (remembered) {
      let until = Infinity;
      for (const u of units) { const t = coolEnd(u); if (t < until) until = t; }
      const left = Number.isFinite(until) && until > Date.now() ? Math.max(1, Math.ceil((until - Date.now()) / 1000)) : 0;
      log(`${decision.intentModel} 上所有 key 都在熔断中，把最近一次的上游报错 ${remembered.status}${isConcurrentErr(remembered) ? '（并发限流归一为 429）' : ' 原样'}带回${left ? `（约 ${left} 秒后有 key 恢复，Retry-After）` : ''} ${clientReq.url}${tag()}`);
      passError(clientRes, remembered, tr, left ? { 'retry-after': String(left) } : null);
      return true;
    }
    if (!attempted && !lastErr && goFreeFallbackReject) {
      buildGoReply(goFreeFallbackReject);
      return true;
    }
    let until = Infinity;
    for (const u of units) { const t = coolEnd(u); if (t < until) until = t; }
    const left = Number.isFinite(until) && until > Date.now() ? Math.max(1, Math.ceil((until - Date.now()) / 1000)) : 0;
    if (!tr.reason) tr.reason = why.slice(0, 60);
    log(`没有可用的上游渠道（${why}），回 503${left ? `，${left} 秒后可重试` : ''} ${clientReq.url}${tag()}`);
    replyJson(clientRes, 503, errorBody('api_error', `relay-retry-proxy: 此刻没有可用的上游渠道（${why}）${left ? `，约 ${left} 秒后可重试` : ''}`), { 'retry-after': String(left || snap.retry.finalRetryAfterS) });
    return true;
  };
  if (!(await plan(t0, decision))) return;                // 第一次：意图 → 候选（夜间截止后排队 / 退避里的重算见 reroute）
  const budgetOut = async () => {                          // 次数 / 总时长用完：不再发（零新增上游请求），按现有方式收尾（夜间规则 503 / 并发 429 / 最后一次真实的上游错误 / 结构化 503 + Retry-After）
    if (goFreeSegmentMeta) { goFreeSegmentMeta.budgetExhausted = true; goFreeSegmentMeta.nonRateTerminal = true; }
    log(`${sends >= snap.retry.maxAttempts ? `重试次数用完（${snap.retry.maxAttempts} 次）` : `重试预算用完（${snap.retry.budgetMs}ms）`}，不再重试 ${clientReq.url}${tag()}`);
    return giveUp(sends ? '候选都用完了' : '重试预算用完', true);
  };
  // round = 第几轮循环，只用来区分"第一次发送之前"：第一次正常发送不受总预算限制（上传 / 排队各有自己的超时）；之后（重算过、真实重试过、本地重新选过 key）每次再发之前都要再看一眼总预算
  const modelSession = hasSession ? sKey : '';
  let passedThrough = false, modelSlot = false, modelScopeKey = '', modelConfirmed = false, modelProbedUp = false, modelBoosted = false, modelEnteredAt = 0;   // 2026-12-23c：动态并发槽提升到循环外，跨快速换 key 复用且保证异常/退出不泄漏
  const releaseModelSlot = () => {
    if (!modelSlot) return;
    const sk = modelScopeKey, conf = modelConfirmed, dur = conf && modelEnteredAt ? Math.max(0, Date.now() - modelEnteredAt) : 0;
    modelSlot = false; modelScopeKey = ''; modelConfirmed = false; modelProbedUp = false; modelBoosted = false; modelEnteredAt = 0;
    adaptive.release(sk, { confirmed: conf, session: modelSession, durationMs: dur });
  };
  try {
  for (let round = 0; ; round++) {
    if (clientRes.destroyed || clientReq.uploadFailed) return;   // 客户端已断开（如用户中断），或上传中途出了问题（入口已经应答了），不再重发
    if (sends >= snap.retry.maxAttempts || (round > 0 && Date.now() - t0 > snap.retry.budgetMs)) {   // 真实尝试次数只数真正发出去的（sends，2026-12-17d R-03）：排队、跳过候选、换 key、发送前被准入拒绝都不占次数；总时长从请求进来算起、不重置（成功流的生成时间不受限）
      if (await budgetOut()) return;
      continue;
    }
    probing = false;
    if (clearWaits) { waits = 0; clearWaits = false; }   // 退避序列的下标：上一次上游应答之后换了 key / 换了模型，就从头数（和 16h 的 attempt = -1 同义）；只有 403 并发限流 / 网络错误的连续退避才往下数
    if (live && sentOnce) { await whole(); live = null; body = null; bodyFor = null; if (clientRes.destroyed) return; }   // 重发：用完整的请求体（客户端还没发完就等它发完；等的过程中客户端断了就不发了）
    if (!haveKey) {
      let found = false, again = false;
      while (ui < units.length && !found) {
        let u = units[ui];
        let model = u.t.logicalModel, now = Date.now();
        if (!(await activate(u.lv))) {
          if (fatalFreeReject) { buildGoReply(fatalFreeReject); return; }
          ui++; continue;
        }              // 第一次走到这一层（兜底模型）：激活条件 / 跨模型的硬校验过不了 → 整层跳过（也不回探），见 activate
        u = units[ui]; model = u.t.logicalModel; now = Date.now();
        if (u.t.isGoFreePoolNode) { ui++; continue; }
        if (!u.t.isGoFree && goFreeEntered && !isGoPinned && goFreeSegmentMeta && !goFreeSegmentMeta.settled) settleFreeSegment(leaveFreeOutcome(goFreeSegmentMeta));
        if (!providerRouter.checkAdmission({ providerId: u.t.providerId, logicalModel: model }, graceBinding(), now).ok) {
          const r = await reroute();                      // 夜间截止落在了这个请求中间（退避 / 换 key 之后过了截止）：按当前时刻重算意图，改发夜间规则允许的候选
          if (r === 'again') { again = true; break; }
          if (r === 'replied') return;
          u.done = true; ui++; continue;
        }   // 夜间硬准入：这个 provider 此刻不能发
        const pool = poolOf(u.t.providerId), pooled = pooledFor(u);
        const onlyKeys = u.t.isGoFree ? u.t.eligibleKeyIds : null;
        if (u.t.isGoFree) {
          const permit = keyRetryPermit && keyRetryPermit.model === model ? keyRetryPermit : null;
          if (attemptedFreeIds?.has(model) && !permit) { u.done = true; ui++; continue; }
          if (count && !pooled) return buildGoReply({ status: 503, code: 'go-free-empty' });
          const availGo = u.done ? [] : pool.candidates(model, pooled, now, lv(model), shunned, onlyKeys);
          if (permit) {
            const pi = pool.indexOf(permit.keyId);
            if (pi >= 0 && availGo.includes(pi) && !shunned.has(permit.keyId)) {
              keyIdx = pi; key = pool.KEYS[pi]; found = true; break;
            }
            keyRetryPermit = null;
            if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
            settleFreeSegment('blocked');
            return lastErr ? passError(clientRes, lastErr, tr) : buildGoReply({ status: 503, code: 'go-free-revoked', message: 'Replacement key is no longer eligible.' });
          }
          if (availGo.length) {
            keyIdx = pool.choose(model, availGo, binding && binding.model === model && binding.providerId === u.t.providerId ? binding : null, now);
            key = keyIdx !== null && keyIdx >= 0 ? pool.KEYS[keyIdx] : null;
            found = keyIdx !== null;
            break;
          }
          if (count) return buildGoReply({ status: 503, code: 'go-free-key-unavailable' });
          u.done = true; ui++; continue;
        }
        const probes = u.lv === levels[0] && decision.intentRuleId === 'weekday-peak' ? Math.max(snap.KEY_PROBES, pool.KEYS.length) : snap.KEY_PROBES;   // 时段分流最多检查一轮活动池，仍受总探测时长限制
        const avail = u.done ? [] : pool.candidates(model, pooled, now, lv(model), shunned, onlyKeys);   // 这一层这个 provider 现在可用的 key（本请求已放弃的、发送前被发现不可用的，都视为没有）
        if (avail.length && u.fails < probes) {           // 本请求在这一层的试 key 额度用完就不再选
          keyIdx = pool.choose(model, avail, binding && binding.model === model && binding.providerId === u.t.providerId ? binding : null, now);
          key = keyIdx !== null && keyIdx >= 0 ? pool.KEYS[keyIdx] : null;
          found = keyIdx !== null;
          break;
        }
        if (!avail.length && fbOn && !(attempted && pool.KEYS.length === 1 && levels.length === 1 && u.t.providerId !== PRIMARY && pooled)) {
          const pr = pool.tryProbe(model, pooled, now, lv(model), shunned);   // 这一层所有 key 都在熔断，但离上次"回探"已超过 PROBE_MS → 放一个请求回去探（half-open：同一个模型同一时刻只放一个）；不拿这个请求已经放弃的 key 探，池里的 key 都被它放弃过就不探（名额留给别的请求，2026-12-17f）
          if (pr) { keyIdx = pr.i; key = pr.i >= 0 ? pool.KEYS[pr.i] : null; probing = true; found = true; log(`回探 ${model}：${pooled && key ? `用 key ${key.label}` : ''}试一次，成功就切回 ${clientReq.url}`); break; }
        }
        if (!avail.length) pool.noteSkip(model, pooled, now, lv(model));   // 只记"整层都没有可用 key"的情况；"本请求额度用完"上面已经记过
        u.done = true; ui++;                               // 夜间不准发 / 这一个 provider 的 key 都不可用：下一个 provider / 下一层
      }
      if (again) continue;
      if (!found) { if (await giveUp(attempted ? '候选都用完了' : nightActive() ? `夜间规则生效中（${nightLabel()}）` : 'key 都在熔断中')) return;
        continue;
      }
    }
    haveKey = false;
    const u = units[ui], model = u.t.logicalModel, providerId = u.t.providerId, dest = transport.endpoint(providerId), home = poolOf(providerId), pooled = pooledFor(u);
    const isGoUnit = !!u.t.isGoFree, isFlash = !!u.t.isZhipu;
    if (probeChain) { probeChain = false; probing = true; }   // 回探失败后换下一把 key 接着探（同一条回探链）：这一次仍然算回探，不受"它还在熔断"的限制
    const isGoPoolHead = isGoDirect || u.lv.entry === 'forced';
    via = u.lv === levels[0] && !isGoPoolHead ? '' : model;                 // via 非空 = 本次请求已改用兜底模型
    if (isGoUnit && u.lv === levels[0] && !isGoPoolHead) via = '';
    tr.upstream = providerId;                              // 这条记录算在哪个上游头上（没等到 2xx 就被换掉的尝试也要有：页面的色条、统计都按它）
    let pool = home;                                       // pool = 读 / 记这把 key 状态用的"此刻的那一份池子"（key 池可能在这个请求排队 / 等请求体 / 压缩的期间热加载过 → 每次 await 之后 resync()）；home = 选 key、登记回探时的那一份
    // 2026-12-17e：key 的状态一律按稳定 ID 到"此刻的那一份池子"里重新找，不认发请求那一刻的实例和下标。返回这把 key 在当前池里的下标；
    // 走池子的请求 < 0 = 已经不在池里（删掉 / 停用了）；不走池子的请求（客户端自带凭证）一直是 NO_KEY
    const resync = () => { pool = poolOf(providerId); return key ? pool.indexOf(key.id) : pooled ? -1 : NO_KEY; };
    const gone = () => pooled && !!key && keyIdx < 0;      // 这把 key 已经不在当前池里：冷却 / 限额这些不往池子里写（下标是 -1，写了也没人读）
    let prevSentOnce = false, prevAttempted = false, prevSentAt;   // 这一次发送之前的几个状态（发送前被准入拒绝时要原样退回去）
    let released = false, slot = false;                      // slot = 这个请求真的占到了并发槽（acquire 被拒 = 队列满 / 排队超时 / 排队时断开 时没有占到，不能 release，不然会把别人占着的槽放掉、把排队中的请求放进去）
    let sendCounted = false, pendingFreeReject = null, admittedToken = null, admittedWsToken = null, admittedCoolGen = 0, admittedWsGen = 0, attemptHolder = null, attemptWsHolder = null;
    let attemptToken = null, attemptWsToken = null, attemptCoolGen = 0, attemptWsGen = 0;
    const releaseEndpoint = () => {
      if (released) return;
      released = true; active.delete(tr);
      if (probing) home.probeDone(model);
      if (halfOpenTokens) for (const tok of halfOpenTokens) { try { goFreePool?.releaseHalfOpen(tok.model, tok.keyObj, tok); } catch { /* ignore */ } }
      if (wsProbeTokens) for (const wtok of wsProbeTokens) { try { goFreePool?.releaseWorkspaceProbe(wtok); } catch { /* ignore */ } }
      if (slot) { slot = false; transport.release(dest); }
    };
    const finish = () => { releaseEndpoint(); releaseModelSlot(); };
    try {
      // 预选和排队前只读：先查工作区限制，再查模型冷却（不抢半开/恢复试请求令牌）
      if (isGoUnit && !isFlash && goFreePool) {
        const wsPeek = goFreePool.peekWorkspaceLimit(key, Date.now(), { count });
        if (!wsPeek.ok) {
          const altKeys = pool.candidates(model, true, Date.now(), lv(model), shunned, u.t.eligibleKeyIds).filter(i => {
            const kk = pool.KEYS[i];
            return kk && kk.id !== key?.id && goFreePool.peekWorkspaceLimit(kk, Date.now(), { count }).ok;
          });
          if (!count && altKeys.length) { shunned.add(key.id); haveKey = false; continue; }
          if (isGoPinned || isFlash || count) {
            buildGoReply(wsPeek);
            return;
          }
          if (goFreeSegmentMeta) { goFreeSegmentMeta.wsReject = wsPeek; }
          u.done = true; ui++; haveKey = false; continue;
        }
        const peek = goFreePool.peekCooling(model, key, Date.now());
        if (!peek.ok) {
          if (isGoPinned || isFlash || count) {
            buildGoReply({ status: 429, code: 'go-free-cooling', retryAfterS: Math.max(1, Math.ceil((peek.waitMs || 1000) / 1000)), message: `Model ${model} is cooling down.` });
            return;
          }
          if (goFreeSegmentMeta) {
            const h = goFreePool._getHealth(model, key);
            if (!goFreeSegmentMeta.cooling.some(c => c.id === model && c.keyId === (key?.id || ''))) goFreeSegmentMeta.cooling.push({ id: model, keyId: key?.id || '', coolUntil: h.coolUntil || Date.now() + 1000, coolKind: h.coolKind || '' });
          }
          u.done = true; ui++; haveKey = false; continue;
        }
      }
      const useAdaptive = isMsg && !isGoUnit && !isFlash && snap.CONC_MODE !== 'legacy';
      const scopeNow = providerId + '|' + model;
      if (modelSlot && (!useAdaptive || modelScopeKey !== scopeNow)) releaseModelSlot();
      if (useAdaptive && !modelSlot) {
        modelScopeKey = scopeNow;
        tr.via = via; tr.key = key ? key.tag : ''; tr.group = key ? key.group : ''; tr.relayGroup = key ? (pool.relayGroupOf(key, pool.indexOf(key.id)) || '') : '';
        const waitTimeout = round === 0 ? snap.CONC_QUEUE_TIMEOUT_MS : Math.max(0, Math.min(snap.CONC_QUEUE_TIMEOUT_MS, snap.retry.budgetMs - (Date.now() - t0)));
        const allowBoost = snap.CONC_MODE === 'adaptive' && snap.CONC_BOOST > 0 && (snap.retry.maxAttempts - sends > 1);
        let knownBytes = (body instanceof Buffer ? body.length : wholeBuf ? wholeBuf.length : live ? (live.buf ? live.buf.length : live.len) : Buffer.isBuffer(rawBody) ? rawBody.length : 0) || Number(clientReq.headers['content-length']) || 0;
        const getBytes = () => (body instanceof Buffer ? body.length : wholeBuf ? wholeBuf.length : live ? (live.buf ? live.buf.length : live.len) : Buffer.isBuffer(rawBody) ? rawBody.length : 0) || knownBytes;
        if (u.lv === levels[0] && snap.CONC_OVERFLOW && adaptive.shouldOverflow(scopeNow, { allowBoost, bodyBytes: knownBytes, session: modelSession })) {
          if (await isOverflowEligible(model)) {
            if (await nextCandidate()) {
              const nextU = units.slice(ui + 1).find(x => !x.done);
              adaptive.noteOverflow(scopeNow);
              concOverflowed = true; outerConcurrent = true; yielded.add('concurrent'); u.done = true; ui++; haveKey = false; waits = 0;
              tr.reason = '并发触顶，溢出兜底';
              log(`动态并发 [${scopeNow}] 已达压榨上限（在途 ${adaptive.inFlightOf(scopeNow)}/${adaptive.limitOf(scopeNow)}），${!preBinding ? '新对话' : '空闲旧对话'}溢出直走兜底 ${nextU ? nextU.t.logicalModel + '@' + nextU.t.providerId : '下一层'} ${clientReq.url}`);
              releaseEndpoint();
              continue;
            }
          }
        }
        const isForcedOnModel = !!(force && decision.intentRuleId === 'manual-force' && force.model === model);
        const hasNextUnit = units.slice(ui + 1).some(x => !x.done);
        const canForceOverflow = u.lv === levels[0] && snap.CONC_OVERFLOW_FORCE && !isForcedOnModel && !decision.forceFallbackDisabled && !forceOverflowBlocked && hasNextUnit;
        const overflowWaitMs = canForceOverflow ? Math.max(0, snap.CONC_OVERFLOW_WAIT_MS - (Date.now() - t0)) : null;
        let preWarmCancelled = false;
        if (adaptive.wouldQueue(modelScopeKey, { allowBoost, bodyBytes: knownBytes, session: modelSession }) && !desiredEffort && u.t.wireModel === clientModelRaw) {
          const preBuf = body instanceof Buffer ? body : (wholeBuf || (!live && Buffer.isBuffer(rawBody) ? rawBody : null));
          if (preBuf && preBuf.length) {
            knownBytes = preBuf.length;
            void transport.gzipFor(dest, clientReq.headers, preBuf).catch(() => {});
          } else if (live && !sentOnce) {
            const preLive = live;
            void preLive.full().then(buf => {
              if (buf && buf.length) {
                knownBytes = buf.length;
                if (!preWarmCancelled && !clientRes.destroyed && !clientReq.uploadFailed) return transport.gzipFor(dest, clientReq.headers, buf);
              }
            }).catch(() => {});
          }
        }
        let aq;
        try {
          aq = await adaptive.acquire(modelScopeKey, clientReq.relaySignal, { maxQueued: snap.limits.maxQueued, timeoutMs: waitTimeout, priorityT0: t0, session: modelSession, retryAfterS: Math.min(5, snap.retry.finalRetryAfterS), allowBoost, bodyBytes: knownBytes, getBytes, overflowWaitMs });
        } finally {
          preWarmCancelled = true;
        }
        if (aq.overflowed) {
          if (aq.waitedMs > 0) { concWaitMs += aq.waitedMs; tr.concWaitMs = concWaitMs; }
          if (await nextCandidate({ forceMidLoop: true })) {
            const nextU = units.slice(ui + 1).find(x => !x.done);
            adaptive.noteOverflow(scopeNow);
            concOverflowed = true; concOverflowForced = true; outerConcurrent = true; yielded.add('concurrent');
            u.done = true; ui++; haveKey = false; waits = 0;
            tr.reason = '并发超额，强制切兜底';
            log(`动态并发 [${scopeNow}] 超额等待 ${((Date.now() - t0) / 1000).toFixed(1)}s 仍满载（在途 ${adaptive.inFlightOf(scopeNow)}/${adaptive.limitOf(scopeNow)}），强制切换兜底 ${nextU ? nextU.t.logicalModel + '@' + nextU.t.providerId : '下一层'} ${clientReq.url}`);
            releaseEndpoint();
            continue;
          }
          forceOverflowBlocked = true;
          const retryWait = Math.max(0, waitTimeout - (aq.waitedMs || 0));
          aq = await adaptive.acquire(modelScopeKey, clientReq.relaySignal, { maxQueued: snap.limits.maxQueued, timeoutMs: retryWait, priorityT0: t0, session: modelSession, retryAfterS: Math.min(5, snap.retry.finalRetryAfterS), allowBoost, bodyBytes: knownBytes, getBytes });
        }
        modelSlot = true; modelProbedUp = !!aq.probedUp; modelBoosted = !!aq.boosted; modelEnteredAt = aq.enteredAt || Date.now();
        if (aq.waitedMs > 0) { concWaitMs += aq.waitedMs; tr.concWaitMs = concWaitMs; }
      }
      await transport.acquire(dest, clientReq.relaySignal);   // 并发槽：满了就排队（有上限、有超时、可以中止）
      slot = true;
      if (clientRes.destroyed || clientReq.uploadFailed) { finish(); return; }   // 客户端断开了，或上传中途出了问题（入口已经应答了）
      if (!providerRouter.checkAdmission({ providerId, logicalModel: model }, graceBinding(), Date.now()).ok) {
        finish();
        const r = await reroute();                        // 排队的这段时间里过了夜间截止：按当前时刻重算意图，改发夜间规则允许的候选
        if (r === 'again') continue;
        if (r === 'replied') return;
        u.done = true; ui++; continue;
      }   // 排队的这段时间里可能过了夜间截止
      keyIdx = resync();                                    // 排队 / 等请求体的这段时间里 key 池可能热加载过：按稳定 ID 到当前池里重新找这把 key
      if (pooled && key && (keyIdx < 0 || !pool.isKeyActive(pool.KEYS[keyIdx], Date.now()) || (!probing && !pool.usable(keyIdx, model, Date.now())))) {   // 排队期间它被删掉 / 停用了 / 过了生效时段，或者别的请求把它熔断了：不再用它发，重新选（回探本来就用熔断中的 key，只看它还在不在；2026-12-17e）
        if (count && isGoUnit) { finish(); return buildGoReply({ status: 503, code: 'go-free-revoked' }); }
        const whyKey = keyIdx < 0 ? '已经不在 key 池里' : !pool.isKeyActive(pool.KEYS[keyIdx], Date.now()) ? '已不在生效时段' : '排队期间被熔断';
        finish(); shunned.add(key.id); log(`key ${key.label} ${whyKey}，不再用它发送，重新选 ${clientReq.url}`); continue;
      }
      const sentAt = Date.now();
      tr.via = via; tr.key = key ? key.tag : ''; tr.group = key ? key.group : ''; tr.keyRaw = key?.key || ''; tr.relayGroup = key ? (pool.relayGroupOf(key, pool.indexOf(key.id)) || '') : ''; tr.caps = u.t.caps;   // 这次发往上游用的是哪个 key 和它在中转的分组（页面要显示；key 池随时可能热加载，所以记字符串；keyRaw 只在内存里用来结束时补查 keyInfo，绝不进 RECENT / 日志）
      if (!tr.sentAt) tr.sentAt = sentAt;
      if (count && isGoUnit) u.t.wireModel = u.t.countKeys.get(key.id).wireId;
      const levelEffort = isMsg && u.t.effort ? u.t.effort : '';
      const effRaw = decision.intentRuleId === 'manual-force' ? forceEffort : (u.lv === levels[0] ? desiredEffort : (levelEffort || desiredEffort));
      const sendEffort = effRaw ? (mapEffort(effRaw, effortsForModel(model, providerId)) || effRaw) : '';
      if (sendEffort) tr.appliedEffort = sendEffort;
      const bodyKey = sendEffort ? u.t.wireModel + '|effort=' + sendEffort : u.t.wireModel;
      if (body !== null && bodyFor !== bodyKey) body = null;   // 换到另一种写法（或换了思考级别）了：请求体重新准备（whole() 给的始终是没改过的原文）
      if (!body) {                                        // 请求体留到发送前才准备（可能是还没收完的 StreamBody）
        bodyFor = bodyKey;
        if (sendEffort) {                                 // 2026-12-22c / 25c：会话强制思考级别 → 按实际目标模型就近映射后收完再发，写 output_config.effort（thinking 非 adaptive 改 adaptive），按 (wireModel, sendEffort) 缓存
          if (!swapped.has(bodyKey)) {
            const raw0 = u.t.wireModel !== clientModelRaw ? swapModel(await whole(), u.t.wireModel) : await whole();
            const out = applyEffort(raw0, sendEffort);
            if (tr.budget && !tr.budget.add(out.length)) throw new TransportError('budget', 'buffer budget exceeded', { status: 503 });
            swapped.set(bodyKey, out);
          }
          body = swapped.get(bodyKey);
        } else if (u.t.wireModel !== clientModelRaw) {
          if (!swapped.has(u.t.wireModel)) {
            const out = swapModel(await whole(), u.t.wireModel);
            if (tr.budget && !tr.budget.add(out.length)) throw new TransportError('budget', 'buffer budget exceeded', { status: 503 });
            swapped.set(u.t.wireModel, out);
          }
          body = swapped.get(u.t.wireModel);
        } else body = live && !sentOnce ? live : await whole();   // 同模型、第一次发、请求体还在收：照旧边收边压边发（普通请求的快路径）
      }
      if (clientRes.destroyed || clientReq.uploadFailed) { finish(); return; }   // 客户端断开了，或上传中途出了问题（入口已经应答了）
      if (round > 0 && Date.now() - t0 > snap.retry.budgetMs) { finish(); if (await budgetOut()) return; continue; }   // 重算 / 重试之后总预算已经用完：发之前再查一次（排队、退避、收请求体都可能花掉时间），不再发
      if (isMsg) active.add(tr);
      prevSentOnce = sentOnce; prevAttempted = attempted; prevSentAt = tr.sentAt;
      sentOnce = true;                                    // 这次发送就算失败也不回头流式了：之后一律发完整的请求体
      const headers = transport.filterRequestHeaders(clientReq.headers);
      if (sendEffort && !String(headers['anthropic-beta'] || '').includes('effort-')) headers['anthropic-beta'] = (headers['anthropic-beta'] ? headers['anthropic-beta'] + ',' : '') + 'effort-2025-11-24';
      getAdapter(u.t.adapterId).authHeaders(u.t.adapterId, dest === primary, headers, key ? key.key : null);
      if (isGoUnit) headers['anthropic-version'] ||= '2023-06-01';
      if (providerId === GO_PROVIDER) ensureGoSession(headers, tr);
      if (u.t.wireModel !== clientModelRaw) clientRes.setHeader('x-relay-proxy-model', model);
      if (sendEffort) clientRes.setHeader('x-relay-proxy-effort', sendEffort);
      clientRes.setHeader('x-relay-proxy-upstream', providerId);
      // 免费分支的 sends / 实际 ID 在 onCreated 里登记（最终准入通过、创建真实请求、写正文之前）；普通分支保持原语义
      if (!isGoUnit) { attempted = true; sends++; sendCounted = true; }
      const onCreated = (isGoUnit || goFreeEntered || routeSteps) ? () => {
        if (isGoUnit) {
          if (!sendCounted) { sendCounted = true; sends++; attempted = true; tr.attempts = sends; }
          attemptedFreeIds ||= new Set(); attemptedFreeIds.add(model);
          if (goFreeSegmentMeta) goFreeSegmentMeta.hadRealSend = true;
          if (keyRetryPermit && keyRetryPermit.model === model && keyRetryPermit.keyId === (key?.id || '')) keyRetryPermit = null;
          tr.billing = 'free';
          if (isGoPinned) tr.routePath = `${goClass.pinnedId}@${providerId}`;
          else addRouteStep(model);
        } else {
          tr.billing = '';
          if (goFreeEntered) outerAttemptedAfterFree = true;
          if (routeSteps) addRouteStep(model);
        }
      } : null;
      // 统一最终准入（2026-12-17e）：Transport.send 在所有异步准备（排队之后的请求体、异步 gzip）都完成、真正创建 request 之前同步调用，每个 await 之后都来一遍。
      // 返回 '' = 可以发；否则是原因：client（客户端已经取消）/ night（最新的夜间硬约束不准发）/ key（这把 key 已经不可用或被删）/ attempts（真实尝试次数用完）/ budget（重试总时长用完）
      const admitted = () => {
        if (clientRes.destroyed || clientReq.uploadFailed) return 'client';
        if (!providerRouter.checkAdmission({ providerId, logicalModel: model }, graceBinding(), Date.now()).ok) return 'night';
        if (pooled && key) { const p = poolOf(providerId), i = p.indexOf(key.id); if (i < 0 || (!probing && !p.usable(i, model, Date.now()))) return 'key'; }   // 每次真正发送前都查最新的那一份 key 池
        if (isFlash) {
          pendingFreeReject = goFreeSegmentMeta?.wsReject || goFreePool.chatRestriction();
          if (pendingFreeReject) return pendingFreeReject.code;
          if (!clientKeyAllowed(clientReq) || !key || !flashTarget() || !isGoChat || count) return 'go-free-revoked';
          if (sends + 1 > snap.retry.maxAttempts) return 'attempts';
          if (round > 0 && Date.now() - t0 > snap.retry.budgetMs) return 'budget';
          return '';
        }
        if (isGoUnit && goFreePool) {
          if (count && (!clientKeyAllowed(clientReq) || SNAP.generation !== decision.generation ||
              (hasSession && (store.peek(sKey)?.bindings.get(requested) || null) !== binding))) {
            pendingFreeReject = !clientKeyAllowed(clientReq) ? { status: 401, code: 'go-free-unauthorized' } : { status: 503, code: 'go-free-binding-unavailable' };
            return pendingFreeReject.code;
          }
          const allowAttempt = !!(keyRetryPermit && keyRetryPermit.model === model && keyRetryPermit.keyId === (key?.id || ''));
          const adm = goFreePool.admitAttempt(u.t, key?.id || '', key, Date.now(), {
            pinnedId: isGoPinned ? goClass.pinnedId : '', directFree: isGoDirect,
            attemptedFreeIds: allowAttempt ? null : attemptedFreeIds, allowAttempt, count, holder: attemptHolder, wsHolder: attemptWsHolder,
          });
          if (!adm.ok) { pendingFreeReject = adm; return adm.reason || 'go-free-admission'; }
          pendingFreeReject = null;
          if (adm.token) { attemptHolder = adm.token; admittedToken = adm.token; (halfOpenTokens ||= new Set()).add(adm.token); }
          if (adm.wsToken) { attemptWsHolder = adm.wsToken; admittedWsToken = adm.wsToken; (wsProbeTokens ||= new Set()).add(adm.wsToken); }
          admittedCoolGen = adm.coolGen;
          admittedWsGen = adm.wsGen || 0;
          if (sends + 1 > snap.retry.maxAttempts) return 'attempts';
          if (round > 0 && Date.now() - t0 > snap.retry.budgetMs) return 'budget';
          return '';
        }
        if (sends > snap.retry.maxAttempts) return 'attempts';
        if (round > 0 && Date.now() - t0 > snap.retry.budgetMs) return 'budget';
        return '';
      };
      const { req, res } = await transport.send(dest, { method: clientReq.method, path: clientReq.url, headers, clientHeaders: clientReq.headers, body, agentFor, logicalModel: model, wireModel: u.t.wireModel, signal: clientReq.relaySignal, admitted, onCreated }, tr).catch(e => { if (sendCounted && e instanceof TransportError && e.code === 'budget') { sends--; sendCounted = false; } throw e; });   // 发之前就因为压缩副本放不进缓冲预算被拒的不算一次
      noteUpstreamOk(providerId, null, 'traffic');
      attemptToken = admittedToken; attemptWsToken = admittedWsToken; attemptCoolGen = admittedCoolGen; attemptWsGen = admittedWsGen;
      keyIdx = resync();                                    // 发送期间（异步 gzip）key 池可能又热加载过：结果要记到当前池里的同一把 key 上
      attempted = true; tr.attempts = sends;
      if (!tr.firstHead) tr.firstHead = Date.now();
      const status = res.statusCode, at = Date.now();
      const needBody = isGoUnit
        ? (status >= 400 && status !== 200) || (req.streamed && (status === 400 || status === 411 || status === 415)) || (req.gzipped && (status === 400 || status === 415))
        : (status === 403 || (status === 401 && pooled) || (status === 503 && fbOn) || (status === 429 && fbOn) || (isMsg && status === 413) || (req.streamed && (status === 400 || status === 411 || status === 415)) || (req.gzipped && (status === 400 || status === 415)));
      const confirmFreeSuccess = () => {
        if (count) return;                                  // T-06：计数成功绝不写生成健康、排名、冷却、工作区成功或逻辑池统计
        if (!isFlash) goFreePool?.recordSample(model, key, true, Math.max(0, (tr.headAt || Date.now()) - sentAt), 0, { token: attemptToken, coolGen: attemptCoolGen });
        if (attemptWsToken || attemptWsGen) goFreePool?.recordWorkspaceSuccess(key, { token: attemptWsToken, wsGen: attemptWsGen });
        if (goFreeEntered && !isGoPinned) settleFreeSegment('succeeded');
      };
      const bind = count && isGoUnit ? null : tracked ? () => {                        // 确实拿到有效应答才确认会话绑定（非流式 = HTTP 完整结束；SSE = 完整有效的 message_start 事件，见 passThrough）；恢复提交也走这里（generation / CAS）
        if (isGoUnit) confirmFreeSuccess();
        const isNestedFree = isGoUnit && u.lv.entry === 'fallback';
        const isForcedFree = isGoUnit && u.lv.entry === 'forced';
        const keepTarget = decision.restore && decision.restoreTarget && decision.intentRuleId === 'existing-binding' && decision.intentModel === decision.restoreTarget.model ? decision.restoreTarget : null;
        const keep = decision.intentRuleId === 'existing-binding' ? (keepTarget || binding) : null;   // 历史是它答的，下一次跨模型校验要以它为来源；want = 规则想要的模型，到了安全点再回去（同 16h 的"GLM 会话暂时在 Flash 上"）
        const keepOverflow = binding?.by === 'concurrent-overflow' && !!binding.want && decision.intentRuleId?.startsWith('sched-') && model !== binding.want;
        const want = isNestedFree ? (decision.nestedFreeBinding?.parentIntent || decision.intentModel) : isForcedFree ? '' : (model !== decision.intentModel ? decision.intentModel : keep?.want || (keepOverflow ? binding.want : ''));   // 这次是"延续绑定"：规则的来源、想回去的模型沿用原来的（不然"时段分流想回 GLM"一次就被冲掉）
        const clearRestore = !!decision.restorePending && model === decision.intentModel && (!!decision.restore || (decision.crossModel && (decision.intentRuleId === 'manual-force' || decision.intentRuleId === 'weekday-peak')));
        const extraBind = (isNestedFree || isForcedFree) ? { via: GO_FREE_ALIAS, parentIntent: isNestedFree ? (decision.nestedFreeBinding?.parentIntent || decision.intentModel) : GO_FREE_ALIAS } : {};
        const bindBy = concOverflowed && model !== decision.intentModel ? 'concurrent-overflow' : (keep?.by || (keepOverflow ? 'concurrent-overflow' : decision.intentRuleId));
        if (store.confirm(sKey, requested, { model, providerId, keyId: key?.id || '', keyTail: key ? tail4(key.label) : '', group: key?.group || '', by: bindBy, ...(want && want !== model ? { want } : {}), ...(clearRestore ? { clearRestore: true } : {}), ...extraBind }, binding?.gen || 0, Date.now(), decision.nightRestore || null) && (decision.crossModel ? model === decision.intentModel : model !== decision.fromModel)) {
          const e = store.peek(sKey); if (e) { e.switchPending = true; delete e.deferred; }   // 跨模型切换后的第一条成功请求：下一条成功请求记一次"缓存有没有命中"
        }
      } : isGoUnit ? () => { confirmFreeSuccess(); } : null;
      if (!needBody) {
        if (modelSlot && status >= 200 && status < 300) {
          adaptive.markConfirmed(modelScopeKey, { probedUp: modelProbedUp, boosted: modelBoosted });
          modelConfirmed = true;
          if (concWaitMs >= 500 && !tr.reason) tr.reason = `动态并发排队 ${(concWaitMs / 1000).toFixed(1)}s`;
        }
        passedThrough = true;
        return passThrough(clientReq, clientRes, { req, res, status, model, via, providerId, key, probing, live: () => { const p = poolOf(providerId); return { pool: p, keyIdx: key ? p.indexOf(key.id) : pooled ? -1 : NO_KEY }; }, isMsg, sends, finish, tag, bind, tr, lv: lv(model) });   // 槽位和 active 由 passThrough 持有到响应流结束（P1-01）；回探成功 / 清限额证据 / 确认绑定都在它拿到有效应答的时候做（live() = 那一刻的池子和这把 key 的下标）
      }
      const appliedScope = isGoUnit && !isFlash && (status === 403 || status === 429)
        ? goFreePool.applyWorkspaceFailure(key, status, classifyGoFailure({ status, headers: res.headers, now: at, truncated: true }), at) : '';
      const raw = await transport.readAll(res, { signal: clientReq.relaySignal, maxBytes: ERR_MAX, truncate: !isGoUnit });   // free 分支错误体超上限不截断，视为送达不明（T-03）
      if (!isGoUnit) releaseEndpoint();                   // 普通错误响应已收完，先释放上游并发槽；modelSlot 留到 classifyError 判完再决定收紧还是释放
      if (isGoUnit && res.complete === false) {
        finish();
        if (goFreeSegmentMeta) { goFreeSegmentMeta.nonRateTerminal = true; goFreeSegmentMeta.allModelTransientOr429 = false; }
        if (!count) settleFreeSegment('failed');
        return replyJson(clientRes, 502, errorBody('api_error', 'relay-retry-proxy upstream response incomplete'));
      }
      keyIdx = resync();                                    // 读错误应答的这段时间里 key 池也可能热加载过
      const dec = transport.decodeBody(res.headers, raw), errText = dec.body.toString('utf8');
      lastErr = { status, headers: res.headers, body: dec.body, decoded: dec.decoded }; lastErrConcurrent = false;
      if (isFlash) {
        if (!gone() && (status === 429 || status === 401)) {
          const seconds = Number(res.headers['retry-after']) || 30;
          pool.keyCool.set(keyIdx, at + Math.max(1, Math.min(3600, seconds)) * 1000);
        }
        finish();
        settleFreeSegment('failed');
        return passError(clientRes, lastErr, tr);
      }
      if (isGoUnit) {
        const gf = classifyGoFailure({ status, headers: res.headers, body: errText, now: at, consecFails: goFreePool?._getHealth(model, key)?.consecFails || 0,
          truncated: !dec.decoded && !/^(identity)?$/i.test(res.headers['content-encoding'] || '') });
        tr.failures[gf.kind] = (tr.failures[gf.kind] || 0) + 1;
        tr.reason = gf.reason;
        goFreePool.applyWorkspaceFailure(key, status, gf, at, appliedScope);
        if (!count && gf.healthSample) {
          goFreePool?.recordSample(model, key, false, 0, gf.coolMs, { token: attemptToken, coolGen: attemptCoolGen, kind: gf.kind === 'model-rate-limit' ? 'rate-limit' : 'transient' });
          const h = goFreePool?._getHealth(model, key);
          noteFreeFailure(model, gf.kind === 'model-rate-limit' ? 'rate-limit' : 'transient', h?.coolUntil || at + gf.coolMs);
        }
        finish();
        if (count) {
          // T-06：计数单次 POST，不换 key、不切 ID、不写生成健康；仅明确凭证失效/工作区拒绝执行安全撤权与限制
          if (gf.kind === 'key-invalid') {
            if (!gone()) pool.keyCool.set(keyIdx, at + gf.coolMs);
            if (key) { goFreePool?.clearKeyEligibility(key.id); shunned.add(key.id); }
          }
          const ra = gf.retryAfterMs ? { 'retry-after': String(Math.max(1, Math.ceil(gf.retryAfterMs / 1000))) } : null;
          return passError(clientRes, lastErr, tr, ra);
        }
        if (gf.kind === 'delivery-unknown') {
          if (goFreeSegmentMeta) { goFreeSegmentMeta.nonRateTerminal = true; goFreeSegmentMeta.allModelTransientOr429 = false; }
          settleFreeSegment('failed');
          return passError(clientRes, lastErr, tr);
        }
        if (gf.kind === 'key-invalid') {
          if (!gone()) pool.keyCool.set(keyIdx, at + gf.coolMs);
          if (key) { goFreePool?.clearKeyEligibility(key.id); shunned.add(key.id); }
          const canRetry = !count && !(freeKeyRetried?.has(model)) && !keyRetryPermit && sends < snap.retry.maxAttempts && !(Date.now() - t0 > snap.retry.budgetMs) && !clientRes.destroyed && !clientReq.uploadFailed;
          let altKey = null;
          if (canRetry && u.t.eligibleKeyIds && key) {
            const cand = pool.candidates(model, true, at, lv(model), shunned, u.t.eligibleKeyIds);
            const valid = cand.filter(i => {
              const kk = pool.KEYS[i];
              return kk && kk.id !== key.id && !shunned.has(kk.id) && goFreePool?.keyUsableForTarget(u.t, kk, at);
            });
            if (valid.length) {
              const chosen = pool.choose(model, valid, binding && binding.model === model && binding.providerId === u.t.providerId ? binding : null, at);
              altKey = chosen !== null && chosen !== undefined ? chosen : valid[0];
            }
          }
          if (altKey !== null) {
            (freeKeyRetried ||= new Set()).add(model);
            keyRetryPermit = { model, keyId: pool.KEYS[altKey].id };
            keyIdx = altKey; key = pool.KEYS[altKey]; haveKey = true; tr.switches++;
            continue;
          }
          if (goFreeSegmentMeta) { goFreeSegmentMeta.sawAccountStop = true; goFreeSegmentMeta.nonRateTerminal = true; goFreeSegmentMeta.allModelTransientOr429 = false; }
          settleFreeSegment('blocked');
          return lastErr ? passError(clientRes, lastErr, tr) : replyJson(clientRes, 401, errorBody('authentication_error', 'Invalid upstream credential'));
        }
        if (gf.kind === 'model-retired' || gf.kind === 'model-forbidden') {
          goFreePool?.revokeModel(model, key?.id || '', gf.kind);
          void goFreePool?.refreshCatalog({ reason: gf.kind }).catch(() => {});
          if (goFreeSegmentMeta) { goFreeSegmentMeta.nonRateTerminal = true; goFreeSegmentMeta.allModelTransientOr429 = false; }
          if (isGoPinned) { settleFreeSegment('blocked'); return passError(clientRes, lastErr, tr); }
          u.done = true; ui++; continue;
        }
        if (gf.kind === 'model-rate-limit' || gf.kind === 'model-transient') {
          if (isGoPinned) return passError(clientRes, lastErr, tr, gf.retryAfterMs ? { 'retry-after': String(Math.max(1, Math.ceil(gf.retryAfterMs / 1000))) } : null);
          u.done = true; ui++; continue;
        }
        if (gf.stopChain) {
          if (goFreeSegmentMeta) {
            if (gf.kind === 'account-rate-limit' || gf.kind === 'account-forbidden') goFreeSegmentMeta.sawAccountStop = true;
            else goFreeSegmentMeta.sawTerminalClient = true;
            goFreeSegmentMeta.nonRateTerminal = true;
            goFreeSegmentMeta.allModelTransientOr429 = false;
          }
          settleFreeSegment('blocked');
          const ra = gf.retryAfterMs ? { 'retry-after': String(Math.max(1, Math.ceil(gf.retryAfterMs / 1000))) } : null;
          return passError(clientRes, lastErr, tr, ra);
        }
        if (goFreeSegmentMeta) { goFreeSegmentMeta.nonRateTerminal = true; goFreeSegmentMeta.allModelTransientOr429 = false; }
        settleFreeSegment('blocked');
        return passError(clientRes, lastErr, tr);
      }
      if (status === 413 && isMsg) {                    // 2027-01-01a：上游回 413（中转网关请求体超限，换 key / 换同入口模型都没用）→ 改回 400 prompt is too long 触发 Claude Code 自动压缩后用压缩会话重发；只针对 /v1/messages，count_tokens 与其他状态照旧
        finish();                                       // releaseEndpoint 上面读完错误体已调用（内部幂等），这里把 modelSlot 一并释放；客户端还没传完的上传由 replyJson 的 dropUpload / lingerClose 排空且不记账
        if (!tr.headAt) tr.headAt = at;
        tr.endAt = Date.now(); tr.outcome = '';
        tr.reason = '上游413→转超限自动压缩';
        const upErr = quotaMsg(errText, redact);
        tr.errMsg = `上游回 HTTP 413（${upErr}）；本次请求体约 ${(tr.bytes / 1048576).toFixed(2)} MiB、压缩后 ${tr.gzBytes ? (tr.gzBytes / 1048576).toFixed(2) + ' MiB' : '未统计'} 超上游网关体积上限。已改写为 400 prompt is too long 触发客户端自动压缩重试；若压缩后仍超限客户端会停止并报错（本行 status=400 是代理改写，非压缩后重试失败）`.slice(0, 600);
        const p = promptTooLongFor413(tr.caps);
        log(`413→400触发压缩 ${clientReq.method} ${clientReq.url} ${Date.now() - tr.t0}ms${tag()}${perfTag(tr)} err=「${logError(errText, redact)}」 → ${p.body.error.message}`);
        return replyJson(clientRes, p.status, p.body, { 'x-relay-proxy-upstream-status': '413', 'x-relay-proxy-rewrite': '413-to-prompt-too-long' });
      }
      pool.rememberError(model, status, res.headers, dec.body);
      const f = classifyError({ status, body: errText, pooled, primary: dest === primary, fbOn, patterns: { KEY: snap.KEY_PATTERN, FB: snap.FB_PATTERN }, now: at, cooldownMs: snap.FB_COOLDOWN_MS, coolUntil: b => coolUntil(b, at, snap.FB_COOLDOWN_MS) });
      tr.failures[f.kind] = (tr.failures[f.kind] || 0) + 1;
      clearWaits = f.kind !== 'concurrent';
      if (f.kind !== 'concurrent') releaseModelSlot();
      if (f.kind === 'concurrent') {                      // 2026-12-23c：支持设置切换 adaptive（公平动态并发） / legacy（22e 传统换 key 退避）
        if (snap.CONC_MODE === 'legacy') {
          releaseModelSlot();                             // 热切回 legacy 瞬间若有在途旧请求持有槽位，先归还
          if (status === 429) {
            tr.reason = f.reason; concurrentMsg = errText;
            const pickOther = nowC => {
              for (const [kid, untilC] of concSkip) if (untilC <= nowC) concSkip.delete(kid);
              if (!pooled) return null;
              const allU = pool.candidates(model, true, nowC, lv(model), shunned), freeNow = allU.filter(i => !concSkip.has(pool.KEYS[i].id));
              const curRg = key ? (pool.relayGroupOf(key, keyIdx) || '') : '';
              const otherRg = curRg ? freeNow.filter(i => (pool.relayGroupOf(pool.KEYS[i], i) || '') !== curRg) : freeNow;
              const nxt = pool.weightedPick(otherRg.length ? otherRg : freeNow, nowC);
              return nxt !== null && nxt !== undefined && nxt >= 0 ? nxt : null;
            };
            const raMs = parseRetryAfterMs(res.headers, errText, at), coolMs = raMs ? Math.min(raMs, 15000) : 3000;
            if (key) concSkip.set(key.id, at + coolMs);
            let nxt = pickOther(Date.now());
            if (nxt !== null && sends < snap.retry.maxAttempts && Date.now() - t0 < snap.retry.budgetMs) {
              const failed = key;
              keyIdx = nxt; key = pool.KEYS[nxt]; haveKey = true; tr.switches++;
              log(`429-并发限流 换 key ${failed ? failed.label : '-'} → ${key.label} 立即重试 ${model}（不记熔断、不换模型）${clientReq.url}`);
              continue;
            }
            const w0 = snap.WAITS.length ? snap.WAITS[Math.min(waits, snap.WAITS.length - 1)] : 1000;
            const w = Math.max(200, Math.round(w0 * (1 + (snap.retry.jitter ? (Math.random() * 2 - 1) * snap.retry.jitter : 0))));
            if (sends < snap.retry.maxAttempts && Date.now() + w - t0 <= snap.retry.budgetMs - 500) {
              waits++;
              log(`429-并发限流 ${clientReq.method} ${clientReq.url} → 可选 key 刚报过限流，退避 ${w}ms 后重试（第 ${waits} 次退避，已发 ${sends} 次）${kLabel()}`);
              if (!(await transport.sleep(w, clientReq.relaySignal)) || clientRes.destroyed) return;
              nxt = pickOther(Date.now());
              if (nxt !== null) { keyIdx = nxt; key = pool.KEYS[nxt]; haveKey = true; } else haveKey = false;
              continue;
            }
            tr.errMsg = quotaMsg(errText, redact);
            log(`429-并发限流 ${clientReq.method} ${clientReq.url} → 本地重试预算 / 次数用完（已发 ${sends} 次，历时 ${Date.now() - t0}ms），把上游 429 交回客户端按 Retry-After 重试${kLabel()}`);
            passError(clientRes, lastErr, tr, { 'retry-after': String(snap.retry.finalRetryAfterS) });
            return;
          }
          if (pooled && key) {
            const curRg = pool.relayGroupOf(key, keyIdx) || '', nowC = Date.now();
            if (curRg) {
              for (const [kid, untilC] of concSkip) if (untilC <= nowC) concSkip.delete(kid);
              const raMs = parseRetryAfterMs(res.headers, errText, at), coolMs = raMs ? Math.min(raMs, 15000) : 3000;
              concSkip.set(key.id, nowC + coolMs);
              const others = pool.candidates(model, true, nowC, lv(model), shunned).filter(i => { const rg = pool.relayGroupOf(pool.KEYS[i], i) || ''; return rg && rg !== curRg && !concSkip.has(pool.KEYS[i].id); });
              if (others.length && sends < snap.retry.maxAttempts && nowC - t0 < snap.retry.budgetMs - 2000) {
                const nxt = pool.weightedPick(others, nowC);
                if (nxt !== null && nxt !== undefined && nxt >= 0) {
                  const failed = key, nextRg = pool.relayGroupOf(pool.KEYS[nxt], nxt) || '';
                  keyIdx = nxt; key = pool.KEYS[nxt]; haveKey = true; tr.switches++;
                  tr.reason = '并发限流'; lastErrConcurrent = true; concurrentMsg = errText;
                  log(`403-concurrent 换中转分组立即重试（${curRg} → ${nextRg}）：key ${failed.label} → ${key.label} ${model}（不记熔断、不切模型）${clientReq.url}`);
                  continue;
                }
              }
            }
          }
          tr.reason = '并发限流'; lastErrConcurrent = true; concurrentMsg = errText;
          const hasNext = await nextCandidate(), w = waits < snap.WAITS.length ? Math.round(snap.WAITS[waits] * (1 + (snap.retry.jitter ? (Math.random() * 2 - 1) * snap.retry.jitter : 0))) : 0;
          const canWaitBudget = sends < snap.retry.maxAttempts && Date.now() + w - t0 <= snap.retry.budgetMs;
          const keepWaiting = canWaitBudget && (!hasNext || (Date.now() + w - t0 <= snap.retry.budgetMs - NEXT_RESERVE_MS && snap.retry.maxAttempts - sends >= 2));
          if (waits < snap.WAITS.length && keepWaiting) {
            waits++;
            log(`403-concurrent ${clientReq.method} ${clientReq.url} → 重试第 ${sends} 次，休眠 ${w}ms${kLabel()}`);
            if (!(await transport.sleep(w, clientReq.relaySignal)) || clientRes.destroyed) return;
            haveKey = false;
            continue;
          }
          if (hasNext) {
            const next = units.slice(ui + 1).find(x => !x.done), total = snap.WAITS.reduce((a, b) => a + b, 0);
            tr.errMsg = quotaMsg(errText, redact);
            log(`403-concurrent ${clientReq.method} ${clientReq.url} → ${waits < snap.WAITS.length ? `再退避 ${w}ms 会挤掉下一层的时间预算（已退避 ${waits} 次）` : `本地重试耗尽(${snap.WAITS.length}次/${total}ms)`}，${model} 这一层先放下，改用 ${next ? next.t.logicalModel + '@' + next.t.providerId : '下一层'} ${clientReq.url}${kLabel()}`);
            concurrentGaveUp = true;
            outerConcurrent = true;
            yielded.add('concurrent');
            u.done = true; pool.noteLevelDone(model, at, lv(model));
            waits = 0; ui++;
            continue;
          }
          tr.errMsg = quotaMsg(errText, redact);
          log(`403-concurrent ${clientReq.method} ${clientReq.url} → 本地重试耗尽(${snap.WAITS.length}次/${snap.WAITS.reduce((a, b) => a + b, 0)}ms)，转 429 交给客户端重试${kLabel()}`);
          concurrent429();
          return;
        }
        const nowC = Date.now(), curRg = key ? (pool.relayGroupOf(key, keyIdx) || '') : '';
        if (curRg) {
          if (rgBusyUntil.size > 64) for (const [bk, bu] of rgBusyUntil) if (bu <= nowC) rgBusyUntil.delete(bk);
          rgBusyUntil.set(providerId + '|' + model + '|' + curRg, at + 3000);
        }
        const raMs = parseRetryAfterMs(res.headers, errText, at), coolMs = raMs ? Math.min(raMs, 15000) : 3000;
        if (key) concSkip.set(key.id, at + coolMs);
        tr.reason = f.reason; concurrentMsg = errText;
        if (status === 403) { tr.reason = '并发限流'; lastErrConcurrent = true; }
        const pickConcAlt = ts => {
          for (const [kid, untilC] of concSkip) if (untilC <= ts) concSkip.delete(kid);
          if (!pooled) return null;
          const allU = pool.candidates(model, true, ts, lv(model), shunned), freeNow = allU.filter(i => !concSkip.has(pool.KEYS[i].id));
          if (!freeNow.length) return null;
          const notBusy = i => { const rg = pool.relayGroupOf(pool.KEYS[i], i) || ''; return !rg || (rgBusyUntil.get(providerId + '|' + model + '|' + rg) || 0) <= ts; };
          if (status === 403) {
            if (!curRg) return null;
            const others = freeNow.filter(i => { const rg = pool.relayGroupOf(pool.KEYS[i], i) || ''; return rg && rg !== curRg; });
            if (!others.length) return null;
            const cool = others.filter(notBusy);
            const nxt = pool.pickAlternate(cool.length ? cool : others, ts);
            return nxt !== null && nxt !== undefined && nxt >= 0 ? nxt : null;
          }
          const otherRg = curRg ? freeNow.filter(i => (pool.relayGroupOf(pool.KEYS[i], i) || '') !== curRg) : freeNow;
          const otherCool = otherRg.filter(notBusy);
          const best = otherCool.length ? otherCool : otherRg.length ? otherRg : freeNow;
          const nxt = pool.pickAlternate(best, ts);
          return nxt !== null && nxt !== undefined && nxt >= 0 ? nxt : null;
        };
        // 快速跨组换 key：每请求最多 1 次，上探请求不快切，且仅在动态并发未生效或低于当前上限时尝试（不改 sticky hold）
        const canQuickSwitch = pooled && !modelProbedUp && !modelBoosted && concSwitches < 1
          && (!modelSlot || !adaptive.isEngaged(modelScopeKey) || adaptive.inFlightOf(modelScopeKey) - 1 < adaptive.limitOf(modelScopeKey))
          && sends < snap.retry.maxAttempts && nowC - t0 < snap.retry.budgetMs - (status === 403 ? 2000 : 0);
        if (canQuickSwitch) {
          const nxt = pickConcAlt(nowC);
          if (nxt !== null) {
            const failed = key, nextRg = pool.relayGroupOf(pool.KEYS[nxt], nxt) || '';
            keyIdx = nxt; key = pool.KEYS[nxt]; haveKey = true; concSwitches++; tr.switches++;
            if (status === 429) log(`429-并发限流 换 key ${failed ? failed.label : '-'} → ${key.label} 立即重试 ${model}（不记熔断、不换模型）${clientReq.url}`);
            else log(`403-concurrent 换中转分组立即重试（${curRg} → ${nextRg}）：key ${failed.label} → ${key.label} ${model}（不记熔断、不切模型）${clientReq.url}`);
            continue;
          }
        }
        // 收紧动态并发（严格先减 inFlight / 降 limit 再唤醒排队请求，防冷启动雪崩）
        const lim = modelSlot
          ? (() => {
              const sk = modelScopeKey, pu = modelProbedUp, bs = modelBoosted;
              modelSlot = false; modelScopeKey = ''; modelConfirmed = false; modelProbedUp = false; modelBoosted = false; modelEnteredAt = 0;
              return adaptive.releaseOnLimit(sk, { engage: true, paceWaits: snap.WAITS, probedUp: pu, boosted: bs, session: modelSession });
            })()
          : { otherInFlight: 0, limit: 1, effectiveLimit: 1, paced: false, boostPaced: false, spikeGuarded: false, paceMs: 0 };
        // Branch A：本地有在途请求已达上限，或共享退避/超发节流/毛刺保护已启用 → 直接回到动态并发队列按到达顺序等待放行
        if (lim.otherInFlight >= lim.limit || lim.paced || lim.boostPaced || lim.spikeGuarded) {
          if (status === 403) {
            let nextChecked = false, hasNext = false;
            const checkNext = async () => { if (!nextChecked) { nextChecked = true; hasNext = await nextCandidate(); } return hasNext; };
            if ((Date.now() - t0 > snap.retry.budgetMs - NEXT_RESERVE_MS || snap.retry.maxAttempts - sends < 2) && await checkNext()) {
              const next = units.slice(ui + 1).find(x => !x.done);
              tr.errMsg = quotaMsg(errText, redact);
              log(`403-concurrent ${clientReq.method} ${clientReq.url} → 动态并发下预算/次数要留给下一层（已发 ${sends} 次），${model} 这一层先放下，改用 ${next ? next.t.logicalModel + '@' + next.t.providerId : '下一层'} ${clientReq.url}${kLabel()}`);
              concurrentGaveUp = true; outerConcurrent = true; yielded.add('concurrent');
              u.done = true; pool.noteLevelDone(model, at, lv(model));
              waits = 0; ui++;
              continue;
            }
            if (sends < snap.retry.maxAttempts && Date.now() - t0 < snap.retry.budgetMs - 500) {
              haveKey = false;
              log(`动态并发 [${scopeNow}] ${status}-concurrent 进入排队等待重试（在途 ${lim.otherInFlight}/${lim.limit}${lim.paced ? `，共享退避 ${lim.paceMs}ms` : lim.boostPaced ? `，超发暂歇 ${lim.paceMs}ms` : ''}，已发 ${sends} 次）${kLabel()}`);
              continue;
            }
            if (await checkNext()) {
              const next = units.slice(ui + 1).find(x => !x.done);
              tr.errMsg = quotaMsg(errText, redact);
              log(`403-concurrent ${clientReq.method} ${clientReq.url} → 本地重试耗尽，${model} 这一层先放下，改用 ${next ? next.t.logicalModel + '@' + next.t.providerId : '下一层'} ${clientReq.url}${kLabel()}`);
              concurrentGaveUp = true; outerConcurrent = true; yielded.add('concurrent');
              u.done = true; pool.noteLevelDone(model, at, lv(model));
              waits = 0; ui++;
              continue;
            }
            tr.errMsg = quotaMsg(errText, redact);
            log(`403-concurrent ${clientReq.method} ${clientReq.url} → 本地重试耗尽（已发 ${sends} 次/${Date.now() - t0}ms），转 429 交给客户端重试${kLabel()}`);
            concurrent429();
            return;
          }
          if (sends < snap.retry.maxAttempts && Date.now() - t0 < snap.retry.budgetMs - 500) {
            haveKey = false;
            log(`动态并发 [${scopeNow}] ${status}-concurrent 进入排队等待重试（在途 ${lim.otherInFlight}/${lim.limit}${lim.paced ? `，共享退避 ${lim.paceMs}ms` : lim.boostPaced ? `，超发暂歇 ${lim.paceMs}ms` : ''}，已发 ${sends} 次）${kLabel()}`);
            continue;
          }
          tr.errMsg = quotaMsg(errText, redact);
          log(`429-并发限流 ${clientReq.method} ${clientReq.url} → 本地重试预算 / 次数用完（已发 ${sends} 次，历时 ${Date.now() - t0}ms），把上游 429 交回客户端按 Retry-After 重试${kLabel()}`);
          passError(clientRes, lastErr, tr, { 'retry-after': String(snap.retry.finalRetryAfterS) });
          return;
        }
        // Branch B：本地在途低于上限且无共享退避门控（外部限流或单请求场景）→ 走原退避逻辑（已修复 403 在 sends === maxAttempts 时仍白睡的 bug）
        if (status === 429) {
          const w0 = snap.WAITS.length ? snap.WAITS[Math.min(waits, snap.WAITS.length - 1)] : 1000;
          const w = Math.max(200, Math.round(w0 * (1 + (snap.retry.jitter ? (Math.random() * 2 - 1) * snap.retry.jitter : 0))));
          if (sends < snap.retry.maxAttempts && Date.now() + w - t0 <= snap.retry.budgetMs - 500) {
            waits++;
            log(`429-并发限流 ${clientReq.method} ${clientReq.url} → 可选 key 刚报过限流，退避 ${w}ms 后重试（第 ${waits} 次退避，已发 ${sends} 次）${kLabel()}`);
            if (!(await transport.sleep(w, clientReq.relaySignal)) || clientRes.destroyed) return;
            const nxt = pickConcAlt(Date.now());
            if (nxt !== null) { keyIdx = nxt; key = pool.KEYS[nxt]; haveKey = true; } else haveKey = false;
            continue;
          }
          tr.errMsg = quotaMsg(errText, redact);
          log(`429-并发限流 ${clientReq.method} ${clientReq.url} → 本地重试预算 / 次数用完（已发 ${sends} 次，历时 ${Date.now() - t0}ms），把上游 429 交回客户端按 Retry-After 重试${kLabel()}`);
          passError(clientRes, lastErr, tr, { 'retry-after': String(snap.retry.finalRetryAfterS) });
          return;
        }
        const w = waits < snap.WAITS.length ? Math.round(snap.WAITS[waits] * (1 + (snap.retry.jitter ? (Math.random() * 2 - 1) * snap.retry.jitter : 0))) : 0;   // 小抖动：多个 Agent 撞同一个限流时别步调一致（retry_jitter，默认 0）
        const canWaitBudget = sends < snap.retry.maxAttempts && Date.now() + w - t0 <= snap.retry.budgetMs;
        const plentyForNext = Date.now() + w - t0 <= snap.retry.budgetMs - NEXT_RESERVE_MS && snap.retry.maxAttempts - sends >= 2;
        let nextChecked = false, hasNext = false;
        const checkNext = async () => { if (!nextChecked) { nextChecked = true; hasNext = await nextCandidate(); } return hasNext; };
        const keepWaiting = canWaitBudget && (plentyForNext || !(await checkNext()));   // 再等这一次之后，下一层至少还剩 1 次尝试和 NEXT_RESERVE_MS
        if (waits < snap.WAITS.length && keepWaiting) {
          waits++;
          log(`403-concurrent ${clientReq.method} ${clientReq.url} → 重试第 ${sends} 次，休眠 ${w}ms${kLabel()}`);
          if (!(await transport.sleep(w, clientReq.relaySignal)) || clientRes.destroyed) return;   // 等的过程中客户端断了就不重发
          haveKey = false;
          continue;
        }
        if (await checkNext()) {
          const next = units.slice(ui + 1).find(x => !x.done), total = snap.WAITS.reduce((a, b) => a + b, 0);
          tr.errMsg = quotaMsg(errText, redact);
          log(`403-concurrent ${clientReq.method} ${clientReq.url} → ${waits < snap.WAITS.length ? `再退避 ${w}ms 会挤掉下一层的时间预算（已退避 ${waits} 次）` : `本地重试耗尽(${snap.WAITS.length}次/${total}ms)`}，${model} 这一层先放下，改用 ${next ? next.t.logicalModel + '@' + next.t.providerId : '下一层'} ${clientReq.url}${kLabel()}`);
          concurrentGaveUp = true;
          outerConcurrent = true;
          yielded.add('concurrent');
          u.done = true; pool.noteLevelDone(model, at, lv(model));
          waits = 0; ui++;
          continue;
        }
        tr.errMsg = quotaMsg(errText, redact);            // 本地退避已耗尽：改成 429 限流交还 Claude Code 原生重试循环，避免回合被 403 杀死
        log(`403-concurrent ${clientReq.method} ${clientReq.url} → 本地重试耗尽(${snap.WAITS.length}次/${snap.WAITS.reduce((a, b) => a + b, 0)}ms)，转 429 交给客户端重试${kLabel()}`);
        concurrent429();
        return;
      }
      if (f.kind === 'key') {                             // 这个 key 自身的问题（被封禁 / 额度用尽 / 分组下没有这个模型 / 令牌没开这个模型…）：熔断它，同一个请求换下一个 key 重发
        if (f.quotaRecord) recordQuota(pool, key, model, 'key', errText, keyIdx);
        if (!gone()) { if (f.keyOnly) pool.pairCool.set(pairKey(keyIdx, model), f.until); else pool.keyCool.set(keyIdx, f.until); }   // 这把 key 已经被删掉了就不往池子里写（gone）
        if (f.quotaEvidence && !gone()) pool.noteQuota(keyIdx, model, f.until, true);
        tr.reason = f.reason; tr.switches++;
        log(`key 切换 ${key.label}：上游 403「${logError(errText, redact)}」；${mins(f.until - at)}内${f.keyOnly ? `不用它请求 ${model}` : '不使用它'}`);
        continue;
      }
      if (f.kind === 'key-invalid') {                     // 401 = key 无效 / 过期：这个 key 对所有模型都不用了，同一个请求换下一个 key 重发
        if (!gone()) pool.keyCool.set(keyIdx, f.until);
        tr.reason = f.reason; tr.switches++;
        log(`key 切换 ${key.label}：上游 401「${logError(errText, redact)}」；${mins(f.until - at)}内不使用它`);
        continue;
      }
      if (f.kind === 'no-channel') {                      // 上游对这个模型回 503：先换一个别的 key 再试；短时间内多个分组都回 503、链上还有下一级 → 按整个模型不可用处理
        const hasNext = units.slice(ui + 1).some(x => x.lv !== u.lv && !x.done);
        u.fails++; u.failMs += at - sentAt;
        const down = pool.noteNoChannel(keyIdx, model, f.group, pooled, hasNext, f.until, at, lv(model));
        tr.reason = f.reason + (down ? '，改用兜底模型' : '');
        if (pooled && pool.KEYS.length > 1 && !down && u.fails < snap.KEY_PROBES && u.failMs < snap.KEY_PROBE_BUDGET_MS) {
          tr.switches++;
          log(`key 切换 ${key.label}：上游 503「${logError(errText, redact)}」；${mins(f.until - at)}内不用它请求 ${model}`);
          continue;
        }
        u.done = true; pool.noteLevelDone(model, at, lv(model));    // 本请求放弃这一层；也免得循环顶部马上把它当成一次回探再打一遍
        log(`${model} 回 503${pooled ? `（key ${key.label}${f.group && pooled ? `，中转分组 ${f.group}` : ''}${down ? '；短时间内多个分组都这样，按整个模型不可用处理' : ''}）` : ''}，这个请求改用${hasNext ? '下一级' : '别的 key 也没用，把 503 交回'} ${clientReq.url}${tag()}`);
        ui++;
        continue;
      }
      if (f.kind === 'key-limit') {                       // 中转侧对这个 key / 用户的频率或额度限制：换 key 就能解决，不算"模型的额度用尽"
        if (f.quotaRecord) recordQuota(pool, key, model, 'key', errText, keyIdx);
        if (!gone()) { pool.keyCool.set(keyIdx, f.until); pool.noteQuota(keyIdx, model, f.until, true); }
        tr.reason = f.reason; tr.switches++;
        log(`key 切换 ${key.label}：上游 429「${logError(errText, redact)}」；${mins(f.until - at)}内不使用它`);
        continue;
      }
      if (f.kind === 'model-quota') {                     // 额度类错误：熔断"这个 key × 这个模型"，同一个请求先换一个 key 试，不行再换模型（429 表示请求未被处理，重发没有副作用）
        recordQuota(pool, pooled ? key : null, model, 'quota', errText, keyIdx);
        if (!gone()) { pool.pairCool.set(pairKey(keyIdx, model), f.until); if (pooled) pool.noteQuota(keyIdx, model, f.until, false); }
        tr.reason = f.reason; u.fails++; u.failMs += Date.now() - sentAt;
        const probes = u.lv === levels[0] && decision.intentRuleId === 'weekday-peak' ? Math.max(snap.KEY_PROBES, pool.KEYS.length) : snap.KEY_PROBES;
        if (pooled && u.fails < probes && u.failMs < snap.KEY_PROBE_BUDGET_MS) {   // 失败回得快（多半是这个 key 自己的限额）就在这个模型上多试几个 key；回得慢就尽快换下一级模型
          const rest = (probing ? [pool.earliestKey(model, shunned)] : pool.candidates(model, true, at, lv(model), shunned)).filter(i => i !== null);   // 不选这个请求已经放弃过的 key（2026-12-17f）；都没有 → 不换
          const nxt = rest.length ? pool.weightedPick(rest, at) : null;
          if (nxt !== null && nxt !== keyIdx) {
            const failed = key;
            if (probing) { probeChain = true; pool.probing.add(model); }   // 接着探下一把：half-open 的"同一模型同一时刻只放一个"延续到这一条链结束
            keyIdx = nxt; key = pool.KEYS[nxt]; haveKey = true; tr.switches++;
            log(`key 轮换 ${failed.label} → ${key.label}：${model} 报额度错误 ${clientReq.url}；${new Date(f.until).toISOString()} 之前不用 ${failed.label} 请求 ${model}`);
            continue;
          }
        }
        u.done = true; pool.noteLevelDone(model, at, lv(model));    // 这一层这一轮不再试（换 key 也不行，或没有别的 key 可换）；过了 PROBE_MS 才回来探
        quotaGaveUp.add(model);
        if (u.lv === levels[0]) outerExhausted = true;
        log(`fallback ${model} 报额度错误${pooled ? `（key ${key.label}，这个请求在 ${model} 上已试 ${u.fails} 个 key）` : ''}，暂不请求 ${model} ${clientReq.url}`);
        ui++;
        continue;
      }
      if (req.streamed && (status === 400 || status === 411 || status === 415) && RE.streamReject.test(errText)) {   // 我们是分块上传（不带 Content-Length）的，上游这次没收：同一个请求改回"收完再发"重发，10 分钟内不再边收边发
        dest.streamUntil = Date.now() + 10 * 60e3;
        lastErr = null;                                  // 这次被拒是代理自己的上传方式造成的、代理正要换一种方式重发：不算上游对这个请求的结论。重发不了（次数 / 预算用完）时也不把它交回客户端，按 503 + Retry-After 收尾（2026-12-17e）
        tr.reason = '中转不收分块上传，改收完再发';
        log(`中转没收分块上传的请求体（${status}「${logError(errText, redact)}」），改用整份重发 ${clientReq.url}${tag()}；10 分钟内不再边收边发`);
        haveKey = true; continue;
      }
      if (req.gzipped && (status === 400 || status === 415) && RE.gzipReject.test(errText)) {   // 我们把请求体 gzip 了，而上游这次没解开：同一个请求改用不压缩重发，10 分钟内不再压缩
        dest.gzipUntil = Date.now() + 10 * 60e3;
        lastErr = null;                                  // 同上：代理自己的压缩被拒、正要不压缩重发，不算上游的结论
        tr.reason = '中转没解开 gzip，改不压缩重发';
        log(`中转没解开 gzip 压缩的请求体（${status}「${logError(errText, redact)}」），改用不压缩重发 ${clientReq.url}${tag()}；10 分钟内不再压缩`);
        haveKey = true; continue;
      }
      log(`${status}-其他(透传) ${clientReq.method} ${clientReq.url}${tag()} ${logError(errText, redact)}`);
      return passError(clientRes, lastErr, tr);           // 其余（真鉴权 403、非额度 429、400…）原样交回客户端
    } catch (e) {
      if (isGoUnit) {
        if (e === CLIENT_ABORTED || e?.code === 'client-aborted' || e?.code === 'aborted' || e?.name === 'AbortError' || clientReq.relaySignal?.aborted || clientRes.destroyed || clientReq.uploadFailed) {
          finish(); settleFreeSegment('cancelled');
          return;
        }
        if (e instanceof TransportError && e.code === 'admission-denied') {
          finish();
          if (sendCounted) { sends--; sendCounted = false; }
          sentOnce = prevSentOnce; attempted = prevAttempted; tr.sentAt = prevSentAt;
          clientRes.removeHeader('x-relay-proxy-model'); clientRes.removeHeader('x-relay-proxy-upstream');
          if (e.reason === 'client') return;
          if (count && e.reason === 'key') return buildGoReply({ status: 503, code: 'go-free-revoked' });
          if (e.reason === 'key') { shunned.add(key.id); log(`发送前复核：key ${key.label} 此刻不可用，不用它发，重新选 ${clientReq.url}`); haveKey = false; continue; }
          if (e.reason === 'attempts' || e.reason === 'budget') { if (await budgetOut()) return; continue; }
          if (typeof e.reason === 'string' && e.reason.startsWith('go-free-')) {
            const adm = pendingFreeReject || { reason: e.reason, status: e.reason === 'go-free-disabled' ? 503 : 403, code: e.reason, message: `Model ${model} is no longer eligible (${e.reason}).` };
            pendingFreeReject = null;
            if (count || isFlash) return buildGoReply(adm);
            if (keyRetryPermit && keyRetryPermit.model === model) {
              keyRetryPermit = null;
              if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
              settleFreeSegment('blocked');
              return lastErr ? passError(clientRes, lastErr, tr) : buildGoReply(adm);
            }
            if (e.reason === 'go-free-count-tokens') {
              return buildGoReply({ status: 501, code: 'count-tokens', message: adm.message || `${model} count_tokens is not verified.` });
            }
            if (adm.workspaceBlocked) {
              if (goFreeSegmentMeta) { goFreeSegmentMeta.wsReject = adm; goFreeSegmentMeta.nonRateTerminal = true; }
              if (isGoPinned || isFlash || count) { settleFreeSegment('blocked'); return buildGoReply(adm); }
              settleFreeSegment('blocked');
              return buildGoReply(adm);
            }
            if (e.reason === 'go-free-cooling') {
              if (isGoPinned || count) return buildGoReply({ status: 429, code: 'go-free-cooling', retryAfterS: adm.retryAfterS || 60, message: `Model ${model} is cooling down.` });
              if (goFreeSegmentMeta) {
                const h = goFreePool?._getHealth(model, key);
                if (!goFreeSegmentMeta.cooling.some(c => c.id === model && c.keyId === (key?.id || ''))) goFreeSegmentMeta.cooling.push({ id: model, keyId: key?.id || '', coolUntil: h?.coolUntil || Date.now() + 1000, coolKind: h?.coolKind || '' });
              }
              u.done = true; ui++; haveKey = false; continue;
            }
            if (isGoPinned) {
              if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
              settleFreeSegment('blocked');
              return buildGoReply(adm);
            }
            if (adm.catalogBlocked) {
              if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
              settleFreeSegment('blocked');
              buildGoReply(adm);
              return;
            }
            if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
            u.done = true; ui++; haveKey = false; continue;
          }
          const r = await reroute();                        // 夜间硬约束：客户端还没收到任何内容 → 按当前时刻重算一次意图（最多一次）
          if (r === 'again') {
            if (Date.now() - t0 > snap.retry.budgetMs) {
              tr.reason = '重试预算用完';
              log(`重试预算用完（${snap.retry.budgetMs}ms），准入拒绝后不再重算发送 ${clientReq.url}${tag()}`);
              return replyJson(clientRes, 503, errorBody('api_error', `relay-retry-proxy: retry budget exhausted (${snap.retry.budgetMs}ms) before reroute`), { 'retry-after': String(snap.retry.finalRetryAfterS) });
            }
            continue;
          }
          if (r === 'replied') return;
          if (clientRes.headersSent || clientRes.destroyed || clientReq.uploadFailed) return;
          const now = Date.now(), end = providerRouter.windowEnd(now), left = Number.isFinite(end) ? Math.max(1, Math.ceil((end - now) / 1000)) : snap.retry.finalRetryAfterS;
          if (nightActive(now)) {
            tr.reason = (`夜间规则生效中（${nightLabel()}）`).slice(0, 60);
            log(`夜间规则：发送前准入复核不通过（${providerId} ${model}），按夜间规则回 503 ${clientReq.url}${tag()}`);
            return replyJson(clientRes, 503, errorBody('api_error', `relay-retry-proxy: 此刻没有可用的上游渠道（夜间规则生效中（${nightLabel()}），这段时间不调用 New API）`), { 'retry-after': String(left) });
          }
          tr.reason = '发送前准入复核不通过';
          log(`发送前准入复核不通过（${providerId} ${model}），回 503 ${clientReq.url}${tag()}`);
          return replyJson(clientRes, 503, errorBody('api_error', 'relay-retry-proxy: upstream admission denied'), { 'retry-after': String(snap.retry.finalRetryAfterS) });
        }
        if (e instanceof TransportError && ['queue-full', 'queue-timeout', 'budget'].includes(e.code)) {
          finish();
          if (e.code === 'budget' && goFreeSegmentMeta) { goFreeSegmentMeta.budgetExhausted = true; goFreeSegmentMeta.nonRateTerminal = true; }
          settleFreeSegment(e.code === 'budget' ? 'budget' : 'failed');
          tr.reason = (e.code === 'budget' ? '缓冲预算已满' : e.code === 'queue-full' ? '上游排队已满' : '排队超时').slice(0, 60);
          log(`过载（${e.code}）：${clientReq.method} ${clientReq.url} inFlight=${transport.inFlight} queued=${transport.queued} buffered=${transport.buffered}`);
          return replyJson(clientRes, 503, errorBody('overloaded_error', `relay-retry-proxy overloaded (${e.code}); retry later`), { 'retry-after': String(e.retryAfter || snap.retry.finalRetryAfterS) });
        }
        if (e?.code === 'upstream-aborted' || e?.code === 'upstream-too-large') {
          finish();
          if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
          settleFreeSegment('failed');
          if (clientRes.headersSent || clientRes.destroyed) { try { clientRes.destroy(); } catch { /* ignore */ } return; }
          tr.reason = ('上游错误响应不完整 ' + (e.code || e.message)).slice(0, 60);
          return replyJson(clientRes, 502, errorBody('api_error', `relay-retry-proxy upstream response aborted`));
        }
        if (UPSTREAM_NET_ERRS.has(e?.code) || /idle timeout/i.test(String(e?.message || ''))) noteUpstreamDown(providerId, e?.code || 'ETIMEDOUT', 'traffic');
        const st = e?.sendState;
        const created = !!(st && st.created);
        if (created && !st.connected && !st.responseReceived && !clientRes.headersSent) {
          // 已创建且有确证未接通：计数不写生成健康、不切换；普通免费池记录模型故障并尝试下一个免费 ID（点名直接 502）
          if (!count && !isFlash && key && goFreePool) {
            goFreePool.recordSample(model, key, false, 0, 0, { token: attemptToken, coolGen: attemptCoolGen, kind: 'transient' });
            const h = goFreePool._getHealth(model, key);
            noteFreeFailure(model, 'transient', h.coolUntil);
          }
          finish();
          if (isGoPinned || isFlash || count) {
            tr.reason = ('网络错误 ' + (e.code || e.message)).slice(0, 60);
            tr.errMsg = quotaMsg(`relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`, redact);
            log(`失败 ${e.code || e.message} ${clientReq.method} ${clientReq.url}${tag()}`);
            return replyJson(clientRes, 502, errorBody('api_error', `relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`));
          }
          u.done = true; ui++; haveKey = false; continue;
        }
        if (created) {
          // 写后断开 / 超时 / 送达状态不明：不重放，不转外层或套餐；未提交则本地 502，已提交则关流
          finish();
          if (goFreeSegmentMeta) goFreeSegmentMeta.nonRateTerminal = true;
          settleFreeSegment('failed');
          if (clientRes.headersSent || clientRes.destroyed) { try { clientRes.destroy(); } catch { /* ignore */ } return; }
          tr.reason = ('网络错误 ' + (e.code || e.message)).slice(0, 60);
          tr.errMsg = quotaMsg(`relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`, redact);
          log(`失败 ${e.code || e.message} ${clientReq.method} ${clientReq.url}${tag()}`);
          return replyJson(clientRes, 502, errorBody('api_error', `relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`));
        }
        finish();
        settleFreeSegment('failed');
        tr.reason = ('网络错误 ' + (e.code || e.message)).slice(0, 60);
        tr.errMsg = quotaMsg(`relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`, redact);
        log(`失败 ${e.code || e.message} ${clientReq.method} ${clientReq.url}${tag()}`);
        return replyJson(clientRes, 502, errorBody('api_error', `relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`));
      }
      finish();
      if (e === CLIENT_ABORTED || e?.code === 'client-aborted' || e?.code === 'aborted' || clientRes.destroyed || clientReq.uploadFailed) return;   // 客户端在发请求体的途中 / 排队 / 等重试时就断了，或上传中途出了问题（入口已经应答了）：没什么可重发的
      if (e instanceof TransportError && e.code === 'admission-denied') {   // 统一最终准入没有通过（2026-12-17e）：最后一个 await 之后、真正创建 request 之前被拒 —— 这次一个字节都没发，不占真实尝试次数
        sends--; sentOnce = prevSentOnce; attempted = prevAttempted; tr.sentAt = prevSentAt;
        clientRes.removeHeader('x-relay-proxy-model'); clientRes.removeHeader('x-relay-proxy-upstream');
        if (e.reason === 'client') return;
        if (e.reason === 'key') {                           // 准备发送的这段时间里这把 key 不可用 / 被删了：本地重新选（不占次数；它在这个请求里不再选）
          shunned.add(key.id); log(`发送前复核：key ${key.label} ${poolOf(providerId).indexOf(key.id) < 0 ? '已经不在 key 池里' : '此刻不可用'}，不用它发，重新选 ${clientReq.url}`); haveKey = false; continue;
        }
        if (e.reason === 'attempts' || e.reason === 'budget') { if (await budgetOut()) return; continue; }   // 真实尝试次数 / 重试总时长用完（压缩这段时间里过了预算也算）：不再发，按现有方式收尾
        if (typeof e.reason === 'string' && e.reason.startsWith('go-free-')) {
          if (isGoPinned) return buildGoReply({ status: e.reason === 'go-free-disabled' ? 503 : 403, code: e.reason, message: `Model ${model} is no longer eligible (${e.reason}).` });
          u.done = true; ui++; continue;
        }
        const r = await reroute();                        // 夜间硬约束：客户端还没收到任何内容 → 按当前时刻重算一次意图（最多一次）
        if (r === 'again') {
          if (Date.now() - t0 > snap.retry.budgetMs) {   // 总重试预算不因强制切换重置：预算已经用完就明确报错，不再发 New API 也不无限重试
            tr.reason = '重试预算用完';
            log(`重试预算用完（${snap.retry.budgetMs}ms），准入拒绝后不再重算发送 ${clientReq.url}${tag()}`);
            return replyJson(clientRes, 503, errorBody('api_error', `relay-retry-proxy: retry budget exhausted (${snap.retry.budgetMs}ms) before reroute`), { 'retry-after': String(snap.retry.finalRetryAfterS) });
          }
          continue;                                        // admission-denied 没创建上游 request：sends 已经扣回去了，不占一次真实尝试（循环顶上按 sends / 总预算判断还要不要再发）
        }
        if (r === 'replied') return;
        if (clientRes.headersSent || clientRes.destroyed || clientReq.uploadFailed) return;
        const now = Date.now(), end = providerRouter.windowEnd(now), left = Number.isFinite(end) ? Math.max(1, Math.ceil((end - now) / 1000)) : snap.retry.finalRetryAfterS;
        if (nightActive(now)) {
          tr.reason = (`夜间规则生效中（${nightLabel()}）`).slice(0, 60);
          log(`夜间规则：发送前准入复核不通过（${providerId} ${model}），按夜间规则回 503 ${clientReq.url}${tag()}`);
          return replyJson(clientRes, 503, errorBody('api_error', `relay-retry-proxy: 此刻没有可用的上游渠道（夜间规则生效中（${nightLabel()}），这段时间不调用 New API）`), { 'retry-after': String(left) });
        }
        tr.reason = '发送前准入复核不通过';
        log(`发送前准入复核不通过（${providerId} ${model}），回 503 ${clientReq.url}${tag()}`);
        return replyJson(clientRes, 503, errorBody('api_error', 'relay-retry-proxy: upstream admission denied'), { 'retry-after': String(snap.retry.finalRetryAfterS) });
      }
      if (e instanceof TransportError && e.code === 'adaptive-budget') {
        if (await budgetOut()) return;
        continue;
      }
      if (e instanceof TransportError && e.code === 'adaptive-timeout') {
        if (sends >= snap.retry.maxAttempts || Date.now() - t0 > snap.retry.budgetMs) { if (await budgetOut()) return; continue; }
        const ra = Math.max(1, Math.min(5, snap.retry.finalRetryAfterS));
        const waitedS = ((Date.now() - t0) / 1000).toFixed(1);
        tr.reason = '动态并发排队超时';
        tr.errMsg = quotaMsg(`动态并发排队满 ${waitedS}s，已返回 429（Retry-After: ${ra}s）交给客户端自动重试并保留原排队位置`, redact);
        log(`动态并发排队超时（${modelScopeKey || providerId + '|' + model}，等 ${waitedS}s，Retry-After=${ra}s）：${clientReq.method} ${clientReq.url} inFlight=${transport.inFlight} queued=${transport.queued}`);
        return replyJson(clientRes, 429, errorBody('rate_limit_error', 'Upstream concurrent limit queue busy, please retry (relay-retry-proxy).'), { 'retry-after': String(ra), 'x-relay-proxy': 'concurrent-limit-exhausted' });
      }
      if (e instanceof TransportError && ['queue-full', 'queue-timeout', 'budget'].includes(e.code)) {   // 过载：明确拒绝 + Retry-After，不挤掉正在生成的请求
        tr.reason = (e.code === 'budget' ? '缓冲预算已满' : e.code === 'queue-full' ? '上游排队已满' : '排队超时').slice(0, 60);
        log(`过载（${e.code}）：${clientReq.method} ${clientReq.url} inFlight=${transport.inFlight} queued=${transport.queued} buffered=${transport.buffered}`);
        return replyJson(clientRes, 503, errorBody('overloaded_error', `relay-retry-proxy overloaded (${e.code}); retry later`), { 'retry-after': String(e.retryAfter || snap.retry.finalRetryAfterS) });
      }
      if (e?.code === 'upstream-aborted' || e?.code === 'upstream-too-large') { if (lastErr) return passError(clientRes, lastErr, tr); if (await giveUp('上游的应答不完整')) return; continue; }
      if (UPSTREAM_NET_ERRS.has(e?.code) || /idle timeout/i.test(String(e?.message || ''))) noteUpstreamDown(providerId, e?.code || 'ETIMEDOUT', 'traffic');
      if (waits < snap.WAITS.length && (NET_RETRYABLE.has(e.code) || /idle timeout/.test(e.message))) {   // 网络错误：没给客户端回任何内容之前可以有限地重试（上游可能已经处理 / 计费，记在日志里）
        log(`网络错误 ${e.code || e.message} ${clientReq.url} → 休眠 ${snap.WAITS[waits]}ms 后重试`);
        if (!(await transport.sleep(snap.WAITS[waits++], clientReq.relaySignal)) || clientRes.destroyed) return;
        continue;
      }
      tr.reason = ('网络错误 ' + (e.code || e.message)).slice(0, 60);
      tr.errMsg = quotaMsg(`relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`, redact);
      log(`失败 ${e.code || e.message} ${clientReq.method} ${clientReq.url}${e instanceof TransportError ? '' : ' ' + String(e.stack || e.message).split('\n').slice(0, 3).join(' | ')}`);
      replyJson(clientRes, 502, errorBody('api_error', `relay-retry-proxy upstream error: ${e.code || e.message}${upstreamErrSuffix(providerId, e?.code)}`));
      return;
    }
  }
  } finally {
    if (!passedThrough) releaseModelSlot();
  }
}
// 路由 / 池子自己出了意外（bug）：还没给客户端回任何内容时回标准的 502。不退化成"拿客户端的凭证原样转发"—— 那会绕过夜间、认证和能力检查
function routeFailed(clientReq, clientRes, e) {
  log('路由 / 池子异常，回 502：' + ((e && e.stack) || e));
  if (clientReq.trace) clientReq.trace.reason = '代理内部错误';
  replyJson(clientRes, 502, errorBody('api_error', 'relay-retry-proxy route failed'));
}
function onRequestError(clientReq, clientRes, e) {        // 读请求体 / 排队这一段的失败：按原因回 413 / 408 / 503，客户端断开的什么都不回
  const tr = clientReq.trace;
  if (e === CLIENT_ABORTED || e?.code === 'client-aborted' || e?.code === 'aborted' || clientRes.destroyed) return;
  if (e instanceof TransportError && e.code === 'too-large') { log(`请求体超过上限，回 413 ${clientReq.url}`); return replyJson(clientRes, 413, errorBody('request_too_large', `request body exceeds max_request_bytes (${SNAP.limits.maxRequestBytes} bytes)`)); }   // 收请求体的那层已经在丢掉剩下的上传（transport 的 drainRest），连接不关
  if (e instanceof TransportError && e.code === 'upload-idle') { log(`上传长时间没有进展，回 408 ${clientReq.url}`); return replyJson(clientRes, 408, errorBody('timeout_error', 'request upload stalled (upload_idle_timeout_ms)')); }
  if (e instanceof TransportError && ['queue-full', 'queue-timeout', 'budget'].includes(e.code)) {
    if (tr) tr.reason = '过载';
    log(`过载（${e.code}）：${clientReq.method} ${clientReq.url} inFlight=${transport.inFlight} queued=${transport.queued} buffered=${transport.buffered}`);
    return replyJson(clientRes, 503, errorBody('overloaded_error', `relay-retry-proxy overloaded (${e.code}); retry later`), { 'retry-after': String(e.retryAfter || SNAP.retry.finalRetryAfterS) });
  }
  routeFailed(clientReq, clientRes, e);
}

// ---- 固定配色（写死在代码里，不随数据变）。要求：组与组、key 与 key、模型与模型之间都不相近；组和 key 之间允许相近 ----
// 12 色主盘。顺序有意义：组按名字 a→l 依次取，越靠前越要分得开（现在只有 a–d，它们也是 24h 图表里的系列）。
// 这 12 个值不是手挑的，是按 OKLab 色差搜出来的（tools/palette-search.mjs，度量同 dataviz 技能的 validate_palette.js）；
// 改了这里就跑一遍 tools/palette-check.mjs 复核：12 色两两色差 ≥ 15；前 4 色两两 ≥ 20，红绿色盲模拟下也 ≥ 11。
// 亮度特意在 0.64–0.94 之间拉开档次：既是深色页面上的文字色，也靠亮度差把色相相近的颜色分开。
const PALETTE = ['#e94287', '#eebe00', '#00e799', '#a2a8ff', '#00b6af', '#ffbff8', '#a264f6', '#dafe35', '#77ebff', '#008ff4', '#ff8b79', '#f877ef'];
const GROUP_COLORS = { a: '#e94287', b: '#eebe00', c: '#00e799', d: '#a2a8ff', e: '#00b6af', f: '#ffbff8', g: '#a264f6', h: '#dafe35', i: '#77ebff', j: '#008ff4', k: '#ff8b79', l: '#f877ef' };   // 组名 → 颜色；表里没有的组名按哈希取主盘
const MODEL_COLORS = { 'minimax-m3.1-flash': '#77ebff', 'glm-5.4': '#dafe35', 'glm-5.3-flash': '#00b6af', 'kimi-k3.2-flash': '#f877ef' };   // 常用模型手工定（都取自主盘靠后的位置，不跟 a–d 撞色）；其它模型按哈希取主盘
const hashOf = s => { let h = 2166136261; for (const c of String(s ?? '')) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };
const groupColor = g => GROUP_COLORS[g] || PALETTE[hashOf(g) % PALETTE.length];
const modelColor = m => MODEL_COLORS[String(m ?? '').toLowerCase()] || PALETTE[hashOf(m) % PALETTE.length];
// key 的颜色按"末 4 位"的哈希挑，撞了就顺延到下一个没人用的颜色：同一时刻池里的 key 互不相同，新增 key 不影响已有 key 的颜色
// 同一个 key 有两种写法：分组表里的 label 是 "#1(…TOK4)"，最近记录 / 响应头里的 tag 是纯 ASCII 的 "#1(*TOK4)"，取色时都取括号里的末 4 位
const keyTail = s => { const t = String(s ?? ''), i = t.lastIndexOf('('); return i >= 0 && t.endsWith(')') ? t.slice(i + 2, -1) : t; };
function keyColorMap(KEYS) {
  const used = new Set(), out = new Map();
  for (const k of KEYS) {
    const tail = scoped(k.upstream, keyTail(k.label));
    let s = hashOf(tail) % PALETTE.length;
    for (let n = 0; n < PALETTE.length && used.has(s); n++) s = (s + 1) % PALETTE.length;
    used.add(s); out.set(tail, PALETTE[s]);
  }
  return out;
}
// 模型走势图的颜色：常用模型用写死的 MODEL_COLORS；别的模型按名字哈希从 12 色主盘里挑一个没人用的，并且避开"色盲模拟下分不开"的那几对
// （CVD_CLOSE：拿 dataviz 技能的 validate_palette.js 对 12 色主盘两两算出来的，值是色盲模拟下的最小色差不到 8 的组合，下标是主盘里的位置）。
// 常用模型两两都分得开，a–d 四个组也是；这里是为了别的模型偶尔出现在图上时不撞色。挑不出来的由调用方用灰色。
const CVD_CLOSE = [[0, 4], [2, 10], [3, 11], [4, 10], [5, 8], [6, 9], [9, 11]];
function modelColorMap(names) {
  const used = new Set(), out = new Map(), close = c => [...used].some(u => CVD_CLOSE.some(([a, b]) => (a === c && b === u) || (b === c && a === u)));
  for (const n of names) { const c = MODEL_COLORS[n]; if (c && !out.has(n)) { out.set(n, c); used.add(PALETTE.indexOf(c)); } }   // 先把写死的颜色占住
  for (const n of names) if (!out.has(n)) for (let k = 0; k < PALETTE.length; k++) { const c = (hashOf(n) + k) % PALETTE.length; if (!used.has(c) && !close(c)) { used.add(c); out.set(n, PALETTE[c]); break; } }
  return out;
}

// ---- 一次请求结束（或连接断开）时记一条；统计出任何问题都不能影响转发 ----
function observeSession(tr, tok, at) {                    // 会话统计（"会话"tab / JSON 的 sessions[]）：只留聚合数字
  const entry = store.ensure(tr.session) || store.peek(tr.session);
  if (!entry) return;
  const id = tr.session.slice(0, 12), model = String(tr.via || tr.model).slice(0, 60);
  const s = entry.stats ||= { id, calls: 0, peak: null, drops: 0, lastDrop: null, averageMs: null };
  const input = tok && (tok.input + tok.create + tok.read || null);
  const comparable = s.at <= tr.t0 && model === s.model && tr.upstream === s.upstream && input && tr.bytes;
  const p = s.pending;
  s.pending = null;
  // 仅保留聚合数字。大幅缩短后再观察一轮，过滤临时旁路请求和并发交错。
  if (comparable && p && input < p.before * .8 && tr.bytes < p.bytes * .9) {
    if (!s.drops++) s.firstDropAt = p.at;
    s.lastDrop = { at: p.at, before: p.before, after: p.after };
    if (s.drops > 1) s.averageMs = Math.round((p.at - s.firstDropAt) / (s.drops - 1));
  } else if (comparable && s.input - input >= 16000 && input <= s.input * .6 && tr.bytes <= s.bytes * .75) {
    s.pending = { at: tr.t0, before: s.input, after: input, bytes: s.bytes };
  }
  s.calls++;
  s.cached = (s.cached || 0) + (tok && tok.read > 0 ? 1 : 0);   // 输入命中缓存的次数（缓存率 = cached ÷ calls）
  s.switches = (s.switches || 0) + (tr.cross ? 1 : 0);          // 跨模型切换的次数
  s.peak = input ? Math.max(s.peak || 0, input) : s.peak;
  if (tr.cliId) s.cliId = tr.cliId;
  Object.assign(s, { at, model, upstream: tr.upstream, input, bytes: tr.bytes });
}
function noteRecent(tr, clientRes) {
  try {
    if (!tr || !tr.model) return;                         // 只记 /v1/messages
    const status = clientRes.writableEnded ? clientRes.statusCode : 499;        // 499 = 客户端提前断开 / 流被中断
    const cut = (s, n) => String(s ?? '').slice(0, n);
    const key = cut(tr.key, 16), group = cut(tr.group, 16);
    const infoNow = tr.upstream === PRIMARY && tr.keyRaw ? keyInfo.get(tr.keyRaw) : null;
    const relayGroup = safeGroupName(tr.relayGroup || (infoNow && infoNow.group) || '') || '';   // 这个 key 在中转那边的分组（发请求时没探到、结束时已经探到就顺手补上）
    const tok = tr.served >= 200 && tr.served < 300 && tr.tok ? normalizeUsage(tr.caps, tr.tok) : null;
    const tokens = tok && (tok.read || tok.create || tok.input || tok.output) ? tok : null;   // 流中途断开只收到全 0 的 message_start 时不记成 0/0，留 null
    // 输出速率（tokens/s）：流式优先按"第一个 content_block_delta（无则响应头）到流结束"的生成耗时算（扣掉上传与 prefill）；非流式或单包瞬间完结（生成耗时 < 50ms）退回总耗时 ms（至少 50ms 才算，避免瞬回飙出假峰值）
    const endAt = tr.endAt || Date.now(), ms = Date.now() - tr.t0;
    const rawGen = tr.isSse && (tr.firstTokAt || tr.headAt) && endAt > (tr.firstTokAt || tr.headAt) ? endAt - (tr.firstTokAt || tr.headAt) : 0;
    const gen = status < 300 && tokens && tokens.output > 0 && rawGen >= 50 ? rawGen : 0;
    const tpsDen = gen || (status < 300 && tokens && tokens.output > 0 && ms >= 50 ? ms : 0);
    const tps = tpsDen ? Math.round(tokens.output * 10000 / tpsDen) / 10 : null;
    const rawErr = tr.errMsg || (tr.errBufs && tr.errBufs.length ? quotaMsg(Buffer.concat(tr.errBufs, Math.min(tr.errLen, 4096)).toString('utf8'), redact) : '');
    const err = status >= 400 ? rawErr : '';
    const ok = status >= 200 && status < 300;
    let effNow = null;
    try { effNow = typeof tr.getEffort === 'function' ? tr.getEffort() : null; } catch { effNow = null; }   // 2026-12-22e：本次请求实际用的思考级别（最近记录与会话 tab 展示共用）
    if (tr.session && ok) { observeSession(tr, tokens, endAt); if (effNow && effNow.effort) { const stE = store.peek(tr.session)?.stats; if (stE) stE.effort = effNow.effort; } }
    // kb / gz = 请求体大小、gzip 后大小；read = 收完请求体用了多久；ttfb = 上游多久开始应答（都从请求到达代理算起）；pre / rty / uph = ttfb 的三段精确拆分（相加恒等于 ttfb），cw = 动态并发排队累计 ms；tokens = 本次调用的四项 token；tps = 输出速率（tok/s）；gen = 流式生成耗时（ms，0 = 按总耗时估）；err = 非 2xx 报错原文（脱敏）
    const ttfbMs = tr.headAt ? Math.max(0, tr.headAt - tr.t0) : 0;
    let preMs = 0, rtyMs = 0, uphMs = 0;
    if (ttfbMs > 0 && tr.lastUpAt) {   // 2027-01-02a：rty 用剩余量补齐，保证 pre + rty + uph === ttfb 不受时钟抖动 / 流式重叠影响
      preMs = Math.min(ttfbMs, Math.max(0, (tr.firstUpAt || tr.lastUpAt) - tr.t0));
      uphMs = Math.min(ttfbMs - preMs, Math.max(0, tr.headAt - tr.lastUpAt));
      rtyMs = ttfbMs - preMs - uphMs;
    }
      const rec = { session: tr.session.slice(0, 12), upstream: tr.upstream, requested: cut(tr.requested, 60), forced: !!tr.forced, night: tr.night || 0, at: Date.now(), ms, model: cut(tr.model, 60), via: ok || (tr.served >= 200 && tr.served < 300) ? cut(tr.via, 60) : '', key, group, relayGroup, status, switches: tr.switches || 0, reason: cut(tr.reason, 60), err, kb: Math.round((tr.bytes || 0) / 1024), gz: tr.gzBytes ? kbOf(tr.gzBytes) : 0, read: tr.readMs || 0, ttfb: ttfbMs, pre: preMs, rty: rtyMs, uph: uphMs, cw: Math.max(0, Math.round(tr.concWaitMs || 0)), tokens, tps, gen,
      outcome: tr.outcome || (ok ? 'incomplete' : ''), attempts: tr.attempts || 0 };   // outcome = complete / incomplete / error / ''（2026-12-17 起）；attempts = 一共发了几次上游
    if (tr.routePath) rec.routePath = cut(tr.routePath, 160);
    if (tr.cliId) rec.cliId = tr.cliId;
    if (tr.viaNode) rec.viaNode = cut(tr.viaNode, 40);
    if (tr.billing) rec.billing = tr.billing;
    if (effNow && effNow.effort) { rec.effort = effNow.effort; if (effNow.forced) rec.effortForced = true; }
    if (tr.upstream === FLASH_PROVIDER && canon(tr.via || tr.model) === FLASH_MODEL) rec.billing = 'free';
    Object.defineProperties(rec, { served: { value: tr.served || 0, enumerable: false }, t0: { value: tr.t0, enumerable: false } });   // 只有统计内部用的两个字段不进页面 / 文件
    const ent = tr.session ? store.peek(tr.session) : null, afterSwitch = !!(ok && ent?.switchPending && !tr.cross);
    if (afterSwitch) delete ent.switchPending;            // 跨模型切换后的第一条成功请求：记一次"缓存有没有命中"
    tele.noteRequest(rec, tr.listCost);
    tele.noteAttempt({ attempts: tr.attempts, failures: tr.failures, switched: (tr.switches || 0) > 0, outcome: tr.outcome, protocolError: !!tr.rejectCode, afterSwitch, cacheHit: !!(tokens && tokens.read > 0), goFreeEntered: !!tr.goFreeEntered, goFreeSucceeded: tr.goFreeSucceeded === true, goFreeExhausted: tr.goFreeExhausted === true, goFreeSubscription: tr.billing === 'subscription' });
  } catch { /* ignore */ }
}
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const num = v => Number.isFinite(v) ? v : 0, may = v => Number.isFinite(v) ? v : null, txt = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
const dropOf = d => d && typeof d === 'object' ? { at: num(d.at), before: may(d.before), after: may(d.after) } : null;
function sessionStatsOf(st) {                             // 文件 / 页面 JSON 里的一份会话统计 → 内存里的统计：字段和 observeSession 里新建的一一对应，类型不对的按"没有"算；不像统计的返回 null
  if (!st || typeof st !== 'object' || !Number.isInteger(st.calls) || st.calls <= 0) return null;
  const p = st.pending, stats = { id: txt(st.id, 12), calls: st.calls, peak: may(st.peak), drops: num(st.drops), lastDrop: dropOf(st.lastDrop), averageMs: may(st.averageMs), at: num(st.at), model: txt(st.model, 60), upstream: txt(st.upstream, 60), input: may(st.input), bytes: num(st.bytes),
    pending: p && typeof p === 'object' ? { at: num(p.at), before: num(p.before), after: num(p.after), bytes: num(p.bytes) } : null };   // pending = 等下一轮验证的疑似压缩
  if (Number.isFinite(st.firstDropAt)) stats.firstDropAt = st.firstDropAt;
  if (FORCE_EFFORTS.includes(st.effort)) stats.effort = st.effort;   // 2026-12-22e：会话最近一次思考级别落盘读回
  if (Number.isInteger(st.cached) && st.cached >= 0 && st.cached <= st.calls) { stats.cached = st.cached; stats.switches = num(st.switches); }
  if (typeof st.cliId === 'string' && UUID_RE.test(st.cliId)) stats.cliId = st.cliId.toLowerCase();
  return stats;
}

// ---- 落盘：把内存里的统计和会话绑定写成一份 JSON，重启后读回来。没配 persist_file 时这一段一行都不执行 ----
// 文件里只有查询页面上看得到的东西：最近记录（key 只有"序号(末 4 位)"，报错原文记的时候已经脱敏）、144 个 10 分钟格的各项计数、额度限制、会话的绑定和统计、备注、见过的模型名。
// 有变化时才写（dirty），每隔 persist_interval_s 秒最多一次（先写 .tmp 再改名）。读回来的时候每一项单独检查，哪项不合法只丢那一项；整个文件坏了就另存成 .bad、从空开始，不影响启动。
let persistOwn = false;                                  // 本实例是不是正在监听的那个。端口被占时自己是多余的那个：直接退出，绝不能把空数据盖到文件上
function stateSnapshot(now = Date.now()) {                // 此刻内存里的全部统计（纯对象，可以直接 JSON.stringify）
  return { v: STATE_V, build: BUILD, savedAt: now, recent: RECENT, sessions: store.snapshot(), models: [...seenNames], notes: [...notes].map(([id, n]) => [id, n.text, n.at]), ...tele.snapshot() };
}
function savePersist(reason, quiet, onlyDirty) {         // 同步写（文件几十 KB，几毫秒）：先写 .tmp 再改名，任何时刻文件都是完整的一份。quiet = 不写日志
  if (!PERSIST.file || !persistOwn || (onlyDirty && !tele.dirty && !PERSIST.dirty && PERSIST.savedAt)) return { ok: false, why: PERSIST.file ? 'skipped' : 'off' };
  const t0 = Date.now();
  try {
    const text = JSON.stringify(stateSnapshot(t0)), bytes = Buffer.byteLength(text), tmp = PERSIST.file + '.tmp';   // 文件里的 savedAt 和 health 里的是同一个数
    fs.mkdirSync(path.dirname(PERSIST.file), { recursive: true });
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, PERSIST.file);
    Object.assign(PERSIST, { savedAt: t0, savedBuild: BUILD, bytes, saves: PERSIST.saves + 1, dirty: false, error: '' });
    tele.dirty = false;
    if (!quiet) log(`统计已落盘（${reason}）：${bytes} 字节，用时 ${Date.now() - t0} ms`);
    return { ok: true, file: PERSIST.file, bytes, savedAt: PERSIST.savedAt, ms: Date.now() - t0, saves: PERSIST.saves };
  } catch (e) {
    const msg = `${e.code || ''} ${e.message}`.trim();
    if (PERSIST.error !== msg) log(`统计落盘失败（${reason}）：${msg}`);
    PERSIST.error = msg;
    return { ok: false, why: msg };
  }
}
function restoreSessions(o) { return store.restore(o.sessions, { statsOf: sessionStatsOf, providerOf: m => registry.providersOf(m)[0] || PRIMARY, forceOk: f => f && forceNameOk(f.model) && forceNameOk(canon(f.model)) ? { model: canon(f.model), as: forceNameOk(f.as) && canon(f.as) === canon(f.model) ? f.as : canon(f.model), ...(FORCE_EFFORTS.includes(f.effort) ? { effort: f.effort } : {}), ...(f.fallback === false ? { fallback: false } : {}), ...(f.immediate === true ? { immediate: true } : {}), at: isNum(f.at) ? f.at : 0 } : null }); }
function importSessions(o, info) {                       // 16h 以前留下的页面 JSON：会话只有统计（ID 只给前 12 位），没有绑定 → 从最近记录里补（请求的是 Flash、记在 glm-5.4 上的 = 那时绑在 GLM 上）
  const ss = (Array.isArray(o.sessions) ? o.sessions : []).map(sessionStatsOf).filter(st => st && /^[\da-f]{12}$/.test(st.id)).slice(0, SNAP.SESSION_MAX);   // 页面 JSON 里新的在前：放不下的（超出上限的）是最久没活动的，不收
  const lastOf = new Map();
  for (const r of RECENT) if (r.session && r.status < 300) lastOf.set(r.session, r);   // 每个会话最新的一条成功记录
  for (let i = ss.length - 1; i >= 0; i--) {             // 先放旧的：之后淘汰的顺序和原来一样
    const st = ss[i], r = lastOf.get(st.id), glm = !!r && r.requested === FLASH && (r.model === GLM || (r.model === FLASH && r.reason === GLM_BACK));
    if (glm) info.onGlm++;
    sessions.set(st.id, { key: st.id, last: st.at, lastCompleted: st.at, active: 0, switches: 0, stats: st, bindings: new Map([[FLASH, { forModel: FLASH, model: glm ? GLM : FLASH, providerId: glm ? PRIMARY : (registry.providersOf(FLASH)[0] || PRIMARY), keyTail: '', group: '', since: st.at, by: glm ? 'weekday-peak' : 'requested-model', trusted: false, gen: 0 }]]) });   // 不在 GLM 上的 = 当时在 Flash 上：provider 是配置里发 Flash 的那个（不一定是主站）
  }
  info.sessions = ss.length;
}
function loadPersist() {                                 // 启动时读一次。文件不在 = 头一回开（或从没存过），从空开始；文件坏了另存成 .bad，照样从空开始
  if (!PERSIST.file) return;
  let text;
  try { text = fs.readFileSync(PERSIST.file, 'utf8'); }
  catch (e) {
    if (e.code !== 'ENOENT') log(`落盘文件读不了（${e.code || e.message}），从空开始：${PERSIST.file}`);
    return;                                             // 第一条记录来了自然会存（目录不在会顺手建）
  }
  try {
    const o = JSON.parse(text), old1 = !!o && typeof o === 'object' && o.v === 1, page = !!o && typeof o === 'object' && o.v !== STATE_V && !old1;   // page = 查询页面的 JSON（16h 以前实例的 ?json=1），不是状态文件；old1 = 16h 写的状态文件（v = 1，照样读，下一次保存写成 v = 2）
    if (page ? !(o.usage && Array.isArray(o.usage.buckets) && Array.isArray(o.recent) && isNum(o.now)) : !o || typeof o !== 'object' || !o.use || typeof o.use !== 'object') throw Error(`不像状态文件（v=${o && o.v}）`);
    const info = page ? Object.assign(tele.importPage(o), { sessions: 0, onGlm: 0 }) : Object.assign(tele.restore(o), { sessions: 0, onGlm: 0 });
    if (Array.isArray(o.models)) for (const m of o.models.slice(0, 200)) if (forceNameOk(m)) seenNames.add(m);   // 见过的模型名原文（16g 起；更早的版本写的文件里没有这一项）
    if (Array.isArray(o.notes)) for (const n of o.notes) {   // 会话备注：[会话摘要, 文字, 时刻]，哪一项不合法只丢那一项
      const t = noteText(Array.isArray(n) ? n[1] : '');
      if (notes.size < 300 && t && Array.isArray(n) && /^[\da-f]{12}$/.test(String(n[0]))) notes.set(String(n[0]), { text: t, at: isNum(n[2]) ? n[2] : 0 });
    }
    if (page) importSessions(o, info); else info.sessions = restoreSessions(o);
    const at = isNum(o.savedAt) ? o.savedAt : isNum(o.now) ? o.now : 0;
    PERSIST.loadedAt = Date.now();
    if (page) tele.dirty = true;                          // 导入完内存里就是一份完整的状态：下一秒起按状态格式写回文件
    PERSIST.loadedBuild = typeof o.build === 'string' ? o.build : '';
    PERSIST.savedAt = page ? 0 : at;                      // 导入的不算"存过"：下一秒就按状态格式把文件重写一遍
    if (old1) PERSIST.dirty = true;                         // 16h 的文件读回来了：手里已经是 v2 的样子，下一个保存间隔就按 v2 重写一遍（回滚到 16h 之前先留好备份，见部署说明）
    if (page) log(`状态文件是旧版本的页面 JSON（存于 ${new Date(at).toISOString()}，build ${PERSIST.loadedBuild || '?'}），已转成统计：最近记录 ${info.recent} 条、会话 ${info.sessions} 个（统计原样回来；绑定按各自的最近记录补，其中 ${info.onGlm} 个在 GLM 上）、用量 ${info.slots} 格、额度限制 ${info.quota} 项`);
    else log(`已读取落盘数据 ${PERSIST.file}（存于 ${new Date(at).toISOString()}，build ${PERSIST.loadedBuild || '?'}，v=${o.v}${old1 ? '，16h 的状态文件：会话绑定按"在不在 GLM 上"转换' : ''}）：最近记录 ${info.recent} 条、会话 ${info.sessions} 个、用量 ${info.slots} 格、额度限制 ${info.quota} 项`);
  } catch (e) {
    log(`落盘文件不能用，从空开始（坏文件另存为 .bad）：${e.message}`);
    try { fs.renameSync(PERSIST.file, PERSIST.file + '.bad'); } catch { /* 改不了名也无妨：下一次保存会覆盖它 */ }
  }
}
function persistInfo() {                                 // 健康检查和 JSON 里的 persist：没开就是 null
  if (!PERSIST.file) return null;
  return { file: PERSIST.file, intervalS: PERSIST.everyMs / 1000, savedAt: PERSIST.savedAt ? new Date(PERSIST.savedAt).toISOString() : null, savedBuild: PERSIST.savedBuild, bytes: PERSIST.bytes, saves: PERSIST.saves, schema: STATE_V,
    loadedAt: PERSIST.loadedAt ? new Date(PERSIST.loadedAt).toISOString() : null, loadedBuild: PERSIST.loadedBuild, dirty: !!(tele.dirty || PERSIST.dirty), error: PERSIST.error };
}
setInterval(() => { if (PERSIST.file && (tele.dirty || PERSIST.dirty) && Date.now() - PERSIST.savedAt >= PERSIST.everyMs) savePersist('定时', true); }, 1000).unref();   // 每秒看一眼：有新记录、且离上次保存够了间隔才写

// ---- 页面 / 健康检查用的几份汇总 ----
const usageData = now => tele.usageData(now, { primary: primary.pool, fbOpen: fbOpenNow, chainOrder, providers: upstreams.map(d => ({ name: d.name, inFlight: d.inFlight, queued: d.queue.size, maxConcurrent: d.limit, pool: poolOf(d.name) })) });
function poolGroups(dest, now, kc) {
  const pool = poolOf(dest.name), { KEYS, pairCool, GROUP_WEIGHTS, GROUP_NOTES } = pool;
  const groups = new Map(), part = new Map(), count = new Map();
  for (const [pk, until] of pairCool) {                   // 冷却键 = "key 下标|模型"
    if (until <= now) continue;
    const bar = pk.indexOf('|'), i = Number(pk.slice(0, bar)), model = pk.slice(bar + 1);
    if (!KEYS[i]) continue;
    const m = part.get(i) || new Map(); m.set(model, Math.max(m.get(model) || 0, until)); part.set(i, m);
  }
  for (const r of RECENT) if (r.group && r.upstream === dest.name) count.set(r.group, (count.get(r.group) || 0) + 1);      // 最近记录里每个组各几条
  for (const g of Object.keys(GROUP_WEIGHTS)) groups.set(g, { group: g, keys: [] });          // 先按配置里的顺序列出有权重的组
  pool.keysOpenNow(now).forEach((k, i) => {
    const p = part.get(i), schedOff = k.scheduledActive === false, active = !schedOff && k.state === 'active';
    if (schedOff) k.state = k.state === 'paused (weight 0)' ? '已暂停（权重 0）' : k.state === 'inactive (upstream)' ? '上游未生效（权重 0）' : k.state === 'inactive (group)' ? '分组未生效（权重 0）' : '未在生效时段（权重 0）';
    else if (p && p.size && active) k.state = '暂不用于 ' + [...p].map(([m, u]) => `${m}（${Math.max(1, Math.ceil((u - now) / 60e3))} 分钟）`).join('、');
    else if (!active) k.state = k.state.replace(/^cooling (\d+)min$/, '所有模型暂停 $1 分钟');
    else k.state = '可用';
    k.usable = active && !(p && p.size);
    k.quota = KEYS[i].quota || null;
    k.color = kc.get(scoped(dest.name, keyTail(k.label))) || PALETTE[hashOf(k.label) % PALETTE.length];
    if (!groups.has(k.group)) groups.set(k.group, { group: k.group, keys: [] }); groups.get(k.group).keys.push(k);
  });
  const out = [...groups.values()];
  for (const g of out) g.weight = hasOwn(GROUP_WEIGHTS, g.group) ? GROUP_WEIGHTS[g.group] : 1;   // 0 = 暂停该组（不分配流量）；没配按 1 算，和选 key 时一致
  const total = out.reduce((a, g) => a + g.weight, 0);
  for (const g of out) { g.upstream = dest.name; g.share = total ? g.weight / total : 0; g.color = groupColor(scoped(dest.name, g.group)); g.recent = count.get(g.group) || 0; g.note = pool.groupNote(g.group); }
  return out;
}
function nightInfo() {                                    // JSON 顶上的 night / 健康检查里的 night / 设置里的 night：夜间规则此刻的样子
  const n = SNAP.night;
  return { enabled: n.on, from: n.hm[0], to: n.hm[1], days: n.days || [...ALL_DAYS], active: n.on && nightActive(), model: registry.target(n.model, n.providers[0])?.wireModel || n.model, upstream: n.providers[0] || '',   // upstream 空 = 没有夜里能用的 provider，规则不生效
    graceSeconds: n.graceMs / 1000, policy: SNAP.policy };   // graceSeconds = 宽限（窗口开始后既有会话还能在原绑定上完成当前这一轮的时间）；policy = 跨模型切换的策略
}
const noteMap = d => {                                    // 页面要显示的会话备注：{ 会话摘要: 文字 }（最近记录里和"会话"tab 里出现过的会话）
  const o = {};
  for (const r of d.recent) { const t = notes.get(r.session)?.text; if (r.session && t) o[r.session] = t; }
  for (const s of d.sessions || []) { const t = notes.get(s.id)?.text; if (t) o[s.id] = t; }
  return o;
};
function sessionList(fl) {                                // "会话"tab / JSON 里的会话列表（新的在前）：每项 = 统计，有强制带 force（2026-12-16f），有备注带 note（2026-12-16h）
  return Array.from(sessions.values(), e => {
    if (!e.stats) return null;
    const note = notes.get(e.stats.id)?.text || '';
    const extra = {};
    if (e.stats.cached !== undefined) extra.cacheRate = e.stats.calls ? Math.round(e.stats.cached * 1000 / e.stats.calls) / 10 : 0;
    if (e.pendingSwitch) extra.pendingSwitch = { target: e.pendingSwitch.target, deadline: new Date(e.pendingSwitch.deadline).toISOString() };
    if (e.deferred) extra.deferred = { rule: e.deferred.rule, reason: e.deferred.reason, at: e.deferred.at };   // 想切到别的模型、但这段历史过不了跨模型校验：在等安全点
    if (e.priority === 1 || e.priority === -1) extra.priority = e.priority;
    if (!e.force && !note && !Object.keys(extra).length) return e.stats;
    return { ...e.stats, ...extra, ...(e.force ? { force: { model: e.force.model, as: forceAs(e.force, fl), ...(forceEffortOf(e.force) ? { effort: forceEffortOf(e.force) } : {}), ...(e.force.fallback === false ? { fallback: false } : {}), ...(e.force.immediate === true ? { immediate: true } : {}), at: e.force.at } } : {}), ...(note ? { note } : {}) };
  }).filter(Boolean).reverse();
}
function recentData() {
  const go = goEndpoint();
  if (go) { void refreshQuotas(go); void refreshGoEfforts(go); }
  const goQuota = go ? poolOf(go.name).KEYS[0]?.quota || null : null;
  const now = Date.now(), kc = keyColorMap(upstreams.flatMap(d => poolOf(d.name).KEYS));
  const out = upstreams.flatMap(dest => poolGroups(dest, now, kc));
  const colors = { groups: Object.fromEntries(out.map(g => [scoped(g.upstream, g.group), g.color])), keys: Object.fromEntries(kc), models: {} };
  for (const r of RECENT) { colors.models[r.model] ||= modelColor(r.model); if (r.via) colors.models[r.via] ||= modelColor(r.via); }
  const usage = usageData(now), counts = concurrency();
  for (const g of out) {
    g.inFlight = 0;
    for (const k of g.keys) {
      k.inFlight = counts.keys[scoped(g.upstream, k.label.replace('…', '*'))] || 0;
      g.inFlight += k.inFlight;
    }
  }
  for (const [m, c] of modelColorMap([...usage.models.map(s => s.model).filter(m => m !== OTHER), ...usage.quota.rows.map(r => r.model)])) colors.models[m] = c;   // 走势图和"额度限制"里有的模型：图例、最近记录、额度限制用同一个颜色（用量里有的先排，它们的后排，不会挤掉前者）
  const relayByTail = new Map(out.flatMap(g => g.keys.map(k => [scoped(g.upstream, keyTail(k.label)), k.relayGroup || ''])));   // 启动刚进来时还没探到的记录：后台探到后刷新就能补上中转分组
  const recent = [...RECENT].reverse().map(r => (r.key && !r.relayGroup && relayByTail.get(scoped(r.upstream, keyTail(r.key))) ? { ...r, relayGroup: relayByTail.get(scoped(r.upstream, keyTail(r.key))) } : r));
  return { build: BUILD, started: START.toISOString(), now: Date.now(), goQuota, concurrency: counts, adaptiveConcurrency: adaptive.snapshot(Date.now()), concurrentMode: SNAP.CONC_MODE, inFlight: transport.inFlight, queued: transport.queued, recentMax: RECENT_MAX, refreshS: REFRESH_S, night: nightInfo(), upstreamHealth: upstreamHealthList(), groups: out, colors, palettes: { groups: GROUP_COLORS, keys: PALETTE, models: MODEL_COLORS }, recent, usage, persist: persistInfo(),
    policy: SNAP.policy, sessionsMax: SNAP.SESSION_MAX, sessionTtlMinutes: SNAP.SESSION_TTL_MS / 60000, tele: tele.view(), resources: transport.stats(), config: config.status(), routing: routingInfo(true) };
}
// 看板、日志和测试直接消费这一份，不在别处重复计算规则：此刻生效的规则（按阶段）和每个源模型的有效兜底链
function routingInfo(detail = false) {
  const r = SNAP.rules;
  const goFree = goFreePool?.summary({ detail }) || null;
  if (goFree && flashTarget() && !goFreePool.chatRestriction() && providerRouter.checkAdmission({ providerId: FLASH_PROVIDER, logicalModel: FLASH_MODEL }, null, Date.now()).ok) {
    goFree.pools[GO_CHAT_ALIAS].push(FLASH_MODEL);
    goFree.chatEligibleCount++;
  }
  return { policy: SNAP.policy, idleMinutes: SNAP.idleMinutes, rules: [...r.constraint, ...r.intent, ...r.fallback].map(x => ({ id: x.id, phase: x.phase, priority: x.priority, enabled: x.enabled, model: x.action.model || '', providers: x.action.providerIds || null, switch: { mode: x.switch.mode, idleMinutes: x.switch.idleMinutes ?? null, forceAfterSeconds: x.switch.forceAfterSeconds ?? null } })),
    chains: Object.fromEntries([...new Set([...Object.keys(SNAP.fallbacks), ...Object.keys(SNAP.chains)])].map(m => [m, (SNAP.fallbacks[m] || SNAP.chains[m] || []).slice()])),
    capabilities: [...registry.providers.keys()].flatMap(p => [...new Set([...Object.keys(CAPABILITIES), ...registry.byModel.keys()])].map(m => ({ model: m, provider: p, ...pickCaps(registry.caps(m, p)) }))).filter(c => registry.dedicated(c.model) ? registry.providersOf(c.model).includes(c.provider) : c.provider === PRIMARY),
    goFree };
}
const pickCaps = c => ({ context_window: c.context_window, max_output_tokens: c.max_output_tokens, thinking: c.thinking, ...(Array.isArray(c.efforts) && c.efforts.length ? { efforts: c.efforts } : {}), vision: c.vision, tool_use: c.tool_use, count_tokens: c.count_tokens, history_compat_group: c.history_compat_group, midloop_verified: c.midloop_verified, source: c.source, at: c.at });


// ---- OpenCode 的官方额度（只展示）：只有查看监控页时才刷新，所有访问者共享一份缓存。接口异常保留上次快照。本期不参与选 key / 选模型 ----
const goEndpoint = () => upstreams.find(d => d.name === 'opencode' && d.url.origin === 'https://opencode.ai') || null;
const windows = { rolling: '5 小时', weekly: '本周', monthly: '本月' };
async function refreshGoEfforts(dest) {
  if ((SNAP.goFree?.enabled && goEffortCache.models.length > 0) || goEffortCache.busy || Date.now() < goEffortCache.nextTry) return;
  const pool = poolOf(dest.name), k = pool?.KEYS?.[0];
  if (!k) return;
  goEffortCache.busy = true;
  try {
    const res = await transport.requestSmall(dest, {
      method: 'GET',
      path: dest.url.origin + '/inference/go/v1/models',
      headers: { authorization: 'Bearer ' + k.key, 'accept-encoding': 'identity', 'user-agent': 'relay-hub/' + BUILD },
      timeoutMs: 5000,
      maxBytes: CATALOG_MAX_BYTES,
      truncate: false,
      admitted: () => providerRouter.checkAdmission({ providerId: dest.name, logicalModel: '' }, null).ok,
    });
    if (!res || res.blocked || res.status !== 200) throw Error('models unavailable');
    const parsed = parseCatalog(res.text);
    if (!parsed.ok) throw Error(parsed.error || 'bad catalog');
    goEffortCache.map = extractCatalogEfforts(parsed.data);
    goEffortCache.models = [...new Set((Array.isArray(parsed.data) ? parsed.data : []).map(x => String(x?.id || '').trim()).filter(Boolean))];
    goEffortCache.at = Date.now();
    goEffortCache.nextTry = goEffortCache.at + GO_EFFORT_TTL_MS;
  } catch {
    goEffortCache.nextTry = Date.now() + GO_EFFORT_RETRY_MS;
  } finally {
    goEffortCache.busy = false;
  }
}
async function refreshQuotas(dest) {
  if (dest.checkingQuota || Date.now() < (dest.nextCheck || 0)) return;
  dest.checkingQuota = true;
  const pool = poolOf(dest.name);
  try {
    for (let i = 0; i < pool.KEYS.length; i++) {
      if (poolOf(dest.name) !== pool) break;
      if (!pool.isKeyActive(pool.KEYS[i], Date.now())) continue;
      if (i > 0) await transport.sleep(1000);
      await refreshGoQuota(dest, pool.KEYS[i]);
    }
    if (poolOf(dest.name) === pool) dest.nextCheck = Date.now() + 60000;
  } finally { dest.checkingQuota = false; }
}
async function refreshGoQuota(dest, key) {
  try {
    // 额度接口在另一个路径上（不在 Anthropic 的 base_url 下面）：走同一个连接池，发送前照样过一遍准入
    const r = await transport.requestSmall(dest, { path: 'https://opencode.ai/inference/go/v1/usage', headers: { authorization: 'Bearer ' + key.key }, timeoutMs: 5000,
      admitted: () => providerRouter.checkAdmission({ providerId: dest.name, logicalModel: '' }, null).ok });
    if (!r || r.blocked || r.status !== 200) throw Error('usage unavailable');
    const { usage } = JSON.parse(r.text), meters = {};
    for (const id of Object.keys(windows)) {
      const { percent, resetsAt, status } = usage[id];
      if (!Number.isFinite(percent) || percent < 0 || percent > 100 || !Number.isFinite(Date.parse(resetsAt))) throw Error('invalid meter');
      meters[id] = { remaining: 100 - percent, resetsAt: Date.parse(resetsAt), limited: status === 'rate-limited' };
    }
    key.quota = { at: Date.now(), meters, stale: false };
  } catch { key.quota = { ...key.quota, stale: true }; }
}

function quotaStrip(q, label) {
  if (!q?.meters) return `<span class="qna">${q?.stale ? '额度暂不可用' : '额度查询中…'}</span>`;
  // 标签（2026-12-16h 改，以前两种都写「旧数据」）：数据超过 75 秒 = 页面刚打开、正在重新查（查额度只在有人看页面时进行，60 秒内最多一次）→「更新中…」；
  // 上一次没查成 →「更新失败」（数字是更早那次查到的）。数据是上一次打开页面时查的、还没满 75 秒的不标
  const tag = q.stale ? '<em class="err">更新失败，显示上次数据</em>' : Date.now() - q.at > 75000 ? '<em class="upd">更新中…</em>' : '';
  return `${label ? `<span class="qkey">${esc(label)}</span>` : ''}${tag}<span class="qmeters">${Object.entries(q.meters).map(([id,m]) => {
    const hue = m.limited || m.remaining <= 10 ? 'var(--er)' : m.remaining <= 25 ? 'var(--fb)' : 'var(--accent)';
    return `<span class="meter" title="${windows[id]} · ${fmtDay(m.resetsAt) + ' ' + fmtClock(m.resetsAt)} 重置 · 更新于 ${fmtClock(q.at)}${m.limited ? ' · 已限流' : ''}"><span class="ml">${windows[id]}</span><i style="--pct:${m.remaining}%;--hue:${hue}"></i><b style="color:${hue}">${m.remaining}%</b></span>`;
  }).join('')}</span>`;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtClock = ms => { const d = new Date(ms); return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':'); };
const fmtInt = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// 2026-12-22b 起费用保留 2 位小数（用户定：用量 tab 上 OpenCode 按 token 折算的金额小数太多；New API 本来就是 $0.01 的整数倍，不受影响）
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtMoney = row => row.unpriced && row.unpriced === (row.calls ?? row.total) ? '未报价' : usd.format(row.cost) + (row.unpriced ? '*' : '');
const fmtHour = ms => String(new Date(ms).getHours()).padStart(2, '0');
const fmtMin = ms => String(new Date(ms).getMinutes()).padStart(2, '0');
const fmtDay = ms => `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()}`;
const niceCeil = n => { const p = 10 ** Math.floor(Math.log10(Math.max(1, n))), m = n / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };   // 纵轴上限取 1 / 2 / 5 × 10ⁿ
const fmtSize = kb => (kb >= 1024 ? (kb / 1024).toFixed(1) + 'M' : kb + 'K');   // 请求体大小：≥ 1 MB 写成 x.xM，其余写 KB（小的带一位小数）
const fmtTok = n => !Number.isFinite(n) ? '' : n < 1000 ? String(n) : n < 1e4 ? (n / 1e3).toFixed(1) + 'K' : n < 1e6 ? Math.round(n / 1e3) + 'K' : n < 1e8 ? (n / 1e6).toFixed(2) + 'M' : Math.round(n / 1e6) + 'M';   // token 数：999 以内原样，不到 1 万带一位小数（2.0K），不到 100 万取整（45K），再往上是 M
const fmtTps = n => !Number.isFinite(n) || n <= 0 ? '' : n >= 100 ? String(Math.round(n)) : n.toFixed(1);   // 输出速率（tok/s）：100 以上取整，以下留一位小数
// 2027-01-02a：首字节三段分解与客户端上行网速的展示助手（纯函数，服务端整页与 ?ajax=1 的 pane 共用）
const fmtDurMs = ms => { const v = Math.max(0, Number(ms) || 0); return v >= 1000 ? (v / 1000).toFixed(2) + 's' : Math.round(v) + 'ms'; };
const fmtMbps = m => (m >= 100 ? String(Math.round(m)) : m >= 10 ? m.toFixed(1) : m.toFixed(2)) + ' Mbps';
const mbpsOf = (bytes, ms) => (ms > 0 ? (bytes * 8) / (ms / 1000) / 1e6 : 0);   // 比特率换算单一来源：bps = bytes×8 ÷ (ms/1000)，再 ÷ 1e6 得 Mbps
const upMbpsOf = r => (r && r.kb > 0 && r.read >= 10) ? mbpsOf(r.kb * 1024, r.read) : null;   // 第一程（客户端→relay-hub）请求体吞吐 Mbps；read<10ms 分母太小，不折算成虚高速率
function ttfbTipOf(r) {
  const up = upMbpsOf(r), upTxt = '客户端上传 ' + r.read + 'ms' + (up !== null ? '（约 ' + fmtMbps(up) + '）' : '');
  if (!Number.isFinite(r.uph)) return r.ttfb ? `首字节 ${(r.ttfb / 1000).toFixed(3)}s：从请求到达代理到上游开始应答（含上传、排队、重试与模型首 token 等待）；${upTxt}` : '';
  if (!r.ttfb) return `未收到上游响应头（本地拒绝或上游连接未成功）；${upTxt}；并发排队 ${r.cw || 0}ms；总耗时 ${fmtDurMs(r.ms)}`;
  return `首字节 ${(r.ttfb / 1000).toFixed(2)}s ＝ 发前 ${fmtDurMs(r.pre)} ＋ 重试/换key ${fmtDurMs(r.rty)} ＋ 上游应答 ${fmtDurMs(r.uph)}；${upTxt}；并发排队 ${r.cw || 0}ms。上游应答含网络往返与模型 prefill（直连也要花，不是纯中转损耗）；中转多出的第一程网络往返可参考页头「浏览器延迟」`;
}
function chainSumHtml(list = []) {
  const rows = Array.isArray(list) ? list : [];
  const seg = rows.filter(r => r && Number.isFinite(r.uph) && Number.isFinite(r.pre) && Number.isFinite(r.rty) && r.ttfb > 0);
  const up = rows.filter(r => upMbpsOf(r) !== null);
  const tip = '口径：① 首字节三段严格相加＝首字节总耗时——发前（请求到达到首次真实发出上游，含客户端上传/路由/并发排队/gzip）＋ 重试/换key（首次发出到末次发出的重试、退避、换 key 耗时）＋ 上游应答（末次发出到上游响应头到达，含 relay→上游网络与模型 prefill）。② 中转排队+重试＝动态并发排队 cw 与重试段 rty 之和的均值，是中转策略带来、理想直连一次成功时没有池内排队的等待参考。③ 客户端上行＝客户端 → relay-hub 的请求体吞吐（未压缩大小、read≥10ms 的记录按总字节÷总上传时长加权），不含第一程网络 RTT。';
  const note = `<div class="cs-note">上游应答含模型 prefill（直连也要花），不是纯中转损耗；悬停每行「首字节」看单次分解</div>`;
  if (!seg.length && !up.length) return `<div class="chain-sum" title="${esc(tip)}">首字节分解与上行网速：产生调用记录后统计${note}</div>`;
  const avg = (arr, f) => arr.reduce((a, x) => a + f(x), 0) / arr.length, parts = [];
  if (seg.length) {
    parts.push(`首字节均值 <b>${fmtDurMs(avg(seg, r => r.ttfb))}</b> ＝ 发前 <b>${fmtDurMs(avg(seg, r => r.pre))}</b> ＋ 重试/换key <b>${fmtDurMs(avg(seg, r => r.rty))}</b> ＋ 上游应答 <b>${fmtDurMs(avg(seg, r => r.uph))}</b>`);
    parts.push(`中转排队+重试均值 <b>${fmtDurMs(avg(seg, r => (r.cw || 0) + r.rty))}</b>`);
  }
  if (up.length) {
    const bytes = up.reduce((a, r) => a + r.kb * 1024, 0), ms = up.reduce((a, r) => a + r.read, 0);
    parts.push(`客户端上行 <b>${fmtMbps(mbpsOf(bytes, ms))}</b>（${up.length} 次加权）`);
  }
  return `<div class="chain-sum" title="${esc(tip)}">${parts.join('<span class="cs-sep">｜</span>')}${note}</div>`;
}
// 近 24 小时的走势图（内联 SVG）：每 10 分钟一个点，每个系列一条线。按组、按模型各画一张，用的是同一个函数（c 说明画什么）。
// 最右一个点是正在进行的 10 分钟（数据还不全），最后一段画成半透明并带一个空心点，免得看着像在往下掉。
// 鼠标停在图上：竖着的一条高亮 + 左上角读数（这一格每个系列各几次），纯 CSS，不需要脚本。
// 线宽 2px、纵轴按"单个系列在一个点里最多几次"定，每条线都画得开；颜色只在线和图例的色条上，文字一律用页面的文字色。
// 画布 660 × 290（宽高比约 2.28 : 1）：两张并排时每张大约 500 ~ 930 px 宽（放大倍数 0.75 ~ 1.4），按这个宽度定的字号（坐标轴 11、读数 12，在屏幕上大约 8 ~ 17 px）；
// 线和格线用 non-scaling-stroke，图放大缩小时线宽不变。读数一行放不下（模型多的时候）就在" · "处折行。
const textW = s => { let w = 0; for (let i = 0; i < s.length; i++) w += s.codePointAt(i) > 0x2e7f ? 12 : 6.8; return w; };   // 12 号字的粗略宽度：汉字 12、其余按 6.8 估（略偏大）
function wrapLine(items, max) {                        // items = [{ text, w }]，按顺序用" · "拼成几行，每行不超过 max 宽
  const lines = []; let line = '', w = 0;
  for (const it of items) {
    if (line && w + 3 + it.w > max) { lines.push(line); line = ''; }
    if (line) { line += ' · ' + it.text; w += 3 + it.w; } else { line = it.text; w = it.w; }
  }
  if (line) lines.push(line);
  return lines;
}
function usageChart(u, c) {                             // c = { series:[{ name, calls }], of(bucket, name), colorOf, nameOf?, noteOf?, what }
  const W = 660, H = 290, L = 34, R = 8, T = 14, B = 18, pw = W - L - R, ph = H - T - B, n = u.buckets.length, step = pw / n, base = T + ph, f = x => x.toFixed(1);
  const xs = u.buckets.map((b, i) => L + (i + 0.5) * step), val = (b, name) => c.of(b, name) || 0, heads = c.series.map(s => String(c.nameOf ? c.nameOf(s.name) : s.name) + ' '), hw = heads.map(textW);   // heads = 读数里每个系列的名字（后面的数字每格不同）
  let top = 0; for (const b of u.buckets) for (const s of c.series) top = Math.max(top, val(b, s.name));
  top = niceCeil(top || 1);
  const mid = top / 2, hasMid = Number.isInteger(mid), yOf = v => base - v * ph / top;   // 上限是 5 的时候一半是 2.5，这种就不画中间那条线
  const line = y => `<line class="gl" x1="${L}" x2="${W - R}" y1="${f(y)}" y2="${f(y)}"/>`;
  const yLab = (v, s) => `<text class="ax" x="${L - 6}" y="${f(yOf(v) + 3.5)}" text-anchor="end">${s}</text>`;
  let out = line(yOf(top)) + (hasMid ? line(yOf(mid)) : '') + line(base) + yLab(top, fmtInt(top)) + (hasMid ? yLab(mid, fmtInt(mid)) : '');
  // 隔两小时标一个整点（图窄了，一小时一个会挤）：标的是和最后一格同一个奇偶的点。0 点那一格一定标、写日期；标单数点的时段里它两边的 23 点、1 点
  // 离它只有一小时，就不标了（不然挤成"23 12/11 01"）。最后一格（进行中）一定标，写成 HH:MM 右对齐在它右边，要占约 28 个单位宽，
  // 所以它左边 80 分钟内不再标别的（2026-12-11 线上截图：18:50 那一格的"18:50"和 18 点整的"18"叠在一起）
  const lastH = new Date(u.buckets[n - 1].at).getHours(), odd = lastH % 2 === 1;
  const midI = u.buckets.findIndex((b, i) => i <= n - 9 && new Date(b.at).getHours() === 0);   // 0 点那一格的下标；-1 = 它落在"现在"左边 80 分钟内，不标
  u.buckets.forEach((b, i) => {
    const d = new Date(b.at), hr = d.getHours();
    if (i === n - 1) out += `<text class="ax now" x="${f(xs[i] + 4)}" y="${H - 4}" text-anchor="end">${fmtHour(d)}:${fmtMin(d)}</text>`;
    else if (i <= n - 9 && d.getMinutes() === 0 && (hr === 0 || (hr % 2 === lastH % 2 && !(midI >= 0 && odd && (hr === 23 || hr === 1))))) out += `<text class="ax" x="${f(xs[i])}" y="${H - 4}" text-anchor="middle">${hr === 0 ? fmtDay(d) : fmtHour(d)}</text>`;
  });
  for (const s of c.series) {
    if (!s.calls) continue;
    const col = c.colorOf(s.name), pts = u.buckets.map((b, i) => [xs[i], yOf(val(b, s.name))]);
    out += `<path class="ln" stroke="${col}" d="${pts.slice(0, n - 1).map((p, i) => `${i ? 'L' : 'M'}${f(p[0])},${f(p[1])}`).join('')}"/>`;
    if (val(u.buckets[n - 1], s.name)) out += `<path class="ln part" stroke="${col}" d="M${f(pts[n - 2][0])},${f(pts[n - 2][1])}L${f(pts[n - 1][0])},${f(pts[n - 1][1])}"/><circle class="pt" cx="${f(pts[n - 1][0])}" cy="${f(pts[n - 1][1])}" r="3" stroke="${col}"/>`;
  }
  u.buckets.forEach((b, i) => {                       // 每一格一条透明的悬停区：高亮这一格，并在左上角显示读数（第一行时间 + 合计，后面是各系列的次数）
    const d = new Date(b.at), items = c.series.map((s, k) => { const tail = val(b, s.name) + (c.noteOf ? c.noteOf(b, s.name) : ''); return { text: heads[k] + tail, w: hw[k] + textW(tail) }; });   // 名字的宽度每格都一样（hw），只算后面数字的
    if (b.failed) items.push({ text: `没成功 ${b.failed}`, w: 44 + textW(String(b.failed)) });
    out += `<g class="x"><rect class="hit" x="${f(L + i * step)}" y="${T}" width="${f(step)}" height="${ph}"/><text class="ro" x="${L + 8}" y="${T + 13}"><tspan x="${L + 8}">${esc(`${fmtDay(d)} ${fmtHour(d)}:${fmtMin(d)}${i === n - 1 ? '（进行中）' : ''}  合计 ${b.n} 次`)}</tspan>${wrapLine(items, 590).map(l => `<tspan x="${L + 8}" dy="15">${esc(l)}</tspan>`).join('')}</text></g>`;
  });
  if (!c.series.length) out += `<text class="ax" x="${(L + W - R) / 2}" y="${f(T + ph / 2)}" text-anchor="middle">${u.total ? '这一天里没有这一类的调用' : u.failed ? '还没有成功的调用' : '还没有记录'}</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(c.what)}">${out}</svg>`;
}
// tab：usage（默认）= 近 24 小时用量；recent = 最近 N 条；groups = 分组与权重。tab 放在网址里（?tab=…），参数不认识时回到默认。
// 页面带一小段脚本，不再整页刷新（整页刷新会白屏闪一下）：每隔 recent_refresh_s 秒（默认 10，2026-12-16h；ajax 的 JSON 里带 refreshS）取一次 ?ajax=1（JSON，里面是拼好的三段 HTML：head / tabs / pane），
// 哪一段内容变了才换哪一段，所以数据没变时页面完全不动；切 tab 也不整页跳转，只换 pane 那一段。没有脚本时退回 <noscript> 里的整页刷新。
const tabOf = t => (t === 'recent' || t === 'groups' || t === 'sessions' || t === 'settings' ? t : 'usage');
function settingsPaneHtml() {
  return `<div class="set-page">
<div class="set-bar"><nav class="set-nav" role="tablist" aria-label="设置分组"><button type="button" role="tab" data-tab="res" class="on" aria-selected="true">上游与 Key</button><button type="button" role="tab" data-tab="route" aria-selected="false">模型切换与兜底</button><button type="button" role="tab" data-tab="go" aria-selected="false">OpenCode</button><button type="button" role="tab" data-tab="conc" aria-selected="false">New API 限流</button><button type="button" role="tab" data-tab="adv" aria-selected="false">通用与高级</button></nav><span class="set-tip">所有设置热加载 · 停用的规则与时段会保留草稿</span></div>
<div class="set-panes">
<section class="set-card set-pane" data-tab="res">
<section class="ds"><h4>上游 · 分组 · Key 权重与生效时间<span class="dim">支持多时间段与草稿停用 · 未配置即全天生效 · 权重 0 或未在时段等效权重 0</span></h4><div id="s_resources" class="res-list"></div></section>
<section class="ds"><h4>New API 组内选 key 策略</h4><div class="fline"><label class="fld">策略 <select id="s_pick"><option value="session-sticky">会话粘住</option><option value="sticky">最小时长</option></select></label><label class="fld">最小时长 <input id="s_hold" type="number" min="1" max="86400" step="1"> 秒</label></div><p class="dim">会话粘住会沿用首次分配的 key。最小时长模式按组定时轮换，遇限流立即换 key。</p></section>
</section>
<section class="set-card set-pane" data-tab="route" hidden>
<section class="ds"><h4>模型兜底<span class="dim">统一格式：上游 + 模型 → 上游 + 模型 + 思考</span><button type="button" id="s_fb_add" class="dbtn ghost mini">+ 添加规则</button></h4><div id="s_fb_list" class="fbl"></div><p class="dim">模型下拉自动从 New API / OpenCode 接口获取；选到仅单上游支持的模型时自动切换上游。与「通用与高级」JSON 的 <code>fallbacks</code>（<code>模型[@上游][#思考]</code>）实时同步。</p></section>
<section class="ds"><h4>按时段切换模型（含夜间规则）<span class="dim">支持多时间段、思考级别、禁访源上游与停用草稿</span><button type="button" id="s_sw_night_tpl" class="dbtn ghost mini">+ 夜间切模模板</button><button type="button" id="s_sw_add" class="dbtn ghost mini">+ 添加时段规则</button></h4><div id="s_sw_list" class="swl"></div><p class="dim">统一处理所有定时切模型（原夜间规则即「new-api + * → opencode + deepseek-v4.1-flash」并勾选禁访源上游）。北京时间，含结束分钟，支持跨天。</p></section>
<section class="ds"><h4>会话与跨模型策略</h4><div class="fline"><label class="chk"><input id="s_force" type="checkbox">允许给会话强制模型</label><label class="fld">跨模型切换 <select id="s_policy"><option value="aggressive">aggressive（尽量切）</option><option value="compatible">compatible</option><option value="strict">strict</option></select></label></div></section>
</section>
<section class="set-card set-pane" data-tab="go" hidden>
<section class="ds free-opt"><label for="s_free"><span>OpenCode Go 免费池</span><input type="checkbox" role="switch" id="s_free" aria-describedby="free_desc"></label><p id="free_desc" class="dim"><code>go-free</code> 用于编码和工具调用。<code>go-free-chat</code> 包含编码池，智谱 Flash 仅作聊天末选。</p></section>
<section class="ds"><h4>免费目录同步</h4><div class="fline"><label class="fld">每 <input type="number" min="15" max="720" id="s_interval"> 分钟</label><label class="chk"><input id="s_delta" type="checkbox">仅探测新增或能力变化的模型</label></div><p class="dim">每次同步都检查价格与下架状态。手动同步可重试失败项。</p></section>
<section class="ds"><h4><label for="s_proxy_models">走代理的 OpenCode 模型</label></h4><input type="text" id="s_proxy_models" placeholder="beam-contributor" style="width:100%" autocomplete="off" spellcheck="false"><p class="dim">填模型 ID，多个用逗号分隔，留空全部直连。匹配的探测和调用走服务器 127.0.0.1:1080，目录同步仍直连。</p></section>
</section>
<section class="set-card set-pane" data-tab="conc" hidden>
<section class="ds"><h4>New API 并发限流<span class="dim">目前主要针对 Kimi 并发 403 限流</span></h4><div class="fline"><label class="fld">限流策略 <select id="s_conc_mode"><option value="adaptive">公平动态并发 · 压榨（推荐）</option><option value="smooth">稳态少错（公平排队 23c）</option><option value="legacy">传统换 key 退避（22e）</option></select></label><label class="fld">并发超发 <input id="s_conc_boost" type="number" min="0" max="16" step="1"> 槽</label><label class="fld">单次排队上限 <input id="s_conc_wait" type="number" min="1" max="600" step="1"> 秒</label></div><div class="fline"><label class="chk"><input id="s_conc_force_fb" type="checkbox">超额强制切换兜底</label><label class="fld">等待满 <input id="s_conc_ov_wait" type="number" min="0" max="600" step="1"> 秒强切</label></div><div class="fline"><label class="chk"><input id="s_conc_overflow" type="checkbox">并发触顶时溢出走兜底</label><label class="fld">旧对话空闲满 <input id="s_conc_idle" type="number" min="0" max="1440" step="1"> 分钟可溢出/回切</label></div><p class="dim">针对 New API 的 Kimi 模型并发限制：优先级严格为「强制模型 &gt; 优先 &gt; 普通 &gt; 低优」，且仅计算进行中占用（空闲不占额度）。压榨模式实际放行 = 探测基准 + 超发槽位（如 1 + 1 = 2）。开启「超额强制切换兜底」（默认开）后，未强制对话等待满阈值且无更低优先级占槽仍超额时，强制切走兜底（含热会话与工具循环中，仍保留上下文/视觉/工具等硬能力校验），空闲满阈值且原模型不忙时安全点回切；「并发触顶时溢出走兜底」会让新对话或空闲旧对话触顶时跳过等待直接溢出。</p></section>
</section>
<section class="set-card set-pane" data-tab="adv" hidden>
<section class="ds"><h4>页面</h4><div class="fline"><label class="fld">自动刷新间隔 <input id="s_refresh" type="number" min="3" max="300" step="1"> 秒</label><span class="dim">3 ~ 300 秒</span></div></section>
<section class="ds"><h4>路由配置（JSON）<button type="button" id="s_fmt" class="dbtn ghost mini">格式化</button></h4><p class="dim">兜底链、熔断、重试、换 key 次数、模型上游（model_upstreams / model_providers）。只认这里列出来的项；某一项写成 null = 删掉它、回到默认值。保存时整份校验，不通过就不会写入。</p><textarea id="s_json" class="tj" spellcheck="false" aria-label="路由配置（JSON）"></textarea></section>
</section>
</div>
<div class="df"><span id="s_msg" class="dmsg" aria-live="polite"></span><button type="button" class="dbtn ghost" id="dreset">还原</button><button type="button" class="dbtn" id="dsave">保存</button></div>
</div>`;
}
function pageParts(d, cur) {                            // 页面的三段：顶上一行（标题 + 状态）、tab 栏、当前 tab 的内容
  const kc = d.colors.keys, gc = d.colors.groups, mc = d.colors.models, u = d.usage;
  const colorOfGroup = g => (g ? gc[g] || groupColor(g) : '#2a3140');   // 没有组（客户端自带凭证）的行用灰色条
  const colorOfSeries = g => (g === OWN ? '#8a93a6' : gc[g] || groupColor(g));
  const pct = x => (100 * x).toFixed(1).replace(/\.0$/, '') + '%';
  const colorOfKey = (label, name) => kc[scoped(name, keyTail(label))] || PALETTE[hashOf(label) % PALETTE.length];   // 已经不在池里的 key 按哈希取色
  const keyChip = (label, off, title, name = primary.name) => { const c = colorOfKey(label, name); return `<span class="k${off ? ' off' : ''}" style="border-color:${c};color:${c}"${title ? ` title="${esc(title)}"` : ''}>${esc(label)}</span>`; };   // 颜色都来自代码里的常量
  // 这个 key 在中转那边的分组和能用的模型清单（代理在池子加载后自己问的，见 probeKeys；JSON 的 groups[].keys[].relayGroup / models）
  const relayTitle = k => (k && k.upstream !== primary.name ? k.upstream + ' · ' + (k.models || []).join(', ') : k && k.relayGroup ? `中转分组 ${k.relayGroup}${k.models ? ` · ${k.models.length} 个模型：${k.models.join(', ')}` : ' · 模型清单没读到'}` : '中转分组还没读到（令牌限定了模型范围时读不到）');
  const relayTag = k => `<span class="rg" title="${esc(relayTitle(k))}">${esc(k.relayGroup || '无')}</span>`;
  const GROUP_NOTES = Object.fromEntries(d.groups.map(g => [scoped(g.upstream, g.group), g.note]));
  const noteOf = g => (g && g !== OWN ? GROUP_NOTES[g] || '' : '');   // 组的备注（keys.json 的 group_notes）；写成 <span class="nt"> 跟在组名后面
  const noteHtml = g => (noteOf(g) ? `<span class="nt">${esc(noteOf(g))}</span>` : '');
  const groupBadge = (g, id = g) => `<span class="g" style="background:${gc[id] || groupColor(id)}"${noteOf(id) ? ` title="${esc(noteOf(id))}"` : ''}>${esc(g)}</span>`;   // 备注放在 title 里：鼠标停在徽章上能看到
  const modelName = m => `<span class="mn" style="color:${mc[m] || modelColor(m)}"><span class="dot">●</span>${esc(m)}</span>`;
  const effortTag = (eff, forced, what) => (eff && FORCE_EFFORTS.includes(eff)) ? `<span class="ef${forced ? ' on' : ''}" title="${forced ? '会话强制思考级别' : esc(what || '思考级别（output_config.effort）')}">${esc(eff)}</span>` : '';   // 2026-12-22e：模型名右边的思考小标签（不另加列，仍是 13 列）
  const upstreamBadge = id => `<span class="provider${id === primary.name ? '' : ' alt'}">${upstreamName(id)}</span>`;
  const counts = d.concurrency;
  // 实时并发（2026-12-16d 从页头挪进下面两张图例的"并发"一栏）：此刻正在发往上游的请求数，排队、退避和后台探测不计。模型那栏记在实际应答的模型上，图例里没有的模型
  // （近 24 小时还没成功过）并到"其他模型"那一行；组那栏列出这个组里正在用的 key 和各自的数，客户端自带凭证的记在"自带凭证"那一行。合计 = 全部在途请求数。
  const liveM = new Map(u.models.map(s => [s.model, 0])), liveTotal = Object.values(counts.models).reduce((a, n) => a + n, 0);
  for (const [m, n] of Object.entries(counts.models)) { const k = liveM.has(m) ? m : OTHER; liveM.set(k, (liveM.get(k) || 0) + n); }
  const liveTh = (what, num = true) => `<th${num ? ' class="n"' : ''} title="当前并发：${what}">并发</th>`, liveSum = `<td class="n">${fmtInt(liveTotal)}</td>`;   // num = 数字那栏（右对齐）；按组那栏放的是 key，表头跟着左对齐
  const go = goEndpoint();
  const stLabels = { off: '关', loading: '加载中', ready: '可用', stale: '过期暂存', empty: '空池', blocked: '已阻断' };
  const gfTop = go ? d.routing?.goFree : null;
  const gfStLbl = gfTop ? (stLabels[gfTop.state] || gfTop.state) : '';
  const goItem = go ? u.upstreams.find(x => x.name === go.name) : null;
  const goKeys = go ? (upstreams.find(x => x.name === go.name)?.pool.KEYS || []) : [];
  const goQuotaHtml = !goItem ? '' : goItem.quota && goItem.quota.some(Boolean)
    ? goItem.quota.map((q, j) => quotaStrip(q, goKeys.length > 1 ? goKeys[j].tag : '')).join('')
    : '<span class="qna">额度查询中…</span>';
  const totalQuotaErr = u.upstreams.reduce((sum, x) => sum + (x.quotaErrors || 0), 0);
  const actModels = Object.entries(counts.models).filter(([, n]) => n > 0).map(([m, n]) => `<span class="rt-actm">${esc(m)} ×${n}</span>`).join('');
  const adPrimary = (d.adaptiveConcurrency || []).filter(a => a.provider === primary.name);
  const adLabel = SNAP.CONC_MODE === 'smooth' ? '动态并发（稳态 23c）' : '动态并发（压榨）';
  const adLive = Object.entries(counts.models).filter(([m, n]) => n > 0 && registry.providersOf(m)[0] === primary.name).map(([m, n]) => `${esc(m)} 在途 <b>${n}</b>`).join('；');
  const adOvText = SNAP.CONC_MODE === 'legacy' ? ''
    : (SNAP.CONC_OVERFLOW_FORCE && SNAP.CONC_OVERFLOW) ? `超额强切(${SNAP.CONC_OVERFLOW_WAIT_S}s) · 触顶兜底(${SNAP.CONC_OVERFLOW_IDLE_MIN}m)`
    : SNAP.CONC_OVERFLOW_FORCE ? `超额强切(${SNAP.CONC_OVERFLOW_WAIT_S}s/${SNAP.CONC_OVERFLOW_IDLE_MIN}m)`
    : SNAP.CONC_OVERFLOW ? `触顶兜底(${SNAP.CONC_OVERFLOW_IDLE_MIN}m)` : '';
  const adOvPill = adOvText ? `<span class="rt-pill ov">${adOvText}</span>` : '';
  const adLimited = adPrimary.some(a => a.queued > 0 || a.pausedMs > 0 || a.boostPausedMs > 0 || a.limit != null);
  const adSummary = SNAP.CONC_MODE === 'legacy'
    ? `<span class="qlabel">并发限流</span><span class="rt-ad">传统换 key 退避（22e）</span>`
    : adPrimary.length
      ? `<span class="qlabel">${adLabel}</span><span class="rt-ad" title="检测到上游并发限流后自动探测基准并按超发槽位放行，无限流自动解除">${adPrimary.map(a => (a.effectiveLimit != null && a.limit != null && a.effectiveLimit > a.limit)
        ? `${esc(a.model)} 放行 <b>${a.effectiveLimit}</b>（基准 ${a.limit}+超发 ${a.effectiveLimit - a.limit}）· 在途 ${a.inFlight} · 排队 ${a.queued}${a.pausedMs ? ` · 退避 ${Math.ceil(a.pausedMs / 1000)}s` : a.boostPausedMs ? ` · 超发歇 ${Math.ceil(a.boostPausedMs / 1000)}s` : ''}${a.totalOverflow ? ` · 溢出 ${a.totalOverflow}` : ''}`
        : `${esc(a.model)} 上限 <b>${a.limit ?? '不限'}</b> · 在途 ${a.inFlight} · 排队 ${a.queued}${a.pausedMs ? ` · 退避 ${Math.ceil(a.pausedMs / 1000)}s` : ''}${a.totalOverflow ? ` · 溢出 ${a.totalOverflow}` : ''}`).join('；')}</span>${adOvPill}`
      : `<span class="qlabel">${adLabel}</span><span class="rt-ad" title="当前未触发上游并发限流；遇到并发限流后自动探测基准并按超发槽位放行">${adLive ? `${adLive} · ` : ''}未限流（不限${SNAP.CONC_MODE === 'adaptive' ? `，超发 +${SNAP.CONC_BOOST}` : ''}）</span>${adOvPill}`;
  const gfHtml = gfTop ? (() => {
    const refStr = gfTop.lastRefreshAt ? fmtClock(Date.parse(gfTop.lastRefreshAt)) : '未刷新';
    const cands = Array.isArray(gfTop.candidates) ? gfTop.candidates : [];
    const capCell = c => {
      const base = c.available ? (c.chatOnly ? '聊天' : '编码＋聊天') : (c.vision !== null && c.vision !== undefined ? '待用' : '—');
      if (c.vision === null || c.vision === undefined) return `<td>${base}</td>`;
      const vTxt = c.vision === true ? '看图' : c.vision === false ? '纯文本' : '看图?';
      const tags = [`<span class="gfc${c.vision === true ? ' on' : ''}">${vTxt}</span>`];
      if (c.reasoning) tags.push('<span class="gfc">思考</span>');
      if (c.structuredOutput) tags.push('<span class="gfc">结构化</span>');
      const tip = `视觉：${c.vision === true ? '支持看图' : c.vision === false ? '纯文本（不支持图片）' : '未知'} · 推理：${c.reasoning ? '支持' : '否/未知'} · 结构化输出：${c.structuredOutput ? '支持' : '否/未知'}${c.maxOutput ? ' · 最大输出 ' + fmtTok(c.maxOutput) : ''}`;
      return `<td title="${esc(tip)}">${base} ${tags.join('')}</td>`;
    };
    const rows = cands.slice(0, 128).map(c => `<tr class="${c.available ? '' : 'offg'}"><td>${c.rank ?? '-'}</td><td class="m">${esc(c.id)}${usesGoProxy(SNAP.goFree, c.id) ? ' <small title="127.0.0.1:1080">代理</small>' : ''}</td>${capCell(c)}<td class="n">${esc(c.score || '-')}</td><td class="n">${c.scoreParts ? `${c.scoreParts.B}/${c.scoreParts.F}/${c.scoreParts.C}/${c.scoreParts.H}` : '-'}</td><td>${esc(c.tierSource || '-')}</td><td class="n">${c.context ? fmtTok(c.context) : '-'}</td><td>${c.probeAt ? fmtClock(Date.parse(c.probeAt)) : '-'}</td><td class="n">${c.medianTtftMs !== null && c.medianTtftMs !== undefined ? c.medianTtftMs + 'ms' : '-'}</td><td>${c.training === true ? '是' : c.training === false ? '否' : '未知'}</td><td>${c.zdr === true ? '是' : c.zdr === false ? '否' : '未知'}</td><td>${c.limitedRegions ? '受限核对' : '否'}</td><td>${esc(c.reason || (c.coolLeftS > 0 ? `冷却 ${c.coolLeftS}s` : '可用'))}</td></tr>`).join('');
    return `<details class="gfp" data-gf-state="${esc(gfTop.state)}" data-gf-leader="${esc(gfTop.leader || '')}"><summary><span class="sk">Go 免费模型</span><span class="gfs ${esc(gfTop.state)}">${esc(gfStLbl)}</span><span>首选 <b>${esc(gfTop.leader || '无')}</b></span><span title="go-free">编码可用 <b>${gfTop.eligibleCount}/${gfTop.discoveredCount}</b></span><span title="go-free-chat">聊天 <b>${gfTop.chatEligibleCount}</b></span></summary><div class="gfmeta"><span>刷新 ${esc(refStr)}</span><span>训练 ${gfTop.allowTraining ? '已授权' : '禁用'}</span><span>今日探测 ${gfTop.probeUsed}/${gfTop.probeLimit}</span>${gfTop.workspaceRestrictions?.count ? `<span class="err">受限 ${gfTop.workspaceRestrictions.count} · 拒绝 ${gfTop.workspaceRestrictions.blocked403} · 限流 ${gfTop.workspaceRestrictions.cooling429}（${gfTop.workspaceRestrictions.minLeftS}s）</span>` : ''}<button type="button" id="gf_ref" class="act gfb"${gfTop.refreshing || !gfTop.enabled ? ' disabled' : ''}>同步并分类</button></div><div class="gftw">${rows ? `<table class="gft"><tr><th>#</th><th>模型</th><th>能力</th><th class="n">总分</th><th class="n">B/F/C/H</th><th>来源</th><th class="n">上下文</th><th>验证</th><th class="n">TTFT</th><th>训练</th><th>ZDR</th><th>地区</th><th>状态</th></tr>${rows}</table>` : `<div class="dim">暂无候选（${esc(gfTop.lastErrorCode || gfStLbl)}）</div>`}</div></details>`;
  })() : '';
  const uhByName = new Map((d.upstreamHealth || []).map(x => [x.name, x]));
  const downUps = (d.upstreamHealth || []).filter(x => x.state === 'down');
  const upAlertHtml = downUps.map(x => {
    const durS = x.since ? Math.max(0, Math.round((d.now - x.since) / 1000)) : 0;
    const dur = durS >= 60 ? ` · ${Math.floor(durS / 60)}m` : '';
    const tip = `上游 ${x.label}（${x.name}）不可达：${x.code}（${x.hint}）${x.checkedAt ? ' · 最近检测 ' + fmtClock(x.checkedAt) : ''} · 点击立即重新检测`;
    return `<button type="button" class="rt-pill rt-up-err" data-up-down="${esc(x.name)}" title="${esc(tip)}"><i class="dot" aria-hidden="true"></i><b>${esc(x.label)} 不可达</b><span>${esc(x.code)}${x.hint ? ' · ' + esc(x.hint) : ''}${dur}</span></button>`;
  }).join('');
  const overview = u.upstreams.map(({name,calls,queued,quotaErrors},i) => {
    const keys = upstreams[i].pool.KEYS, isGo = !!go && name === go.name, uh = uhByName.get(name);
    const uhTag = uh?.state === 'down' ? `<span class="up-st down" title="${esc(uh.hint)}">不可达 ${esc(uh.code)}</span>` : uh?.state === 'ok' && uh.rttMs !== null ? `<span class="un" title="最近一次轻量 TCP 探测延迟">${uh.rttMs}ms</span>` : '';
    const metaLabel = isGo ? '免费池' : name === FLASH_PROVIDER ? '策略' : '剩余额度';
    const metaHtml = name === FLASH_PROVIDER ? '<span class="qna">聊天末位 · 并发上限 1</span>'
      : !isGo ? '<span class="qna" title="该上游没有提供官方剩余额度接口">无官方数据</span>'
        : gfTop ? `<span class="qna">首选 <b>${esc(gfTop.leader || '无')}</b> · 编码 <b>${gfTop.eligibleCount}/${gfTop.discoveredCount}</b> · 聊天 <b>${gfTop.chatEligibleCount}</b></span>`
          : '<span class="qna">官方额度见上方实时条</span>';
    return `<section class="up"><div class="uph">${upstreamBadge(name)}${uhTag}<span class="un" title="近 24h 成功调用次数"><b>${fmtInt(calls)}</b> 次</span><span class="un" title="当前正在发往上游的请求数${queued ? `；另有 ${queued} 个在等本地并发槽` : ''}">并发 <b>${counts.upstreams[name] || 0}</b></span>${queued ? `<span class="un" title="达到本地并发上限（max_concurrent）后等待空位的请求数">排队 <b>${queued}</b></span>` : ''}<span class="un" title="这个上游的活动 key 数">key <b>${keys.length}</b></span><span class="un qerr" title="因额度 / 限额被上游拒绝的次数（含换 key 重试与回探）">限额错误 <b>${fmtInt(quotaErrors)}</b></span></div><div class="upq"><span class="qlabel">${metaLabel}</span>${metaHtml}</div></section>`;
  }).join('');
  const peakNow = peakHours(d.now), glmOut = modelExhausted(GLM, d.now);
  const forcedN = [...sessions.values()].filter(e => e.force && e.stats).length;   // 强制了模型的会话数（"会话"tab 里设的，2026-12-16f）
  const schedList = Array.isArray(SNAP.scheduleSwitches) ? SNAP.scheduleSwitches : [];
  const winSummary = r => (Array.isArray(r.windows) && r.windows.length ? r.windows : [{ days: r.days, from: r.from, to: r.to }]).map(w => `${daysLabel(w.days)}${w.from}-${w.to}`).join(' / ');
  const schedActiveN = schedList.filter(r => r.enabled && inScheduledWindows(compileWindows(r.windows || [{ days: r.days, from: r.from, to: r.to }]), d.now)).length;
  const routePill = schedList.length
    ? `<span class="rt-pill rt-route${schedActiveN ? ' on' : ''}" title="${esc('统一时段切换规则：' + schedList.map(r => `${r.enabled ? '' : '[停] '}${r.from_provider ? r.from_provider + ':' : ''}${r.from_models.join(',')} → ${r.to_provider ? r.to_provider + ':' : ''}${r.to_model}${r.effort ? '#' + r.effort : ''} [${winSummary(r)}]${r.restrict_source ? ' 禁源' : ''}`).join('；'))}"><span class="sk">时段切模</span><span class="sv">生效 <b>${schedActiveN}/${schedList.length}</b>${forcedN ? ` · 强制 <b>${forcedN}</b>` : ''}</span></span>`
    : (SNAP.routerOn ? `<span class="rt-pill rt-route" title="北京时间（UTC+8）周一至周五 09:00–12:00、14:00–18:00 · 高峰窗口内新会话走 GLM；Flash 会话空闲满 ${SNAP.idleMinutes} 分钟、并且上一轮已经结束（安全点）才转 GLM，工具循环中不跨模型；GLM 额度耗尽时按兜底链走；高峰期结束后已经转到 GLM 的会话继续用 GLM。分流的条件成立时排在「会话」tab 的强制模型前面，其余时候强制优先"><span class="sk">会话分流</span><span class="sv">${peakNow ? '高峰窗口' : '非高峰'} · 新会话 → <b>${peakNow ? 'GLM' : 'Flash'}</b>${peakNow && glmOut ? '（GLM 全池限额）' : ''}${forcedN ? ` · 强制 <b>${forcedN}</b>` : ''}</span></span>` : '');
  const nightActiveNow = SNAP.night.on && nightActive(d.now);
  const nightPill = SNAP.night.providers.length ? `<span class="rt-pill rt-night${nightActiveNow ? ' on' : ''}" title="夜间规则（北京时间）：生效时段内不调用 New API —— 新会话和到了安全点的请求改发夜间 provider 的 ${esc(SNAP.night.model)}；窗口开始前就绑在 New API 上的会话有 ${Math.round(SNAP.night.graceMs / 1000)} 秒宽限；优先于会话分流和「强制模型」。在「设置」tab 里能改开关和时段"><span class="sk">夜间规则</span><span class="sv">${!SNAP.night.on ? '关' : (nightActiveNow ? '<b>生效中</b>' : '未到时段') + ` · ${esc(nightLabel())} · New API 的请求改发 <b>${esc(d.night.model)}</b>`}</span></span>` : '';
  const gfPill = gfTop ? `<button type="button" class="rt-pill rt-gf" data-gf-state="${esc(gfTop.state)}" data-gf-leader="${esc(gfTop.leader || '')}" title="点击展开 Go 免费模型候选表">免费池 <span class="gfs ${esc(gfTop.state)}">${esc(gfStLbl)}</span><b>${gfTop.eligibleCount}/${gfTop.discoveredCount}</b></button>` : '';
  const rtStrip = `<div class="rt-strip"><div class="rt-seg rt-load"><span class="rt-badge"><i class="pulse"></i>实时</span><span class="rt-kv${d.inFlight ? ' hot' : ''}">在途 <b>${d.inFlight}</b></span><span class="rt-kv${d.queued ? ' warn' : ''}">排队 <b>${d.queued}</b></span>${actModels}</div>${upAlertHtml}<div class="rt-seg rt-conc${adLimited ? ' lim' : ''}">${adSummary}</div>${go ? `<div class="rt-seg rt-quota"><span class="qlabel">官方剩余额度</span>${goQuotaHtml}</div>` : ''}<div class="rt-seg rt-right"><span class="rt-pill${totalQuotaErr ? ' qerr' : ''}" title="近 24 小时所有上游限额错误总数">限额错 <b>${fmtInt(totalQuotaErr)}</b></span>${gfPill}${routePill}${nightPill}<button type="button" id="up_tog" class="rt-tog" aria-expanded="false" aria-controls="up_drawer" title="展开/收起各上游 24h 汇总、key 数、策略与 Go 免费模型明细"><span>上游详情</span><i class="chev" aria-hidden="true"></i></button></div></div>`;
  const upDrawer = `<div id="up_drawer" class="up-drawer" hidden><div class="live">${overview}</div>${gfHtml}</div>`;
  const gRows = d.groups.map(g => {
    const bad = g.keys.filter(k => !k.usable), okN = g.keys.length - bad.length, paused = g.weight === 0;   // 状态一栏只写不可用的 key，省地方；权重 0 标明已暂停
    const baseState = !g.keys.length ? '<span class="dim">没有 key</span>' : !bad.length ? '<span class="dim">全部可用</span>' : bad.map(k => `${keyChip(k.label, true, "", g.upstream)} ${esc(k.state)}`).join('；') + (okN ? `<span class="dim">；其余 ${okN} 个可用</span>` : '');
    const state = paused ? `<span class="gp">已暂停（权重 0）</span>${g.keys.length ? ' · ' + baseState : ''}` : baseState;
    return `<tr class="gr${paused ? ' offg' : ''}">${upstreams.length > 1 ? `<td>${upstreamBadge(g.upstream)}</td>` : ""}<td>${groupBadge(g.group, scoped(g.upstream, g.group))}${noteHtml(scoped(g.upstream, g.group))}</td><td class="n">${g.weight}</td><td class="n">${pct(g.share)}</td><td class="n">${g.recent}</td><td>${g.keys.map(k => keyChip(k.label, !k.usable || paused, "", g.upstream) + relayTag(k) + `<span class="kn" title="当前并发">×${k.inFlight}</span>`).join(' ')}</td><td class="st">${state}</td></tr>`;   // 行的类名用 gr：g 已经是组徽章的类名（inline-block），不能再给 tr 用
  }).join('');
  // 计费 token（2026-12-16c 起两列并成一列）= 输入（非缓存读 + 缓存读）+ 输出。三部分单价不同（缓存读最便宜），这里只是 token 数、不是费用；四项明细放在悬停里。
  const uncachedOf = t => t.input + t.create, inputOf = t => t.input + t.create + t.read, billOf = t => inputOf(t) + t.output;
  const tokTip = (t, scope = '') => `${scope}共 ${fmtInt(billOf(t))} = 输入 ${fmtInt(inputOf(t))}（非缓存读 ${fmtInt(uncachedOf(t))} = 输入 ${fmtInt(t.input)} + 写缓存 ${fmtInt(t.create)}；缓存读 ${fmtInt(t.read)}）+ 输出 ${fmtInt(t.output)}`;
  const billCell = (t, scope = '') => t ? `<td class="n" title="${esc(tokTip(t, scope))}">${fmtTok(billOf(t))}</td>` : '<td class="n"></td>';   // 用量图例的格子：只写总数。没有 token 数据的留空
  const relayOfTail = new Map(d.groups.flatMap(g => g.keys.map(k => [scoped(g.upstream, keyTail(k.label)), k])));   // 最近记录里的 key 只写"序号(*末 4 位)"：按末 4 位找到它的信息，放进鼠标提示
  const cliBySid = new Map(), prioBySid = new Map();
  for (const e of sessions.values()) if (e.stats?.id) {
    if (e.stats.cliId) cliBySid.set(e.stats.id, e.stats.cliId);
    if (e.priority === 1 || e.priority === -1) prioBySid.set(e.stats.id, e.priority);
  }
  const sidCode = (shortId, cliId) => {
    const cid = cliId || cliBySid.get(shortId) || '';
    return cid
      ? `<code class="sid" data-copy="${esc(cid)}" title="${esc(`Claude CLI Session ID：${cid}（点击复制完整 UUID；摘要 ${shortId}）`)}">${esc(cid.slice(0, 8))}</code>`
      : `<code class="sid" title="${esc(`会话摘要 ${shortId}（历史记录，收到新请求后自动显示 Claude CLI Session ID；点击复制）`)}">${esc(shortId)}</code>`;
  };
  const rRows = d.recent.map(r => {
    const ok = r.status < 300, type = ok ? (r.via ? 'fb' : 'ok') : 'er', name = { ok: '正常', fb: '兜底', er: '错误' }[type];
    // 说明一栏的头一段：兜底 / 会话分流 / 强制（以前就有）；夜间规则改发的（2026-12-16h）写"原模型 → 实际发的模型（夜间规则…）"，并写明哪一样安排暂不生效
    const nWhy = r.night === 2 ? "，强制暂不生效" : r.night === 3 ? "：按会话分流本该走 glm-5.4，暂不生效" : "", rNote = (d.notes || {})[r.session] || "";
    const detail = [r.night ? (r.night === 3 || !r.requested ? r.model : r.requested + " → " + r.model) + "（夜间规则" + nWhy + "）" : r.requested && r.requested !== r.model ? r.requested + " → " + r.model + (r.forced ? "（强制）" : "（会话分流）") : r.forced ? "强制 " + r.model : "", r.reason, r.switches ? `换 key ${r.switches} 次` : ''].filter(Boolean).join('，') + (ok && r.reason && !r.reason.startsWith('动态并发排队') ? '，重试后成功' : '');
    const ki = r.key ? relayOfTail.get(scoped(r.upstream, keyTail(r.key))) : null;
    const rgTip = r.key ? (ki && (!r.relayGroup || ki.relayGroup === r.relayGroup) ? relayTitle(ki) : r.relayGroup ? `中转分组 ${r.relayGroup}` : relayTitle(null)) : '';
    const rPrio = r.session ? (prioBySid.get(r.session) || 0) : 0;
    const prioTag = rPrio > 0 ? '<span class="spb hi" title="优先会话（并发排队优先）">优先</span>' : rPrio < 0 ? '<span class="spb lo" title="低优会话（并发排队让位）">低优</span>' : '';
    const sidCell = r.session ? `${sidCode(r.session, r.cliId)}${prioTag}${rNote ? `<span class="sn" title="备注：${esc(rNote)}">${esc(rNote)}</span>` : ''}` : '<span class="dim">无</span>';   // 会话 ID：有原始 UUID 时显示前 8 位（悬停/点击复制全量），否则退回 12 位摘要；后面可带优先级标签和灰色备注
    // 组和中转分组合成一格（2026-12-16d）："组 - 中转分组"。没有中转分组（不带 key、别的上游、或者还没读到）的只写组；"还没读到"的原因放在这一格的鼠标提示里
    const noRg = r.key && r.upstream === primary.name ? ' title="中转分组还没读到（令牌限定了模型范围时读不到）"' : '';
    const rgCell = r.group ? `<td${r.relayGroup ? '' : noRg}>${groupBadge(r.group, scoped(r.upstream, r.group))}${r.relayGroup ? `<span class="sep">-</span><span class="rgc" title="${esc(rgTip)}">${esc(r.relayGroup)}</span>` : ''}</td>` : '<td><span class="dim">无</span></td>';
    const tpsTip = r.tps && r.tokens ? `输出 ${fmtInt(r.tokens.output)} token ÷ ${((r.gen || r.ms) / 1000).toFixed(2)}s（${r.gen ? '生成耗时' : '按总耗时，非流式或单包'}） = ${r.tps} tok/s` : '';
    const tpsCell = r.tps ? `<td class="n" title="${esc(tpsTip)}">${fmtTps(r.tps)}<span class="dim"> tok/s</span></td>` : '<td class="n"></td>';
    const realTps = ok && r.tokens && r.tokens.output > 0 && r.ms >= 50 ? Math.round(r.tokens.output * 10000 / r.ms) / 10 : null;
    const realTpsTip = realTps && r.tokens ? `输出 ${fmtInt(r.tokens.output)} token ÷ ${(r.ms / 1000).toFixed(2)}s（总耗时，含排队/限流重试/首字节等待） = ${realTps} tok/s` : '';
    const realTpsCell = realTps ? `<td class="n" title="${esc(realTpsTip)}">${fmtTps(realTps)}<span class="dim"> tok/s</span></td>` : '<td class="n"></td>';
    const tokCell = !r.tokens ? '<td class="n"></td>' : `<td class="n" title="${esc(tokTip(r.tokens))}">${fmtTok(billOf(r.tokens))}<span class="dim"> · 非缓存读 ${fmtTok(uncachedOf(r.tokens))} · 缓存读 ${fmtTok(r.tokens.read)} · 出 ${fmtTok(r.tokens.output)}</span></td>`;   // 计费 token 总数在前，灰色的是其中的三部分：非缓存读（输入 + 写缓存）、缓存读、输出（2026-12-16e 起三样都列出来）；没有 usage（失败、中断）的留空
    const hasErr = !ok && !!r.err, stText = r.status === 499 ? '中断' : String(r.status);
    const errAttrs = hasErr ? ` tabindex="0" role="button" data-qid="${esc(`r|${r.at}|${r.key}|${r.model}`)}" data-q="${esc(JSON.stringify({ head: `${fmtClock(r.at)} · ${r.key || '客户端自带'}${r.relayGroup ? ` · ${r.relayGroup}` : ''} · ${r.model} · HTTP ${stText}`, msgs: [{ t: fmtClock(r.at), code: r.status === 499 ? '中断' : `HTTP ${stText}`, msg: r.err }] }))}"` : '';
    const badgeHtml = `<span class="b ${type}"${hasErr ? ' title="点击查看报错原文"' : ''}>${name}${hasErr ? ' ▾' : ''}</span>`;
    const errHint = hasErr ? `<span class="ehint">${detail ? ' · 详情' : '点击看报错'}</span>` : '';
    const ttfbCell = `<td class="n"${ttfbTipOf(r) ? ` title="${esc(ttfbTipOf(r))}"` : ''}>${r.ttfb ? (r.ttfb / 1000).toFixed(1) + 's' : ''}</td>`;
    return `<tr class="r" style="--gc:${colorOfGroup(scoped(r.upstream, r.group))}"${errAttrs}><td class="t" title="${fmtDay(r.at)} ${fmtClock(r.at)}">${fmtClock(r.at)}</td><td>${sidCell}</td><td>${upstreamBadge(r.upstream)}</td><td class="m">${modelName(r.model)}${r.via ? `<span class="arrow">→</span>${modelName(r.via)}` : ''}${effortTag(r.effort, !!r.effortForced, '本次请求的思考级别（output_config.effort）')}${r.billing === 'free' ? '<span class="gfs ready">免费</span>' : r.billing === 'subscription' ? '<span class="gfs">套餐</span>' : ''}</td><td>${r.key ? keyChip(r.key, false, relayTitle(ki), r.upstream) : r.upstream !== primary.name ? '<span class="dim">专用</span>' : '<span class="dim">客户端自带</span>'}</td>${rgCell}<td>${badgeHtml}</td>${tokCell}<td class="n">${r.kb ? fmtSize(r.kb) : ''}${r.gz ? `<span class="dim"> →${fmtSize(r.gz)}</span>` : ''}</td>${ttfbCell}<td class="n">${(r.ms / 1000).toFixed(1)}s</td>${tpsCell}${realTpsCell}<td class="d" title="${esc((ok ? '' : stText + ' ') + detail)}">${ok ? '' : `<span class="code">${stText}</span> `}${esc(detail)}${errHint}</td></tr>`;   // 这一行左侧的色条 = 组的颜色，扫一眼就能看出哪些行是同一个组；带报错原文的错误行点击弹出对话框
  }).join('');
  const gLive = new Map(u.series.map(s => [s.group, '']));   // "按组"图例的每一行：这个组里正在用的 key 和各自的并发（HTML；没有在途请求的是空的）
  for (const g of d.groups) { const row = scoped(g.upstream, g.group), html = g.keys.filter(k => k.inFlight).map(k => `<span class="lk">${keyChip(k.label, false, '', g.upstream)}<span class="kn" title="当前并发">×${k.inFlight}</span></span>`).join(''); if (html && gLive.has(row)) gLive.set(row, html); }
  for (const [k, n] of Object.entries(counts.keys)) if (/自带凭证$/.test(k)) { const row = k.replace(/自带凭证$/, OWN); gLive.set(row, (gLive.get(row) || '') + `<span class="lk"><span class="dim">自带凭证</span><span class="kn" title="当前并发">×${n}</span></span>`); }
  const uRows = u.series.map(s => `<tr><td class="swc"><i class="sl" style="background:${colorOfSeries(s.group)}"></i></td><td>${s.group === OWN ? '自带凭证' : esc(s.group) + noteHtml(s.group)}</td><td class="n">${fmtInt(s.calls)}</td><td class="n">${fmtMoney(s)}</td><td class="n">${u.total ? pct(s.calls / u.total) : ''}</td><td class="lv">${gLive.get(s.group) || ''}</td><td class="n">${s.peak || ''}</td></tr>`).join('');
  const mColors = modelColorMap([...u.models.map(s => s.model).filter(m => m !== OTHER), ...u.quota.rows.map(r => r.model)]), colorOfModel = m => mColors.get(m) || '#8a93a6';   // 用量里有的模型在前（和 JSON 的 colors.models 一致），只有额度限制里才出现的模型在后，不会挤掉前者的颜色
  const avgTpsCell = (tps, out, ms) => (tps ? `<td class="n" title="${esc(`总输出 ${fmtInt(out)} token ÷ ${(ms / 1000).toFixed(1)}s（总耗时，含等待/重试） = ${tps} tok/s`)}">${fmtTps(tps)}<span class="dim"> tok/s</span></td>` : '<td class="n"></td>');
  const mRows = u.models.map(s => `<tr><td class="swc"><i class="sl" style="background:${colorOfModel(s.model)}"></i></td><td>${s.model === OTHER ? '其他模型' : esc(s.model)}${s.state ? `<span class="ms ${s.state.startsWith('503') ? 'er' : 'fb'}">${esc(s.state)}</span>` : ''}</td><td class="n">${fmtInt(s.calls)}</td><td class="n">${fmtMoney(s)}</td><td class="n">${u.total ? pct(s.calls / u.total) : ''}</td><td class="n">${liveM.get(s.model) || ''}</td><td class="n">${s.fallbacks ? fmtInt(s.fallbacks) : ''}</td>${billCell(s.tokens, '近 24 小时')}${avgTpsCell(s.tps, s.tpsOut, s.tpsMs)}<td class="n">${s.peak || ''}</td></tr>`).join('');
  // extra = 多出来的表头（可以有好几列），sum = 合计行里对应这几列的内容（不给就是空格子）
  const legend = (what, rows, extra = '', sum = '') => { const n = (extra.match(/<th/g) || []).length; return `<table class="ut"><tr><th></th><th>${what}</th><th class="n">调用次数</th><th class="n">≈费用</th><th class="n">占比</th>${extra}<th class="n">峰值 / 10 分钟</th></tr>${rows || `<tr><td class="swc"></td><td colspan="${5 + n}" class="dim">还没有记录</td></tr>`}<tr class="sum"><td class="swc"></td><td>合计</td><td class="n">${fmtInt(u.total)}</td><td class="n">${fmtMoney(u)}</td><td class="n">${u.total ? '100%' : ''}</td>${sum || '<td class="n"></td>'.repeat(n)}<td class="n"></td></tr></table>`; };
  // 额度限制（两张图的下面）：一项 = 一个 key × 模型（u.quota.rows 已经按组 → key → 模型排好，顺序不随次数变，刷新时不会跳来跳去），排满一行换下一列。
  // 每项：组徽章 + 备注 · key · 模型（模型的固定颜色）· 错误码 × 次数 · 最近一次的时刻 · 24 根小条 = 这一天里每个小时各几次（最右是当前小时）。
  // 小条的高度按"所有项里最多的那一小时"算，各项之间才比得出多少；鼠标停在一项上能看到完整的说明。
  const fmtStamp = (ms, now) => (new Date(ms).toDateString() === new Date(now).toDateString() ? '' : fmtDay(ms) + ' ') + fmtHour(ms) + ':' + fmtMin(ms);   // 时刻 HH:MM；不是今天的带上日期
  const quotaList = () => {
    const q = u.quota;
    if (!q.rows.length) return '<div class="qz">没有额度限制错误</div>';
    const now = d.now, hourOf = at => Math.floor((at - useZone(at)) / 3600e3), h0 = hourOf(now) - 23;   // h0 = 最左那一小时（本地时间）
    const hs = q.rows.map(r => { const h = new Int32Array(24); for (const [at, n] of r.slots) { const k = hourOf(at) - h0; if (k >= 0 && k < 24) h[k] += n; } return h; });
    const top = Math.max(1, ...hs.map(h => Math.max(...h)));
    return `<div class="ql">${q.rows.map((r, i) => {
      const col = colorOfModel(r.model), note = noteOf(r.group), when = fmtStamp(r.last, now), codes = Object.entries(r.codes).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([w, n]) => `${esc(w)} ×${fmtInt(n)}`).join(' · '), who = r.key || '客户端自带凭证', rg = r.relayGroup || '';   // 几种错误按次数从多到少排
      const summary = `${r.group ? `组 ${r.group}${note ? `（${note}）` : ''} · ` : ''}${who}${rg ? ` · ${rg}` : ''} · ${r.model}：${codes}；共 ${fmtInt(r.calls)} 次，最近 ${when}`;
      const qid = `${r.group}|${r.key}|${r.model}`, qData = { head: summary, msgs: (r.msgs || []).map(m => ({ t: fmtStamp(m.at, now), code: m.code, msg: m.msg })) };
      let bars = '';
      hs[i].forEach((n, k) => { if (n) { const h = Math.max(2, Math.round(9 * n / top)); bars += `<rect x="${k * 3 + 0.5}" y="${11 - h}" width="2" height="${h}"/>`; } });
      return `<div class="qi" tabindex="0" role="button" data-qid="${esc(qid)}" data-q="${esc(JSON.stringify(qData))}" aria-label="${esc(summary)}"><span class="qw">${r.group ? groupBadge(r.group) + noteHtml(r.group) : '<span class="dim">无</span>'}</span>${r.key ? keyChip(r.key, false, "", r.upstream) : '<span class="dim">自带凭证</span>'}<span class="qrg">${esc(rg || '无')}</span><span class="mn" style="color:${col}"><span class="dot">●</span>${esc(r.model)}</span><span class="qe">${codes}</span><span class="qt">${when}</span><svg class="qs" viewBox="0 0 72 12" fill="${col}" aria-hidden="true"><line x1="0" x2="72" y1="11.5" y2="11.5"/>${bars}</svg></div>`;
    }).join('')}</div>`;
  };
  // 强制模型（2026-12-16f）：每一行最后一个下拉框，默认"跟随规则"；选了模型页面脚本就 POST ?force=1（见 PAGE_JS）。表格下面有一段"强制后各走哪里"
  const fModels = cur === 'sessions' ? d.forceModels || [] : [], fSeen = new Set();
  const efMap = {};
  if (cur === 'sessions') for (const m of fModels) efMap[m.as] = Array.isArray(m.efforts) && m.efforts.length ? m.efforts : FORCE_EFFORTS;
  const fLines = fModels.filter(m => !fSeen.has(m.model) && fSeen.add(m.model));   // 「强制后各走哪里」按归一名字一种写一行（glm-5.4 和 glm-5.4[1m] 走法一样，写排在前面那种）
  const forceCell = s => {
    const missing = s.force && !fModels.some(m => m.as === s.force.as);   // 强制的写法已经不在清单里（JSON 里的 as 按清单换算过，见 forceAs）
    const eff = s.force && FORCE_EFFORTS.includes(s.force.effort) ? s.force.effort : '';   // 2026-12-22c：思考级别下拉框和模型下拉框放在同一格（仍是第 13 列），改哪个都把这两个值一起 POST 上去
    const curFm = s.force ? (fModels.find(m => m.as === s.force.as) || fModels.find(m => m.model === s.force.model)) : null;
    const rowEffs = s.force ? (Array.isArray(curFm?.efforts) && curFm.efforts.length ? curFm.efforts : effortsForModel(s.force.model)) : FORCE_EFFORTS;
    const effUnsupported = !!(eff && !rowEffs.includes(eff));
    const effTip = '强制思考级别（output_config.effort）：「思考跟随」= 不改客户端发来的思考级别；按 OpenCode 目录匹配当前模型支持的档位（查不到兜底 5 档：low / medium / high / xhigh / max）；切模型时若原档位不支持会自动就近映射。要先选一个强制模型';
    return `<td class="fc"><div class="fwrap"><select class="fm${s.force ? ' on' : ''}" data-sid="${esc(s.id)}" aria-label="强制模型"${SNAP.forceOn ? '' : ' disabled'} title="${s.force ? `自 ${fmtDay(s.force.at)} ${fmtClock(s.force.at)} 起强制；选「跟随规则」取消` : '给这个会话指定模型；选了之后走该模型原本的路由'}"><option value="">跟随规则</option>${s.force && missing ? `<option value="${esc(s.force.as)}" selected>${upstreamName(s.force.model === GO_FREE_ALIAS ? GO_PROVIDER : (registry.providersOf(s.force.model)[0] || PRIMARY))} · ${esc(s.force.as)}（已不在可选范围）</option>` : ''}${fModels.map(m => `<option value="${esc(m.as)}"${s.force && s.force.as === m.as ? ' selected' : ''}>${upstreamName(m.via)} · ${esc(m.as)}</option>`).join('')}</select><select class="fe${eff ? ' on' : ''}" data-sid="${esc(s.id)}" aria-label="强制思考级别"${SNAP.forceOn ? '' : ' disabled'} title="${esc(effTip)}"><option value="">思考跟随</option>${effUnsupported ? `<option value="${esc(eff)}" selected>思考 ${esc(eff)}（已不支持）</option>` : ''}${rowEffs.map(v => `<option value="${v}"${eff === v ? ' selected' : ''}>思考 ${v}</option>`).join('')}</select><select class="ff${s.force && s.force.fallback === false ? ' off' : ''}" data-sid="${esc(s.id)}" aria-label="强制模型兜底"${SNAP.forceOn && s.force ? '' : ' disabled'} title="强制模型触发兜底（额度耗尽、503）时的策略：允许兜底 = 按模型兜底链切换；不兜底 = 直接报错返回。强制模型的会话不会因并发触顶被溢出分流，且自动提高排队优先级"><option value="1"${!s.force || s.force.fallback !== false ? ' selected' : ''}>允许兜底</option><option value="0"${s.force && s.force.fallback === false ? ' selected' : ''}>不兜底</option></select><select class="fi${s.force && s.force.immediate === true ? ' on' : ''}" data-sid="${esc(s.id)}" aria-label="强制模型切换时机"${SNAP.forceOn && s.force ? '' : ' disabled'} title="强制模型切换时机：安全点切 = 工具循环结束后再切（默认，更稳）；立即切 = 下一条请求立刻强制切过去（工具循环中也直接切，仍校验上下文和能力硬上限）"><option value="0"${!s.force || s.force.immediate !== true ? ' selected' : ''}>安全点切</option><option value="1"${s.force && s.force.immediate === true ? ' selected' : ''}>立即切</option></select></div></td>`;
  };
  const prioCell = s => {
    const p = s.priority === 1 ? 1 : s.priority === -1 ? -1 : 0;
    const cls = p > 0 ? ' hi' : p < 0 ? ' lo' : '';
    return `<td class="pc"><select class="sp${cls}" data-sid="${esc(s.id)}" aria-label="并发优先级" title="并发限流排队优先级：优先 > 普通 > 低优；设为「优先」或已强制模型的会话不会因并发触顶被溢出到兜底模型"><option value="1"${p === 1 ? ' selected' : ''}>优先</option><option value="0"${p === 0 ? ' selected' : ''}>普通</option><option value="-1"${p === -1 ? ' selected' : ''}>低优</option></select></td>`;
  };
  const sessionRows = cur === 'sessions' && d.sessions.map(s => {
    // 数值和"调用"tab 一样带 K / M（2026-12-16e），鼠标停上去是精确数；"时间"只写时刻，日期在鼠标提示里（最近压缩那一格隔着几天，日期照写）
    const n = v => v == null ? '无' : fmtTok(v), tip = v => v == null ? '' : ` title="${fmtInt(v)}"`;
    const when = t => fmtDay(t) + ' ' + fmtClock(t);
    const drop = s.lastDrop, dropTip = drop && Number.isFinite(drop.before) && Number.isFinite(drop.after) ? ` title="${fmtInt(drop.before)} → ${fmtInt(drop.after)}"` : '';
    const avg = s.averageMs == null ? '无' : s.averageMs < 60000 ? (s.averageMs / 1000).toFixed(1) + ' 秒' : (s.averageMs / 60000).toFixed(1) + ' 分钟';
    const note = (d.notes || {})[s.id] || '';   // 会话备注（2026-12-16h）：显示在会话 ID 后面；✎ 点开是输入框（页面脚本 noteEdit）。备注单独存，所以写进了 data-note
    const sEff = s.force && FORCE_EFFORTS.includes(s.force.effort) ? s.force.effort : (FORCE_EFFORTS.includes(s.effort) ? s.effort : ''), sEffForced = !!(s.force && FORCE_EFFORTS.includes(s.force.effort));   // 会话模型名右边：优先当前强制思考，其次最近一次请求的思考
    // 行的样式和"最近调用"一样（2026-12-16d）：时间灰色、圆角、鼠标停上去高亮，左侧一条色条 —— 这里是上游的颜色（New API 蓝、OpenCode 紫；调用那边是组的颜色，会话不记组）
    return `<tr class="sr${s.upstream === primary.name ? ' p1' : ' p2'}"><td class="t" title="${when(s.at)}">${fmtClock(s.at)}</td><td class="nc" data-sid="${esc(s.id)}" data-note="${esc(note)}">${sidCode(s.id, s.cliId)}${note ? `<span class="snt" title="备注：${esc(note)}">${esc(note)}</span>` : ''}<button type="button" class="nb" title="${note ? '编辑备注' : '给这个会话写一句备注'}" aria-label="${note ? '编辑' : '写'}会话 ${esc(s.id)} 的备注">✎</button></td><td>${upstreamBadge(s.upstream)}</td><td>${modelName(s.model)}${effortTag(sEff, sEffForced, '最近一次请求的思考级别（客户端 output_config.effort）')}</td><td class="n">${fmtInt(s.calls)}</td><td class="n"${tip(s.input)}>${n(s.input)}</td><td class="n"${tip(s.peak)}>${n(s.peak)}</td><td class="n">${s.peak ? s.drops : '无'}</td><td class="n">${avg}</td><td class="n">${s.peak ? Math.max(0,s.drops-1) : '无'}</td><td>${drop ? when(drop.at) : '无'}</td><td class="n"${dropTip}>${drop ? n(drop.before) + ' → ' + n(drop.after) : '无'}</td>${prioCell(s)}${forceCell(s)}</tr>`;
  }).join('');
  const fltRecent = rRows ? '<div class="flt" data-for="recent"><div class="flts"><button type="button" class="fc on" data-f="all">全部</button><button type="button" class="fc" data-f="err">仅错误</button><button type="button" class="fc" data-f="fb">仅兜底</button></div><input class="fs" type="search" placeholder="过滤模型 / 会话 / key / 组 / 说明…" aria-label="过滤最近调用"></div>' : '';
  const fltSessions = sessionRows ? '<div class="flt" data-for="sessions"><div class="flts"><button type="button" class="fc on" data-f="all">全部</button><button type="button" class="fc" data-f="forced">已强制</button><button type="button" class="fc" data-f="prio">已调优先级</button><button type="button" class="fc" data-f="noted">有备注</button></div><input class="fs" type="search" placeholder="过滤会话 ID / 备注 / 模型 / 上游…" aria-label="过滤会话"></div>' : '';
  const panes = {
    sessions: `<h2>会话统计<span title="同上游同模型，输入减少至少 40% 且至少 16,000 token，请求体缩小至少 25%，下一轮未明显反弹。回退或切换分支也可能触发。">共 ${d.sessions ? d.sessions.length : sessions.size} 个（上限 ${SNAP.SESSION_MAX}，session_max）· 左侧色条 = 上游 · 输入含缓存 · 疑似压缩需下一轮验证 · 平均压缩间隔含空闲时间 · ${d.persist ? '重启不丢' : '重启清空'} · 倒数第二列可调并发优先级 · 最后一列可以强制模型 · 会话 ID 后面的 ✎ 可以写备注</span></h2>${fltSessions}<div class="wrap"><table class="ts" data-efmap="${esc(JSON.stringify(efMap))}"><tr><th title="最后一次成功调用的时刻；鼠标停上去看日期">时间</th><th title="Claude CLI Session ID（x-claude-code-session-id）前 8 位，悬停看全量、点击复制完整 UUID；历史记录暂显示 12 位摘要。后面的 ✎ 是给这个会话写一句备注（回车保存、Esc 取消），“调用”tab 的会话 ID 一栏也跟着显示">会话 ID</th><th>上游</th><th>模型</th><th class="n">成功</th><th class="n" title="最近一次成功调用的输入 token（非缓存读 + 缓存读），和调用 tab 一样带 K / M，悬停看精确数">最近输入</th><th class="n" title="输入 token 的峰值，悬停看精确数">峰值</th><th class="n" title="疑似压缩次数：输入明显回落且下一轮没有反弹的疑似压缩次数（回退或切换分支也可能触发）">压缩</th><th class="n" title="平均压缩间隔：相邻两次疑似压缩之间的平均间隔（含空闲时间）">均值间隔</th><th class="n" title="压缩间隔数：用来计算平均压缩间隔的间隔数（= 疑似压缩次数 - 1）">间隔</th><th title="最近一次疑似压缩发生的时间">最近压缩</th><th class="n" title="压缩前 → 后：最近一次疑似压缩前后这一轮的输入 token">前 → 后</th><th title="并发限流排队优先级（2026-12-24d）：在 kimi 等模型触发动态并发排队时，「优先」会话先拿并发槽（含超发槽），「低优」让位给普通/优先会话；同优先级内仍按会话公平排队，修改后对排队中请求立即生效">优先级</th><th title="给这个会话指定模型（2026-12-16f）：之后它的请求都改用这个模型发，再走这个模型原本的路由（上游、key 池、兜底链都复用）；优先级：夜间 1000 > 高峰分流 900（只在会话满足分流条件时）> 手动 800 > 已有绑定 700 → 匹配的高峰规则、夜间规则会盖过手动指定，其余时候强制生效。选「跟随规则」= 取消。2026-12-25c 起旁边可按模型支持强制思考级别 low/medium/high/xhigh/max（思考跟随 = 不改，切模型时自动就近映射）">强制模型</th></tr>${sessionRows || '<tr><td colspan="14">无</td></tr>'}</table></div>${fModels.length ? `<details class="fr"><summary>强制后各走哪里（都是现有的路由，共 ${fLines.length} 个模型${fModels.length > fLines.length ? `、${fModels.length} 种写法` : ''}可选）</summary><p>${fLines.map(m => `<b>${esc(m.as)}</b> → ${esc(upstreamName(m.via))}${m.chain.length ? `，兜底 ${m.chain.map(esc).join(' → ')}` : ''}`).join('；')}</p></details>` : ''}`,
    usage: `<h2>用量<span>每 10 分钟一个点 · New API $0.01/次 · OpenCode 按订阅标价 · 免费 $0${u.unpriced ? ' · * ' + fmtInt(u.unpriced) + ' 次未报价，未计入金额' : ''} · ${d.persist ? '落盘保存，重启不丢' : '只放内存，重启清零'}${u.failed ? ` · 另有 ${fmtInt(u.failed)} 次没成功，不计` : ''} · <a href="?json=1">数据（JSON）</a></span></h2>
<div class="uu">
<section class="u"><h3>按组<span>每个组一条线，颜色 = 组的固定颜色</span></h3>${usageChart(u, { series: u.series.map(s => ({ name: s.group, calls: s.calls })), of: (b, name) => b.g[name], colorOf: colorOfSeries, nameOf: g => (g === OWN ? '自带' : g), what: '每 10 分钟的成功调用次数，每个组一条线' })}${legend('组', uRows, liveTh('这个组里正在用的 key 和各自的在途请求数（× 后面的数）；排队、退避和后台探测不计', false), liveSum)}</section>
<section class="u"><h3>按模型<span>每个模型一条线 · 记在实际应答的模型上 · "其中兜底" = 替别的模型接住的次数</span></h3>${usageChart(u, { series: u.models.map(s => ({ name: s.model, calls: s.calls })), of: (b, name) => b.m[name], colorOf: colorOfModel, nameOf: m => (m === OTHER ? '其他' : m), noteOf: (b, name) => { const ps = []; if (b.fb[name]) ps.push(`兜底 ${b.fb[name]}`); if (b.tps && b.tps[name]) ps.push(`${fmtTps(b.tps[name])} tok/s`); return ps.length ? `（${ps.join('，')}）` : ''; }, what: '每 10 分钟的成功调用次数，每个模型一条线' })}${legend('模型', mRows, `${liveTh('此刻正在发往上游的请求数，记在实际应答的模型上；排队、退避和后台探测不计')}<th class="n">其中兜底</th><th class="n" title="近 24 小时计费的 token 总数 = 输入（非缓存读 + 缓存读）+ 输出；悬停看明细。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="端到端平均实际速率（tokens/s）：总输出 token ÷ 总耗时（含排队、限流重试、上传与首字节等待）">实际速率</th>`, `${liveSum}<td class="n"></td>${u.tokens && billOf(u.tokens) ? billCell(u.tokens, '近 24 小时') : '<td class="n"></td>'}${avgTpsCell(u.tps, u.tpsOut, u.tpsMs)}`)}</section>
</div>
<section class="q"><h3>额度限制<span>哪个 key × 模型被额度 / 限额拒过 · 每次上游报错算一次（含回探）${u.quota.total ? ` · 共 ${fmtInt(u.quota.total)} 次` : ''} · 悬停或点击看报错原文 · 小条 = 过去各小时各几次（最右是当前小时）</span></h3>${quotaList()}</section>`,
    recent: `<h2>最近调用<span>最近 ${d.recentMax} 条 · 新的在前 · 请求大小为压缩前 → 后 · 悬停查看 token 明细 · 点击错误行查看原文</span></h2>${chainSumHtml(d.recent)}${fltRecent}
<div class="wrap">${rRows ? `<table class="tr"><tr><th>时间</th><th title="Claude CLI Session ID（x-claude-code-session-id）前 8 位，悬停看全量、点击复制完整 UUID；历史记录暂显示 12 位摘要；后面灰色的是这个会话的备注（在“会话”tab 的会话 ID 后面点 ✎ 写）">会话 ID</th><th>上游</th><th>模型</th><th>key</th><th title="组（key 池里的分组，颜色 = 组的固定颜色）- 这个 key 在中转那边的分组（鼠标停在中转分组上可看可用模型清单）；没有中转分组的只显示组">组 - 中转分组</th><th>结果</th><th class="n" title="本次计费的 token 总数（来自上游应答的 usage）= 输入（非缓存读 + 缓存读）+ 输出；灰色的依次是其中的 非缓存读 / 缓存读 / 输出。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="HTTP 请求体的大小（KB）：压缩前 → 实际发给上游的（gzip 后）。只是传输量，不是 token，不参与计费">请求大小</th><th class="n" title="到达代理到上游开始应答；悬停看三段分解（发前 ＋ 重试/换key ＋ 上游应答）与客户端上传网速">首字节</th><th class="n">耗时</th><th class="n" title="上游 API 输出生成速率（tokens/s）：流式按第一个内容块到流结束的生成耗时算；非流式或单包按本次耗时算">API速率</th><th class="n" title="端到端实际速率（tokens/s）：输出 token ÷ 总耗时（含排队、限流重试、上传与首字节等待）">实际速率</th><th>说明</th></tr>${rRows}</table>` : '<div class="empty">还没有记录</div>'}</div>`,
    groups: `<h2>分组负载<span>各上游独立轮询 · 占比按站内权重计算 · × 数字为当前并发 · 悬停中转分组查看模型清单</span></h2>
<div class="wrap"><table class="tg"><tr>${upstreams.length > 1 ? "<th>上游</th>" : ""}<th>组${d.groups.some(g => g.note) ? ' · 备注' : ''}</th><th class="n">权重</th><th class="n">占总流量</th><th class="n" title="最近 ${d.recentMax} 条记录里这个组的调用数">最近调用</th><th>key（序号 · 末 4 位）· 中转分组</th><th>状态</th></tr>${gRows}</table></div>`,
    settings: settingsPaneHtml(),
  };
  const tabs = [['usage', '用量'], ['recent', '调用'], ['sessions', '会话'], ['groups', '分组负载'], ['settings', '设置']].map(([k, name]) => `<a${k === cur ? ' class="on"' : ''} href="?tab=${k}">${name}</a>`).join('');
  const head = `<div class="head-row" data-persist="${d.persist ? '1' : '0'}"><h1>relay-hub 中转看板</h1><div class="stats"><span class="meta-pill">版本 <b>${esc(d.build)}</b></span><span class="meta-pill meta-rtt" id="rttpill" title="浏览器到 relay-hub 服务端的平均往返延迟（RTT）：每次刷新测 3 次取平均"><span>浏览器延迟</span> <b id="rttv">…</b></span><span class="meta-pill" title="跨模型切换的策略，可在「设置」tab 调整">策略 <b>${esc(d.policy)}</b></span><span class="meta-pill" title="${d.persist ? `统计落在 ${esc(d.persist.file)}：有新记录时最多每 ${d.persist.intervalS} 秒存一次，重启后读回；调用记录只保留最近 ${d.recentMax} 条` : `统计全部只放内存、不写硬盘，重启清零；调用记录只保留最近 ${d.recentMax} 条`}">近 24h 数据 <b>${d.persist ? '已落盘' : '仅内存'}</b></span><span class="meta-time">刷新于 <b>${fmtClock(d.now)}</b>（每 ${REFRESH_S} 秒自动刷新）</span></div></div>${rtStrip}${upDrawer}`;
  return { head, tabs, pane: panes[cur] };
}
// 页面里的脚本（内联，零依赖）。里面不能出现反引号和 ${，所以全用普通字符串；也不需要反斜杠。
// 要点：① 取回的三段内容和页面上一样的就不动（数据没变时页面完全静止）；② 鼠标停在走势图某一格上时恰好换了内容，就把那一格重新标上
// （hov 类和 :hover 同样式），读数不会消失；③ 页面在后台时不取；④ 取失败（代理重启、断网）只在右上角提示，保留旧内容，下一轮自动重试；
// ⑤ 切 tab 用 pushState 改网址再取一次，不整页跳转；按住 Ctrl / Shift 点 tab 仍然按普通链接打开；
// ⑥ 用量 tab 的两张图并排，图的高度跟着窗口走：每次换了内容就量一次两张图例里较高的一张，写进 --lh；图下面"额度限制"那一块的高度写进 --qh。
//    样式里按"窗口高度减去页头、图例和它"限制图的高度（见 .u 的 --ch）。两个高度没变就不重设，页面不会因为取数而抖动。
// ⑦ ajax 的 JSON 里带 build，载入时页面把当时的 build 记在 window.__rb：发现代理换过版本就整页重载一次——这页是开着不走的监控页，
//    不换版本只换 pane 时旧样式配新 HTML 会排出没法看的版（2026-12-11：页面开在 11b 的"表在左、图在右"样式上，e 版的 HTML 套进去图缩得看不清）。
// ⑧ "会话"tab 每行最后一个下拉框 = 强制模型（2026-12-16f）：选了就 POST ?force=1 回代理，成功后马上取一次；下拉框正被操作时不换 pane（换了会把打开的下拉框关掉）。
// ⑨ 自动刷新的间隔跟代理走（2026-12-16h）：ajax 的 JSON 里带 refreshS（配置里的 recent_refresh_s，"设置"里能改），取到以后下一次就按新的间隔定。
// ⑩ 右上角"设置"按钮 → <dialog>（2026-12-16h）：打开时 GET ?settings=1 填表，"保存"把表单整份 POST ?settings=1，成功后马上取一次页面数据，失败把代理给的说明写在底栏。
//    写操作（强制模型、会话备注、设置）共用 post()。"会话"tab 的 ✎ 把会话摘要那一格换成输入框（noteEdit）：回车 POST ?note=1，Esc 还原；正在写的时候不换 pane。
const PAGE_JS = String.raw`<script>
(function () {
  var head = document.getElementById('head'), tabs = document.getElementById('tabs'), pane = document.getElementById('pane'), err = document.getElementById('err'), qpop = document.getElementById('qpop');
  var toastEl = document.getElementById('toast');
  var bref = document.getElementById('bref'), brst = document.getElementById('brst'), bsav = document.getElementById('bsav');
  var last = {}, busy = false, timer = 0, hov = -1, qPin = false, qId = '', qHide = 0, qRaw = '', toastTm = 0, rstTm = 0;
  var upOpen = false, gfpOpen = false, setLoading = false;
  var fltState = { recent: { m: 'all', q: '' }, sessions: { m: 'all', q: '' } };
  var gap = Number(window.__ri) || 10, set = null;      // gap = 自动刷新间隔（秒）：页头引导脚本里带的是现在的值，之后每次取数跟着 ajax 的 refreshS 走（见 ⑨）；set = 设置页最近一次取到的内容（"还原"用）
  function toast(text, bad) {
    if (!toastEl) return;
    clearTimeout(toastTm);
    toastEl.textContent = text || '';
    toastEl.className = 'toast' + (bad ? ' bad' : '');
    toastEl.hidden = !text;
    if (text) toastTm = setTimeout(function () { toastEl.hidden = true; }, 2600);
  }
  function copyText(text, okMsg) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, function () { toast('复制失败', true); });
      return;
    }
    var ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(okMsg); } catch (e) { toast('复制失败', true); }
    document.body.removeChild(ta);
  }
  function applyFilter() {
    var box = pane.querySelector('.flt'); if (!box) return;
    var kind = box.getAttribute('data-for'), st = fltState[kind]; if (!st) return;
    var btns = box.querySelectorAll('.fc');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('on', btns[i].getAttribute('data-f') === st.m);
    var inp = box.querySelector('.fs');
    if (inp && inp.value !== st.q) inp.value = st.q;
    var q = (st.q || '').trim().toLowerCase(), rows = pane.querySelectorAll(kind === 'recent' ? 'tr.r' : 'tr.sr'), shown = 0;
    for (var j = 0; j < rows.length; j++) {
      var r = rows[j], ok = true;
      if (kind === 'recent') {
        if (st.m === 'err') ok = !!r.querySelector('.b.er');
        else if (st.m === 'fb') ok = !!r.querySelector('.b.fb');
      } else {
        if (st.m === 'forced') ok = !!r.querySelector('.fm.on');
        else if (st.m === 'prio') ok = !!r.querySelector('.sp.hi,.sp.lo');
        else if (st.m === 'noted') ok = !!r.querySelector('.snt');
      }
      if (ok && q) {
        var text = r.textContent;
        if (kind === 'sessions') {
          var sels = r.querySelectorAll('select');
          for (var si = 0; si < sels.length; si++) {
            var sel = sels[si];
            text = text.replace(sel.textContent, '') + ' ' + (sel.value && sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : '');
          }
          var nc = r.querySelector('td.nc');
          if (nc) text += ' ' + (nc.getAttribute('data-sid') || '');
        }
        var sidC = r.querySelector('code.sid');
        if (sidC && sidC.getAttribute('data-copy')) text += ' ' + sidC.getAttribute('data-copy');
        ok = text.toLowerCase().indexOf(q) >= 0;
      }
      r.hidden = !ok;
      if (ok) shown++;
    }
    var cnt = box.querySelector('.fltc');
    if (!cnt) { cnt = document.createElement('span'); cnt.className = 'fltc'; box.appendChild(cnt); }
    cnt.textContent = (st.m !== 'all' || q) ? (shown + ' / ' + rows.length) : '';
  }
  function qClose() {
    clearTimeout(qHide); qPin = false; qId = ''; qRaw = '';
    if (qpop) { qpop.hidden = true; qpop.classList.remove('pin'); }
    var ac = pane.querySelectorAll('.qi.act,tr.r.act'); for (var k = 0; k < ac.length; k++) ac[k].classList.remove('act');
  }
  function qPos(el) {
    var r = el.getBoundingClientRect(), pw = qpop.offsetWidth, ph = qpop.offsetHeight;
    var left = Math.max(14, Math.min(r.left, innerWidth - pw - 14));
    var top = r.top - ph - 6;
    if (top < 10) top = Math.min(innerHeight - ph - 10, r.bottom + 6);
    if (top < 10) top = 10;
    qpop.style.left = Math.round(left) + 'px'; qpop.style.top = Math.round(top) + 'px';
  }
  function qOpen(el, pin, keepDom) {
    if (!qpop || !el) return;
    var raw = el.getAttribute('data-q') || '', id = el.getAttribute('data-qid') || '';
    var d; try { d = JSON.parse(raw); } catch (e) { return; }
    var ac = pane.querySelectorAll('.qi.act,tr.r.act'); for (var k = 0; k < ac.length; k++) ac[k].classList.remove('act');
    el.classList.add('act');
    var needDom = !(keepDom && !qpop.hidden && raw === qRaw && !!pin === qPin);
    qPin = !!pin; qId = id; qRaw = raw;
    if (needDom) {
      qpop.textContent = '';
      var hd = document.createElement('div'); hd.className = 'qph';
      var ht = document.createElement('span'); ht.className = 'qpht'; ht.textContent = d.head || '';
      hd.appendChild(ht);
      if (qPin) {
        var bc = document.createElement('button'); bc.type = 'button'; bc.className = 'qpc'; bc.textContent = '复制'; bc.title = '复制报错原文';
        hd.appendChild(bc);
        var bx = document.createElement('button'); bx.type = 'button'; bx.className = 'qpx'; bx.setAttribute('aria-label', '关闭'); bx.textContent = '×';
        hd.appendChild(bx);
      } else {
        var hx = document.createElement('span'); hx.className = 'qphx'; hx.textContent = '点击固定可复制';
        hd.appendChild(hx);
      }
      qpop.appendChild(hd);
      var bd = document.createElement('div'); bd.className = 'qpb';
      var ms = d.msgs && d.msgs.length ? d.msgs : [{ t: '', code: '', msg: '（暂无报错原文）' }];
      for (var i = 0; i < ms.length; i++) {
        var it = document.createElement('div'); it.className = 'qpm';
        var mh = document.createElement('div'); mh.className = 'qpmh';
        var mc = document.createElement('span'); mc.className = 'qpmc'; mc.textContent = ms[i].code || '';
        var mt = document.createElement('span'); mt.className = 'qpmt'; mt.textContent = ms[i].t || '';
        mh.appendChild(mc); mh.appendChild(mt); it.appendChild(mh);
        var mm = document.createElement('pre'); mm.className = 'qpmm'; mm.textContent = ms[i].msg || '';
        it.appendChild(mm); bd.appendChild(it);
      }
      qpop.appendChild(bd);
    }
    qpop.classList.toggle('pin', qPin); qpop.hidden = false;
    qPos(el);
  }
  function tab() { var t = new URLSearchParams(location.search).get('tab'); return t === 'recent' || t === 'groups' || t === 'sessions' || t === 'settings' ? t : 'usage'; }
  function auth() {                                   // 网址里自带口令（https://用户:口令@…/…）时浏览器不会把它带给 fetch，这里手动带上；口令是在弹框里输入的就不用管，浏览器自己会带
    var u = location.username, p = location.password;
    if (!u && !p) return {};
    var b = new TextEncoder().encode(decodeURIComponent(u) + ':' + decodeURIComponent(p)), s = '';
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return { headers: { Authorization: 'Basic ' + btoa(s) } };
  }
  function cols() { return pane.querySelectorAll('svg g.x'); }
  function fit() {                                   // 用量 tab：量出两张图例里较高的一张，告诉样式图最多画多高（见 .u 的 --ch）；图例没变时不用重设
    var h = 0, ts = pane.querySelectorAll('table.ut');
    for (var k = 0; k < ts.length; k++) if (ts[k].offsetHeight > h) h = ts[k].offsetHeight;
    if (h && fit.h !== h) { fit.h = h; pane.style.setProperty('--lh', h + 'px'); }
    var q = pane.querySelector('.q'), qh = q ? q.offsetHeight : 0;   // "额度限制"那一块（小标题的外边距算在它的高度里）；不在用量 tab 时没有这一块，留着上次的值
    if (qh && fit.q !== qh) { fit.q = qh; pane.style.setProperty('--qh', qh + 'px'); }
  }
  function applyDrawer() {
    var dr = head.querySelector('#up_drawer'), tg = head.querySelector('#up_tog'), gf = head.querySelector('.gfp');
    if (dr) dr.hidden = !upOpen;
    if (tg) tg.setAttribute('aria-expanded', upOpen ? 'true' : 'false');
    if (gf) gf.open = gfpOpen;
  }
  function show(d) {
    if (d.tab !== tab()) return;
    if (d.build && d.build !== window.__rb) { location.reload(); return; }   // 代理换过版本：整页重载拿新样式新脚本（见 ⑦），只此一次，不会循环
    if (d.refreshS && d.refreshS !== gap) { gap = d.refreshS; tick(); }   // 间隔改了（"设置"里改的）：从现在起按新的间隔重新计时
    err.textContent = ''; pane.classList.remove('loading');
    if (d.head !== last.head) {
      var gfScroll = head.querySelector('.gftw'), gfLeft = gfScroll ? gfScroll.scrollLeft : 0, gfTop = gfScroll ? gfScroll.scrollTop : 0;
      head.innerHTML = d.head; last.head = d.head;
      applyDrawer();
      var gfTable = head.querySelector('.gftw');
      if (gfTable && gfpOpen) { gfTable.scrollLeft = gfLeft; gfTable.scrollTop = gfTop; }
      var gfMark = head.querySelector('.rt-gf') || head.querySelector('.gfp');
      if (gfMark) {
        var gfSt = gfMark.getAttribute('data-gf-state') || '', gfLd = gfMark.getAttribute('data-gf-leader') || '', gfSig = gfSt + ':' + gfLd;
        if (show.gfSig !== undefined && show.gfSig !== gfSig) {
          if (gfSt === 'empty') toast('Go 免费模型池为空', true);
          else if (gfSt === 'ready' && show.gfSt === 'empty') toast('Go 免费模型池已恢复，首选 ' + (gfLd || '无'));
          else if (gfSt === 'ready' && gfLd !== show.gfLd) toast('Go 免费首选变更为 ' + (gfLd || '无'));
        }
        show.gfSig = gfSig; show.gfSt = gfSt; show.gfLd = gfLd;
      }
      if (bsav) bsav.hidden = d.head.indexOf('data-persist="1"') < 0;
    }
    renderRtt();                                      // head 被服务端 HTML 换掉后立刻回填已测到的延迟，避免闪回「…」
    if (d.tabs !== last.tabs) { tabs.innerHTML = d.tabs; last.tabs = d.tabs; }
    if (d.tab === 'settings') {
      if (!pane.querySelector('.set-page')) {
        pane.innerHTML = d.pane; last.pane = d.pane;
        loadSettings();
      }
      return;
    }
    // "会话"tab 的强制模型下拉框正被操作、或者正在写备注/过滤时不换 pane（换了会把打开的下拉框关掉、把写了一半的内容冲掉）；失焦以后下一轮再换（2026-12-16f / 16h）
    if (d.pane !== last.pane && !(document.activeElement && (document.activeElement.tagName === 'SELECT' || document.activeElement.tagName === 'INPUT') && pane.contains(document.activeElement))) {
      pane.innerHTML = d.pane; last.pane = d.pane;
      var c = cols(); if (hov >= 0 && c[hov]) c[hov].classList.add('hov');
      fit();
      applyFilter();
      if (qpop && !qpop.hidden && qId) {
        var qis = pane.querySelectorAll('[data-qid]'), hit = null;
        for (var j = 0; j < qis.length; j++) if (qis[j].getAttribute('data-qid') === qId) { hit = qis[j]; break; }
        if (hit) qOpen(hit, qPin, true); else qClose();
      }
    }
  }
  var rttAvg = null, rttSamples = [], rttAt = 0, rttBusy = false;
  function renderRtt() {
    var b = document.getElementById('rttv'), pill = document.getElementById('rttpill');
    if (!b) return;
    b.textContent = rttAvg == null ? '…' : Math.round(rttAvg) + ' ms';
    if (pill) {
      var tip = '浏览器到 relay-hub 服务端的平均往返延迟（RTT）：每次刷新后测 1 次热身 + 3 次正式取样求平均（复用已建立连接，不含 TCP/TLS 握手），不做实时轮询。';
      if (rttSamples.length) tip += ' 本次样本 ' + rttSamples.join(' / ') + ' ms' + (rttAt ? '（测于 ' + new Date(rttAt).toTimeString().slice(0, 8) + '）' : '') + '。';
      tip += ' Claude CLI 走同一入口时网络往返延迟可参考此值。';
      pill.title = tip;
    }
  }
  function measureRtt() {
    if (rttBusy || document.hidden) return;
    rttBusy = true;
    var samples = [], seq = 0;
    function step(i) {                                 // i = 0 热身建连，1..3 正式取样；失败样本丢弃，不拉低均值
      if (i >= 4) {
        rttBusy = false;
        if (samples.length) {
          var sum = 0;
          for (var k = 0; k < samples.length; k++) sum += samples[k];
          rttAvg = sum / samples.length;
          rttSamples = samples.map(function (x) { return Math.round(x); });
          rttAt = Date.now();
        }
        renderRtt();
        return;
      }
      var t0 = performance.now();
      fetch(location.origin + location.pathname + '?ping=1&_=' + (++seq) + '.' + Date.now(), Object.assign({ cache: 'no-store' }, auth()))
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
        .then(function () { if (i > 0) samples.push(performance.now() - t0); step(i + 1); }, function () { step(i + 1); });
    }
    step(0);
  }
  function tick() { clearTimeout(timer); timer = setTimeout(load, gap * 1000); }
  function load() {
    tick();
    if (busy || document.hidden) return;
    busy = true;
    var ac = new AbortController(), kill = setTimeout(function () { ac.abort(); }, 15000);
    fetch(location.origin + location.pathname + '?ajax=1&tab=' + tab(), Object.assign({ cache: 'no-store', signal: ac.signal }, auth()))   // 网址取"协议 + 主机 + 路径"，不带口令（fetch 不收带口令的网址）
      .then(function (r) { if (!r.ok) { var er = new Error('HTTP ' + r.status); er.status = r.status; throw er; } return r.json(); })
      .then(show)
      .catch(function (e) {
        err.textContent = '';
        if (e.status === 401) {                                   // 口令换了或不对：fetch 不会弹出口令框，得重新打开页面
          err.appendChild(document.createTextNode('口令不对或已经换过：'));
          var a = document.createElement('a'); a.href = location.href; a.textContent = '重新打开页面';
          err.appendChild(a);
        } else err.appendChild(document.createTextNode('刷新失败（' + e.message + '），' + gap + ' 秒后重试'));
        pane.classList.remove('loading');
      })
      .then(function () { clearTimeout(kill); busy = false; measureRtt(); });
  }
  tabs.addEventListener('click', function (e) {
    var a = e.target.closest('a[href^="?tab="]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault(); hov = -1; qClose(); err.textContent = ''; pane.classList.add('loading');
    history.pushState(null, '', a.getAttribute('href')); load();
  });
  window.addEventListener('popstate', function () { hov = -1; qClose(); pane.classList.add('loading'); load(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
  pane.addEventListener('mousemove', function (e) {
    var g = e.target.closest('svg g.x'), c = cols(), i = g ? Array.prototype.indexOf.call(c, g) : -1;
    if (i === hov) return;
    hov = i;
    for (var k = 0; k < c.length; k++) c[k].classList.remove('hov');
    if (i >= 0) c[i].classList.add('hov');
  });
  pane.addEventListener('mouseleave', function () { hov = -1; var c = cols(); for (var k = 0; k < c.length; k++) c[k].classList.remove('hov'); });
  pane.addEventListener('mouseover', function (e) {
    var qi = e.target.closest('.qi'); if (!qi) return;
    clearTimeout(qHide);
    if (!qPin && (qpop.hidden || qi.getAttribute('data-qid') !== qId)) qOpen(qi, false, false);
  });
  pane.addEventListener('mouseout', function (e) {
    if (qPin || !qpop || qpop.hidden) return;
    var qi = e.target.closest('.qi'), to = e.relatedTarget;
    if (!qi || (to && (qpop.contains(to) || (to.closest && to.closest('.qi') === qi)))) return;
    clearTimeout(qHide); qHide = setTimeout(function () { if (!qPin) qClose(); }, 180);
  });
  pane.addEventListener('click', function (e) {
    var fc = e.target.closest('.flt button.fc');
    if (fc) { var box = fc.closest('.flt'); if (box && fltState[box.getAttribute('data-for')]) { fltState[box.getAttribute('data-for')].m = fc.getAttribute('data-f') || 'all'; applyFilter(); } return; }
    var sidEl = e.target.closest('code.sid');
    if (sidEl && !(window.getSelection && String(window.getSelection()))) { var cv = sidEl.getAttribute('data-copy') || sidEl.textContent; copyText(cv, (sidEl.getAttribute('data-copy') ? '已复制会话 ID ' : '已复制会话摘要 ') + cv); return; }
    var nb = e.target.closest('button.nb');             // "会话"tab 的 ✎：写会话备注（2026-12-16h）
    if (nb) { e.stopPropagation(); clearTimeout(qHide); noteEdit(nb.closest('td.nc')); return; }
    var qi = e.target.closest('.qi,tr.r[data-q]'); if (!qi) return;
    e.stopPropagation(); clearTimeout(qHide);
    var id = qi.getAttribute('data-qid') || '';
    if (qPin && qId === id && !qpop.hidden) qClose(); else qOpen(qi, true, false);
  });
  pane.addEventListener('input', function (e) {
    var fs = e.target.closest('.flt input.fs');
    if (!fs) return;
    var box = fs.closest('.flt');
    if (box && fltState[box.getAttribute('data-for')]) { fltState[box.getAttribute('data-for')].q = fs.value; applyFilter(); }
  });
  var ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  function effortsForAs(tbl, asVal) {
    if (!tbl || !asVal) return ALL_EFFORTS.slice();
    try {
      var map = JSON.parse(tbl.getAttribute('data-efmap') || '{}');
      var list = map && map[asVal];
      if (Array.isArray(list) && list.length) return list.slice();
    } catch (ex) { /* ignore */ }
    return ALL_EFFORTS.slice();
  }
  function mapEffortJs(eff, list) {
    if (!eff) return '';
    var idx = ALL_EFFORTS.indexOf(eff);
    if (idx < 0) return '';
    if (!Array.isArray(list) || !list.length) return eff;
    if (list.indexOf(eff) >= 0) return eff;
    var best = '', bestDist = 99, bestIdx = -1;
    for (var i = 0; i < list.length; i++) {
      var ci = ALL_EFFORTS.indexOf(list[i]);
      if (ci < 0) continue;
      var d = Math.abs(ci - idx);
      if (d < bestDist || (d === bestDist && ci > bestIdx)) { best = list[i]; bestDist = d; bestIdx = ci; }
    }
    return best;
  }
  function syncEffortSelect(fe, list, selected) {
    if (!fe) return;
    var arr = Array.isArray(list) && list.length ? list : ALL_EFFORTS;
    fe.textContent = '';
    var opt0 = document.createElement('option'); opt0.value = ''; opt0.textContent = '思考跟随';
    fe.appendChild(opt0);
    for (var i = 0; i < arr.length; i++) {
      var o = document.createElement('option'); o.value = arr[i]; o.textContent = '思考 ' + arr[i];
      fe.appendChild(o);
    }
    fe.value = selected || '';
    fe.classList.toggle('on', !!fe.value);
  }
  pane.addEventListener('change', function (e) {       // "会话"tab 的并发优先级（2026-12-24d）、强制模型 / 强制思考级别（2026-12-16f / 22c / 25c）
    var sp = e.target.closest('select.sp');
    if (sp) {
      sp.disabled = true;
      post('?priority=1', { session: sp.getAttribute('data-sid'), priority: Number(sp.value) })
        .then(function () { err.textContent = ''; if (sp.blur) sp.blur(); load(); })
        .catch(function (e2) { sp.disabled = false; err.textContent = ''; err.appendChild(document.createTextNode('优先级没设置上（' + e2.message + '），下一轮刷新会改回去')); });
      return;
    }
    var s = e.target.closest('select.fm,select.fe,select.ff,select.fi');
    if (!s) return;
    var box = s.closest('.fwrap') || s.parentNode, tbl = s.closest('table.ts'), fm = box ? box.querySelector('select.fm') : null, fe = box ? box.querySelector('select.fe') : null, ff = box ? box.querySelector('select.ff') : null, fi = box ? box.querySelector('select.fi') : null;
    var model = fm ? fm.value : '', effort = fe ? fe.value : '', fallback = ff ? ff.value !== '0' : true, immediate = fi ? fi.value === '1' : false;
    if (s.classList.contains('fe') && !model && effort) {   // 没选强制模型时不能单选思考级别：本地退回「思考跟随」并提示，不发请求
      s.value = ''; err.textContent = ''; err.appendChild(document.createTextNode('先选一个强制模型，再选思考级别')); return;
    }
    if (s.classList.contains('ff') && !model) {             // 没选强制模型时不能单设是否兜底
      s.value = '1'; err.textContent = ''; err.appendChild(document.createTextNode('先选一个强制模型，再设置是否兜底')); return;
    }
    if (s.classList.contains('fi') && !model) {             // 没选强制模型时不能单设切换时机
      s.value = '0'; err.textContent = ''; err.appendChild(document.createTextNode('先选一个强制模型，再设置切换时机')); return;
    }
    var prevEffort = effort;
    if (!model) {                                           // 选回「跟随规则」取消模型时，思考级别、兜底与切换时机一起复位
      effort = ''; fallback = true; immediate = false;
      syncEffortSelect(fe, ALL_EFFORTS, '');
    } else {
      var allowedEff = effortsForAs(tbl, model);
      if (s.classList.contains('fm') || (effort && allowedEff.indexOf(effort) < 0)) {
        effort = mapEffortJs(effort, allowedEff);
        syncEffortSelect(fe, allowedEff, effort);
      }
      if (s.classList.contains('fm') && !s.classList.contains('on')) { fallback = true; immediate = false; }
    }
    s.disabled = true;
    post('?force=1', { session: s.getAttribute('data-sid'), model: model, effort: effort, fallback: fallback, immediate: immediate })
      .then(function () {
        err.textContent = '';
        if (prevEffort && effort && prevEffort !== effort) toast('已按模型支持调整思考：' + prevEffort + ' → ' + effort);
        if (s.blur) s.blur();
        load();
      })
      .catch(function (e2) { s.disabled = false; err.textContent = ''; err.appendChild(document.createTextNode('强制模型没设置上（' + e2.message + '），下一轮刷新会改回去')); });
  });
  pane.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var qi = e.target.closest('.qi,tr.r[data-q]'); if (!qi) return;
    e.preventDefault(); clearTimeout(qHide);
    var id = qi.getAttribute('data-qid') || '';
    if (qPin && qId === id && !qpop.hidden) qClose(); else qOpen(qi, true, false);
  });
  if (qpop) {
    qpop.addEventListener('mouseenter', function () { clearTimeout(qHide); });
    qpop.addEventListener('mouseleave', function (e) {
      if (qPin) return;
      var to = e.relatedTarget; if (to && to.closest && to.closest('.qi')) return;
      clearTimeout(qHide); qHide = setTimeout(function () { if (!qPin) qClose(); }, 180);
    });
    qpop.addEventListener('click', function (e) {
      if (e.target.closest('.qpx')) { qClose(); return; }
      if (e.target.closest('.qpc')) {
        try {
          var d = JSON.parse(qRaw), ms = (d.msgs || []).map(function (m) { return (m.code ? m.code + ' ' : '') + (m.t || '') + '\n' + (m.msg || ''); }).join('\n---\n');
          copyText((d.head ? d.head + '\n' : '') + ms, '已复制报错原文');
        } catch (ex) { toast('复制失败', true); }
      }
    });
  }
  document.addEventListener('click', function (e) {
    if (qpop && !qpop.hidden && !qpop.contains(e.target) && !(e.target.closest && e.target.closest('.qi,tr.r[data-q]'))) qClose();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && qpop && !qpop.hidden) qClose(); });
  function el(id) { return document.getElementById(id); }
  function post(path, body) {                           // 页面上的写操作（强制模型、会话备注、设置）共用的 POST：发 JSON、收 JSON；代理说没成功就带着它给的说明抛错
    var ah = auth();
    return fetch(location.origin + location.pathname + path, Object.assign({ method: 'POST' }, ah, { headers: Object.assign({ 'Content-Type': 'application/json' }, ah.headers || {}), body: JSON.stringify(body) }))
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); });
  }
  function say(text, cls) {                             // 设置对话框底栏的那一行字：ok = 绿色（存好了）、bad = 红色（没保存）、其它 = 灰色
    var m = el('s_msg');
    if (m) { m.textContent = text || ''; m.className = 'dmsg' + (cls ? ' ' + cls : ''); }
  }
  function noteEdit(cell) {                             // "会话"tab：点 ✎ → 把会话摘要那一格换成输入框。回车保存（POST ?note=1），Esc / 点到别处还原
    if (!cell || cell.__orig) return;
    var id = cell.getAttribute('data-sid'), inp = document.createElement('input');
    cell.__orig = cell.innerHTML;
    cell.innerHTML = '';
    inp.className = 'ni'; inp.maxLength = 40; inp.value = cell.getAttribute('data-note') || ''; inp.placeholder = '写备注：回车保存，Esc 取消'; inp.setAttribute('aria-label', '会话 ' + id + ' 的备注');
    cell.appendChild(inp);
    inp.focus();
    try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) { /* 不支持就算了 */ }
    var undo = function () { if (cell.__orig) { cell.innerHTML = cell.__orig; cell.__orig = ''; } };   // 还原：把原来的内容放回去（不重新取数：内容和上次一样时 pane 不会换）
    inp.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); undo(); return; }
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      var text = inp.value.trim();
      inp.disabled = true;
      post('?note=1', { session: id, note: text })
        .then(function () { err.textContent = ''; last.pane = ''; load(); })   // 存好了：下一轮一定换 pane（内容和刚才的一样时原本不换，输入框会留着）
        .catch(function (e2) { undo(); noteEdit(cell); var i2 = cell.querySelector('input'); if (i2) i2.value = text; err.textContent = ''; err.appendChild(document.createTextNode('备注没存上（' + e2.message + '）')); });
    });
    inp.addEventListener('blur', function () { setTimeout(function () { if (!inp.disabled) undo(); }, 150); });   // 点到别处：没在保存就收起（回车以后正在保存的不收，等刷新把这一格换掉）
  }
  var syncingFb = false, setTab = 'res';
  function applySetTab(tab) {
    setTab = tab || 'res';
    var navs = pane.querySelectorAll('.set-nav button[data-tab]');
    for (var i = 0; i < navs.length; i++) {
      var on = navs[i].getAttribute('data-tab') === setTab;
      navs[i].classList.toggle('on', on);
      navs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    var panes = pane.querySelectorAll('.set-pane[data-tab]');
    for (var j = 0; j < panes.length; j++) {
      panes[j].hidden = panes[j].getAttribute('data-tab') !== setTab;
    }
  }
  function parseRefJs(s) {
    var t = String(s || '').trim(), effort = '';
    var hash = t.lastIndexOf('#');
    if (hash > 0 && hash < t.length - 1) { effort = t.slice(hash + 1).trim().toLowerCase(); t = t.slice(0, hash).trim(); }
    var at = t.lastIndexOf('@');
    if (at > 0 && at < t.length - 1) return { model: t.slice(0, at).trim(), provider: t.slice(at + 1).trim(), effort: effort };
    return { model: t, provider: '', effort: effort };
  }
  function formatRefJs(m, p, ef) { return m + (p ? '@' + p : '') + (ef ? '#' + ef : ''); }
  var COLLAPSE_STORE_KEY = 'relay_hub_up_collapsed';
  var collapsedUps = (function () {
    try {
      var raw = localStorage.getItem(COLLAPSE_STORE_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  })();
  function saveCollapsedUps() {
    try { localStorage.setItem(COLLAPSE_STORE_KEY, JSON.stringify(collapsedUps)); } catch (e) {}
  }
  function makeEffortSelect(cls, val, label) {
    var sel = document.createElement('select'); sel.className = cls; sel.setAttribute('aria-label', label || '思考级别');
    [['', '思考跟随'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']].forEach(function (pair) {
      var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; if ((val || '') === pair[0]) o.selected = true; sel.appendChild(o);
    });
    return sel;
  }
  function makeProvSelect(cls, val, allowAuto, autoLabel) {
    var sel = document.createElement('select'); sel.className = cls;
    if (allowAuto) {
      var a = document.createElement('option'); a.value = ''; a.textContent = autoLabel || '自动'; sel.appendChild(a);
    }
    var list = (set && set.providers) || [{ id: 'new-api', label: 'New API' }, { id: 'opencode', label: 'OpenCode' }];
    for (var i = 0; i < list.length; i++) {
      var o = document.createElement('option'); o.value = list[i].id; o.textContent = list[i].label || list[i].id;
      if (val === list[i].id) o.selected = true;
      sel.appendChild(o);
    }
    if (val && !list.some(function (x) { return x.id === val; })) {
      var extra = document.createElement('option'); extra.value = val; extra.textContent = val; extra.selected = true; sel.appendChild(extra);
    }
    return sel;
  }
  function providersForModelJs(model) {
    var m = String(model || '').trim().toLowerCase(), map = (set && set.modelsByProvider) || {}, out = [];
    if (!m || m === '*') return out;
    var keys = Object.keys(map);
    for (var i = 0; i < keys.length; i++) {
      var list = map[keys[i]] || [];
      for (var j = 0; j < list.length; j++) {
        if (String(list[j]).toLowerCase() === m) { out.push(keys[i]); break; }
      }
    }
    return out;
  }
  function populateModelSelect(sel, provId, currentVal, opts) {
    var o = opts || {}, allowWild = !!o.allowWildcard, allowFree = !!o.allowGoFree;
    var map = (set && set.modelsByProvider) || {};
    var provs = (set && set.providers) || [{ id: 'new-api', label: 'New API' }, { id: 'opencode', label: 'OpenCode' }];
    var labelOf = function (id) { for (var k = 0; k < provs.length; k++) if (provs[k].id === id) return provs[k].label || id; return id; };
    var cur = String(currentVal || '').trim(), curLc = cur.toLowerCase(), matched = '';
    sel.innerHTML = '';
    var ph = document.createElement('option'); ph.value = ''; ph.textContent = '选择模型…'; sel.appendChild(ph);
    if (allowWild) {
      var w = document.createElement('option'); w.value = '*'; w.textContent = '*（全部模型）';
      if (cur === '*') matched = '*';
      sel.appendChild(w);
    }
    var addOpt = function (parent, val) {
      var op = document.createElement('option'); op.value = val; op.textContent = val;
      if (!matched && cur && val.toLowerCase() === curLc) matched = val;
      parent.appendChild(op);
    };
    if (provId) {
      var list = map[provId] || [];
      for (var i = 0; i < list.length; i++) {
        if (!allowFree && list[i] === 'go-free') continue;
        addOpt(sel, list[i]);
      }
    } else {
      var seenAll = {};
      for (var pi = 0; pi < provs.length; pi++) {
        var pid = provs[pi].id, plist = map[pid] || [], grp = null;
        for (var j = 0; j < plist.length; j++) {
          var id = plist[j];
          if (!allowFree && id === 'go-free') continue;
          if (!grp) { grp = document.createElement('optgroup'); grp.label = labelOf(pid); sel.appendChild(grp); }
          addOpt(grp, id);
          seenAll[id.toLowerCase()] = 1;
        }
      }
      var extraKeys = Object.keys(map);
      for (var ei = 0; ei < extraKeys.length; ei++) {
        var epid = extraKeys[ei];
        if (provs.some(function (x) { return x.id === epid; })) continue;
        var elist = map[epid] || [], egrp = null;
        for (var ej = 0; ej < elist.length; ej++) {
          var eid = elist[ej];
          if (!allowFree && eid === 'go-free') continue;
          if (!egrp) { egrp = document.createElement('optgroup'); egrp.label = epid; sel.appendChild(egrp); }
          addOpt(egrp, eid);
        }
      }
    }
    if (cur && !matched) {
      var cust = document.createElement('option'); cust.value = cur; cust.textContent = cur;
      sel.appendChild(cust);
      matched = cur;
    }
    sel.value = matched;
  }
  function makeModelSelect(cls, provId, val, opts) {
    var sel = document.createElement('select'); sel.className = 'm-sel ' + cls;
    sel.setAttribute('aria-label', (opts && opts.label) || '模型');
    populateModelSelect(sel, provId, val, opts);
    return sel;
  }
  function linkModelPair(provSel, modelSel, sourceIsProv, opts) {
    if (!provSel || !modelSel) return;
    if (sourceIsProv) {
      populateModelSelect(modelSel, provSel.value || '', modelSel.value || '', opts);
      return;
    }
    var m = modelSel.value || '';
    if (m && m !== '*' && !provSel.value) {
      var provs = providersForModelJs(m);
      if (provs.length === 1) {
        provSel.value = provs[0];
        populateModelSelect(modelSel, provs[0], m, opts);
      }
    }
  }
  function makeFbDstChip(rawRef) {
    var ref = parseRefJs(rawRef);
    var chip = document.createElement('span'); chip.className = 'm-chip fb-chip';
    chip.appendChild(makeProvSelect('fb-dst-p', ref.provider, true, '自动'));
    chip.appendChild(makeModelSelect('fb-dst-m', ref.provider, ref.model, { allowWildcard: false, allowGoFree: true, label: '兜底目标模型' }));
    chip.appendChild(makeEffortSelect('fb-dst-e', ref.effort, '兜底目标思考级别'));
    var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'fb-chip-del'; rm.title = '移除该级'; rm.textContent = '×';
    chip.appendChild(rm);
    return chip;
  }
  function makeFbRow(src, dstList) {
    var sRef = parseRefJs(src);
    var row = document.createElement('div'); row.className = 'fbr2 m-card';
    var flow = document.createElement('div'); flow.className = 'm-flow';
    var left = document.createElement('div'); left.className = 'm-chip fb-side';
    left.appendChild(makeProvSelect('fb-src-p', sRef.provider, true, '自动'));
    left.appendChild(makeModelSelect('fb-src-m', sRef.provider, sRef.model, { allowWildcard: false, allowGoFree: true, label: '兜底源模型' }));
    var ar = document.createElement('span'); ar.className = 'fb-ar'; ar.textContent = '→';
    var right = document.createElement('div'); right.className = 'fb-targets';
    var arr = Array.isArray(dstList) && dstList.length ? dstList : [''];
    for (var i = 0; i < arr.length; i++) right.appendChild(makeFbDstChip(arr[i]));
    var acts = document.createElement('div'); acts.className = 'm-acts';
    var addT = document.createElement('button'); addT.type = 'button'; addT.className = 'dbtn ghost mini fb-dst-add'; addT.textContent = '+ 级';
    var del = document.createElement('button'); del.type = 'button'; del.className = 'dbtn ghost mini fb-del'; del.textContent = '删除';
    acts.appendChild(addT); acts.appendChild(del);
    flow.appendChild(left); flow.appendChild(ar); flow.appendChild(right); flow.appendChild(acts);
    row.appendChild(flow);
    return row;
  }
  function fillFallbacks(fb) {
    var box = el('s_fb_list'); if (!box) return;
    box.innerHTML = '';
    var src = fb && typeof fb === 'object' && !Array.isArray(fb) ? fb : {};
    var keys = Object.keys(src);
    if (!keys.length) {
      var empty = document.createElement('div'); empty.className = 'dim'; empty.textContent = '暂无兜底规则（点击右上角“+ 添加规则”）';
      box.appendChild(empty);
      return;
    }
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i], v = src[k];
      var dsts = Array.isArray(v) ? v : (typeof v === 'string' && v ? [v] : ['']);
      box.appendChild(makeFbRow(k, dsts));
    }
  }
  function syncFallbacksToJson() {
    var editor = el('s_json'), box = el('s_fb_list'); if (!editor || !box) return;
    try {
      var draft = JSON.parse(editor.value);
      if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw Error();
      var rows = box.querySelectorAll('.fbr2'), nextFb = {};
      for (var i = 0; i < rows.length; i++) {
        var sp = rows[i].querySelector('.fb-src-p').value || '';
        var sm = (rows[i].querySelector('.fb-src-m').value || '').trim();
        if (!sm) continue;
        var chips = rows[i].querySelectorAll('.fb-chip'), dsts = [];
        for (var j = 0; j < chips.length; j++) {
          var dp = chips[j].querySelector('.fb-dst-p').value || '';
          var dm = (chips[j].querySelector('.fb-dst-m').value || '').trim();
          var de = chips[j].querySelector('.fb-dst-e') ? (chips[j].querySelector('.fb-dst-e').value || '') : '';
          if (dm) dsts.push(formatRefJs(dm, dp, de));
        }
        nextFb[formatRefJs(sm, sp)] = dsts;
      }
      draft.fallbacks = nextFb;
      syncingFb = true;
      editor.value = JSON.stringify(draft, null, 2);
      syncingFb = false;
      say('模型兜底修改将在保存后立即热生效', '');
    } catch (e) {
      syncingFb = false;
      say('请先修正路由配置中的 JSON 格式', 'bad');
    }
  }
  function makeWinRow(w) {
    var wi = w || { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:59' };
    var row = document.createElement('div'); row.className = 'win-row';
    row.appendChild(makeWdBar(wi.days));
    var tm = document.createElement('span'); tm.className = 'fld';
    var fi = document.createElement('input'); fi.type = 'time'; fi.step = 60; fi.className = 'win-from'; fi.value = wi.from || '09:00';
    var ti = document.createElement('input'); ti.type = 'time'; ti.step = 60; ti.className = 'win-to'; ti.value = wi.to || '17:59';
    tm.appendChild(document.createTextNode('从 ')); tm.appendChild(fi); tm.appendChild(document.createTextNode(' 到 ')); tm.appendChild(ti);
    var del = document.createElement('button'); del.type = 'button'; del.className = 'fb-chip-del win-del'; del.title = '移除该时段'; del.textContent = '×';
    row.appendChild(tm); row.appendChild(del);
    return row;
  }
  function makeWinList(windows) {
    var box = document.createElement('div'); box.className = 'win-list';
    var rows = document.createElement('div'); rows.className = 'win-rows';
    var arr = Array.isArray(windows) && windows.length ? windows : [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:59' }];
    for (var i = 0; i < arr.length; i++) rows.appendChild(makeWinRow(arr[i]));
    var add = document.createElement('button'); add.type = 'button'; add.className = 'dbtn ghost mini win-add'; add.textContent = '+ 加一段';
    box.appendChild(rows); box.appendChild(add);
    return box;
  }
  function readWinList(box) {
    if (!box) return [];
    var rows = box.querySelectorAll('.win-row'), out = [];
    for (var i = 0; i < rows.length; i++) {
      out.push({
        days: readWdBar(rows[i].querySelector('.wd-bar')),
        from: rows[i].querySelector('.win-from').value || '00:00',
        to: rows[i].querySelector('.win-to').value || '23:59',
      });
    }
    return out;
  }
  function makeSchedToggle(sc, kind, extraClass) {
    var has = !!(sc && Array.isArray(sc.windows) && sc.windows.length);
    var wrap = document.createElement('div'); wrap.className = 'rc-sched' + (extraClass ? ' ' + extraClass : '') + (has && !sc.enabled ? ' draft' : '');
    var addBtn = document.createElement('button'); addBtn.type = 'button'; addBtn.className = 'dbtn ghost mini rc-add'; addBtn.textContent = '+ 时段'; addBtn.hidden = has;
    var body = document.createElement('div'); body.className = 'rc-body'; body.hidden = !has;
    var head = document.createElement('div'); head.className = 'rc-head';
    var lbl = document.createElement('label'); lbl.className = 'chk rc-en';
    var chk = document.createElement('input'); chk.type = 'checkbox'; chk.className = 'rc-chk'; chk.setAttribute('data-kind', kind); chk.checked = has ? !!sc.enabled : true;
    lbl.appendChild(chk); lbl.appendChild(document.createTextNode('启用限时'));
    var clr = document.createElement('button'); clr.type = 'button'; clr.className = 'dbtn ghost mini rc-clear'; clr.textContent = '清空';
    head.appendChild(lbl); head.appendChild(clr);
    body.appendChild(head);
    body.appendChild(makeWinList(has ? sc.windows : null));
    wrap.appendChild(addBtn); wrap.appendChild(body);
    return wrap;
  }
  function readSchedToggle(elWrap) {
    if (!elWrap) return null;
    var body = elWrap.querySelector('.rc-body');
    if (!body || body.hidden) return null;
    var chk = elWrap.querySelector('.rc-chk');
    var wins = readWinList(elWrap.querySelector('.win-list'));
    if (!wins.length) return null;
    return { enabled: !!(chk && chk.checked), windows: wins };
  }
  function fillResources(tree) {
    var box = el('s_resources'); if (!box) return;
    box.innerHTML = '';
    if (!Array.isArray(tree) || !tree.length) {
      var empty = document.createElement('div'); empty.className = 'dim'; empty.textContent = '暂无上游资源';
      box.appendChild(empty);
      return;
    }
    for (var ui = 0; ui < tree.length; ui++) {
      var u = tree[ui], groups = u.groups || [], totalK = 0, activeK = 0, activeG = 0;
      for (var gi0 = 0; gi0 < groups.length; gi0++) { totalK += groups[gi0].totalKeys || 0; activeK += groups[gi0].activeKeys || 0; if (groups[gi0].active) activeG++; }
      var isCollapsed = Object.prototype.hasOwnProperty.call(collapsedUps, u.upstream) ? !!collapsedUps[u.upstream] : true;
      var card = document.createElement('div'); card.className = 'res-up' + (u.active ? '' : ' off') + (isCollapsed ? ' collapsed' : '');
      card.setAttribute('data-up', u.upstream); card.setAttribute('data-primary', u.isPrimary && u.hasPoolFile ? '1' : '0');
      var uh = document.createElement('div'); uh.className = 'res-up-h';
      var tog = document.createElement('button'); tog.type = 'button'; tog.className = 'res-tog'; tog.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true'); tog.title = isCollapsed ? '展开该上游' : '收起该上游'; tog.textContent = isCollapsed ? '▸' : '▾';
      var ub = document.createElement('span'); ub.className = 'provider' + (u.isPrimary ? '' : ' alt'); ub.textContent = u.label || u.upstream;
      var sum = document.createElement('span'); sum.className = 'res-sum'; sum.textContent = activeG + '/' + groups.length + ' 组 · ' + activeK + '/' + totalK + ' 把 Key';
      var ust = document.createElement('span'); ust.className = 'ks-st' + (u.active ? ' ok' : ' bad'); ust.textContent = u.active ? '生效中' : (u.weight === 0 ? '已暂停 · 权重 0' : '未在时段 · 权重 0');
      var uwL = document.createElement('label'); uwL.className = 'fld'; uwL.appendChild(document.createTextNode('上游权重 '));
      var uw = document.createElement('input'); uw.type = 'number'; uw.min = 0; uw.max = 1000; uw.step = 1; uw.className = 'res-uw'; uw.placeholder = '1'; uw.value = u.weight === null || u.weight === undefined ? '' : u.weight;
      uwL.appendChild(uw);
      uh.appendChild(tog); uh.appendChild(ub); uh.appendChild(sum); uh.appendChild(ust); uh.appendChild(uwL);
      card.appendChild(uh);
      card.appendChild(makeSchedToggle(u.schedule, 'up', 'res-up-sc'));

      var gBox = document.createElement('div'); gBox.className = 'res-groups';
      for (var gi = 0; gi < groups.length; gi++) {
        var g = groups[gi];
        var gWrap = document.createElement('div'); gWrap.className = 'res-g' + (g.active ? '' : ' off');
        gWrap.setAttribute('data-g', g.group);
        var gh = document.createElement('div'); gh.className = 'res-g-h';
        var gb = document.createElement('span'); gb.className = 'g'; gb.style.background = g.color || '#334155'; gb.textContent = g.group;
        var gn = document.createElement('span'); gn.className = 'dim'; gn.textContent = g.totalKeys ? g.activeKeys + '/' + g.totalKeys + ' 把生效' : '无 key';
        var gNoteL = document.createElement('label'); gNoteL.className = 'fld res-gn-lbl';
        gNoteL.appendChild(document.createTextNode('备注 '));
        var gNote = document.createElement('input');
        gNote.type = 'text'; gNote.maxLength = 20; gNote.className = 'res-gn';
        gNote.placeholder = '备注'; gNote.value = g.note || '';
        gNote.setAttribute('aria-label', '组 ' + g.group + ' 的备注');
        gNoteL.appendChild(gNote);
        var gwL = document.createElement('label'); gwL.className = 'fld'; gwL.appendChild(document.createTextNode('组权重 '));
        var gw = document.createElement('input'); gw.type = 'number'; gw.min = 0; gw.max = 1000; gw.step = 1; gw.className = 'res-gw'; gw.placeholder = '1'; gw.value = g.weight === null || g.weight === undefined ? '' : g.weight;
        gwL.appendChild(gw);
        var gsh = document.createElement('span'); gsh.className = 'gsh'; gsh.textContent = g.weight === 0 ? '0% · 暂停' : !g.active ? '0% · 未在时段' : g.share + '%';
        gh.appendChild(gb); gh.appendChild(gn); gh.appendChild(gNoteL); gh.appendChild(gwL); gh.appendChild(gsh);
        gh.appendChild(makeSchedToggle(g.schedule, 'grp', 'res-g-sc'));
        gWrap.appendChild(gh);

        var keys = g.keys || [];
        if (keys.length) {
          var kBox = document.createElement('div'); kBox.className = 'res-keys';
          for (var ki = 0; ki < keys.length; ki++) {
            var k = keys[ki];
            var kr = document.createElement('div'); kr.className = 'res-k' + (k.active ? '' : ' off');
            kr.setAttribute('data-ref', k.keyRef);
            var kl = document.createElement('span'); kl.className = 'ks-lbl'; kl.textContent = k.label + (k.account ? ' · ' + k.account : '') + (k.relayGroup ? ' · ' + k.relayGroup : '');
            var kst = document.createElement('span'); kst.className = 'ks-st' + (k.active ? ' ok' : ' bad'); kst.textContent = k.active ? '生效' : (k.weightOverride === 0 ? '权重 0' : '未生效');
            var kwL = document.createElement('label'); kwL.className = 'fld'; kwL.appendChild(document.createTextNode('权重 '));
            var kw = document.createElement('input'); kw.type = 'number'; kw.min = 0; kw.max = 1000; kw.step = 1; kw.className = 'res-kw'; kw.placeholder = k.poolWeight > 0 ? String(k.poolWeight) : '默认'; kw.value = k.weightOverride === null || k.weightOverride === undefined ? '' : k.weightOverride;
            kwL.appendChild(kw);
            kr.appendChild(kl); kr.appendChild(kst); kr.appendChild(kwL);
            kr.appendChild(makeSchedToggle(k.schedule, 'key', 'res-k-sc'));
            kBox.appendChild(kr);
          }
          gWrap.appendChild(kBox);
        }
        gBox.appendChild(gWrap);
      }
      card.appendChild(gBox);
      box.appendChild(card);
    }
  }
  function makeWdBar(days) {
    var order = [1, 2, 3, 4, 5, 6, 0], names = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 0: '日' };
    var active = {};
    var arr = Array.isArray(days) && days.length ? days : order;
    for (var i = 0; i < arr.length; i++) active[arr[i]] = 1;
    var wrap = document.createElement('div'); wrap.className = 'wd-bar';
    for (var j = 0; j < order.length; j++) {
      var d = order[j], btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'wd-btn' + (active[d] ? ' on' : '');
      btn.setAttribute('data-d', String(d)); btn.setAttribute('aria-pressed', active[d] ? 'true' : 'false');
      btn.textContent = names[d];
      wrap.appendChild(btn);
    }
    return wrap;
  }
  function readWdBar(bar) {
    if (!bar) return [1, 2, 3, 4, 5, 6, 0];
    var btns = bar.querySelectorAll('.wd-btn.on'), out = [];
    for (var i = 0; i < btns.length; i++) out.push(Number(btns[i].getAttribute('data-d')));
    return out;
  }
  function fillKeySchedules(list) {
    var box = el('s_key_scheds'); if (!box) return;
    box.innerHTML = '';
    if (!Array.isArray(list) || !list.length) {
      var empty = document.createElement('div'); empty.className = 'dim'; empty.textContent = '暂无可配置的 key';
      box.appendChild(empty);
      return;
    }
    for (var i = 0; i < list.length; i++) {
      var item = list[i], sc = item.schedule || { enabled: false, days: [1, 2, 3, 4, 5, 6, 0], from: '00:00', to: '23:59' };
      var row = document.createElement('div'); row.className = 'ks-row' + (item.active ? '' : ' off');
      row.setAttribute('data-ref', item.keyRef);
      var top = document.createElement('div'); top.className = 'ks-top';
      var up = document.createElement('span'); up.className = 'provider' + (item.upstream === 'new-api' ? '' : ' alt'); up.textContent = item.upstreamLabel || item.upstream;
      var gr = document.createElement('span'); gr.className = 'ks-g'; gr.textContent = item.group + (item.note ? ' · ' + item.note : '');
      var kl = document.createElement('span'); kl.className = 'ks-lbl'; kl.textContent = item.label + (item.account ? ' · ' + item.account : '');
      var st = document.createElement('span'); st.className = 'ks-st' + (item.active ? ' ok' : ' bad'); st.textContent = item.active ? '生效中' : '未生效 · 权重 0';
      var chkLbl = document.createElement('label'); chkLbl.className = 'chk ks-en';
      var chk = document.createElement('input'); chk.type = 'checkbox'; chk.className = 'ks-chk'; chk.checked = !!sc.enabled;
      chkLbl.appendChild(chk); chkLbl.appendChild(document.createTextNode('限时'));
      top.appendChild(up); top.appendChild(gr); top.appendChild(kl); top.appendChild(st); top.appendChild(chkLbl);
      var ctrl = document.createElement('div'); ctrl.className = 'ks-ctrl';
      var bar = makeWdBar(sc.days);
      var tm = document.createElement('span'); tm.className = 'fld';
      tm.appendChild(document.createTextNode('从 '));
      var fi = document.createElement('input'); fi.type = 'time'; fi.step = 60; fi.className = 'ks-from'; fi.value = sc.from || '00:00';
      var ti = document.createElement('input'); ti.type = 'time'; ti.step = 60; ti.className = 'ks-to'; ti.value = sc.to || '23:59';
      tm.appendChild(fi); tm.appendChild(document.createTextNode(' 到 ')); tm.appendChild(ti);
      ctrl.appendChild(bar); ctrl.appendChild(tm);
      ctrl.classList.toggle('dis', !sc.enabled);
      row.appendChild(top); row.appendChild(ctrl);
      box.appendChild(row);
    }
  }
  function syncSwRowUi(row) {
    var mode = row.querySelector('.sw-mode').value;
    var wait = row.querySelector('.sw-wait'), idle = row.querySelector('.sw-idle');
    if (wait) wait.disabled = mode !== 'grace';
    if (idle) idle.disabled = mode === 'immediate';
  }
  function makeSwRow(it, idx) {
    var r = it || { id: '', enabled: true, from_provider: '', from_models: ['deepseek-v4.1-flash'], to_provider: '', to_model: 'glm-5.4', effort: '', restrict_source: false, windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '11:59' }], switch_mode: 'grace', idle_minutes: 0, max_wait_seconds: 300 };
    var wins = Array.isArray(r.windows) && r.windows.length ? r.windows : [{ days: r.days || [1, 2, 3, 4, 5], from: r.from || '09:00', to: r.to || '11:59' }];
    var fromVal = Array.isArray(r.from_models) ? r.from_models.join(', ') : (r.from_models || '');
    var row = document.createElement('div'); row.className = 'sw-row m-card' + (r.enabled === false ? ' off' : '');
    if (r.id) row.setAttribute('data-id', r.id);
    var l1 = document.createElement('div'); l1.className = 'm-flow';
    var enLbl = document.createElement('label'); enLbl.className = 'chk sw-en-lbl';
    var en = document.createElement('input'); en.type = 'checkbox'; en.className = 'sw-en'; en.checked = r.enabled !== false;
    enLbl.appendChild(en); enLbl.appendChild(document.createTextNode('启用'));
    var left = document.createElement('div'); left.className = 'm-chip sw-from-chip';
    left.appendChild(makeProvSelect('sw-from-p', r.from_provider || '', true, '任意上游'));
    left.appendChild(makeModelSelect('sw-from-m', r.from_provider || '', fromVal, { allowWildcard: true, allowGoFree: false, label: '切换源模型' }));
    var ar = document.createElement('span'); ar.className = 'fb-ar'; ar.textContent = '→';
    var right = document.createElement('div'); right.className = 'm-chip sw-to-chip';
    right.appendChild(makeProvSelect('sw-to-p', r.to_provider || '', true, '自动'));
    right.appendChild(makeModelSelect('sw-to-m', r.to_provider || '', r.to_model || '', { allowWildcard: false, allowGoFree: false, label: '切换目标模型' }));
    right.appendChild(makeEffortSelect('sw-effort', r.effort || '', '目标思考级别'));
    var acts = document.createElement('div'); acts.className = 'm-acts';
    var del = document.createElement('button'); del.type = 'button'; del.className = 'dbtn ghost mini sw-del'; del.textContent = '删除';
    acts.appendChild(del);
    l1.appendChild(enLbl); l1.appendChild(left); l1.appendChild(ar); l1.appendChild(right); l1.appendChild(acts);
    var l2 = makeWinList(wins);
    var l3 = document.createElement('div'); l3.className = 'sw-line';
    var mLbl = document.createElement('label'); mLbl.className = 'fld'; mLbl.appendChild(document.createTextNode('策略 '));
    var ms = document.createElement('select'); ms.className = 'sw-mode';
    [['grace', '超时强切（推荐）'], ['safe', '仅安全点切'], ['immediate', '立即强制切']].forEach(function (pair) {
      var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; if ((r.switch_mode || 'grace') === pair[0]) o.selected = true; ms.appendChild(o);
    });
    mLbl.appendChild(ms);
    var wLbl = document.createElement('label'); wLbl.className = 'fld';
    var wi = document.createElement('input'); wi.type = 'number'; wi.min = 0; wi.max = 3600; wi.step = 1; wi.className = 'sw-wait'; wi.value = r.max_wait_seconds != null ? r.max_wait_seconds : 300;
    wLbl.appendChild(document.createTextNode('最大等待 ')); wLbl.appendChild(wi); wLbl.appendChild(document.createTextNode(' 秒'));
    var iLbl = document.createElement('label'); iLbl.className = 'fld';
    var ii = document.createElement('input'); ii.type = 'number'; ii.min = 0; ii.max = 1440; ii.step = 1; ii.className = 'sw-idle'; ii.value = r.idle_minutes != null ? r.idle_minutes : 0;
    iLbl.appendChild(document.createTextNode('旧会话空闲 ')); iLbl.appendChild(ii); iLbl.appendChild(document.createTextNode(' 分'));
    var rsLbl = document.createElement('label'); rsLbl.className = 'chk sw-rs-lbl';
    var rs = document.createElement('input'); rs.type = 'checkbox'; rs.className = 'sw-restrict'; rs.checked = !!r.restrict_source;
    rsLbl.appendChild(rs); rsLbl.appendChild(document.createTextNode('时段内禁访源上游（硬约束）'));
    l3.appendChild(mLbl); l3.appendChild(wLbl); l3.appendChild(iLbl); l3.appendChild(rsLbl);
    row.appendChild(l1); row.appendChild(l2); row.appendChild(l3);
    syncSwRowUi(row);
    return row;
  }
  function fillScheduleSwitches(list) {
    var box = el('s_sw_list'); if (!box) return;
    box.innerHTML = '';
    if (!Array.isArray(list) || !list.length) {
      var empty = document.createElement('div'); empty.className = 'dim'; empty.textContent = '暂无时段切模型规则（点击右上角“+ 添加时段规则”）';
      box.appendChild(empty);
      return;
    }
    for (var i = 0; i < list.length; i++) box.appendChild(makeSwRow(list[i], i));
  }
  function syncConcUi() {
    var mode = el('s_conc_mode').value, isLeg = mode === 'legacy', ov = el('s_conc_overflow'), ffb = el('s_conc_force_fb');
    el('s_conc_boost').disabled = mode !== 'adaptive';
    el('s_conc_wait').disabled = isLeg;
    ffb.disabled = isLeg;
    el('s_conc_ov_wait').disabled = isLeg || !ffb.checked;
    ov.disabled = isLeg;
    el('s_conc_idle').disabled = isLeg || !(ov.checked || ffb.checked);
  }
  function fill(s) {                                    // 设置对话框：按代理给的那一份（GET ?settings=1 的内容）填表
    set = s;
    el('s_refresh').value = s.refreshS;
    el('s_force').checked = !!s.session.force;
    el('s_pick').value = s.pool.pick; el('s_hold').value = s.pool.holdSeconds; el('s_policy').value = s.policy || 'aggressive';
    el('s_conc_mode').value = (s.concurrent && s.concurrent.mode) || 'adaptive';
    el('s_conc_boost').value = s.concurrent && s.concurrent.boost != null ? s.concurrent.boost : 2;
    el('s_conc_wait').value = s.concurrent && s.concurrent.queueTimeoutS != null ? s.concurrent.queueTimeoutS : 90;
    el('s_conc_force_fb').checked = !(s.concurrent && s.concurrent.overflowForceFallback === false);
    el('s_conc_ov_wait').value = s.concurrent && s.concurrent.overflowWaitS != null ? s.concurrent.overflowWaitS : 10;
    el('s_conc_overflow').checked = !!(s.concurrent && s.concurrent.overflowFallback);
    el('s_conc_idle').value = s.concurrent && s.concurrent.overflowIdleMinutes != null ? s.concurrent.overflowIdleMinutes : 5;
    syncConcUi();
    fillResources(s.resources);
    fillScheduleSwitches(s.scheduleSwitches);
    el('s_json').value = JSON.stringify(s.routing, null, 2);
    fillFallbacks(s.routing && s.routing.fallbacks);
    fillFree(s.routing.go_free);
    applySetTab(setTab);
    say(s.cli && s.cli.length ? '这几项被启动参数覆盖着，页面上改不了：' + s.cli.join('、') : '', '');
  }
  function loadSettings() {
    if (setLoading) return;
    setLoading = true;
    var ah = auth();
    say('正在加载设置…', '');
    fetch(location.origin + location.pathname + '?settings=1', Object.assign({ cache: 'no-store' }, ah))
      .then(function (r) { if (!r.ok) throw new Error(r.status === 401 ? '口令不对（HTTP 401）' : 'HTTP ' + r.status); return r.json(); })
      .then(function (s) { setLoading = false; if (pane.querySelector('.set-page')) fill(s); })
      .catch(function (e) { setLoading = false; say('设置加载失败：' + e.message, 'bad'); err.textContent = ''; err.appendChild(document.createTextNode('设置加载失败（' + e.message + '）')); });
  }
  function fillFree(g) {
    if (!el('s_free')) return;
    el('s_free').checked = !!(g && g.enabled);
    el('s_proxy_models').value = Array.isArray(g && g.proxy_models) ? g.proxy_models.join(', ') : '';
    el('s_delta').checked = !!(g && g.probe_on_change);
    el('s_interval').value = g && g.refresh_minutes != null ? g.refresh_minutes : 60;
  }
  function editFree(target) {
    var editor = el('s_json'); if (!editor) return;
    try {
      var draft = JSON.parse(editor.value);
      if (!draft || typeof draft !== 'object' || Array.isArray(draft) ||
          (draft.go_free != null && (typeof draft.go_free !== 'object' || Array.isArray(draft.go_free)))) throw Error();
      draft.go_free = draft.go_free || {};
      if (target.id === 's_free') draft.go_free.enabled = target.checked;
      if (target.id === 's_proxy_models') draft.go_free.proxy_models = target.value.split(/[,，\s]+/).filter(Boolean);
      if (target.id === 's_delta') draft.go_free.probe_on_change = target.checked;
      if (target.id === 's_interval') draft.go_free.refresh_minutes = Number(target.value);
      editor.value = JSON.stringify(draft, null, 2);
      say('免费池设置将在保存后生效', '');
    } catch (e) {
      if (target.type === 'checkbox') target.checked = !target.checked;
      say('请先修正路由配置中的 JSON 或 go_free 字段', 'bad');
      editor.focus();
    }
  }
  pane.addEventListener('click', function (e) {
    var wdBtn = e.target.closest('.wd-btn');
    if (wdBtn) {
      var bar = wdBtn.closest('.wd-bar'), onNow = wdBtn.classList.contains('on');
      if (onNow && bar && bar.querySelectorAll('.wd-btn.on').length <= 1) { say('至少要保留一天', 'bad'); return; }
      wdBtn.classList.toggle('on', !onNow);
      wdBtn.setAttribute('aria-pressed', !onNow ? 'true' : 'false');
      return;
    }
    var resTog = e.target.closest('.res-tog');
    if (resTog) {
      var upC = resTog.closest('.res-up'), upId = upC && upC.getAttribute('data-up');
      if (upC && upId) {
        var nextCol = !upC.classList.contains('collapsed');
        collapsedUps[upId] = nextCol;
        saveCollapsedUps();
        upC.classList.toggle('collapsed', nextCol);
        resTog.setAttribute('aria-expanded', nextCol ? 'false' : 'true');
        resTog.textContent = nextCol ? '▸' : '▾';
        resTog.title = nextCol ? '展开该上游' : '收起该上游';
      }
      return;
    }
    var rcAdd = e.target.closest('.rc-add');
    if (rcAdd) {
      var rSc = rcAdd.closest('.rc-sched');
      if (rSc) {
        rcAdd.hidden = true;
        rSc.querySelector('.rc-body').hidden = false;
        rSc.querySelector('.rc-chk').checked = true;
        rSc.classList.remove('draft');
      }
      return;
    }
    var rcClr = e.target.closest('.rc-clear');
    if (rcClr) {
      var rSc2 = rcClr.closest('.rc-sched');
      if (rSc2) {
        rSc2.querySelector('.rc-body').hidden = true;
        rSc2.querySelector('.rc-add').hidden = false;
        rSc2.classList.remove('draft');
      }
      return;
    }
    var winAdd = e.target.closest('.win-add');
    if (winAdd) {
      var wList = winAdd.closest('.win-list');
      if (wList) wList.querySelector('.win-rows').appendChild(makeWinRow(null));
      return;
    }
    var winDel = e.target.closest('.win-del');
    if (winDel) {
      var wr = winDel.closest('.win-row'), rowsBox = winDel.closest('.win-rows');
      if (wr && rowsBox && rowsBox.querySelectorAll('.win-row').length > 1) wr.remove();
      else say('至少保留一个时间段（不用请取消勾选启用或点清空）', '');
      return;
    }
    if (e.target.closest('#s_sw_night_tpl')) {
      var swBoxN = el('s_sw_list'); if (!swBoxN) return;
      if (!swBoxN.querySelector('.sw-row')) swBoxN.innerHTML = '';
      swBoxN.appendChild(makeSwRow({ id: '', enabled: true, from_provider: 'new-api', from_models: ['*'], to_provider: 'opencode', to_model: (set && set.night && set.night.model) || 'deepseek-v4.1-flash', effort: '', restrict_source: true, windows: [{ days: [1, 2, 3, 4, 5, 6, 0], from: '23:00', to: '08:59' }], switch_mode: 'grace', idle_minutes: 0, max_wait_seconds: 300 }));
      return;
    }
    if (e.target.closest('#s_sw_add')) {
      var swBox = el('s_sw_list'); if (!swBox) return;
      if (!swBox.querySelector('.sw-row')) swBox.innerHTML = '';
      var swRow = makeSwRow(null, swBox.querySelectorAll('.sw-row').length); swBox.appendChild(swRow);
      var sfm = swRow.querySelector('.sw-from-m'); if (sfm) sfm.focus();
      return;
    }
    var swDel = e.target.closest('.sw-del');
    if (swDel) {
      var sr = swDel.closest('.sw-row'); if (sr) sr.remove();
      if (el('s_sw_list') && !el('s_sw_list').querySelector('.sw-row')) fillScheduleSwitches([]);
      return;
    }
    var navBtn = e.target.closest('.set-nav button[data-tab]');
    if (navBtn) { applySetTab(navBtn.getAttribute('data-tab')); return; }
    if (e.target.closest('#s_fb_add')) {
      var box = el('s_fb_list'); if (!box) return;
      if (!box.querySelector('.fbr2')) box.innerHTML = '';
      var row = makeFbRow('', ['']); box.appendChild(row);
      var si = row.querySelector('.fb-src-m'); if (si) si.focus();
      return;
    }
    var addDst = e.target.closest('.fb-dst-add');
    if (addDst) {
      var fbr = addDst.closest('.fbr2'), tWrap = fbr && fbr.querySelector('.fb-targets');
      if (tWrap) { var chip = makeFbDstChip(''); tWrap.appendChild(chip); var ms = chip.querySelector('.fb-dst-m'); if (ms) ms.focus(); }
      return;
    }
    var delChip = e.target.closest('.fb-chip-del');
    if (delChip) {
      var ch = delChip.closest('.fb-chip'), tw = delChip.closest('.fb-targets');
      if (ch && tw && tw.querySelectorAll('.fb-chip').length > 1) ch.remove();
      else if (ch) ch.querySelector('.fb-dst-m').value = '';
      syncFallbacksToJson();
      return;
    }
    var del = e.target.closest('.fb-del');
    if (del) {
      var r = del.closest('.fbr2'); if (r) r.remove();
      if (el('s_fb_list') && !el('s_fb_list').querySelector('.fbr2')) fillFallbacks({});
      syncFallbacksToJson();
      return;
    }
    if (e.target.closest('#s_fmt')) {
      try { el('s_json').value = JSON.stringify(JSON.parse(el('s_json').value), null, 2); say('JSON 已格式化', 'ok'); }
      catch (er) { say('格式化失败：' + er.message, 'bad'); el('s_json').focus(); }
      return;
    }
    if (e.target.closest('#dreset')) { if (set) { fill(set); say('已还原成代理里现在的设置', ''); } return; }
    if (e.target.closest('#dsave')) { saveSet(); }
  });
  pane.addEventListener('change', function (e) {
    var t = e.target; if (!t || !pane.querySelector('.set-page')) return;
    if (t.id === 's_free' || t.id === 's_delta' || t.id === 's_interval' || t.id === 's_proxy_models') { editFree(t); return; }
    if (t.id === 's_conc_mode' || t.id === 's_conc_overflow' || t.id === 's_conc_force_fb') { syncConcUi(); return; }
    if (t.classList.contains('rc-chk')) { var rSc = t.closest('.rc-sched'); if (rSc) rSc.classList.toggle('draft', !t.checked); return; }
    if (t.classList.contains('sw-mode')) { var sRow = t.closest('.sw-row'); if (sRow) syncSwRowUi(sRow); return; }
    if (t.classList.contains('sw-en')) { var sRow2 = t.closest('.sw-row'); if (sRow2) sRow2.classList.toggle('off', !t.checked); return; }
    if (t.classList.contains('fb-src-p')) {
      var fsr = t.closest('.fb-side'); linkModelPair(t, fsr && fsr.querySelector('.fb-src-m'), true, { allowWildcard: false, allowGoFree: true, label: '兜底源模型' }); syncFallbacksToJson(); return;
    }
    if (t.classList.contains('fb-src-m')) {
      var fsr2 = t.closest('.fb-side'); linkModelPair(fsr2 && fsr2.querySelector('.fb-src-p'), t, false, { allowWildcard: false, allowGoFree: true, label: '兜底源模型' }); syncFallbacksToJson(); return;
    }
    if (t.classList.contains('fb-dst-p')) {
      var fdr = t.closest('.fb-chip'); linkModelPair(t, fdr && fdr.querySelector('.fb-dst-m'), true, { allowWildcard: false, allowGoFree: true, label: '兜底目标模型' }); syncFallbacksToJson(); return;
    }
    if (t.classList.contains('fb-dst-m')) {
      var fdr2 = t.closest('.fb-chip'); linkModelPair(fdr2 && fdr2.querySelector('.fb-dst-p'), t, false, { allowWildcard: false, allowGoFree: true, label: '兜底目标模型' }); syncFallbacksToJson(); return;
    }
    if (t.classList.contains('fb-dst-e')) { syncFallbacksToJson(); return; }
    if (t.classList.contains('sw-from-p')) {
      var sfr = t.closest('.sw-from-chip'); linkModelPair(t, sfr && sfr.querySelector('.sw-from-m'), true, { allowWildcard: true, allowGoFree: false, label: '切换源模型' }); return;
    }
    if (t.classList.contains('sw-from-m')) {
      var sfr2 = t.closest('.sw-from-chip'); linkModelPair(sfr2 && sfr2.querySelector('.sw-from-p'), t, false, { allowWildcard: true, allowGoFree: false, label: '切换源模型' }); return;
    }
    if (t.classList.contains('sw-to-p')) {
      var str = t.closest('.sw-to-chip'); linkModelPair(t, str && str.querySelector('.sw-to-m'), true, { allowWildcard: false, allowGoFree: false, label: '切换目标模型' }); return;
    }
    if (t.classList.contains('sw-to-m')) {
      var str2 = t.closest('.sw-to-chip'); linkModelPair(str2 && str2.querySelector('.sw-to-p'), t, false, { allowWildcard: false, allowGoFree: false, label: '切换目标模型' }); return;
    }
  });
  pane.addEventListener('input', function (e) {
    var t = e.target; if (!t || !pane.querySelector('.set-page')) return;
    if (t.classList.contains('res-gw')) { liveShares(t.closest('.res-up')); return; }
    if (t.id === 's_json' && !syncingFb && set) {
      try {
        var draft = JSON.parse(t.value);
        fillFree(draft.go_free === undefined ? set.routing.go_free : draft.go_free);
        fillFallbacks(draft.fallbacks === undefined ? (set.routing && set.routing.fallbacks) : draft.fallbacks);
      } catch (ex) { /* 编辑未完成时保留上次有效值 */ }
    }
  });
  pane.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && e.target.closest('.set-page')) {
      e.preventDefault(); saveSet();
    }
  });
  function saveSet() {
    if (!el('dsave') || el('dsave').disabled) return;
    if (!set) { say('设置仍在加载中，请稍后再保存', 'bad'); return; }
    var routing;
    var resources = { upstreamWeights: {}, upstreamSchedules: {}, groupWeights: {}, groupNotes: {}, extraGroupWeights: {}, extraGroupNotes: {}, groupSchedules: {}, keyWeights: {}, keySchedules: {} };
    var upCards = el('s_resources') ? el('s_resources').querySelectorAll('.res-up') : [];
    for (var ui = 0; ui < upCards.length; ui++) {
      var card = upCards[ui], upId = card.getAttribute('data-up'), isPri = card.getAttribute('data-primary') === '1';
      var uwRaw = card.querySelector('.res-uw').value.trim();
      resources.upstreamWeights[upId] = uwRaw === '' ? null : Number(uwRaw);
      var uSc = readSchedToggle(card.querySelector(':scope > .res-up-sc'));
      if (uSc) resources.upstreamSchedules[upId] = uSc;
      var gRows = card.querySelectorAll('.res-g');
      for (var gi = 0; gi < gRows.length; gi++) {
        var gr = gRows[gi], gId = gr.getAttribute('data-g'), gwRaw = gr.querySelector('.res-gw').value.trim();
        var gnEl = gr.querySelector('.res-gn'), gnRaw = gnEl ? gnEl.value.trim() : '';
        if (isPri) {
          resources.groupWeights[gId] = gwRaw === '' ? null : Number(gwRaw);
          resources.groupNotes[gId] = gnRaw === '' ? null : gnRaw;
        } else {
          if (gwRaw !== '') resources.extraGroupWeights[upId + ':' + gId] = Number(gwRaw);
          if (gnRaw !== '') resources.extraGroupNotes[upId + ':' + gId] = gnRaw;
        }
        var gSc = readSchedToggle(gr.querySelector('.res-g-sc'));
        if (gSc) resources.groupSchedules[upId + ':' + gId] = gSc;
        var kRows = gr.querySelectorAll('.res-k');
        for (var ki = 0; ki < kRows.length; ki++) {
          var kr = kRows[ki], ref = kr.getAttribute('data-ref'), kwRaw = kr.querySelector('.res-kw').value.trim();
          if (ref && kwRaw !== '') resources.keyWeights[ref] = Number(kwRaw);
          var kSc = readSchedToggle(kr.querySelector('.res-k-sc'));
          if (ref && kSc) resources.keySchedules[ref] = kSc;
        }
      }
    }
    var scheduleSwitches = [], usedSwIds = {}, swRows = el('s_sw_list') ? el('s_sw_list').querySelectorAll('.sw-row') : [];
    for (var ui2 = 0; ui2 < swRows.length; ui2++) { var uid = swRows[ui2].getAttribute('data-id'); if (uid) usedSwIds[uid] = 1; }
    var swSeq = 1;
    for (var wi = 0; wi < swRows.length; wi++) {
      var wr = swRows[wi], fms = (wr.querySelector('.sw-from-m').value || '').split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
      var tms = (wr.querySelector('.sw-to-m').value || '').trim();
      var sid = wr.getAttribute('data-id');
      if (!sid) { while (usedSwIds['sw-' + swSeq]) swSeq++; sid = 'sw-' + swSeq; usedSwIds[sid] = 1; }
      scheduleSwitches.push({ id: sid, enabled: wr.querySelector('.sw-en').checked, from_provider: wr.querySelector('.sw-from-p').value || '', from_models: fms, to_provider: wr.querySelector('.sw-to-p').value || '', to_model: tms, effort: wr.querySelector('.sw-effort').value || '', restrict_source: wr.querySelector('.sw-restrict').checked, windows: readWinList(wr.querySelector('.win-list')), switch_mode: wr.querySelector('.sw-mode').value || 'grace', idle_minutes: Number(wr.querySelector('.sw-idle').value || 0), max_wait_seconds: Number(wr.querySelector('.sw-wait').value || 300) });
    }
    var body = { refreshS: Number(el('s_refresh').value), session: { force: el('s_force').checked }, pool: { pick: el('s_pick').value, holdSeconds: Number(el('s_hold').value) }, concurrent: { mode: el('s_conc_mode').value, queueTimeoutS: Number(el('s_conc_wait').value), boost: Number(el('s_conc_boost').value), overflowFallback: el('s_conc_overflow').checked, overflowIdleMinutes: Number(el('s_conc_idle').value), overflowForceFallback: el('s_conc_force_fb').checked, overflowWaitS: Number(el('s_conc_ov_wait').value) }, policy: el('s_policy').value, resources: resources, scheduleSwitches: scheduleSwitches };
    say('');
    try { routing = JSON.parse(el('s_json').value); } catch (e) { say('没有保存：路由配置不是合法的 JSON：' + e.message, 'bad'); applySetTab('adv'); el('s_json').focus(); return; }
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) { say('路由配置要是一个 JSON 对象（{ … }）', 'bad'); applySetTab('adv'); el('s_json').focus(); return; }
    body.routing = routing;
    el('dsave').disabled = true;
    post('?settings=1', body)
      .then(function (j) { var re = j.restart && j.restart.length; el('dsave').disabled = false; fill(j.settings); say(j.changed && j.changed.length ? '已保存：' + j.changed.join('、') + (re ? '（' + j.restart.join('、') + ' 要重启代理才生效）' : '') : '没有要改的', re ? '' : 'ok'); load(); })
      .catch(function (e) { el('dsave').disabled = false; say('没有保存：' + e.message, 'bad'); });
  }
  function liveShares(upCard) {
    var box = upCard || el('s_resources'); if (!box) return;
    var rows = box.querySelectorAll('.res-g'), tot = 0, effs = [];
    for (var i = 0; i < rows.length; i++) {
      var inp = rows[i].querySelector('.res-gw'), raw = inp ? inp.value.trim() : '', v = raw === '' ? 1 : Number(raw);
      var eff = Number.isFinite(v) && v >= 0 ? v : 0;
      effs.push({ row: rows[i], eff: eff, zero: raw !== '' && eff === 0 }); tot += eff;
    }
    for (var k = 0; k < effs.length; k++) {
      var sh = tot ? Math.round(1000 * effs[k].eff / tot) / 10 : 0, sp = effs[k].row.querySelector('.gsh');
      if (sp) sp.textContent = effs[k].zero ? '0% · 暂停' : sh + '%';
      effs[k].row.classList.toggle('off', effs[k].zero);
    }
  }
  if (bref) bref.addEventListener('click', function () { pane.classList.add('loading'); load(); toast('已刷新'); });
  head.addEventListener('toggle', function (e) {
    if (e.target && e.target.classList && e.target.classList.contains('gfp')) gfpOpen = !!e.target.open;
  }, true);
  head.addEventListener('click', function (e) {
    var tog = e.target.closest('#up_tog');
    if (tog) { upOpen = !upOpen; applyDrawer(); return; }
    var gfpBtn = e.target.closest('.rt-gf');
    if (gfpBtn) { upOpen = true; gfpOpen = true; applyDrawer(); var gfEl = head.querySelector('.gfp'); if (gfEl) gfEl.scrollIntoView({ block: 'nearest' }); return; }
    var upErrBtn = e.target.closest('.rt-up-err');
    if (upErrBtn) {
      e.preventDefault(); e.stopPropagation();
      upErrBtn.disabled = true;
      post('?upstream_check=1', {}).then(function (j) {
        var downs = (j.upstreams || []).filter(function (x) { return x.state === 'down'; });
        toast(downs.length ? '仍不可达：' + downs.map(function (x) { return x.label + ' ' + x.code; }).join('、') : '上游已恢复连通', downs.length > 0);
        load();
      }).catch(function (er) { upErrBtn.disabled = false; toast('检测失败：' + er.message, true); });
      return;
    }
    var b = e.target.closest('#gf_ref');
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    b.disabled = true;
    post('?go_free_refresh=1', {}).then(function (j) { toast(j.coalesced ? '刷新已在进行中（已合并）' : '已触发 Go 免费目录刷新'); load(); })
      .catch(function (er) { b.disabled = false; toast('刷新失败：' + er.message, true); });
  });
  function setBtnText(btn, txt) { var sp = btn.querySelector('span'); if (sp) sp.textContent = txt; else btn.textContent = txt; }
  if (brst) brst.addEventListener('click', function () {
    if (!brst.classList.contains('warn')) {
      brst.classList.add('warn'); setBtnText(brst, '确认清?');
      clearTimeout(rstTm); rstTm = setTimeout(function () { brst.classList.remove('warn'); setBtnText(brst, '清熔断'); }, 3000);
      return;
    }
    clearTimeout(rstTm); brst.classList.remove('warn'); setBtnText(brst, '清熔断'); brst.disabled = true;
    post('?reset=1', {}).then(function (j) { brst.disabled = false; toast('已清空 ' + (j.cleared || 0) + ' 项熔断'); load(); })
      .catch(function (e) { brst.disabled = false; toast('清空失败：' + e.message, true); });
  });
  if (bsav) bsav.addEventListener('click', function () {
    bsav.disabled = true;
    post('?save=1', {}).then(function (j) { bsav.disabled = false; toast('状态已写盘' + (j.bytes ? ' ' + Math.round(j.bytes / 1024) + ' KB' : '')); })
      .catch(function (e) { bsav.disabled = false; toast('落盘失败：' + e.message, true); });
  });
  if (tab() === 'settings') loadSettings();
  fit();                                              // 首屏的服务端 HTML 已经在页面里了：一上来就量一次，图的高度不用等第一次取数（最多一个刷新间隔）才对
  renderRtt(); measureRtt();
  tick();
})();
</script>`;
function recentHtml(d, tab) {
  const p = pageParts(d, tabOf(tab));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>relay-hub 中转看板</title>
<style>
:root{color-scheme:dark;--bg:#090e16;--card:#111927;--card2:#162032;--fg:#e2ebf6;--dim:#8fa3be;--line:#233248;--line2:#314664;--accent:#5eead4;--up:#93c5fd;--up2:#c4b5fd;--ok:#7ee2a0;--okbg:#153621;--fb:#f5c451;--fbbg:#3a2f10;--er:#ff8f86;--erbg:#3f181a}
*{box-sizing:border-box}html{overflow-x:clip}body{margin:0;padding:4px 10px 8px;background:var(--bg);color:var(--fg);font:12px/1.45 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;overflow-x:clip}
a{color:var(--dim)}a:hover{color:var(--fg)}
.top{position:relative;margin-bottom:4px}#head{display:grid;gap:4px}
.head-row{display:flex;align-items:center;flex-wrap:wrap;gap:3px 12px;min-height:28px;padding-right:212px}
#err{display:block;font-size:11px;line-height:1.4}#err:empty{display:none}
.top .acts{position:absolute;right:0;top:1px;display:inline-flex;align-items:stretch;gap:0;margin:0;border:1px solid var(--line);border-radius:7px;overflow:hidden;background:var(--card);height:26px}
.acts .act{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:0 9px;border:0;border-right:1px solid var(--line);border-radius:0;background:transparent;color:var(--dim);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;transition:color .15s,background .15s}
.acts .act:last-child{border-right:0}
.acts .act[hidden]{display:none}
.acts .act:hover{color:var(--fg);background:var(--card2)}
.acts .act.warn{color:var(--fb);background:var(--fbbg)}
.acts .act:disabled{opacity:.5;cursor:default}
.acts .act i{width:12px;height:12px;flex:0 0 12px;background:currentColor;display:inline-block}
.ico-ref{mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M13.5 8a5.5 5.5 0 1 1-1.6-3.9L14 6'/%3E%3Cpath d='M14 2.5V6h-3.5'/%3E%3C/svg%3E") center/contain no-repeat}
.ico-rst{mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z'/%3E%3C/svg%3E") center/contain no-repeat}
.ico-sav{mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 2.5h8l2.5 2.5v8.5h-11z'/%3E%3Cpath d='M5 2.5v4h5v-4M5 13.5V9h6v4.5'/%3E%3C/svg%3E") center/contain no-repeat}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
h1{font-size:14px;margin:0;letter-spacing:.2px;display:inline-flex;align-items:center;white-space:nowrap}h1:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent);box-shadow:0 0 8px rgba(94,234,212,.55);margin:0 7px 0 1px;flex-shrink:0}
.stats{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;color:var(--dim);font-size:11px}.stats>span{display:inline-flex;align-items:baseline;gap:3px;white-space:nowrap}.stats b{color:var(--fg);font-weight:600}.err{color:var(--er)}
.rt-strip{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;padding:4px 10px;background:linear-gradient(90deg,rgba(94,234,212,.06),rgba(17,25,39,.92) 28%,rgba(196,181,253,.05));border:1px solid var(--line);border-radius:8px;min-height:30px}
.rt-seg{display:inline-flex;align-items:center;flex-wrap:wrap;gap:3px 7px;min-width:0}
.rt-seg+.rt-seg{padding-left:10px;border-left:1px solid var(--line)}
.rt-right{margin-left:auto;justify-content:flex-end}
.rt-badge{display:inline-flex;align-items:center;gap:4px;padding:0 6px;height:18px;border-radius:999px;background:rgba(94,234,212,.12);color:var(--accent);font-size:11px;font-weight:600;white-space:nowrap}
.rt-badge .pulse{width:6px;height:6px;border-radius:50%;background:var(--accent);box-shadow:0 0 6px var(--accent)}
.rt-kv{color:var(--dim);white-space:nowrap}.rt-kv b{color:var(--fg);font-weight:600}
.rt-kv.hot b{color:var(--accent)}.rt-kv.warn b{color:var(--fb)}
.rt-actm{padding:0 5px;border-radius:4px;background:var(--card2);border:1px solid var(--line);color:var(--up);font-size:10px;line-height:16px;white-space:nowrap}
.rt-conc.lim{padding:1px 7px;border-radius:6px;background:rgba(245,196,81,.09);border:1px solid rgba(245,196,81,.28)}
.rt-ad{color:var(--dim);font-size:11px;min-width:0}.rt-ad b{color:var(--fg)}
.rt-pill{display:inline-flex;align-items:center;gap:4px;padding:0 7px;height:20px;border-radius:999px;background:var(--card2);border:1px solid var(--line);color:var(--dim);font-size:11px;line-height:1;white-space:nowrap}
.rt-pill b{color:var(--fg);font-weight:600}
.rt-pill.ov{background:rgba(94,234,212,.09);border-color:rgba(94,234,212,.32);color:var(--accent)}
.rt-pill.qerr b{color:var(--fb)}
.rt-pill.rt-night.on{background:rgba(196,181,253,.12);border-color:rgba(196,181,253,.4);color:var(--up2)}
.rt-pill.rt-up-err{background:rgba(255,95,86,.18);border-color:rgba(255,143,134,.75);color:var(--er);font-weight:500}
.rt-pill.rt-up-err b{color:#ffd2ce}
.rt-pill.rt-up-err .dot{width:7px;height:7px;border-radius:50%;background:#ff5f56;box-shadow:0 0 0 3px rgba(255,95,86,.25);flex:0 0 auto;animation:upPulse 1.6s ease-in-out infinite}
.rt-pill.rt-up-err:hover{background:rgba(255,95,86,.28);border-color:var(--er);color:#ffe4e1}
.up-st.down{padding:1px 6px;border-radius:999px;background:var(--erbg);border:1px solid rgba(255,143,134,.55);color:var(--er);font-size:11px;font-weight:600}
@keyframes upPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.85)}}
.rt-pill .sk{flex:0 0 auto;color:var(--dim)}.rt-pill .sv{color:var(--dim)}.rt-pill .sv b{color:var(--accent)}
button.rt-pill{font-family:inherit;cursor:pointer;transition:border-color .15s,color .15s}button.rt-pill:hover{border-color:var(--accent);color:var(--fg)}
.rt-tog{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 8px;border:1px solid var(--line2);border-radius:999px;background:var(--card);color:var(--fg);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;transition:border-color .15s,color .15s,background .15s}
.rt-tog:hover{border-color:var(--accent);color:var(--accent);background:#12252a}
.rt-tog .chev{width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg) translateY(-1px);transition:transform .15s}
.rt-tog[aria-expanded="true"] .chev{transform:rotate(-135deg) translateY(-1px)}
.up-drawer{margin-top:4px;padding:6px;background:rgba(17,25,39,.75);border:1px solid var(--line);border-radius:8px}
.up-drawer[hidden]{display:none}
.bar{display:flex;align-items:flex-end;margin:0 0 3px}.tabs{display:flex;gap:2px;flex:1 1 auto;min-width:0;margin:0;border-bottom:1px solid var(--line)}
.tabs a{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:4px 15px;border:1px solid transparent;border-bottom:0;border-radius:6px 6px 0 0;color:var(--dim);text-decoration:none;white-space:nowrap;transition:color .15s,background .15s}
.tabs a:hover{color:var(--fg);background:rgba(255,255,255,.04)}.tabs a.on{color:var(--accent);background:var(--card);border-color:var(--line);font-weight:600;box-shadow:inset 0 -2px var(--accent)}
.tabs a[href="?tab=settings"]{margin-left:auto}
.tabs a[href="?tab=settings"]::before{content:"";width:12px;height:12px;flex:0 0 12px;background:currentColor;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.6' stroke-linecap='round'%3E%3Cpath d='M1 4h2m5 0h7M1 12h7m5 0h2'/%3E%3Ccircle cx='5.5' cy='4' r='2.2'/%3E%3Ccircle cx='10.5' cy='12' r='2.2'/%3E%3C/svg%3E") center/contain no-repeat}
h2{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;font-size:12px;font-weight:600;margin:3px 0 2px}h2 span{color:var(--dim);font-weight:400}h2 a{color:var(--dim)}
h3{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;font-size:12px;font-weight:600;margin:4px 0 2px}h3 span{color:var(--dim);font-weight:400}
.ms{margin-left:6px;padding:0 6px;border-radius:999px;font-size:11px;line-height:16px}.ms.er{background:var(--erbg);color:var(--er)}.ms.fb{background:var(--fbbg);color:var(--fb)}
#pane{transition:opacity .15s}#pane.loading{opacity:.45}
.uu{display:grid;grid-template-columns:1fr 1fr;gap:0 28px;align-items:start}
.u{display:grid;justify-items:center;--ch:max(200px,calc(100vh - 160px - var(--lh,190px) - var(--qh,60px)))}
.uu>.u{min-width:0;overflow-x:auto}
.u h3{justify-self:stretch;margin-top:2px}
.u svg{display:block;width:100%;max-width:calc(var(--ch)*2.2759);margin:0 auto}
.u .ax{fill:var(--dim);font-size:11px}.u .ax.now{fill:var(--fg);font-weight:600}.u .gl{stroke:var(--line);stroke-width:1;vector-effect:non-scaling-stroke}
.u .ln{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}.u .ln.part{opacity:.45}.u .pt{fill:var(--bg);stroke-width:2;vector-effect:non-scaling-stroke}
.u .hit{fill:transparent;pointer-events:all}.u .ro{fill:var(--fg);font-size:12px;font-weight:600;opacity:0;pointer-events:none;paint-order:stroke;stroke:var(--bg);stroke-width:3px}.u .ro tspan+tspan{fill:var(--dim);font-weight:400}
.u .x:hover .hit,.u .x.hov .hit{fill:rgba(255,255,255,.07)}.u .x:hover .ro,.u .x.hov .ro{opacity:1}
.q{display:grid}.qz{color:var(--dim);line-height:18px}
.ql{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(470px,100%),1fr));gap:1px 28px}
.qi{display:grid;grid-template-columns:64px max-content max-content minmax(0,1fr) max-content max-content 72px;align-items:center;gap:0 5px;height:19px;padding:0 7px;background:var(--card);border-radius:6px;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer}
.qi:hover,.qi.act{background:#1b283b}
.qi .k,.qi .g{margin:0}
.qrg{color:var(--dim);max-width:68px;overflow:hidden;text-overflow:ellipsis}
.qw,.qi .mn{overflow:hidden;text-overflow:ellipsis}
.qe{text-align:right;color:var(--fb)}.qt{color:var(--dim);text-align:right}
.qs{display:block;width:72px;height:12px}.qs line{stroke:var(--line)}
.qpop{position:fixed;z-index:50;width:min(560px,calc(100vw - 24px));max-height:min(360px,62vh);display:flex;flex-direction:column;background:var(--card2);border:1px solid var(--line2);border-radius:8px;box-shadow:0 14px 36px rgba(0,0,0,.65);font-size:12px;line-height:1.5;overflow:hidden}
.qpop[hidden]{display:none}.qpop.pin{border-color:var(--accent)}
.qph{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:#1b2638;border-bottom:1px solid var(--line);font-weight:600}
.qpht{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qphx{color:var(--dim);font-weight:400;font-size:11px;flex-shrink:0}
.qpc,.qpx{background:none;border:1px solid var(--line);color:var(--dim);font-size:11px;line-height:1.2;padding:2px 8px;cursor:pointer;border-radius:5px;flex-shrink:0}.qpc:hover,.qpx:hover{color:var(--fg);border-color:var(--dim);background:rgba(255,255,255,.06)}.qpx{border:0;font-size:16px;line-height:1;padding:2px 7px}
.qpb{padding:8px 10px;overflow-y:auto;display:grid;gap:8px}
.qpm+.qpm{padding-top:8px;border-top:1px solid var(--line)}
.qpmh{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:3px;font-size:11px}
.qpmc{color:var(--fb);font-weight:600}.qpmt{color:var(--dim)}
.qpmm{margin:0;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Consolas,monospace;color:var(--fg);user-select:text}
table{width:100%;border-collapse:separate;border-spacing:0 1px}th{text-align:left;color:var(--dim);font-weight:500;font-size:11px;padding:2px 5px;white-space:nowrap}
td{background:var(--card);padding:2px 5px;vertical-align:middle;white-space:nowrap}td.n,th.n{text-align:right}
.ut{width:auto;min-width:270px;align-self:center;margin-top:2px}.ut th,.ut td{padding:0 4px}.ut td.swc{padding-right:2px}.ut td.lv{white-space:normal;min-width:96px}.ut tr.sum td{color:var(--fg);font-weight:600}.sl{display:inline-block;width:14px;min-width:12px;height:3px;border-radius:2px;flex-shrink:0}
.nt{color:var(--dim);margin-left:6px}
.rg{color:var(--dim);margin:0 4px}.rgc{color:var(--dim)}
.wrap{overflow-x:auto}.tg{min-width:860px}
tr.gr td:first-child{border-radius:6px 0 0 6px}tr.gr td:last-child{border-radius:0 6px 6px 0}tr.gr td.st{white-space:normal;min-width:160px;max-width:560px;font-size:12px}
tr.gr.offg td{opacity:.72}.gp{color:var(--fb);font-weight:600}
tr.r td:first-child,tr.sr td:first-child{box-shadow:inset 3px 0 0 var(--gc);border-radius:6px 0 0 6px;padding-left:9px}tr.r td:last-child,tr.sr td:last-child{border-radius:0 6px 6px 0}
tr.sr.p1 td:first-child{--gc:var(--up)}tr.sr.p2 td:first-child{--gc:var(--up2)}
code.sid{font:12px ui-monospace,Consolas,"Courier New",monospace;color:var(--fg);cursor:pointer;border-bottom:1px dashed rgba(143,163,190,.3)}.sid:hover{color:var(--accent)}
.fwrap{display:inline-flex;align-items:center;gap:3px;flex-wrap:nowrap}
.fm{width:156px;min-width:130px;height:22px;background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:1px 5px;font-size:11px;font-family:inherit;cursor:pointer;text-overflow:ellipsis}
.fm:hover,.fe:hover{border-color:var(--dim)}
.fm.on,.fe.on{color:var(--accent);border-color:var(--accent);font-weight:600}
.fe{width:76px;min-width:70px;height:22px;background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:1px 4px;font-size:11px;font-family:inherit;cursor:pointer;text-overflow:ellipsis}
.ff{width:68px;min-width:64px;height:22px;background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:1px 4px;font-size:11px;font-family:inherit;cursor:pointer}
.ff:hover:not(:disabled){border-color:var(--dim)}
.ff.off{color:var(--er);border-color:var(--er);font-weight:600}
.fi{width:68px;min-width:64px;height:22px;background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:1px 4px;font-size:11px;font-family:inherit;cursor:pointer}
.fi:hover:not(:disabled){border-color:var(--dim)}
.fi.on{color:var(--fb);border-color:var(--fb);font-weight:600}
.fm:disabled,.fe:disabled,.ff:disabled,.fi:disabled{opacity:.55;cursor:default}
.sp{width:56px;height:22px;background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:1px 4px;font-size:11px;font-family:inherit;cursor:pointer}
.sp:hover{border-color:var(--dim)}
.sp.hi{color:var(--ok);border-color:var(--ok);font-weight:600}
.sp.lo{color:var(--fb);border-color:var(--fb);font-weight:600}
.sp:disabled{opacity:.6;cursor:default}
.spb{display:inline-block;margin-left:5px;padding:0 5px;border-radius:999px;font-size:10px;line-height:15px;font-weight:600}
.spb.hi{background:var(--okbg);color:var(--ok)}
.spb.lo{background:var(--fbbg);color:var(--fb)}
.fr{margin:6px 2px 0;color:var(--dim);font-size:12px}.fr summary{cursor:pointer}.fr p{margin:4px 0 0;line-height:1.6}.sep{color:var(--dim);margin:0 5px}
tr.r[data-q]{cursor:pointer}tr.r:hover td,tr.gr:hover td,.ut tr:hover td,tr.sr:hover td,tr.r.act td{background:#1b283b}.ehint{color:#8fb4ff;font-size:11px}
td.t{color:var(--dim)}td.d{color:var(--dim);font-size:12px;min-width:110px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
table.ts th,table.ts td{padding:3px 4px}
table.ts td.nc{max-width:190px;overflow:hidden;text-overflow:ellipsis}
table.ts .snt{display:inline-block;max-width:70px;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom}
.k,.g,.b{display:inline-block;border-radius:999px;padding:0 5px;font-size:11px;line-height:16px;margin:0}
.k{border:1px solid;font-family:ui-monospace,Consolas,monospace}.k.off{opacity:.55;text-decoration:line-through}
.g{color:#090e16;font-weight:700}.b.ok{background:var(--okbg);color:var(--ok)}.b.fb{background:var(--fbbg);color:var(--fb)}.b.er{background:var(--erbg);color:var(--er)}
.m{font-weight:600}.mn{white-space:nowrap}.dot{font-size:9px;vertical-align:1px;margin-right:3px}.arrow{color:var(--dim);margin:0 4px}
.dim{color:var(--dim)}.code{color:var(--er);font-weight:600}.empty{color:var(--dim);padding:10px;background:var(--card);border:1px solid var(--line);border-radius:8px}
.live{width:100%;display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:6px;color:var(--dim)}
.up{background:linear-gradient(180deg,rgba(255,255,255,.025),rgba(255,255,255,0)),var(--card);border:1px solid var(--line);border-radius:7px;padding:4px 10px;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:2px}
.uph,.upq{display:flex;align-items:center;flex-wrap:wrap;gap:2px 9px;min-width:0}.uph{white-space:nowrap}
.uph .provider{font-size:12px}.un{white-space:nowrap}.un em{font-style:normal;color:var(--dim)}
.live b{color:var(--fg)}.qerr{margin-left:auto}.qerr b{color:var(--fb)}
.upq{color:var(--dim);min-height:16px}.qlabel,.qna,.qkey{color:var(--dim);font-size:11px;white-space:nowrap}.qmeters{display:inline-flex;align-items:center;flex-wrap:wrap;gap:2px 8px}
.meter{display:inline-flex;align-items:center;gap:4px;cursor:help;white-space:nowrap;font-size:11px}.meter .ml{color:var(--dim)}
.meter i{width:38px;height:5px;border-radius:999px;background:linear-gradient(to right,var(--hue) var(--pct),#1e293b var(--pct))}
.sk{color:var(--dim)}.sv{color:var(--dim);min-width:0}.sv b{color:var(--accent)}
.kn{color:var(--accent);margin-right:8px;font-size:11px}.lk{white-space:nowrap}.tg td:nth-child(5){white-space:normal}
.provider{color:var(--up);font-weight:600;white-space:nowrap}.provider.alt{color:var(--up2)}
.flt{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:3px 0 4px}
.chain-sum{color:var(--dim);font-size:11px;margin:3px 0 1px;line-height:1.55;overflow-wrap:break-word}.chain-sum b{color:var(--fg);font-weight:600;white-space:nowrap}.cs-sep{color:var(--line2);margin:0 6px}.cs-note{opacity:.85}
.flts{display:inline-flex;gap:2px;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:2px}
.fc{background:none;border:0;color:var(--dim);font:inherit;font-size:11px;padding:1px 8px;border-radius:4px;cursor:pointer}.fc:hover{color:var(--fg)}.fc.on{background:var(--card2);color:var(--accent);font-weight:600}
.fs{flex:1 1 180px;max-width:300px;min-width:120px;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:3px 8px;font:inherit;font-size:12px}.fs:focus{outline:none;border-color:var(--accent)}
.fltc{color:var(--dim);font-size:11px}
.toast{position:fixed;right:14px;bottom:14px;z-index:80;padding:6px 12px;border-radius:8px;background:var(--card2);border:1px solid var(--accent);color:var(--accent);font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,.55)}.toast[hidden]{display:none}.toast.bad{border-color:var(--er);color:var(--er)}
.set-page{display:flex;flex-direction:column;gap:8px;padding-bottom:8px;min-width:0}
.set-bar{position:sticky;top:0;z-index:4;display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;padding:6px 10px;background:rgba(16,25,38,.95);backdrop-filter:blur(8px);border:1px solid var(--line);border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.22)}
.set-nav{display:flex;gap:2px;flex:0 1 auto;background:var(--bg);padding:3px;border-radius:8px;border:1px solid var(--line)}
.set-nav button{padding:5px 13px;border:0;border-bottom:2px solid transparent;border-radius:6px;background:none;color:var(--dim);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s}
.set-nav button:hover,.set-nav button:focus-visible{color:var(--fg);background:var(--card2)}
.set-nav button.on{background:#153136;border-bottom-color:var(--accent);color:var(--accent);font-weight:600}
.set-tip{color:var(--dim);font-size:11px;margin-left:auto}
.set-panes{display:block;min-width:0}
.set-pane[hidden]{display:none}
.set-card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 16px;min-width:0;box-shadow:0 6px 20px rgba(0,0,0,.18)}
.set-card h3{font-size:13px;color:var(--accent);margin:0 0 8px;padding-bottom:6px;border-bottom:1px solid var(--line)}
.set-page .ds{padding:10px 0;border-bottom:1px solid var(--line);min-width:0}.set-page .ds:last-child{border-bottom:0;padding-bottom:2px}
.set-page h4{margin:0 0 7px;font-size:12px;font-weight:600;display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}
.set-page p{margin:4px 0 4px;line-height:1.5}
.fline{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;margin:3px 0}
.fld{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.set-page input,.set-page select{font:inherit;font-size:12px;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:3px 7px;min-width:0;max-width:100%}
.set-page input[type=number]{width:66px;text-align:right}.set-page input[type=time]{padding:2px 5px}
.set-page input:focus,.set-page select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px rgba(45,212,191,.16)}.set-page input[type=checkbox]{accent-color:var(--accent);margin:0 4px 0 0;padding:0;width:14px;height:14px;flex:none}
.chk{display:inline-flex;align-items:center;font-weight:400;color:var(--fg);cursor:pointer}
.res-list{display:grid;gap:10px;margin-top:6px}
.res-up{border:1px solid var(--line2);border-radius:10px;background:var(--card2);padding:9px 12px;display:grid;gap:8px;transition:border-color .15s}
.res-up.collapsed .res-groups,.res-up.collapsed > .res-up-sc{display:none}
.res-up.off,.res-g.off,.res-k.off{opacity:.78;border-style:dashed}
.res-up-h,.res-g-h,.res-k{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}
.res-tog{width:22px;height:22px;padding:0;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--dim);font-size:12px;line-height:1;cursor:pointer;display:inline-grid;place-items:center}
.res-tog:hover{border-color:var(--accent);color:var(--accent)}
.res-sum{font-size:11px;color:var(--dim);background:var(--bg);border:1px solid var(--line);padding:1px 8px;border-radius:999px}
.res-groups{display:grid;gap:7px;padding-left:12px;border-left:2px solid var(--line)}
.res-g{border:1px solid var(--line);border-radius:8px;background:var(--bg);padding:7px 10px;display:grid;gap:6px}
.res-keys{display:grid;gap:5px;padding-left:12px;border-left:2px solid var(--line)}
.res-k{padding:4px 8px;border:1px solid var(--line);border-radius:7px;background:var(--card2)}
.rc-sched{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
.rc-sched .rc-body{display:grid;gap:4px;padding:5px 8px;border:1px dashed var(--line2);border-radius:7px;background:rgba(15,23,42,.45)}
.rc-sched .rc-body[hidden]{display:none}
.rc-sched.draft .rc-body{border-color:#64748b;opacity:.76}
.rc-head{display:flex;align-items:center;gap:8px}
.win-list{display:grid;gap:4px}
.win-rows{display:grid;gap:4px}
.win-row{display:flex;align-items:center;flex-wrap:wrap;gap:5px 8px}
.win-add{justify-self:start}
.res-uw,.res-gw,.res-kw{width:56px}
.res-gn{width:96px}
.gsh{color:var(--dim);min-width:56px;text-align:right;font-size:11px}
.fbl,.swl{display:grid;gap:8px;margin:4px 0 6px;min-width:0;max-width:100%}
.m-card{display:grid;gap:7px;padding:8px 11px;background:var(--card2);border:1px solid var(--line);border-radius:9px}
.m-flow{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
.m-chip{display:inline-flex;align-items:center;gap:4px;background:var(--bg);border:1px solid var(--line);border-radius:7px;padding:3px 5px}
.m-chip select{font-size:11px;padding:2px 5px;border-color:transparent;background:var(--card2)}
.m-chip select:hover,.m-chip select:focus{border-color:var(--accent)}
.m-sel{min-width:185px;max-width:240px}
.fb-targets{display:inline-flex;align-items:center;flex-wrap:wrap;gap:5px}
.m-acts{margin-left:auto;display:inline-flex;align-items:center;gap:5px;flex:none}
.fb-chip-del{background:none;border:0;color:var(--dim);cursor:pointer;padding:0 4px;font-size:13px;line-height:1}.fb-chip-del:hover{color:var(--er)}
.fb-ar{color:var(--dim);font-weight:600;padding:0 2px}
.wd-bar{display:inline-flex;gap:3px;flex-wrap:wrap;align-items:center}
.wd-btn{padding:1px 7px;border:1px solid var(--line);border-radius:4px;background:var(--bg);color:var(--dim);font:inherit;font-size:11px;line-height:18px;cursor:pointer;transition:background .1s,color .1s,border-color .1s}
.wd-btn:hover{border-color:var(--dim);color:var(--fg)}.wd-btn.on{background:#15363a;border-color:var(--accent);color:var(--accent);font-weight:600}
.sw-row.off{opacity:.72;border-style:dashed}
.sw-en-lbl{font-size:11px;margin-right:2px}
.ks-ctrl,.sw-line{display:flex;align-items:center;flex-wrap:wrap;gap:5px 9px}
.ks-g,.ks-lbl{font-size:11px;color:var(--dim)}.ks-st{font-size:11px;margin-left:auto;padding:1px 8px;border-radius:999px}.ks-st.ok{color:var(--accent);background:rgba(45,212,191,.1)}.ks-st.bad{color:var(--er);background:rgba(248,113,113,.1)}
.sw-mode{font-size:11px}
.sw-rs-lbl{font-size:11px;color:#cbd5e1}
.tj{display:block;width:100%;height:200px;margin-top:6px;padding:7px 9px;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:7px;font:12px/1.5 ui-monospace,Consolas,monospace;resize:vertical;tab-size:2}
.tj:focus{outline:none;border-color:var(--accent)}
.df{position:sticky;bottom:0;z-index:4;display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--line2);border-radius:9px;background:rgba(21,30,44,.96);backdrop-filter:blur(6px)}
.dmsg{flex:1 1 auto;min-width:0;max-height:56px;overflow:auto;color:var(--dim);font-size:12px}.dmsg.ok{color:var(--accent)}.dmsg.bad{color:var(--er)}
.dbtn{flex:0 0 auto;padding:4px 16px;border:1px solid var(--accent);border-radius:6px;background:var(--accent);color:#06201c;font:inherit;font-weight:600;cursor:pointer}.dbtn:hover{filter:brightness(1.08)}.dbtn:disabled{opacity:.6;cursor:default}
.dbtn.ghost{background:none;color:var(--fg);border-color:var(--line);font-weight:400}.dbtn.ghost:hover{border-color:var(--dim);filter:none}
.dbtn.mini{padding:1px 8px;font-size:11px}
.set-page .free-opt{padding:9px 12px;background:#11272e;border:1px solid #23484f;border-radius:9px;margin:2px 0 4px}
.free-opt label{display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:600;cursor:pointer}
.free-opt p{margin:3px 0 0}.free-opt code{color:var(--accent)}
.set-page .free-opt input{appearance:none;display:grid;align-items:center;width:40px;height:22px;flex:none;margin:0;border:0;border-radius:20px;cursor:pointer;background:#475b72;padding:0}
.free-opt input:before{content:"";display:block;width:16px;height:16px;border-radius:50%;background:white;transform:translateX(3px);transition:transform .15s}
.free-opt input:checked{background:var(--accent)}.free-opt input:checked:before{transform:translateX(21px);background:#062824}
.nc{max-width:260px;overflow:hidden;text-overflow:ellipsis}
.nb{margin-left:4px;padding:0 4px;border:1px solid var(--line);border-radius:4px;background:none;color:var(--dim);font:11px/14px ui-monospace,Consolas,monospace;cursor:pointer;vertical-align:1px}.nb:hover{color:var(--fg);border-color:var(--dim)}
.snt{margin-left:5px;color:var(--dim)}
.sn{display:inline-block;max-width:120px;margin-left:5px;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom;color:var(--dim)}
.ni{width:150px;max-width:100%;background:var(--bg);color:var(--fg);border:1px solid var(--accent);border-radius:6px;padding:1px 6px;font-family:inherit;font-size:12px}
.upq em,.rt-quota em{font-style:normal}.upq em.upd,.rt-quota em.upd{color:var(--dim)}
.gfp{margin-top:6px;border-top:1px dashed var(--line);padding-top:5px;font-size:11px}
.gfp summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 9px;cursor:pointer;list-style:none}
.gfp summary::-webkit-details-marker{display:none}
.gfs{padding:0 6px;border-radius:999px;font-weight:600;background:#1e293b;color:var(--dim);font-size:10px;line-height:16px}
.ef{display:inline-block;margin-left:5px;padding:0 4px;font-size:10px;line-height:14px;border-radius:4px;border:1px solid var(--line);color:var(--dim);background:var(--card2);vertical-align:1px;font-weight:400}
.ef.on{color:var(--accent);border-color:var(--accent)}
.gfs.ready{background:var(--okbg);color:var(--ok)}.gfs.stale{background:var(--fbbg);color:var(--fb)}.gfs.blocked,.gfs.empty{background:var(--erbg);color:var(--er)}
.gfb{padding:2px 8px;font-size:11px;margin-left:auto;border:1px solid var(--line);border-radius:6px;background:var(--card2);color:var(--fg);cursor:pointer}
.gfb:hover:not(:disabled){border-color:var(--accent);color:var(--accent)}.gfb:disabled{opacity:.5;cursor:default}
.gftw{overflow-x:auto;margin-top:4px;max-height:36vh;overscroll-behavior:contain}
.gft{width:100%;border-collapse:collapse;font-size:11px}.gft th,.gft td{padding:2px 5px;border-bottom:1px solid var(--line)}
.gft th{position:sticky;top:0;background:var(--card2)}.gft tr.offg td{opacity:.65}
.gfc{display:inline-block;margin-left:3px;padding:0 4px;border-radius:3px;border:1px solid var(--line);color:var(--dim);font-size:10px;line-height:14px;white-space:nowrap}
.gfc.on{border-color:#2a7f62;color:#3dd6a5;background:#102920}
.gfp summary .sk{flex-basis:auto;white-space:nowrap}
.gfp summary:before{content:"";width:6px;height:6px;border:solid var(--dim);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
.gfp[open] summary:before{transform:rotate(45deg)}
.gfp summary:hover .sk{color:var(--accent)}
.gfp summary b{overflow-wrap:anywhere}.gfmeta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px;margin-top:5px}
@media (max-width:1040px){
  .uu,.set-grid{grid-template-columns:minmax(0,1fr)}
  table.ts,table.ts>tbody{display:block;width:100%;min-width:0}
  table.ts tr:has(th){display:none}
  table.ts tr.sr:not([hidden]){display:grid;grid-template-columns:repeat(4,minmax(0,1fr));align-items:center;background:var(--card);border:1px solid var(--line);border-radius:8px;margin:5px 0;padding:5px 6px;gap:3px 4px}
  table.ts tr.sr td{min-width:0;max-width:none;padding:1px 3px;background:none;white-space:normal;overflow-wrap:anywhere}
  table.ts tr.sr td:first-child{grid-column:1;grid-row:1}
  table.ts tr.sr td.nc{grid-column:2/-1;grid-row:1;text-align:right}
  table.ts tr.sr td:nth-child(3){grid-column:1;grid-row:2}
  table.ts tr.sr td:nth-child(4){grid-column:2/4;grid-row:2}
  table.ts tr.sr td.pc{grid-column:4;grid-row:2;justify-self:end}
  table.ts tr.sr td:nth-child(n+5):nth-child(-n+12){font-size:11px;text-align:left}
  table.ts tr.sr td:nth-child(n+5):nth-child(-n+12)::before{display:block;color:var(--dim);font-size:10px}
  table.ts tr.sr td:nth-child(5)::before{content:"成功"}
  table.ts tr.sr td:nth-child(6)::before{content:"最近输入"}
  table.ts tr.sr td:nth-child(7)::before{content:"峰值"}
  table.ts tr.sr td:nth-child(8)::before{content:"压缩"}
  table.ts tr.sr td:nth-child(9)::before{content:"均值间隔"}
  table.ts tr.sr td:nth-child(10)::before{content:"间隔"}
  table.ts tr.sr td:nth-child(11)::before{content:"最近压缩"}
  table.ts tr.sr td:nth-child(12)::before{content:"前 → 后"}
  table.ts tr.sr td.fc{grid-column:1/-1;grid-row:5;margin-top:2px}
  table.ts .fwrap{display:flex;flex-wrap:wrap;width:100%;gap:4px}
  table.ts select.fm{flex:1 1 160px;min-width:0;width:auto}
  table.ts select.fe{flex:1 1 92px;min-width:0;width:auto}
  table.ts select.ff{flex:0 1 82px;min-width:0;width:auto}
  table.ts select.fi{flex:0 1 82px;min-width:0;width:auto}
  table.ts select.fm,table.ts select.fe,table.ts select.ff,table.ts select.fi,table.ts select.sp{min-height:32px;font-size:12px}
}
@media(max-width:720px){
  body{padding:4px 7px 12px}
  h1{font-size:13px;min-height:26px}
  .head-row{padding-right:158px;min-height:26px;gap:2px 6px}
  .stats .meta-pill{display:none}
  .stats .meta-rtt{display:inline-flex}
  .stats .meta-time{font-size:10px}
  .top .acts{height:26px}
  .acts .act{padding:0 6px;font-size:10px;gap:3px}
  .rt-strip{padding:4px 7px;gap:3px 6px;font-size:11px;min-width:0}
  .rt-seg{max-width:100%;min-width:0}
  .rt-seg+.rt-seg{padding-left:0;border-left:0}
  .rt-right{margin-left:0;justify-content:flex-start}
  .rt-ad{font-size:10px;overflow-wrap:anywhere}
  .rt-pill{white-space:normal;height:auto;min-height:20px;line-height:1.3;padding:2px 7px;border-radius:7px;max-width:100%;flex-wrap:wrap;overflow-wrap:anywhere}
  .meter i{width:26px}
  .tabs{overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}
  .tabs a{flex:1 0 auto;padding:7px 4px;font-size:12px}
  .tabs a[href="?tab=settings"]{margin-left:0}
  .live{grid-template-columns:minmax(0,1fr)}
  .gftw,.wrap,table.ut{overscroll-behavior-x:contain}
  .u{--ch:max(180px,calc(100vh - 250px - var(--lh,190px) - var(--qh,60px)));overflow-x:visible}
  table.ut{display:block;width:100%;min-width:0;overflow-x:auto;-webkit-overflow-scrolling:touch}
  .wrap{-webkit-overflow-scrolling:touch}
  .wrap th:first-child,.wrap td:first-child{position:sticky;left:0;z-index:1;background:var(--card)}
  .wrap th:first-child{background:var(--bg)}
  .wrap tr:hover td:first-child,.wrap tr.act td:first-child{background:#1b283b}
  table.ts td:first-child{position:static;background:none}
  .tg{min-width:620px}
  td.d{max-width:200px}
  .nb{min-width:22px;min-height:22px;line-height:20px}
  .flt{gap:4px}.fs{max-width:none;min-width:100px;padding:4px 8px}.fc{padding:3px 7px}
  .ql{grid-template-columns:minmax(0,1fr)}
  .qi{display:flex;flex-wrap:wrap;height:auto;min-height:30px;white-space:normal;padding:3px 7px;column-gap:5px;row-gap:2px}
  .qi .mn{flex:0 1 auto;min-width:0}.qe,.qt{margin-left:auto}.qs{flex:0 0 72px}
  .qpop{width:calc(100vw - 14px);max-height:62vh}
  .set-bar{padding:4px 5px;gap:4px}
  .set-nav{width:100%;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px}
  .set-nav button{padding:6px 2px;font-size:12px}
  .set-tip{display:none}
  .set-card{padding:8px 10px}
  .set-page input:not([type=checkbox]),.set-page select{min-height:34px;font-size:14px}
  .set-page .fline{gap:4px 8px}
  .set-page .fld{flex-wrap:wrap;white-space:normal;max-width:100%;min-width:0}
  .set-page .grp{grid-template-columns:minmax(0,1fr)}
  .set-page .fbr{grid-template-columns:minmax(0,1fr) auto minmax(0,1fr) auto;gap:4px}
  .set-page .df{padding:6px 8px;padding-bottom:max(6px,env(safe-area-inset-bottom))}
  .set-page .dbtn{min-height:36px;padding:4px 12px}
  .set-page .tj{height:180px;font-size:13px}
}
@media(max-width:440px){
  .head-row{padding-right:104px}
  .acts .act span{display:none}
  .acts .act{padding:0 9px}
  .acts .act.warn span{display:inline}
}
@media(min-width:1041px) and (max-height:620px){
  .head-row{min-height:24px}.top .acts{height:24px}
  .tabs a{padding:2px 12px}.top{margin-bottom:2px}
  .rt-strip{padding:2px 8px;min-height:26px}
}
</style></head><body>
<div class="top"><div id="head">${p.head}</div><span id="err" class="err"></span><div class="acts" role="group" aria-label="快捷操作"><button type="button" id="bref" class="act" title="立即刷新数据" aria-label="刷新"><i class="ico-ref" aria-hidden="true"></i><span>刷新</span></button><button type="button" id="brst" class="act" title="清空所有 key 的冷却与熔断状态" aria-label="清熔断"><i class="ico-rst" aria-hidden="true"></i><span>清熔断</span></button><button type="button" id="bsav" class="act" title="立即把内存统计与会话写入落盘文件" aria-label="存盘"${d.persist ? '' : ' hidden'}><i class="ico-sav" aria-hidden="true"></i><span>存盘</span></button></div></div>
<div class="bar"><nav id="tabs" class="tabs">${p.tabs}</nav></div>
<div id="pane">${p.pane}</div>
<div id="qpop" class="qpop" role="dialog" hidden></div>
<div id="toast" class="toast" hidden></div>
<noscript><meta http-equiv="refresh" content="30"></noscript>
<script>window.__rb=${JSON.stringify(BUILD)};window.__ri=${REFRESH_S}</script>
${PAGE_JS}
</body></html>`;
}

// ---- 管理端点：健康检查、查询页面（整页 / JSON / ajax / 设置数据）、写操作（强制模型、会话备注、设置、存盘、清空熔断）----
// 全部先过同一道 Basic Auth（见 adminAllowed）；看板路径是 /__dashboard（2026-12-29a 起，原 /__relay_proxy_recent 已停用回 404），
// 健康检查是 /__relay_proxy_health；不认识的 /__relay_proxy* 或 /__dashboard 路径回 404，绝不转给上游。改变状态的动作只认 POST。
const WWW_AUTH = { 'www-authenticate': 'Basic realm="relay-retry-proxy", charset="UTF-8"' };
function serveAdmin(req, res) {
  const url = req.url, get = req.method === 'GET', post = req.method === 'POST';
  const matches = [...url.matchAll(/[?&](force|note|priority|settings|save|reset|go_free_refresh|upstream_check)=1(?:&|$)/g)];
  if (post && matches.length > 1) return replyJson(res, 400, { ok: false, error: '不能同时指定多个写动作' });
  const kind = matches[0]?.[1];
  const known = (url === '/__relay_proxy_health' && get) || (/^\/__dashboard(\?.*)?$/.test(url) && (get || (post && kind)));   // 写操作只认 POST，而且要带 ?force|note|settings|save|reset|go_free_refresh|upstream_check=1
  if (!known) return replyJson(res, 404, { ok: false, error: '没有这个管理路径（管理端点一律不转发）' });
  if (!RECENT_USER || !RECENT_HASH) return replyJson(res, 403, { ok: false, error: '管理端点没有配置口令（relay-proxy.config.json 里的 recent_page_user / recent_page_pass_sha256），已关闭' });
  if (!adminAllowed(req)) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...WWW_AUTH });
    res.end('需要用户名和口令（relay-proxy.config.json 里的 recent_page_user / recent_page_pass_sha256）');
    return;
  }
  if (url === '/__relay_proxy_health') return serveHealth(req, res);
  return post ? serveWrite(req, res) : serveDashboard(req, res);
}
function serveHealth(req, res) {                          // 健康检查：进程信息、各上游 / key 池的状态、此刻的规则。不含 key 本身
  const usage = usageData(Date.now()), pool = primary.pool;
  const body = { ok: true, build: BUILD, upstream: UP.origin, upstreams: usage.upstreams.map((u, i) => ({ ...u, keys: poolOf(upstreams[i].name).keysOpenNow() })), sessionRouting: { enabled: SNAP.routerOn, idleMinutes: SNAP.idleMinutes, peak: peakHours(Date.now()), force: SNAP.forceOn, forced: [...sessions.values()].filter(e => e.force).length }, refreshS: REFRESH_S, night: nightInfo(), modelUpstreams: Object.fromEntries([...registry.byModel].map(([id, ids]) => [id, ids[0]])), port: PORT, maxConcurrent: Number.isFinite(MAXC) ? MAXC : 'unlimited', inFlight: transport.inFlight, queued: transport.queued, fallbacks: SNAP.fallbacks, fallbackOpen: fbOpenNow(), recent: { max: RECENT_MAX, count: RECENT.length }, chat: { enabled: !!(SNAP.chat && SNAP.chat.enabled), models: SNAP.chat ? SNAP.chat.models.map(m => m.model) : [], activeTurns: chatService ? chatService.activeTurnCount : 0, activeCompactions: chatService ? chatService.activeCompactions() : 0, store: chatStore ? chatStore.stats() : null }, usage: { hours: usage.hours, step_min: usage.step_min, calls: usage.total, failed: usage.failed }, quota: { calls: usage.quota.total, combos: usage.quota.rows.length }, gzip: { level: SNAP.GZIP_LEVEL, minBytes: SNAP.GZIP_MIN, pausedUntil: primary.gzipUntil > Date.now() ? new Date(primary.gzipUntil).toISOString() : null }, stream: { on: SNAP.STREAM, pausedUntil: primary.streamUntil > Date.now() ? new Date(primary.streamUntil).toISOString() : null },
    keyPool: { file: SNAP.raw.key_pool_file || null, groupWeights: pool.GROUP_WEIGHTS, groupNotes: pool.GROUP_NOTES, keys: pool.keysOpenNow(), allowCount: pool.allow.length, pick: SNAP.KEY_PICK, holdSeconds: SNAP.KEY_HOLD_MS / 1000, sticky: SNAP.KEY_PICK === 'sticky' ? pool.holds() : {} },
    persist: persistInfo(), pid: process.pid, started: START.toISOString(),
    // 2026-12-17 起：跨模型策略、规则表、会话上限、资源预算、attempt 汇总、配置文件的热加载状态、能力注册表
    policy: SNAP.policy, routing: routingInfo(), upstreamHealth: upstreamHealthList(), sessions: { max: SNAP.SESSION_MAX, ttlMinutes: SNAP.SESSION_TTL_MS / 60000, count: sessions.size, overflow: store.overflow }, resources: { ...transport.stats(), rss: process.memoryUsage().rss }, adaptiveConcurrency: adaptive.snapshot(Date.now()), concurrentMode: SNAP.CONC_MODE, adaptiveQueueTimeoutS: Math.round(SNAP.CONC_QUEUE_TIMEOUT_MS / 1000), adaptiveConcurrencyBoost: SNAP.CONC_BOOST, concurrentOverflowFallback: SNAP.CONC_OVERFLOW, concurrentOverflowIdleMinutes: SNAP.CONC_OVERFLOW_IDLE_MIN, concurrentOverflowForceFallback: SNAP.CONC_OVERFLOW_FORCE, concurrentOverflowWaitS: SNAP.CONC_OVERFLOW_WAIT_S, limits: SNAP.limits, retry: SNAP.retry, tele: tele.view(), config: config.status() };
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
  res.end(JSON.stringify(body));
}
function serveJsonPost(req, res, limit, handler) {       // 查询页面上的写操作（POST，JSON 请求体）共用的开头：只收 JSON → 大小上限 → 解析成一个对象交给 handler(o, answer)。返回 true = 已经回应
  const answer = (code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD }); res.end(JSON.stringify(body)); };
  // 只收 JSON：别的网页发起的跨站 POST 带不了 application/json（那种请求要先预检，这里不答预检），所以不用再比对来源
  if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) { req.resume(); answer(415, { ok: false, error: '只接受 JSON' }); return true; }
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size <= limit) chunks.push(c); });
  req.on('end', () => {
    let o = null; try { o = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 按格式不对处理 */ }
    if (size > limit) return answer(413, { ok: false, error: '请求体太大' });
    try { handler(o, answer); } catch (e) { answer(500, { ok: false, error: '内部错误：' + e.message }); }
  });
  return true;
}
// ---- 设置（2026-12-16h，见文件头 15）：页面对话框读写的那几项 + "路由配置"里的白名单 ----
const ROUTING_KEYS = ['fallbacks', 'fallback_error_pattern', 'fallback_cooldown_ms', 'fallback_probe_ms', 'retry_waits_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'key_error_pattern', 'model_upstreams', 'model_providers',
  'model_switch_policy', 'night_switch_grace_seconds', 'night_model', 'night_providers', 'routing_rules', 'model_capabilities', 'session_max', 'session_ttl_minutes', 'max_request_bytes', 'max_buffered_bytes', 'max_queued', 'queue_timeout_ms', 'upload_idle_timeout_ms', 'retry_budget_ms', 'max_attempts', 'retry_jitter', 'go_free'];   // "路由配置"里能改的配置项（白名单）。口令的哈希、key 池 / 令牌文件的路径、日志路径、监听端口这些不在里面；key_pick / key_hold_seconds / 夜间开关和时段也不在（它们是表单上的控件，一项只留一个入口）
const restartNeeded = () => false;                      // 2026-12-24e 起所有设置项（含 model_upstreams / model_providers）都支持热加载
const serSched = sc => (sc && Array.isArray(sc.windows) ? { enabled: !!sc.enabled, windows: sc.windows.map(({ days, from, to }) => ({ days, from, to })) } : null);
function keySchedulesList(now = Date.now()) {
  const out = [];
  for (const d of upstreams) {
    const pool = d.pool;
    if (!pool) continue;
    for (const k of pool.KEYS) {
      out.push({
        keyRef: d.name + ':' + k.id,
        upstream: d.name,
        upstreamLabel: upstreamName(d.name),
        group: k.group,
        note: pool.groupNote(k.group),
        label: k.label,
        account: k.account || '',
        active: pool.isKeyActive(k, now),
        schedule: serSched(pool.keyScheduleOf(k)),
      });
    }
  }
  return out;
}
function resourcesTree(now = Date.now()) {
  const out = [];
  for (const d of upstreams) {
    const pool = d.pool;
    if (!pool) continue;
    const gList = pool.groupsInfo(now).list;
    const groups = gList.map(g => {
      const keys = pool.KEYS.map((k, i) => {
        if (k.group !== g.group) return null;
        return {
          keyRef: d.name + ':' + k.id,
          id: k.id,
          label: k.label,
          account: k.account || '',
          relayGroup: pool.relayGroupOf(k, i) || '',
          poolWeight: k.weight,
          weightOverride: pool.KEY_WEIGHTS.has(k.id) ? pool.KEY_WEIGHTS.get(k.id) : null,
          active: pool.isKeyActive(k, now),
          schedule: serSched(pool.keyScheduleOf(k)),
        };
      }).filter(Boolean);
      return {
        group: g.group,
        note: g.note || '',
        color: groupColor(scoped(d.name, g.group)),
        weight: g.weight,
        share: g.share,
        active: g.active && !(g.keys > 0 && g.activeKeys === 0),
        activeKeys: g.activeKeys,
        totalKeys: g.keys,
        schedule: serSched(pool.groupScheduleOf(g.group)),
        keys,
      };
    });
    out.push({
      upstream: d.name,
      label: upstreamName(d.name),
      isPrimary: d === primary,
      hasPoolFile: !!d.spec?.key_pool_file,
      weight: hasOwn(SNAP.upstreamWeights || {}, d.name) ? SNAP.upstreamWeights[d.name] : null,
      active: pool.isUpstreamActive(now),
      schedule: serSched(pool.UPSTREAM_SCHEDULE),
      groups,
    });
  }
  return out;
}
function providerModelsMap() {
  const pref = ['deepseek-v4.1-flash', GO_FREE_ALIAS, 'kimi-k3.2-flash', 'glm-5.4', 'minimax-m3.1-flash', 'glm-5.3-flash', 'kimi-k3'];
  const rank = m => { const i = pref.indexOf(canon(m)); return i < 0 ? 99 : i; };
  const out = {};
  for (const d of upstreams) {
    const seen = new Set(), list = [];
    const add = raw => {
      const s = String(raw || '').trim(), c = canon(s);
      if (!s || !c || isRetiredModel(s) || c === GO_CHAT_ALIAS || seen.has(c)) return;
      seen.add(c); list.push(s);
    };
    if (d === primary) {
      if (Array.isArray(SNAP.PRIMARY_MODELS)) SNAP.PRIMARY_MODELS.forEach(add);
      for (const k of d.pool?.keysOpenNow() || []) for (const m of k.models || []) add(m);
      for (const m of Object.keys(CAPABILITIES)) if (CAPABILITIES[m]?.[PRIMARY]) add(m);
    } else {
      for (const m of d.spec?.models || []) add(m);
      for (const k of d.pool?.keysOpenNow() || []) for (const m of k.models || []) add(m);
      if (d.name === GO_PROVIDER) {
        for (const m of goEffortCache.models || []) add(m);
        for (const row of goFreePool?.snapshot?.discovered || []) if (row?.id) add(row.id);
        if (SNAP.goFree?.enabled) add(GO_FREE_ALIAS);
        for (const m of Object.keys(CAPABILITIES)) if (CAPABILITIES[m]?.[GO_PROVIDER]) add(m);
      }
    }
    list.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    out[d.name] = list;
  }
  return out;
}
function settingsInfo() {                                 // 设置对话框里的那一份数据（GET ?settings=1；保存以后回的也是这一份）：前几块取内存里正在用的值，"路由配置"取配置文件里现在写的
  if (!keyInfo.size) scheduleKeyInfo();
  const go = goEndpoint(); if (go) void refreshGoEfforts(go);
  let c = {};
  try { c = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* 文件正被替换、或者写坏了：路由那一块先按空的显示，保存的时候会再读一次 */ }
  c = isObj(c) ? c : {};
  const routing = {};
  for (const k of ROUTING_KEYS) if (hasOwn(c, k)) routing[k] = c[k];
  const swView = (SNAP.scheduleSwitches && SNAP.scheduleSwitches.length)
    ? SNAP.scheduleSwitches
    : (SNAP.night.on && SNAP.night.providers.length ? [{
        id: 'night-opencode',
        enabled: SNAP.night.on,
        from_provider: PRIMARY,
        from_models: ['*'],
        to_provider: SNAP.night.providers[0],
        to_model: SNAP.night.model,
        effort: '',
        restrict_source: true,
        windows: [{ days: SNAP.night.days || [...ALL_DAYS], from: SNAP.night.hm[0], to: SNAP.night.hm[1] }],
        switch_mode: 'grace',
        idle_minutes: 0,
        max_wait_seconds: SNAP.night.forceAfterSeconds,
      }] : []);
  return { refreshS: REFRESH_S, night: nightInfo(), session: { routing: SNAP.routerOn, force: SNAP.forceOn, idleMinutes: SNAP.idleMinutes }, pool: { pick: SNAP.KEY_PICK, holdSeconds: SNAP.KEY_HOLD_MS / 1000 }, concurrent: { mode: SNAP.CONC_MODE, queueTimeoutS: Math.round(SNAP.CONC_QUEUE_TIMEOUT_MS / 1000), boost: SNAP.CONC_BOOST, overflowFallback: SNAP.CONC_OVERFLOW, overflowIdleMinutes: SNAP.CONC_OVERFLOW_IDLE_MIN, overflowForceFallback: SNAP.CONC_OVERFLOW_FORCE, overflowWaitS: SNAP.CONC_OVERFLOW_WAIT_S }, groups: groupInfo().list, groupsHtml: groupHtml(), keySchedules: keySchedulesList(), resources: resourcesTree(), providers: upstreams.map(d => ({ id: d.name, label: upstreamName(d.name) })), modelsByProvider: providerModelsMap(), scheduleSwitches: swView, routing, restartNeeded: restartNeeded(), file: path.basename(cfgPath), cli: HOT_KEYS.filter(k => hasOwn(cli, k)), policy: SNAP.policy, config: config.status() };
}
// New API 各分组的负载 = key 池文件（keys.json）里的 group_weights（组间分流比例）。对话框里按组填；保存时只改写文件里的这一项，key 本身不碰、也永远不会出现在接口和页面里
function groupInfo() { return primary.pool.groupsInfo(); }   // key 池里现在有哪些组：各几把 key、组间权重（没配的按 1 算）、按权重占总流量多少。顺序同"分组负载"tab：先列配了权重的，再列其余的
function groupHtml() {                                    // 对话框里"各分组的负载"那一块的 HTML（在代理这边拼：组名、备注都转义过；页面脚本只管放进去、再把输入框的值收上来）
  const { list, disabled } = groupInfo();
  if (!list.length) return '<span class="dim">key 池里还没有分组</span>';
  return list.map(g => `<div class="gr${g.weight === 0 || g.scheduledOff ? ' offg' : ''}"><span class="g" style="background:${groupColor(g.group)}">${esc(g.group)}</span><span class="dim" title="${esc(g.note ? '备注：' + g.note : '这个组里的 key 数')}">${g.keys ? (g.activeKeys !== undefined && g.activeKeys < g.keys ? `${g.activeKeys}/${g.keys} 把生效` : g.keys + ' 把 key') : '没有 key'}${g.note ? ' · ' + esc(g.note) : ''}</span><label class="fld">权重 <input class="gw" data-g="${esc(g.group)}" type="number" min="0" max="1000" step="1" value="${g.weight === null ? '' : g.weight}" placeholder="1" aria-label="组 ${esc(g.group)} 的权重"></label><span class="gsh">${g.weight === 0 ? '0% · 暂停' : g.scheduledOff ? '0% · 未在时段' : g.share + '%'}</span></div>`).join('') + (disabled.length ? `<div class="dim">已停用的组：${disabled.map(esc).join('、')}（在 key 池文件的 disabled_groups 里，这里的设置改不了它）</div>` : '');
}
async function savePrimaryPoolMeta({ weights = null, notes = null } = {}) {   // 把组间权重 / 备注写回 key 池文件的 group_weights / group_notes：别的一个字节不动（key、allow、停用的组、注释…），写之前先读回来核对。写完直接换进正在用的池子里（不重新加载）。返回真改了的组名
  const file = primary.spec.key_pool_file;
  if (typeof file !== 'string' || !file.trim()) throw Error('主上游用的不是 key 池文件（keys.json），没有分组可设');
  const st0 = fs.statSync(file), synced = primary.version === st0.mtimeMs + '/' + st0.size;   // synced = 内存里的池子就是按现在这个文件加载的（2 秒一次的巡检还没来得及加载更新的内容时不算）
  const raw = fs.readFileSync(file, 'utf8'), bom = raw.charCodeAt(0) === 0xfeff, text = bom ? raw.slice(1) : raw, eol = text.includes('\r\n') ? '\r\n' : '\n', tailNl = text.endsWith(eol) ? eol : '';
  const o = JSON.parse(text), before = { ...o }, wasW = { ...primary.pool.GROUP_WEIGHTS }, wasN = { ...primary.pool.GROUP_NOTES };
  if (!isObj(o)) throw Error('key 池文件里不是一个 JSON 对象');
  const touched = new Set();
  if (weights !== null) { o.group_weights = weights; touched.add('group_weights'); }
  if (notes !== null) {
    if (Object.keys(notes).length) o.group_notes = notes;
    else delete o.group_notes;
    touched.add('group_notes');
  }
  const body = (bom ? '﻿' : '') + JSON.stringify(o, null, 2).replace(/\n/g, eol) + tailNl;   // 和 add_pool_key.mjs 一个写法：2 个空格缩进，保留 BOM / 换行符 / 结尾的换行
  const back = JSON.parse(bom ? body.slice(1) : body);
  for (const k of Object.keys(before)) if (!touched.has(k) && JSON.stringify(back[k]) !== JSON.stringify(before[k])) throw Error('key 池文件写之前核对没通过，没有写入');
  for (const k of Object.keys(back)) if (!hasOwn(before, k) && !touched.has(k)) throw Error('key 池文件写之前核对没通过，没有写入');
  await writeFileAtomic(file, body);
  if (synced) {
    if (weights !== null) primary.pool.setWeights(back.group_weights || {});
    if (notes !== null) primary.pool.setNotes(back.group_notes || {});
    primary.version = fs.statSync(file).mtimeMs + '/' + fs.statSync(file).size;   // 巡检看到版本号对得上就不会重新加载
  }
  const eff = (m, g) => (hasOwn(m, g) ? m[g] : null);
  const changedWeights = weights !== null ? [...new Set([...Object.keys(wasW), ...Object.keys(weights)])].filter(g => eff(wasW, g) !== eff(weights, g)) : [];
  const changedNotes = notes !== null ? [...new Set([...Object.keys(wasN), ...Object.keys(notes)])].filter(g => eff(wasN, g) !== eff(notes, g)) : [];
  return { changedWeights, changedNotes };
}
let saving = Promise.resolve();                           // 保存串行化：两次保存撞在一起时排队，后一次在前一次写完的基础上合并
function saveSettings(p) {                                // 页面"设置"保存（串行）：合并进配置文件 → 整份校验 → 写文件 → 立刻热加载。返回 { changed, restart }；任何一步不通过都抛错（错误文字给页面看），配置文件和内存里的配置原样不动
  return (saving = saving.then(() => saveSettingsNow(p), () => saveSettingsNow(p)));
}
async function saveSettingsNow(p) {
  if (!isObj(p)) throw Error('请求格式不对：要是一个 JSON 对象');
  const prevText = fs.readFileSync(cfgPath, 'utf8'), next = JSON.parse(prevText);
  if (!isObj(next)) throw Error('配置文件里不是一个 JSON 对象');
  const touched = new Set();                              // 这次动过的项（表单和路由配置里都写了的只算一次；最后和原来的一比才是真改了的）
  const put = (k, v) => {                                 // v === null = 删掉这一项（回到默认值）；要写的正好是默认值（DEFAULTS，只有 core/config-store.mjs 里那一份）就不往文件里写
    if (v === null) { if (hasOwn(next, k)) delete next[k]; }
    else if (!hasOwn(next, k) && v === DEFAULTS[k]) return;
    else next[k] = v;
    touched.add(k);
  };
  if (p.refreshS !== undefined) { if (!Number.isInteger(p.refreshS) || p.refreshS < 3 || p.refreshS > 300) throw Error('刷新间隔（refreshS）要是 3 ~ 300 之间的整数（秒）'); put('recent_refresh_s', p.refreshS); }
  if (p.night !== undefined) {
    if (!isObj(p.night)) throw Error('night 要是一个对象：{ "enabled": true, "from": "23:00", "to": "08:59", "days": [1,2,3,4,5,6,0], "graceSeconds": 300 }');
    if (p.night.enabled !== undefined) { if (typeof p.night.enabled !== 'boolean') throw Error('夜间规则的开关（night.enabled）要是 true 或 false'); put('night_opencode_enabled', p.night.enabled); }
    for (const k of ['from', 'to']) if (p.night[k] !== undefined) { const v = String(p.night[k]).trim(); if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) throw Error('时间（night.' + k + '）要写成 HH:MM，如 23:00'); put('night_opencode_' + k, v); }
    if (p.night.days !== undefined) {
      const ds = normalizeDays(p.night.days, 'night.days');
      put('night_opencode_days', ds.length === 7 ? null : ds);
    }
    if (p.night.graceSeconds !== undefined) { if (!Number.isInteger(p.night.graceSeconds) || p.night.graceSeconds < 0 || p.night.graceSeconds > 600) throw Error('夜间宽限（night.graceSeconds）要是 0 ~ 600 之间的整数（秒）'); put('night_switch_grace_seconds', p.night.graceSeconds); }
  }
  if (p.keySchedules !== undefined) {
    const val = validateKeySchedules(p.keySchedules);
    put('key_schedules', Object.keys(val).length ? val : null);
  }
  let weights = null, groupNotesPatch = null;             // New API 各分组的组间权重 / 备注（写进 key 池文件，见 savePrimaryPoolMeta）
  if (p.resources !== undefined) {
    if (!isObj(p.resources)) throw Error('resources 要是一个 JSON 对象');
    const r = p.resources;
    if (r.upstreamWeights !== undefined) {
      if (!isObj(r.upstreamWeights)) throw Error('resources.upstreamWeights 要是一个对象');
      const cleaned = {};
      for (const [k, v] of Object.entries(r.upstreamWeights)) if (v !== null && v !== undefined) cleaned[k] = v;
      const val = validateUpstreamWeights(cleaned);
      put('upstream_weights', Object.keys(val).length ? val : null);
    }
    if (r.upstreamSchedules !== undefined) {
      const val = validateUpstreamSchedules(r.upstreamSchedules);
      put('upstream_schedules', Object.keys(val).length ? val : null);
    }
    if (r.extraGroupWeights !== undefined) {
      if (!isObj(r.extraGroupWeights)) throw Error('resources.extraGroupWeights 要是一个对象');
      const cleaned = {};
      for (const [k, v] of Object.entries(r.extraGroupWeights)) if (v !== null && v !== undefined) cleaned[k] = v;
      const val = validateExtraGroupWeights(cleaned);
      put('extra_group_weights', Object.keys(val).length ? val : null);
    }
    if (r.extraGroupNotes !== undefined) {
      if (!isObj(r.extraGroupNotes)) throw Error('resources.extraGroupNotes 要是一个对象');
      const cleaned = {};
      for (const [k, v] of Object.entries(r.extraGroupNotes)) if (v !== null && v !== undefined && !(typeof v === 'string' && !v.trim())) cleaned[k] = v;
      const val = validateExtraGroupNotes(cleaned);
      put('extra_group_notes', Object.keys(val).length ? val : null);
    }
    if (r.groupSchedules !== undefined) {
      const val = validateGroupSchedules(r.groupSchedules);
      put('group_schedules', Object.keys(val).length ? val : null);
    }
    if (r.keyWeights !== undefined) {
      if (!isObj(r.keyWeights)) throw Error('resources.keyWeights 要是一个对象');
      const cleaned = {};
      for (const [k, v] of Object.entries(r.keyWeights)) if (v !== null && v !== undefined) cleaned[k] = v;
      const val = validateKeyWeights(cleaned);
      put('key_weights', Object.keys(val).length ? val : null);
    }
    if (r.keySchedules !== undefined) {
      const val = validateKeySchedules(r.keySchedules);
      put('key_schedules', Object.keys(val).length ? val : null);
    }
    if (r.groupWeights !== undefined && isObj(r.groupWeights) && Object.keys(r.groupWeights).length && primary.spec?.key_pool_file) {
      p.groups = { ...(isObj(p.groups) ? p.groups : {}), weights: r.groupWeights };
    }
    if (r.groupNotes !== undefined && isObj(r.groupNotes) && primary.spec?.key_pool_file) {
      p.groups = { ...(isObj(p.groups) ? p.groups : {}), notes: r.groupNotes };
    }
  }
  if (p.scheduleSwitches !== undefined) {
    const validated = validateScheduleSwitches(p.scheduleSwitches);
    put('schedule_switches', validated.length ? validated : null);
    if (p.night === undefined && next.night_opencode_enabled !== false) {
      put('night_opencode_enabled', false);
    }
  }
  if (p.session !== undefined) {
    if (!isObj(p.session)) throw Error('session 要是一个对象：{ "routing": true, "force": true, "idleMinutes": 10 }');
    for (const [k, key] of [['routing', 'claude_session_routing'], ['force', 'claude_session_force']]) if (p.session[k] !== undefined) { if (typeof p.session[k] !== 'boolean') throw Error('session.' + k + ' 要是 true 或 false'); put(key, p.session[k]); }
    if (p.session.idleMinutes !== undefined) { if (!Number.isInteger(p.session.idleMinutes) || p.session.idleMinutes < 0 || p.session.idleMinutes > 1440) throw Error('空闲分钟数（session.idleMinutes）要是 0 ~ 1440 之间的整数'); put('claude_session_idle_minutes', p.session.idleMinutes); }
  }
  if (p.policy !== undefined) { if (!['strict', 'compatible', 'aggressive'].includes(p.policy)) throw Error('跨模型切换的策略（policy）只能是 strict / compatible / aggressive'); put('model_switch_policy', p.policy); }
  if (p.pool !== undefined) {                             // New API 分组里选 key 的策略（见 KeyPool.choose / pickSticky）
    if (!isObj(p.pool)) throw Error('pool 要是一个对象：{ "pick": "session-sticky" 或 "sticky", "holdSeconds": 300 }');
    if (p.pool.pick !== undefined) { if (p.pool.pick === 'random') throw Error('random 已经停用（2026-12-17 起）：选 key 的策略（pool.pick）只能是 session-sticky（会话粘住）或 sticky（最小时长）'); if (p.pool.pick !== 'session-sticky' && p.pool.pick !== 'sticky') throw Error('选 key 的策略（pool.pick）只能是 session-sticky（会话粘住）或 sticky（最小时长）'); put('key_pick', p.pool.pick); }
    if (p.pool.holdSeconds !== undefined) { if (!Number.isInteger(p.pool.holdSeconds) || p.pool.holdSeconds < 1 || p.pool.holdSeconds > 86400) throw Error('最小时长（pool.holdSeconds）要是 1 ~ 86400 之间的整数（秒）'); put('key_hold_seconds', p.pool.holdSeconds); }
  }
  if (p.concurrent !== undefined) {                       // 2026-12-24a：New API 并发限流模式（adaptive 压榨 / smooth 稳态 23c / legacy 22e）、超发槽位与单次排队上限
    if (!isObj(p.concurrent)) throw Error('concurrent 要是一个对象：{ "mode": "adaptive"、"smooth" 或 "legacy", "queueTimeoutS": 90, "boost": 2 }');
    if (p.concurrent.mode !== undefined) {
      if (!['adaptive', 'smooth', 'legacy'].includes(p.concurrent.mode)) throw Error('限流策略（concurrent.mode）只能是 adaptive（公平动态并发 · 压榨）、smooth（稳态少错 23c）或 legacy（传统换 key 退避）');
      put('concurrent_limit_mode', p.concurrent.mode);
    }
    if (p.concurrent.queueTimeoutS !== undefined) {
      if (!Number.isInteger(p.concurrent.queueTimeoutS) || p.concurrent.queueTimeoutS < 1 || p.concurrent.queueTimeoutS > 600) throw Error('单次排队上限（concurrent.queueTimeoutS）要是 1 ~ 600 之间的整数（秒）');
      put('adaptive_queue_timeout_s', p.concurrent.queueTimeoutS);
    }
    if (p.concurrent.boost !== undefined) {
      if (!Number.isInteger(p.concurrent.boost) || p.concurrent.boost < 0 || p.concurrent.boost > 16) throw Error('并发超发槽位（concurrent.boost）要是 0 ~ 16 之间的整数');
      put('adaptive_concurrency_boost', p.concurrent.boost);
    }
    if (p.concurrent.overflowFallback !== undefined) {
      if (typeof p.concurrent.overflowFallback !== 'boolean') throw Error('并发触顶溢出兜底（concurrent.overflowFallback）要是 true 或 false');
      put('concurrent_overflow_fallback', p.concurrent.overflowFallback);
    }
    if (p.concurrent.overflowIdleMinutes !== undefined) {
      if (!Number.isInteger(p.concurrent.overflowIdleMinutes) || p.concurrent.overflowIdleMinutes < 0 || p.concurrent.overflowIdleMinutes > 1440) throw Error('旧对话空闲阈值（concurrent.overflowIdleMinutes）要是 0 ~ 1440 之间的整数（分钟）');
      put('concurrent_overflow_idle_minutes', p.concurrent.overflowIdleMinutes);
    }
    if (p.concurrent.overflowForceFallback !== undefined) {
      if (typeof p.concurrent.overflowForceFallback !== 'boolean') throw Error('超额强制切换兜底（concurrent.overflowForceFallback）要是 true 或 false');
      put('concurrent_overflow_force_fallback', p.concurrent.overflowForceFallback);
    }
    if (p.concurrent.overflowWaitS !== undefined) {
      if (!Number.isInteger(p.concurrent.overflowWaitS) || p.concurrent.overflowWaitS < 0 || p.concurrent.overflowWaitS > 600) throw Error('超额等待强切秒数（concurrent.overflowWaitS）要是 0 ~ 600 之间的整数（秒）');
      put('concurrent_overflow_wait_s', p.concurrent.overflowWaitS);
    }
  }
  if (p.groups !== undefined) {
    const known = groupInfo().list.map(g => g.group), off = primary.pool.disabled;
    if (!isObj(p.groups) || (p.groups.weights === undefined && p.groups.notes === undefined)) throw Error('groups 要是一个对象：{ "weights": { "a": 2 }, "notes": { "a": "备注" } }');
    if (p.groups.weights !== undefined) {
      if (!isObj(p.groups.weights)) throw Error('groups.weights 要是一个对象：{ "a": 2, "b": 4 }');
      weights = { ...primary.pool.GROUP_WEIGHTS };
      for (const [g, w] of Object.entries(p.groups.weights)) {
        if (off.includes(g)) throw Error('组 ' + g + ' 是停用的，改不了它的权重');
        if (!known.includes(g)) throw Error('key 池里没有叫 ' + g + ' 的分组（现在有：' + (known.join('、') || '没有') + '）');
        if (w === null) { delete weights[g]; continue; }
        if (!Number.isInteger(w) || w < 0 || w > 1000) throw Error('组 ' + g + ' 的权重要是 0 ~ 1000 的整数（0 = 暂停该组，留空 = 不单设，按 1 算）');
        weights[g] = w;
      }
    }
    if (p.groups.notes !== undefined) {
      if (!isObj(p.groups.notes)) throw Error('groups.notes 要是一个对象：{ "a": "备注" }');
      groupNotesPatch = { ...primary.pool.GROUP_NOTES };
      for (const [g, v] of Object.entries(p.groups.notes)) {
        if (off.includes(g)) throw Error('组 ' + g + ' 是停用的，改不了它的备注');
        if (!known.includes(g)) throw Error('key 池里没有叫 ' + g + ' 的分组（现在有：' + (known.join('、') || '没有') + '）');
        if (v === null) { delete groupNotesPatch[g]; continue; }
        if (typeof v !== 'string') throw Error('组 ' + g + ' 的备注要是字符串');
        const t = v.replace(/[\x00-\x1f\x7f]/g, '').trim();
        if (t.length > 20) throw Error('组 ' + g + ' 的备注最多 20 个字');
        if (!t) delete groupNotesPatch[g];
        else groupNotesPatch[g] = t;
      }
    }
  }
  if (p.routing !== undefined) {
    if (!isObj(p.routing)) throw Error('routing（路由配置）要是一个 JSON 对象（{ … }）');
    for (const [k, v] of Object.entries(p.routing)) {
      if (!ROUTING_KEYS.includes(k)) throw Error('路由配置里不认识这一项：' + k + '（只能改 ' + ROUTING_KEYS.join('、') + '）');
      if (k === 'go_free') {
        if (v === null || v === undefined) put(k, null);
        else put(k, validateGoFreeConfig(v));
      } else put(k, v === undefined ? null : v);
    }
  }
  const orig = JSON.parse(prevText), changed = [...touched].filter(k => JSON.stringify(next[k]) !== JSON.stringify(orig[k]));   // 真改了的项（动过、但和原来一样的、或者把没有的一项"删"掉的，不算）
  const blocked = changed.filter(k => hasOwn(cli, k));
  if (blocked.length) throw Error('这几项被启动参数覆盖着，页面上改不了：' + blocked.join('、'));
  if (changed.length) {                                   // 配置文件：整份校验 → 写 → 立刻热加载。上面的检查都做完了才走到这儿，校验不通过时文件一个字节都不动
    const check = { ...next };                            // 校验的是"热加载会看到的那份"：命令行覆盖项照样套上（和热加载一样），但不写进文件
    for (const k of HOT_KEYS) if (hasOwn(cli, k)) check[k] = cli[k];
    checkConfig(check);
    await writeFileAtomic(cfgPath, JSON.stringify(next, null, 2) + '\n');   // 两个空格缩进、结尾一个换行、UTF-8 不带 BOM（和手工维护的配置文件同一个样子）
    config.mtime = -1;                                    // 不靠修改时间判断了：下一次一定重新读
    if (!hotReload()) { await writeFileAtomic(cfgPath, prevText); config.mtime = -1; hotReload(); throw Error('写进去以后热加载没有通过检查，已经改回原来的配置'); }
    log(`设置已保存（查询页面）：${changed.map(k => next[k] === undefined ? k + '（删掉）' : k + ' = ' + (typeof next[k] === 'object' && next[k] !== null ? '…' : JSON.stringify(next[k]))).join('，')}`);
  }
  if (weights || groupNotesPatch) {                       // 各分组的权重 / 备注：另一个文件（key 池），放在配置文件写完以后 —— 它写不成时报错里说明其余设置的情况
    const res = await savePrimaryPoolMeta({ weights, notes: groupNotesPatch }).catch(e => { throw Error('其余设置' + (changed.length ? '已经保存，' : '没有要改的，') + '各分组的权重/备注没存上：' + e.message); });
    if (res.changedWeights.length) { changed.push(...res.changedWeights.map(g => 'group_weights.' + g)); log(`设置已保存（查询页面）：各分组的权重 ${res.changedWeights.map(g => g + ' = ' + (hasOwn(weights, g) ? (weights[g] === 0 ? '0（暂停）' : weights[g]) : '1（不单设）')).join('，')}`); }
    if (res.changedNotes.length) { changed.push(...res.changedNotes.map(g => 'group_notes.' + g)); log(`设置已保存（查询页面）：各分组的备注 ${res.changedNotes.map(g => g + ' = ' + (hasOwn(groupNotesPatch, g) ? JSON.stringify(groupNotesPatch[g]) : '（清空）')).join('，')}`); }
  }
  const restart = [];                                     // 2026-12-24e 起所有设置均已支持热加载
  return { changed, restart };
}
// 查询页面上的写操作：POST /__dashboard?force=1（强制模型）| ?note=1（会话备注）| ?priority=1（并发优先级）| ?settings=1（设置）| ?save=1（立刻存一份）| ?reset=1（清空熔断）。返回 true = 已经回应
function serveWrite(req, res) {
  const kind = (/[?&](force|note|priority|settings|save|reset|go_free_refresh|upstream_check)=1(?:&|$)/.exec(req.url) || [])[1];
  if (kind === 'upstream_check') {
    return serveJsonPost(req, res, 4096, (o, answer) => {
      if (!isObj(o) || Object.keys(o).length > 0) return answer(400, { ok: false, error: '请求体必须是空 JSON 对象 {}' });
      probeUpstreams({ force: true }).then(list => answer(200, { ok: true, upstreams: list }), e => answer(500, { ok: false, error: '探测失败：' + e.message }));
    });
  }
  if (kind === 'go_free_refresh') {
    return serveJsonPost(req, res, 4096, (o, answer) => {
      if (!isObj(o) || Object.keys(o).length > 0) return answer(400, { ok: false, error: '请求体必须是空 JSON 对象 {}' });
      const r = goFreePool ? goFreePool.requestManualRefresh() : { ok: false, status: 409, error: 'go-free pool unavailable' };
      if (!r.ok) {
        const hdr = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD };
        if (r.retryAfterS) hdr['retry-after'] = String(r.retryAfterS);
        res.writeHead(r.status || 409, hdr);
        res.end(JSON.stringify({ ok: false, error: r.error }));
        return;
      }
      answer(202, { ok: true, accepted: true, coalesced: !!r.coalesced, generation: r.generation });
    });
  }
  if (kind === 'save') {                                  // 立刻存一份（发布 / 重启前用）。200 = 存好了；409 = 没开落盘（或这次没东西可存）；500 = 写失败
    const r = savePersist('save=1');
    res.writeHead(r.ok ? 200 : r.why === 'off' || r.why === 'skipped' ? 409 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
    res.end(JSON.stringify(r));
    return true;
  }
  if (kind === 'reset') {                                 // 清空所有池子的熔断 / 回探状态与动态并发限流（测试和排障用；key 池热加载不再清熔断）
    let n = 0;
    for (const p of pools.values()) { n += p.keyCool.size + p.pairCool.size; p.reset(); }
    n += adaptive.reset(); rgBusyUntil.clear();
    log(`管理：已清空熔断状态（${n} 项）`);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
    res.end(JSON.stringify({ ok: true, cleared: n }));
    return true;
  }
  return serveJsonPost(req, res, kind === 'settings' ? 65536 : 4096, (o, answer) => {
    const id = o && typeof o.session === 'string' ? o.session.trim().toLowerCase() : '', raw = o ? o.model : undefined;
    if (kind === 'note') {                                // {"session":"<12 位会话摘要>","note":"<最长 40 个字符；空字符串 = 删除>"}
      if (!/^[\da-f]{12}$/.test(id)) return answer(400, { ok: false, error: '请求格式不对：要 {"session":"<12 位会话摘要>","note":"<备注>"}' });
      if (typeof o.note !== 'string') return answer(400, { ok: false, error: '要带 note（文字；空字符串 = 删除）' });
      if (String(o.note || '').trim().length > 40) return answer(400, { ok: false, error: '备注最长 40 个字符' });
      const text = noteText(o.note || ''), was = notes.get(id)?.text || '';
      if (!text && !was) return answer(200, { ok: true, session: id, note: '' });   // 本来就没有备注：删除等于什么都没做
      if (text && !store.byShort(id)[1]?.stats) return answer(404, { ok: false, error: '没有这个会话' });   // 备注是写给会话的：会话不在了还能删，不能新建
      store.setNote(id, text); tele.dirty = true;
      if (was !== text) log(`会话 ${id} ${text ? `备注：${text}` : '删除备注'}`);
      return answer(200, { ok: true, session: id, note: text });
    }
    if (kind === 'priority') {                            // {"session":"<12 位会话摘要>","priority":1|0|-1}
      if (!/^[\da-f]{12}$/.test(id)) return answer(400, { ok: false, error: '请求格式不对：要 {"session":"<12 位会话摘要>","priority":1|0|-1}' });
      if (!o || (o.priority !== 1 && o.priority !== 0 && o.priority !== -1)) return answer(400, { ok: false, error: 'priority 只支持 1（优先）/ 0（普通）/ -1（低优）' });
      const [, entry] = store.byShort(id);
      if (!entry || !entry.stats) return answer(404, { ok: false, error: '没有这个会话' });
      const p = o.priority, was = entry.priority === 1 || entry.priority === -1 ? entry.priority : 0;
      if (p) entry.priority = p; else delete entry.priority;
      tele.dirty = true;
      if (was !== p) log(`会话 ${id} 并发优先级：${p > 0 ? '优先' : p < 0 ? '低优' : '普通'}`);
      return answer(200, { ok: true, session: id, priority: p });
    }
    if (kind === 'settings') {                            // { refreshS?, night?, session?, policy?, pool?, groups?, routing? }（见 saveSettings）：校验、写文件、热加载都在那里，这里只负责回应
      saveSettings(o).then(r => answer(200, { ok: true, ...r, settings: settingsInfo() }), e => answer(e.code ? 500 : 400, { ok: false, error: e.message }));
      return;
    }
    // 强制模型 + 强制思考级别：{"session":"<12 位会话摘要>","model":"<模型名，空字符串 = 取消>","effort":"low|medium|high|xhigh|max 或 空字符串 = 跟随"}（effort 不写按空处理；模型取消时思考一起取消）
    if (!/^[\da-f]{12}$/.test(id)) return answer(400, { ok: false, error: '请求格式不对：要 {"session":"<12 位会话摘要>","model":"<模型名，空字符串 = 取消>"}' });
    if (!SNAP.forceOn) return answer(409, { ok: false, error: '强制模型在配置里关着（claude_session_force = false）' });
    const [, entry] = store.byShort(id);
    if (!entry || !entry.stats) return answer(404, { ok: false, error: '没有这个会话' });
    if (typeof raw !== 'string') return answer(400, { ok: false, error: '要带 model（空字符串 = 取消）' });
    const effRaw = o.effort === undefined || o.effort === null ? '' : o.effort;
    if (typeof effRaw !== 'string') return answer(400, { ok: false, error: 'effort 要是字符串：low / medium / high / xhigh / max，或空字符串（跟随）' });
    const eff = effRaw.trim().toLowerCase();
    if (eff && !FORCE_EFFORTS.includes(eff)) return answer(400, { ok: false, error: '思考级别只支持 low / medium / high / xhigh / max（空字符串 = 跟随客户端）' });
    if (o.fallback !== undefined && o.fallback !== null && typeof o.fallback !== 'boolean') return answer(400, { ok: false, error: 'fallback 要是布尔值（true = 允许兜底，false = 不兜底）' });
    const fb = o.fallback !== false;
    if (o.immediate !== undefined && o.immediate !== null && typeof o.immediate !== 'boolean') return answer(400, { ok: false, error: 'immediate 要是布尔值（false = 安全点切，true = 立即切）' });
    const imm = o.immediate === true;
    const list = forceModelList().slice(0, FORCE_LIST_MAX), pick = raw ? list.find(m => m.as === raw) || list.find(m => m.model === canon(raw)) : null;   // 空字符串 = 取消（思考级别、兜底开关与切换时机一起取消）
    if (raw && !pick) return answer(400, { ok: false, error: '这个模型不在可选范围里' });
    if (pick && eff) {
      const allowedEffs = Array.isArray(pick.efforts) && pick.efforts.length ? pick.efforts : effortsForModel(pick.model, pick.via);
      if (!allowedEffs.includes(eff)) return answer(400, { ok: false, error: `模型 ${pick.as} 仅支持思考级别：${allowedEffs.join(' / ')}（不支持 ${eff}）` });
    }
    // 校验全部通过才动状态（400 时 entry.force 原封不动）
    if (pick) entry.force = { model: pick.model, as: pick.as, ...(eff ? { effort: eff } : {}), ...(fb ? {} : { fallback: false }), ...(imm ? { immediate: true } : {}), at: Date.now() }; else delete entry.force;
    tele.dirty = true;
    log(pick ? `会话 ${id} 强制模型 ${pick.as}${pick.as !== pick.model ? `（归一后 ${pick.model}）` : ''}${eff ? `（思考 ${eff}）` : ''}${fb ? '' : '（不兜底）'}${imm ? '（立即切）' : ''}` : `会话 ${id} 取消强制模型`);
    answer(200, { ok: true, session: id, model: pick ? pick.model : '', as: pick ? pick.as : '', ...(pick && eff ? { effort: eff } : {}), ...(pick && !fb ? { fallback: false } : {}), ...(pick && imm ? { immediate: true } : {}), at: entry.force ? entry.force.at : 0 });
  });
}
function serveDashboard(req, res) {                       // 查询页面 /__dashboard：?json=1 数据、?ajax=1 页面脚本用的三段 HTML、?settings=1 设置数据，其它 = 整页。返回 true
  const q = req.url;
  if (/[?&](?:save|reset)=1(?:&|$)/.test(q)) {            // 旧的"本机直连 GET ?save=1"不再写盘：改变状态的动作一律要 POST
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', allow: 'POST', 'x-relay-proxy': BUILD });
    res.end(JSON.stringify({ ok: false, error: '改变状态的动作要用 POST（?save=1 / ?reset=1 只认 POST，并且要带管理口令）' }));
    return true;
  }
  if (/[?&]ping=1(?:&|$)/.test(q)) {                       // 2027-01-02a：页头浏览器→服务延迟探针（已过 Basic Auth；不算 recentData、不读写盘、不碰上游，响应体最小化）
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
    res.end('{"ok":true}');
    return true;
  }
  if (/[?&]settings=1(?:&|$)/.test(q)) {                  // 设置对话框里的那一份数据。先看一眼配置文件有没有被手工改过（热加载最多晚 2 秒），免得对话框里显示的还是旧的
    hotReload();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
    res.end(JSON.stringify(settingsInfo()));
    return true;
  }
  const json = /[?&]json=1/.test(q), ajax = !json && /[?&]ajax=1/.test(q), d = recentData(), tab = tabOf((/[?&]tab=(\w*)\b/.exec(q) || [])[1]);   // 页面分四个 tab，tab 放在网址里
  const fl = forceModelList();
  if (json || tab === 'sessions') { d.sessions = sessionList(fl); d.forceModels = fl.slice(0, FORCE_LIST_MAX); }   // 会话 tab / JSON：带上"强制模型"（forceModels = 可选的模型和各自的走法）和会话备注（note）
  d.notes = noteMap(d);                                   // 有备注的会话：会话摘要 → 文字（"会话"tab、"调用"tab 和整份 JSON 里带着）
  res.writeHead(200, { 'content-type': json || ajax ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
  res.end(json ? JSON.stringify(d) : ajax ? JSON.stringify({ tab, build: BUILD, refreshS: REFRESH_S, notes: d.notes, ...pageParts(d, tab) }) : recentHtml(d, tab));   // ?json=1 = 数据；?ajax=1 = 页面脚本用的三段 HTML + 当前 build（换版重载用）；其它 = 整页
  return true;
}
// 经正向代理到达时请求行是绝对 URL（GET http://127.0.0.1:6015/path?q），归一成路径形式再比对/转发
function targetPath(url) {
  if (url.startsWith('/') || url === '*') return url;
  try { const u = new URL(url); return (u.pathname || '/') + u.search; } catch { return url; }
}
const peakHours = time => { const local = new Date(time + 8 * 3600e3), day = local.getUTCDay(), hour = local.getUTCHours(); return day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)); };   // 工作日 09–12、14–18（北京时间）

const server = http.createServer((clientReq, clientRes) => {
  clientReq.url = targetPath(clientReq.url);
  if (/^\/__relay_proxy/.test(clientReq.url) || /^\/__dashboard(?:\?|$)/.test(clientReq.url)) return serveAdmin(clientReq, clientRes);   // 管理路径都在这里应答（不认识的回 404），绝不转给上游
  if (clientReq.url === '/api/llm' || clientReq.url.startsWith('/api/llm/') || clientReq.url.startsWith('/api/llm?')) {   // 对话能力本进程内处理，绝不转给上游
    let chatPath = '/api/llm';
    try { chatPath = new URL(clientReq.url, 'http://127.0.0.1').pathname; } catch { /* 保持默认 */ }
    chatHttp(clientReq, clientRes, chatPath);
    return;
  }
  const sidRaw = String(clientReq.headers['x-claude-code-session-id'] || '').trim().toLowerCase();
  const cliId = UUID_RE.test(sidRaw) ? sidRaw : '';
  const session = cliId ? sha256(cliId) : '';
  // 查询页面的原始记录，handle 里往里填。budget = 这个请求留住的 Buffer 的记账单（收着的请求体、改写副本、gzip 副本），结束时放掉
  clientReq.trace = { session, cliId, t0: Date.now(), model: '', via: '', key: '', group: '', switches: 0, reason: '', served: 0, bytes: 0, gzBytes: 0, readMs: 0, attempts: 0, failures: {}, budget: transport.budget() };
  const controller = new AbortController();
  clientReq.relaySignal = controller.signal;
  clientRes.once('close', () => {                         // 响应结束或连接断开：收进最近记录、放掉预算
    if (!clientRes.writableEnded) controller.abort();
    noteRecent(clientReq.trace, clientRes);
    clientReq.trace.budget.release();
  });
  if (Number(clientReq.headers['content-length']) > SNAP.limits.maxRequestBytes) {   // 单请求上限：声明了长度的不用等它传完
    transport.rejected.tooLarge++;
    log(`请求体超过上限（Content-Length ${clientReq.headers['content-length']} > ${SNAP.limits.maxRequestBytes}），回 413 ${clientReq.url}`);
    transport.drain(clientReq);                            // 这个请求还没开始读：剩下的上传丢掉、连接不关（16h 是 Connection: close + 不再读，客户端可能拿不到这个 413；见 transport 的 drainRest）
    return replyJson(clientRes, 413, errorBody('request_too_large', `request body exceeds max_request_bytes (${SNAP.limits.maxRequestBytes} bytes)`));
  }
  // 上传中途出了问题（预算不够 / 超限 / 卡住）：下面这个回调马上按原因应答，并中止这条请求别处的等待（排队、退避、上游发送）—— 不然要等 handle 下一次来拿请求体才发现，可能是一两分钟之后
  const live = streamable(clientReq) ? new StreamBody(clientReq, transport, clientReq.trace.budget, e => { clientReq.uploadFailed = true; controller.abort(); onRequestError(clientReq, clientRes, e); }) : null;    // 要 gzip 的大请求：不等收完就开始往上游发（readMs 由 StreamBody 收完时填）
  clientReq.trace.live = live;                             // 代理提前应答的时候靠它通知这个还没收完的请求体：剩下的只排空、不保留（dropUpload）
  (live ? Promise.resolve(live) : transport.readRequest(clientReq, clientReq.trace.budget))
    .then(body => { if (!live) clientReq.trace.readMs = Date.now() - clientReq.trace.t0; return handle(clientReq, clientRes, body); })
    .catch(e => { if (clientReq.uploadFailed) return; onRequestError(clientReq, clientRes, e); });   // 读请求体 / 路由 / 池子的异常：按原因回 413 / 408 / 503 / 502，不旁路转发（上传中途出的问题上面已经应答过了）
});
// 长回合流式响应可能远超默认 300s，全部关掉服务端超时
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.timeout = 0;
server.keepAliveTimeout = 125000;                     // 比 frpc 那头（Go 的 ReverseProxy，空闲连接默认 90 秒就关）长：让对端先关，避免两边同时关、正好撞上一个新请求

loadPersist();                                         // 先把上次存的统计读回来，再开始接请求
server.listen(PORT, HOST, () => { persistOwn = true; goFreePool?.start(); log(`relay-retry-proxy 启动 http://${HOST}:${PORT} → ${UP.origin} maxConcurrent=${Number.isFinite(MAXC) ? MAXC : 'unlimited'} keys=${primary.pool.KEYS.length} pid=${process.pid} build=${BUILD} policy=${SNAP.policy} night=${SNAP.night.on ? `on ${nightLabel()} 宽限 ${SNAP.night.graceMs / 1000}s` : 'off'} keyPick=${SNAP.KEY_PICK}${RECENT_USER && RECENT_HASH ? '' : ' 管理端点=关闭（没有配置口令）'}`); });
server.on('error', e => {
  // 端口已被占用：多半是另一个实例已在运行，本实例安静退出（2026-12-02 日志里那条 EADDRINUSE 堆栈就是重复启动）
  if (e.code === 'EADDRINUSE') { log(`端口 ${HOST}:${PORT} 已被占用，本实例(pid=${process.pid})退出`); process.exit(0); }
  log('server error ' + (e.stack || e.message));
  process.exit(1);
});
process.on('uncaughtException', e => log('uncaughtException ' + (e.stack || e.message)));
// 退出前把统计存下来（配了 persist_file 才有事做）：Ctrl+C / SIGTERM 先走一遍 exit；Windows 上任务被强制结束时收不到信号，
// 靠的是定时落盘（最多丢 persist_interval_s 秒）和发布脚本切换前调一次 POST ?save=1
process.on('exit', () => {
  try { goFreePool?.stop(); } catch { /* ignore */ }
  try { chatService?.close(); chatStore?.close(); } catch { /* ignore */ }   // 关掉 SQLite（WAL 落盘），正常退出不留句柄
  // 这一行日志不经过 log()：log() 会把待写内容交给异步写盘，进程马上就退了，等不到。这里直接同步追加
  const r = savePersist('退出', true, true), line = r.ok ? `统计已落盘（退出）：${r.bytes} 字节` : r.why !== 'skipped' && r.why !== 'off' ? `统计落盘失败（退出）：${r.why}` : '';
  if (logPending || line) { try { fs.appendFileSync(logFile, (line ? new Date().toISOString() + ' ' + line + '\n' : '') + logPending); } catch { /* 退出时日志写不进去就算了 */ } }
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
