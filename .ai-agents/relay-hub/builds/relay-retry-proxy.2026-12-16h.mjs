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
//   6) 跨模型兜底链：fallbacks 表里源模型对应的值是一个有序链，如 "minimax-m4": ["glm-5.4", "kimi-k3"]。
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
//       --fallback-cooldown-ms=300000 --fallback-force=minimax-m4（仅联调：强制走兜底模型）--key-pool-file=<路径>
//       fallbacks / fallback_error_pattern / fallback_cooldown_ms / retry_waits_ms / key_* / persist_* 改完保存 2 秒内热加载，
//       不用重启；upstream / port / max_concurrent 仍需重启。
//       2026-12-16h：recent_refresh_s（页面刷新间隔）、night_opencode_*（夜间规则）、claude_session_routing（会话分流开关）也热加载，
//       查询页面右上角的"设置"里能改（连同一部分路由配置，见 15）；model_upstreams 改了要重启代理。
// 自检：GET /__relay_proxy_health（仅限本机直连；build = 代码版本；fallbacks = 当前兜底链；fallbackOpen = 熔断中的级；
//       keyPool = 各 key 的末 4 位 / 权重 / 状态，不含 key 本身）
//       每个转发出去的响应都带 x-relay-proxy: <build> 头，用来确认请求经过了代理；由 key 池出 key 时另带
//       x-relay-proxy-key: <序号(末 4 位)>。
//   8) 查询页面 GET /__relay_proxy_recent（加 ?json=1 得 JSON）：各分组的权重 / 成员 / 状态，以及最近 recent_page_count 条
//      /v1/messages 调用（时间、分组、key 的"序号(末 4 位)"、模型、正常 / 兜底 / 错误、耗时、换 key 次数、失败原因）。
//      recent_page_count（默认 20，最大 500，热加载）从 2026-12-16d 起也是"会话"tab 保留的会话个数上限：最近调用和会话共用这一个数，超出的最久没活动的先淘汰。
//      记录只放内存，重启即清空（配了 persist_file 就落盘、重启后读回，见 12）。本机直连不用口令；经入口访问要在配置里给 recent_page_user + recent_page_pass_sha256
//      （sha256("用户名:口令") 的十六进制）并通过 Basic Auth；没配口令 = 不对外提供，请求照常转给中转。
//      页面上组、key、模型各用写死的固定颜色（PALETTE / GROUP_COLORS / MODEL_COLORS；改了颜色就跑 tools/palette-check.mjs 复核），
//      同一种里面互不相近，扫一眼就能按颜色归堆。页面分四个 tab（网址里 ?tab=usage|recent|groups，默认 usage）：
//      ① "近 24 小时用量"（JSON 里是 usage）：走势图，每 10 分钟一个点、每个组一条线；每次调用按 $0.01 估；内存里只有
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
//      （启动后重新问）、官方额度。发布前想立刻存一份：本机直连 GET /__relay_proxy_recent?save=1（只认本机直连）；
//      正常退出（Ctrl+C、SIGTERM）时也存。文件里没有 key 明文（和页面、JSON 一样只有"序号(末 4 位)"，报错原文已脱敏）。
//      健康检查和 JSON 里的 persist 是它的状态（文件、上次保存时间、字节数、这次启动读回了什么）。读的时候逐项检查，哪项不合法只丢那一项；
//      整个文件坏了就另存成 .bad、从空开始，不影响启动。两项配置都能热加载：运行中打开 / 关闭 / 换文件都不用重启（只在启动时读文件：
//      运行中才打开、或换到一个已经存在的文件，不去读它，下一次保存按本实例内存里的数据覆盖）。
//      停计划任务是强杀、走不到退出时存盘：发布脚本在停之前先调 ?save=1。第一次从没有落盘的旧版本（16b）换过去时旧版本存不了，
//      发布脚本改把它本机的 ?json=1 原样存成状态文件，启动时认出来转成统计（stateImport：逐格的数和最近记录是准的；会话的统计也原样放回来，
//      绑定页面 JSON 里没有 —— 按每个会话最近的一条成功记录补：请求的是 Flash、记在 glm-5.4 上的（或说明里写着"GLM 全池限额，回到 Flash"的）还绑 GLM，其余绑 Flash。
//      会话先按 12 位的会话摘要当键，下一条请求来了换成完整的键、统计接着数）。之后正常落盘再重启，统计和绑定一起存、一起读，都在。
//   13) 强制模型（2026-12-16f）：在查询页面"会话"tab 每一行最后一个下拉框里给这个会话指定模型（页面脚本 POST /__relay_proxy_recent?force=1，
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
//   15) 设置对话框（2026-12-16h）：查询页面 tab 栏右边的"设置"按钮。GET /__relay_proxy_recent?settings=1 是对话框里的那一份数据（只列下面这些项，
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
//      改了以后不用重新打开页面。页面改名叫「relay-dashboard 中转看板」（标题、页头；网址、响应头、文件名、Basic Auth 的 realm 这些对外的标识没动）。
//      官方额度那一栏的标签：数据超过 75 秒（刚打开页面、正在重新查）写「更新中…」，上一次没查成写「更新失败，显示上次数据」（以前两种都写「旧数据」）。
//   17) 会话备注（2026-12-16h）："会话"tab 的会话摘要后面有个 ✎，点开是输入框（回车保存、Esc 取消）。POST /__relay_proxy_recent?note=1，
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
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const canon = m => String(m ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');   // 模型名归一：小写、去掉 [1m] 之类后缀
const cfgPath = path.join(__dirname, 'relay-proxy.config.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const BOOL_KEYS = new Set(['upstream_stream', 'claude_session_force', 'claude_session_routing', 'night_opencode_enabled']);   // 开关类的配置项：命令行里写 --xxx=false 是真的 false（2026-12-16h 以前得到的是字符串 "false"，等于没关）
const cli = {};                                     // 命令行覆盖项：热加载配置文件后要重新套用
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (!m) continue;
  const [, kRaw, v] = m;
  const k = kRaw.replace(/-/g, '_');
  const key = k === 'retry_waits' ? 'retry_waits_ms' : k;
  cli[key] = cfg[key] = BOOL_KEYS.has(k) ? !(v === 'false' || v === '0' || v === 'off') : (k === 'port' || k === 'max_concurrent' || k === 'fallback_cooldown_ms') ? Number(v)
    : (k === 'retry_waits' || k === 'retry_waits_ms') ? v.split(',').map(Number)
    : k === 'fallback_force' ? v.split(',').map(canon)
    : k === 'fallbacks' ? Object.fromEntries(v.split(',').map(p => { const [k2, ...ts] = p.split(':'); return [k2, ts.length > 1 ? ts : ts[0]]; }))   // a:b,c:d1:d2（多级链）
    : v;
}

const PORT = cfg.port ?? 6015;
const HOST = cfg.host ?? '127.0.0.1';                 // 只绑回环，绝不暴露到外网
// 启动时编译路由。专用上游只接受已授权的客户端，不参与默认池的探测和兜底。
function makeUpstream(name, base, spec) {
  const url = new URL(base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('invalid upstream: ' + name);
  const transport = url.protocol === 'https:' ? https : http;
  const limit = Number(spec.max_concurrent ?? cfg.max_concurrent ?? 3);
  return { name, url, transport, spec, limit: limit > 0 ? limit : Infinity, inFlight: 0, queue: new Set(),
    gzipUntil: 0, streamUntil: 0, prefix: url.pathname.replace(/\/+$/, ''),
    agent: new transport.Agent({ keepAlive: true, maxSockets: 64 }) };
}
const primary = makeUpstream('new-api', cfg.upstream, cfg);
const UP = primary.url, agent = primary.agent;
const routes = new Map();
for (const [name, spec] of Object.entries(cfg.model_upstreams || {})) {
  if (name === primary.name || !/^[a-z0-9_-]+$/i.test(name) || (!spec.token_file && !spec.key_pool_file) || !Array.isArray(spec.models) || !spec.models.length) throw Error('invalid model upstream');
  const dest = makeUpstream(name, spec.base_url, spec);
  for (const id of spec.models) {
    const model = canon(id);
    if (!model || routes.has(model)) throw Error('invalid or duplicate upstream model');
    routes.set(model, dest);
  }
}
// 夜间规则（2026-12-16h，见文件头 14）：night_opencode_enabled（默认开）+ night_opencode_from / night_opencode_to（默认 23:00 / 08:59，to 那一分钟算在内）。
// 生效时段内不调用主站 New API：按模型本来要发主站的请求（没配专用上游的；glm、kimi、MiniMax 这些都是）改发 model_upstreams 里叫 opencode 的那一站 ——
// OpenCode 配了同名模型的原样（那本来就走它），没配的把请求体里的 model 换成它配置里的第一个模型（线上是 deepseek-v4.1-flash：OpenCode 没有 glm / kimi）。
// 这条规则优先于会话分流和"强制模型"（那两样管的是"走主站的哪个模型"）；本就走 OpenCode 的请求（Flash）不受影响。改发的前提是客户端凭证在许可名单里
// （keys ∪ allow）：OpenCode 的 token 是代理自己的，不拿去给别人用 —— 不在名单里的请求、和不是 Anthropic 格式的请求，时段内一律回 503、不转发。
// 按北京时间算（和会话分流的 peakHours 同一个口径）。页面"设置"里能改开关和时段（热加载）；没有叫 opencode 的模型上游时这条规则不生效。
const nightDest = [...routes.values()].find(d => d.name === 'opencode') || null;   // 夜间改发去的那一站；null = 没配，规则不生效
const NIGHT_MODEL = nightDest ? canon(nightDest.spec.models[0]) : '', NIGHT_AS = nightDest ? String(nightDest.spec.models[0]).trim() : '';   // 改发时用的模型：归一名字（选路、统计用）和配置里的原文（写进请求体）
const START_UPSTREAMS = JSON.stringify(cfg.model_upstreams ?? null);   // 启动时的 model_upstreams：和配置文件里的不一样 = 有一份改过的还没生效（要重启，见 settingsInfo）
// max_concurrent：同时打到上游的请求数上限（压并发、减少 403）；0 = 不限制。
// 放在入口上给所有客户端共用时用 0，否则会把所有人的请求卡在同一个上限里。
const upstreams = [...new Set([primary, ...routes.values()])];
const MAXC = primary.limit;
const IDLE_MS = cfg.idle_timeout_ms ?? 600000;        // 上游 socket 空闲超时：防挂死请求永久占用并发槽
const BUILD = '2026-12-16h';
const START = new Date();

// ---- 可热加载的参数：兜底链、兜底错误匹配、熔断时长、403 退避序列、key 池相关参数 ----
// 配置文件保存后 2 秒内生效，不用重启代理（代理在关键路径上，重启会打断在途请求）。
// upstream / port / max_concurrent 仍在启动时读取。任何一项非法都整体放弃，沿用旧配置。
// 2026-12-16h 起会话分流的开关、页面刷新间隔、夜间规则三项也能热加载（查询页面的"设置"对话框改的就是它们，见文件头 15）；model_upstreams 仍是启动时读取，改了要重启。
const HOT_KEYS = ['claude_session_idle_minutes', 'fallbacks', 'fallback_error_pattern', 'fallback_cooldown_ms', 'retry_waits_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'key_error_pattern', 'key_pool_file', 'fallback_probe_ms', 'recent_page_count', 'recent_page_user', 'recent_page_pass_sha256', 'upstream_gzip_level', 'upstream_gzip_min_bytes', 'upstream_stream', 'persist_file', 'persist_interval_s', 'key_pick', 'key_hold_seconds', 'claude_session_force', 'claude_session_routing', 'recent_refresh_s', 'night_opencode_enabled', 'night_opencode_from', 'night_opencode_to'];
const DEFAULT_WAITS = [3000, 6000, 12000, 24000, 30000];
function computeHot(c) {
  const idleMinutes = c.claude_session_idle_minutes ?? 10;
  if (typeof idleMinutes !== 'number' || !Number.isFinite(idleMinutes) || idleMinutes < 0 || !Number.isSafeInteger(idleMinutes * 60000)) throw Error('invalid claude_session_idle_minutes');
  const waits = c.retry_waits_ms;
  for (const [src, chain] of Object.entries(c.fallbacks || {})) {
    if ([src, ...[chain].flat()].some(id => routes.has(canon(id)))) throw Error('fallback crosses model upstream');
  }
  // 组内选 key 的策略（2026-12-16e）：random = 原样（带 weight 的平滑加权轮询，都不带就随机）；sticky = 一个组盯住一个 key 连续用满 key_hold_seconds（默认 300 秒）才换下一个
  const pick = c.key_pick ?? 'random', holdS = Number(c.key_hold_seconds ?? 300);
  if (pick !== 'random' && pick !== 'sticky') throw Error('invalid key_pick');
  if (!Number.isFinite(holdS) || holdS < 1 || holdS > 86400) throw Error('invalid key_hold_seconds');
  const fb = Object.fromEntries(Object.entries(c.fallbacks ?? {})
    .map(([k, v]) => [canon(k), (Array.isArray(v) ? v : [v]).map(x => String(x).trim()).filter(Boolean)]));
  // 有效兜底链（2026-12-16f，"强制模型"用，见 sessionForce）：配置里给这个模型写了链的照用；没写、但它是某条链上的成员的，用它在那条链里排在后面的部分
  // （glm-5.4 自己没写链，它在 minimax-m4 的链 [glm-5.4, kimi-k3] 里 → 它的链是 [kimi-k3]）。只有强制的会话用它；其余请求的链还是只认配置里写的那几条。
  const chains = Object.create(null);
  for (const chain of Object.values(fb)) chain.forEach((m, i) => { const c = canon(m); if (!(c in chains)) chains[c] = chain.slice(i + 1); });
  Object.assign(chains, fb);
  if (c.claude_session_force !== undefined && typeof c.claude_session_force !== 'boolean') throw Error('invalid claude_session_force');
  if (c.claude_session_routing !== undefined && typeof c.claude_session_routing !== 'boolean') throw Error('invalid claude_session_routing');
  const refreshS = c.recent_refresh_s ?? 10;
  if (!Number.isInteger(refreshS) || refreshS < 3 || refreshS > 300) throw Error('invalid recent_refresh_s（3 ~ 300 的整数）');
  return {
    ROUTER_ON: !!c.claude_session_routing,            // 会话分流的总开关（2026-12-16h 起热加载：关了以后 selectSession 换成 null）
    REFRESH_S: refreshS,                              // 查询页面自动刷新的间隔（秒）：ajax 的 JSON 里带给页面脚本，"设置"里能改
    NIGHT: nightCfg(c),                               // 夜间规则的开关和时段（见文件头 14）
    // { "minimax-m4": ["glm-5.4", "kimi-k3"] }：值可写单个模型名，也可写有序链
    SESSION_IDLE_MS: idleMinutes * 60000,
    FALLBACKS: fb, CHAINS: chains, FORCE_ON: c.claude_session_force !== false,
    FB_PATTERN: new RegExp(c.fallback_error_pattern ?? '2056|Token Plan|使用上限|公平使用'),             // 哪种 429 算"额度耗尽、换模型能解决"
    FB_COOLDOWN_MS: Number(c.fallback_cooldown_ms ?? 300000),                                                  // 熔断周期：到期后先回去试这一级
    WAITS: Array.isArray(waits) && waits.length && waits.every(n => Number.isFinite(Number(n)) && Number(n) >= 0) ? waits.map(Number) : DEFAULT_WAITS,
    // 这个 key 自身的问题（中转侧的令牌 / 用户级错误），换一个 key 就能解决。中转自己的提示语跟着请求的语言走：同一件事 2026-12-11 既有中文
    // 「分组 huyi 下模型 minimax-m4 无可用渠道」也有英文「No available channel for model … under group …」，所以中英文都要认。
    // 最后那个 no access to model = 令牌没开这个模型（2026-12-11 直连一个只开了几个模型的令牌时见到的，只有英文的）；只是这个 key × 这个模型的事
    // 2026-12-14f：账户速率限制（[1302]「您的账户已达到速率限制」/ rate limit）也归进这一类——按账户算的限流，换 key（别的账户）就能解决，
    // 以前没认、原样交回了客户端（2026-12-14 晚实测 #8 在 glm-5.4 上撞 1302）。
    KEY_PATTERN: new RegExp(c.key_error_pattern ?? 'invalid token|无效的令牌|令牌已过期|令牌额度|用户额度|预付费额度|已被封禁|请求数限制|速率限制|rate.?limit|无权访问|无权使用|无可用渠道|token (?:has been |is )?expired|insufficient (?:token|user|pre-?paid) quota|(?:has been |is )banned|no permission|access denied|no available channel|model_not_found|no access to model', 'i'),
    KEY_PROBES: Math.max(1, Math.floor(Number(c.key_probes_per_level ?? 6)) || 6),                            // 同一个模型上，一次请求最多用几个 key 去试
    KEY_PROBE_BUDGET_MS: Math.max(0, Number(c.key_probe_budget_ms ?? 8000) || 0),                             // 这些失败累计耗时上限：失败回得慢（整条通道被限）就不再多试，尽快换下一级
    PROBE_MS: Math.max(1000, Number(c.fallback_probe_ms ?? 30000) || 30000),                                    // 某一级所有 key 都熔断后，隔多久放一个请求回去探
    // 发给中转的请求体要不要 gzip：AnZhi-PC 的上行只有约 8 Mbps（实测，传 1 MB 要 1 秒）。中转前面是 Envoy，实测收 gzip 的请求体（2026-12-10）。
    // 级别 0 = 不压缩；小于 upstream_gzip_min_bytes 字节的不值得压。默认 6：实测在这台 i5-7200U 上真实文本压到约 1/5（级别 3 只有 1/3.8），
    // 7 MB 多花不到 60 ms 的 CPU、少传约 460 KB（在这个上行上就是省半秒），而且 zlib 在线程池里压，不占事件循环。
    GZIP_LEVEL: Math.min(9, Math.max(0, Math.floor(Number(c.upstream_gzip_level ?? 6)) || 0)),
    GZIP_MIN: Math.max(0, Number(c.upstream_gzip_min_bytes ?? 2048) || 0),
    STREAM: c.upstream_stream !== false,             // 要 gzip 的请求体第一次发的时候边收边压边发（见 StreamBody）；false = 关，回到"收完再发"
    KEY_PICK: pick, KEY_HOLD_MS: Math.round(holdS * 1000)   // 组内选 key 的策略 + sticky 的保持时长（见 pickSticky）
  };
}
const dayMinute = s => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s ?? '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };   // "HH:MM" → 当天第几分钟；写得不合法是 NaN
function nightCfg(c) {                                 // 夜间规则的配置 → { on, from, to, hm }（from / to = 当天第几分钟；hm = 配置里的写法）。写得不合法抛错，热加载时沿用旧配置
  const fromS = String(c.night_opencode_from ?? '23:00').trim(), toS = String(c.night_opencode_to ?? '08:59').trim(), from = dayMinute(fromS), to = dayMinute(toS);
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw Error('invalid night_opencode_from / night_opencode_to（要写成 HH:MM）');
  if (c.night_opencode_enabled !== undefined && typeof c.night_opencode_enabled !== 'boolean') throw Error('invalid night_opencode_enabled');
  return { on: c.night_opencode_enabled !== false, from, to, hm: [fromS, toS] };
}
function nightActive(now = Date.now()) {               // 此刻（now）是不是夜间规则的生效时段。按北京时间算（和会话分流的 peakHours 同一个口径，不看机器的时区）：
  if (!NIGHT.on) return false;                         // from == to = 全天；from < to = 当天从 from 到 to；from > to = 跨零点（从 from 到午夜，再从 0 点到 to）。to 那一分钟算在内
  const d = new Date(now + 8 * 3600e3), min = d.getUTCHours() * 60 + d.getUTCMinutes(), n = NIGHT;
  return n.from === n.to || (n.from < n.to ? min >= n.from && min <= n.to : min >= n.from || min <= n.to);
}
const nightLabel = () => NIGHT.from === NIGHT.to ? '全天' : NIGHT.hm[0] + '–' + NIGHT.hm[1];   // "23:00–08:59"
let SESSION_IDLE_MS, WAITS, FALLBACKS, CHAINS, FORCE_ON, FB_PATTERN, FB_COOLDOWN_MS, KEY_PATTERN, KEY_PROBES, KEY_PROBE_BUDGET_MS, PROBE_MS, GZIP_LEVEL, GZIP_MIN, STREAM, KEY_PICK, KEY_HOLD_MS, ROUTER_ON, REFRESH_S, NIGHT;
({ SESSION_IDLE_MS, FALLBACKS, CHAINS, FORCE_ON, FB_PATTERN, FB_COOLDOWN_MS, WAITS, KEY_PATTERN, KEY_PROBES, KEY_PROBE_BUDGET_MS, PROBE_MS, GZIP_LEVEL, GZIP_MIN, STREAM, KEY_PICK, KEY_HOLD_MS, ROUTER_ON, REFRESH_S, NIGHT } = computeHot(cfg));
// ---- 落盘的开关和节奏（2026-12-16d；做什么、文件里有什么见下面的 stateSnapshot）：配置里写了 persist_file 才开 ----
// persist_interval_s = 有变化时最多隔多少秒写一次（默认 60，最小 2，最大 3600；写得不合法按 60 算）。两项都能热加载：运行中打开 / 关闭 / 换文件都不用重启。
function persistCfg(c) {
  const s = Math.floor(Number(c.persist_interval_s ?? 60));
  return { file: typeof c.persist_file === 'string' && c.persist_file.trim() ? path.resolve(c.persist_file.trim()) : '', everyMs: (Number.isFinite(s) && s >= 2 ? Math.min(s, 3600) : 60) * 1000 };
}
const PERSIST = { file: '', everyMs: 60000, dirty: false, savedAt: 0, savedBuild: '', bytes: 0, saves: 0, loadedAt: 0, loadedBuild: '', error: '' };   // dirty = 上次保存之后又有新记录；savedAt / loadedAt = 时间戳（0 = 还没有）
{ const p = persistCfg(cfg); PERSIST.file = p.file; PERSIST.everyMs = p.everyMs; }
let cfgMtime = 0;
try { cfgMtime = fs.statSync(cfgPath).mtimeMs; } catch { /* 配置文件暂时读不到：保持旧配置 */ }

function hotReload() {                                 // 返回 true = 内存里的配置已经是文件里最新的一份；false = 文件里的配置不合法，仍用旧的（查过一次之后不会自动重试，要再改一次文件）
  let m;
  try { m = fs.statSync(cfgPath).mtimeMs; } catch { return true; }
  if (m === cfgMtime) return true;
  cfgMtime = m;
  try {
    const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const k of HOT_KEYS) if (Object.prototype.hasOwnProperty.call(cli, k)) c[k] = cli[k];
    // 先全部算完、都合法了才换（2026-12-16h）：任何一项不合法都在下面三行里的某一处抛出，这时内存里的配置一样都还没动
    const hot = computeHot(c), rc = recentCfg(c), pf = persistCfg(c);
    const router = hot.ROUTER_ON ? selectSession || sessionRouter(c) : null;   // 会话分流从关到开：新建（会核对 glm-5.4 没有被路由到专用上游）；从开到关：换成 null
    const oldIdle = SESSION_IDLE_MS, oldChains = JSON.stringify(FALLBACKS);
    ({ SESSION_IDLE_MS, FALLBACKS, CHAINS, FORCE_ON, FB_PATTERN, FB_COOLDOWN_MS, WAITS, KEY_PATTERN, KEY_PROBES, KEY_PROBE_BUDGET_MS, PROBE_MS, GZIP_LEVEL, GZIP_MIN, STREAM, KEY_PICK, KEY_HOLD_MS, ROUTER_ON, REFRESH_S, NIGHT } = hot);
    ({ RECENT_MAX, SESSION_MAX, RECENT_USER, RECENT_HASH } = rc);
    selectSession = router;
    if (RECENT.length > RECENT_MAX) RECENT.splice(0, RECENT.length - RECENT_MAX);
    while (sessions.size > SESSION_MAX) evictSession();   // 上限调小了：多出来的会话马上淘汰（最久没活动的先走；强制了模型的最后走）
    if (pf.file !== PERSIST.file) { PERSIST.file = pf.file; PERSIST.savedAt = 0; PERSIST.dirty = true; }   // 刚打开或换了文件：新文件里还没有手里的数据，下一秒就写过去（不受"离上次保存的间隔"限制）；关掉就不再写（文件留着）
    PERSIST.everyMs = pf.everyMs;
    if (oldIdle === SESSION_IDLE_MS || JSON.stringify(FALLBACKS) !== oldChains) for (const d of upstreams) d.pool.resetModels();
    log(`配置已热加载 sessionIdle=${SESSION_IDLE_MS}ms fallbacks=${JSON.stringify(FALLBACKS)} cooldown=${FB_COOLDOWN_MS}ms waits=${WAITS.join('/')} keyProbes=${KEY_PROBES}/${KEY_PROBE_BUDGET_MS}ms probe=${PROBE_MS}ms gzip=${GZIP_LEVEL ? `level ${GZIP_LEVEL}（≥ ${GZIP_MIN} 字节）` : 'off'} stream=${STREAM ? 'on' : 'off'} persist=${PERSIST.file ? `${PERSIST.file}（有变化时每 ${PERSIST.everyMs / 1000} 秒存）` : 'off'} keyPick=${KEY_PICK}${KEY_PICK === 'sticky' ? `（每个组盯住一个 key 用满 ${KEY_HOLD_MS / 1000} 秒再换）` : ''}${FORCE_ON ? '' : ' 强制模型=关'}${ROUTER_ON ? '' : ' 会话分流=关'} refresh=${REFRESH_S}s night=${NIGHT.on ? `夜间规则 ${nightLabel()}` : '夜间规则=关'}`);
  } catch (e) { log(`配置热加载失败，沿用旧配置：${e.message}`); return false; }
  return true;
}

// ---- 熔断状态：按"key × 源模型 × 链上级"记；不由 key 池接管的请求统一记在虚拟 key NO_KEY 上 ----
const LEVEL_DOWN_MS = 30 * 60e3;
const NO_KEY = -1;
const FB_FORCE = new Set(cfg.fallback_force ?? []);  // 仅供联调：强制从第 1 级兜底模型开始
const pairKey = (k, src, level) => `${k}|${src}|${level}`;
const levelKey = (src, level) => `${src}|${level}`;
const modelAt = (src, chain, level) => level === 0 ? src : chain[level - 1];
// 响应体里写了恢复时间（"2026-12-08 20:17:03 后可继续使用"）就熔断到那时，但单次最长 30 分钟：
// 中转后面有多个 glm 通道，报文写 20:17 恢复、实际 18:47 就正常了（2026-12-08），按报文跳过几小时会误伤。
// 没写恢复时间、或时间不合理（已过去 / 超出 12 小时）就用默认冷却。
const RESET_RE = /(20\d\d-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)\s*后/;
const FB_RESET_CAP_MS = 30 * 60e3;
const KEY_INVALID_MS = 60 * 60e3;                    // 401：key 无效 / 过期
const KEY_BANNED_MS = 30 * 60e3;                     // 用户被封禁
const KEY_NOMODEL_MS = 30 * 60e3;                    // 这个 key 的分组下没有这个模型
function coolUntil(errBody) {
  const now = Date.now();
  const m = RESET_RE.exec(errBody);
  if (m) {
    const t = Date.parse(`${m[1]}T${m[2]}+08:00`);          // 中转报文里的时间是北京时间
    if (Number.isFinite(t) && t > now + FB_COOLDOWN_MS && t < now + 12 * 3600e3) return Math.min(t, now + FB_RESET_CAP_MS);
  }
  return now + FB_COOLDOWN_MS;
}
const mins = ms => `${Math.round(ms / 60e3)} 分钟`;
const safeGroupName = s => (s && s.length <= 40 && !/^sk-/i.test(s) ? s : null);   // 分组名是从上游的报文里截出来的一段文字：长得像 key（sk- 开头、太长）的不往页面上放

// 每次热加载替换整个池。已发出的尝试保留原池，迟到的错误不会熔断新池的同号 key。
function makePool(dest, o) {
  const cur = Object.create(null), gcur = Object.create(null);
  const arr = Array.isArray(o) ? o : (o.keys || []);
  const keys = arr.map((x, i) => {
    const k = typeof x === 'string' ? x : (x && x.key);
    const w = typeof x === 'object' && x !== null ? Number(x.weight) : 0;
    const g = typeof x === 'object' && x !== null ? String(x.group || '').trim() : '';
    const key = String(k || '').trim();
    return { upstream: dest.name, key, weight: Number.isFinite(w) && w > 0 ? w : 0, group: g || (dest === primary ? 'default' : 'a'), label: `#${i + 1}(…${key.slice(-4)})`, tag: `#${i + 1}(*${key.slice(-4)})` };   // tag 是纯 ASCII，能放进响应头
  }).filter(x => x.key);
  const gw = (!Array.isArray(o) && o.group_weights && typeof o.group_weights === 'object') ? o.group_weights : {};
  const groupWeights = Object.create(null);
  for (const [g, w] of Object.entries(gw)) if (Number(w) > 0) groupWeights[String(g).trim()] = Number(w);
  const gn = (!Array.isArray(o) && o.group_notes && typeof o.group_notes === 'object') ? o.group_notes : {};
  const groupNotes = Object.create(null);              // 只收"非空字符串"，最多 20 个字（它要显示在表格和图例里，不能太长）
  for (const [g, n] of Object.entries(gn)) if (typeof n === 'string' && n.trim()) groupNotes[String(g).trim()] = n.trim().slice(0, 20);
  const allow = (Array.isArray(o) ? [] : (o.allow || [])).map(x => String(typeof x === 'string' ? x : (x && x.key) || '').trim()).filter(Boolean);
  const KEYS = keys, GROUP_WEIGHTS = groupWeights;
  // 停用的组（keys.json 的 disabled_groups：整组的 key 挪到这里，不参与分担）。这里只记组名，给设置对话框列出来用
  const disabled = !Array.isArray(o) && o.disabled_groups && typeof o.disabled_groups === 'object' ? Object.keys(o.disabled_groups).filter(g => typeof g === 'string' && g.trim() && !g.includes('/') && !g.includes('\0')) : [];
  for (const k of keys) {
    if (k.group.includes('/') || k.group.includes('\0')) throw Error('invalid group');
    if (dest !== primary && k.key.length < 5) throw Error('invalid credential');
  }
  if (dest !== primary && (!keys.length || keys.some(k => !/^[!-~]+$/.test(k.key)))) throw Error('empty upstream pool');
  // 区分额度耗尽和 401、503 等故障。只有所有 key 都有仍然有效的限额证据，才跨站回 Flash。
  const glmQuota = new Map();
  const glmExhausted = now => KEYS.length > 0 && KEYS.every((_, i) => (glmQuota.get(i) || 0) > now);
  const keyCool = new Map();                           // key 下标 → 熔断到期(ms)：这个 key 对所有模型都不可用（无效 / 被封 / 自身额度）
  const pairCool = new Map();                          // "key下标|源模型|级" → 熔断到期(ms)：这个 key 请求这个模型报了额度错误
  const knownSources = new Set();                      // 处理过的源模型（健康检查用）
  const probeAt = new Map();                           // "源模型|级" → 上次"回探"的时间(ms)：这一级所有 key 都熔断后，每 PROBE_MS 才放一个请求回去探
  const skipLogAt = new Map();                         // "源模型|级" → 上次记录"整级跳过"日志的时间（限流，避免每个请求刷一条）
  // 503：中转对这个模型回"无可用渠道"（上游通道下线，或这个 key 的分组没有这个模型）或别的 503。除了记 key × 模型（pairCool，30 分钟），
  // 还数"短时间内有几个不同的分组为同一个模型回过 503"（报文里没有分组名就数不同的 key）：池子里的请求有 2 个不同的分组都回 503
  // （自带凭证的请求 1 次），就认为不是哪个 key 的问题，而是这个模型整个不可用 → levelCool：链上还有下一级时，这一级只留给回探（每 PROBE_MS 一个请求），
  // 正常流量直接走下一级；任何一次成功应答都解除。2026-12-11 minimax-m4 上游下线时加的：那时只按 key 熔断，9 个 key 轮着各失败一次、
  // 每 30 分钟到期再来一轮，大请求要多传好几次才兜底。报文里的分组名顺手记在 relayGroups 里（这个 key 在中转那边的分组）。
  const level503 = new Map();                           // "源模型|级" → { at, keys:Set }：最近一次 503 的时间、到那时为止回过 503 的分组（或 key）
  const levelCool = new Map();                          // "源模型|级" → 整级冷却到期(ms)
  const pair503 = new Set();                            // 因为 503 被熔断的 "key下标|源模型|级"（回探成功时一并解除：503 是通道层面的事，恢复也是一起恢复）
  const relayGroups = new Map();                        // key 下标 → 中转那边的分组名（从 503 的报文里学来的）
  const relayGroupAt = new Map();                        // key 下标 → 上面那条是什么时候学来的；和探测到的（keyInfo）比新旧，新的说了算
  const DOWN_WINDOW_MS = 120e3;
  function note503(lk, who, need, now) {                // 返回 true = 已经够数，按整个模型不可用处理
    let s = level503.get(lk);
    if (!s || now - s.at > DOWN_WINDOW_MS) level503.set(lk, s = { at: now, keys: new Set() });
    s.at = now; s.keys.add(who);
    return s.keys.size >= need;
  }
  const level503Down = (lk, now) => now < (levelCool.get(lk) || 0);
  function levelRecovered(lk) {                         // 这一级有请求成功了：解除整级冷却，也解除这一级因 503 被熔断的 key
    levelCool.delete(lk); level503.delete(lk);
    for (const pk of pair503) if (pk.endsWith(`|${lk}`)) { pair503.delete(pk); pairCool.delete(pk); }
  }
  const pairT = (k, src, level) => pairCool.get(pairKey(k, src, level)) || 0;
  const keyUsable = (i, src, level, now) => now >= (keyCool.get(i) || 0) && now >= pairT(i, src, level);
  // 这一级当前可用的候选：不由池子接管的请求只有"客户端自己的 key"这一个（虚拟 key NO_KEY）
  function candidates(src, level, pooled, now) {
    if (level503Down(levelKey(src, level), now)) return [];    // 这一级刚被多个 key 报了 503：只留给回探
    if (!pooled) return now >= pairT(NO_KEY, src, level) ? [NO_KEY] : [];
    const out = [];
    KEYS.forEach((k, i) => { if (keyUsable(i, src, level, now)) out.push(i); });
    return out;
  }
  // 平滑加权轮询的一步：给每个候选加上权重，取当前权重最大者，再把它的当前权重减去总权重（效果：份额被均匀打散）
  function smoothStep(state, items, weightOf) {
    let total = 0, best = items[0];
    for (const it of items) {
      state[it] = (state[it] || 0) + weightOf(it); total += weightOf(it);
      if (state[it] > state[best]) best = it;
    }
    state[best] -= total;
    return best;
  }
  // 组内选一个（两种策略，配置 key_pick）：random = 原样：带 weight 的 key 之间平滑加权轮询，都没有 weight 就随机，只剩备用的按顺序取第一个；
  // sticky（2026-12-16e）= 这个组盯住一个 key 连续用满 key_hold_seconds 才换下一个（候选里排在它后面的那个，到头绕回第一个），换的时候重新计时。
  // 盯住的那个 key 被熔断了（限流、无效……）就不在候选里，下一次选择马上换到别的 key —— 不用等满（"除非发生了限流走兜底"）。
  // 组间照旧按组权重轮询。带 weight 的 key 优先（和 random 一样，不写 weight 的只在带 weight 的都不可用时才用）。
  const hold = new Map();                                // 组名 → { i, at }：这个组此刻盯住的 key 的下标、从什么时候开始盯的（只在内存里；重载 key 池就从头来）
  function pickSticky(group, members) {
    const now = Date.now(), h = hold.get(group);
    if (h && now - h.at < KEY_HOLD_MS && members.includes(h.i)) return h.i;   // 还没用满、而且它这次可用 → 继续用它
    const weighted = members.filter(i => KEYS[i].weight > 0), list = weighted.length ? weighted : members;
    const i = list[h ? (list.indexOf(h.i) + 1) % list.length : 0];           // h.i 不在 list 里（被熔断了）→ indexOf 是 -1 → 取第一个
    hold.set(group, { i, at: now });
    if (h) log(h.i === i ? `组 ${group}：key ${KEYS[i].label} 只有它可用，继续用，重新计时 ${KEY_HOLD_MS / 1000} 秒` : `组 ${group}：${members.includes(h.i) ? `key ${KEYS[h.i].label} 用满 ${Math.round((now - h.at) / 1000)} 秒` : `key ${KEYS[h.i].label} 不可用了`}，换到 ${KEYS[i].label}，至少用 ${KEY_HOLD_MS / 1000} 秒`);
    return i;
  }
  function pickInGroup(members) {
    if (KEY_PICK === 'sticky') return pickSticky(KEYS[members[0]].group, members);
    if (members.length === 1) return members[0];
    const weighted = members.filter(i => KEYS[i].weight > 0);
    if (!weighted.length) return members[Math.floor(Math.random() * members.length)];
    return smoothStep(cur, weighted, i => KEYS[i].weight);
  }
  // 两级选择：先在"这一级还有可用 key 的组"之间按组权重平滑加权轮询（如 a:b = 7:3），再在选中的组里选 key。
  // 某个组的 key 对这个模型都不可用时，这个组自动退出选择，流量全部落到其它组；恢复后按权重重新分回来。
  function weightedPick(cands) {
    if (cands.length === 1) return KEY_PICK === 'sticky' && cands[0] !== NO_KEY ? pickSticky(KEYS[cands[0]].group, cands) : cands[0];   // 只剩一个可用时也走 sticky：盯住的 key 换了人要在日志里写明、健康检查里跟着换（客户端自带凭证的那个虚拟 key 不归池子管）
    const groups = new Map();
    for (const i of cands) { const g = KEYS[i].group; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(i); }
    if (groups.size === 1) return pickInGroup(groups.values().next().value);
    const g = smoothStep(gcur, [...groups.keys()], n => GROUP_WEIGHTS[n] > 0 ? GROUP_WEIGHTS[n] : 1);
    return pickInGroup(groups.get(g));
  }
  // 回探 / 强制重试时挑哪个 key：熔断最早到期的那个（≈ 最久没试过的），这样每个回探窗口会轮到不同的 key
  function earliestKey(src, level) {
    let best = null;
    KEYS.forEach((k, i) => { if (best === null || Math.max(keyCool.get(i) || 0, pairT(i, src, level)) < Math.max(keyCool.get(best) || 0, pairT(best, src, level))) best = i; });
    return best;
  }
  // 整条链、所有 key 都不可用时也要挑一个把错误原样带回：优先挑 key 本身没被熔断、只是这个模型在熔断的排最前者
  function pickForced(src, level) {
    const now = Date.now();
    let pool = KEYS.map((k, i) => i).filter(i => now >= (keyCool.get(i) || 0));
    if (!pool.length) pool = KEYS.map((k, i) => i);
    return pool.length ? pool[0] : null;
  }
  function noteSkip(src, level, pooled) {
    const now = Date.now(), k = levelKey(src, level);
    if (now - (skipLogAt.get(k) || 0) < 30000) return;
    skipLogAt.set(k, now);
    const down = level503Down(k, now), name = modelAt(src, CHAINS[src] || [], level);
    log(down ? `${name} 回 503，暂不请求，先跳过；每 ${Math.round(PROBE_MS / 1000)}s 放一个请求回去探 [源 ${src}]` : `${name} 上${pooled ? '所有可用 key 都' : ''}在熔断中，先跳过；每 ${Math.round(PROBE_MS / 1000)}s 放一个请求回去探 [源 ${src}]`);
  }
  const fbOpenNow = () => {
    const now = Date.now(), out = {}, pooled = KEYS.length > 0;
    for (const src of knownSources) {
      const chain = CHAINS[src] || [];
      const skip = [], down = []; let until = 0, using = '';
      for (let L = 0; L <= chain.length; L++) {
        if (candidates(src, L, pooled, now).length) { if (!using) using = modelAt(src, chain, L); continue; }
        skip.push(modelAt(src, chain, L));
        const lc = levelCool.get(levelKey(src, L)) || 0;                 // 整级因 503 被跳过（只留给回探）
        if (lc > now) { down.push(modelAt(src, chain, L)); if (lc > until) until = lc; }
        if (pooled) KEYS.forEach((k, i) => { const t = Math.max(keyCool.get(i) || 0, pairT(i, src, L)); if (t > now && t > until) until = t; });
        else { const t = pairT(NO_KEY, src, L); if (t > now && t > until) until = t; }
      }
      if (skip.length) {
        const last = modelAt(src, chain, chain.length);
        out[src] = { skip, using: using || `${last}（临时兜底，每 ${Math.round(PROBE_MS / 1000)}s 回探）`, until: until ? new Date(until).toISOString() : null, down503: down };
      }
    }
    return out;
  };
  const relayGroupOf = (k, i) => {
    const info = k && dest === primary ? keyInfo.get(k.key) : null, learned = i >= 0 ? relayGroups.get(i) : '';
    const raw = (info && info.group && (!learned || info.at >= (relayGroupAt.get(i) || 0)) && info.group) || learned || '';   // 探测到的和 503 报文里学到的，哪个新用哪个
    return safeGroupName(raw);
  };
  const keysOpenNow = () => {
    const now = Date.now();
    return KEYS.map((k, i) => {
      const t = keyCool.get(i) || 0, info = (dest === primary ? keyInfo.get(k.key) : null);   // relayGroup / models / infoAt：这个 key 在中转那边的分组、能用的模型清单、是什么时候问到的（见 probeKeys）
      return { upstream: dest.name, label: k.label, group: k.group, relayGroup: relayGroupOf(k, i), models: info ? info.models : dest.spec.models || null, infoAt: info ? new Date(info.at).toISOString() : null, weight: k.weight > 0 ? k.weight : 'unweighted', state: t > now ? `cooling ${Math.ceil((t - now) / 60e3)}min` : 'active' };
    });
  };
  function resetModels() {
    glmQuota.clear(); pairCool.clear(); knownSources.clear(); probeAt.clear(); skipLogAt.clear();
    level503.clear(); levelCool.clear(); pair503.clear();
  }
  // sticky 策略下每个组此刻盯着的 key（健康检查用）：组名 → { key, since, leftS }（leftS = 离换下一个还有几秒；已经过了是 0，来下一条请求就换）
  const holds = () => { const now = Date.now(); return Object.fromEntries([...hold].map(([g, h]) => [g, { key: KEYS[h.i] ? KEYS[h.i].tag : '', since: new Date(h.at).toISOString(), leftS: Math.max(0, Math.ceil((KEY_HOLD_MS - (now - h.at)) / 1000)) }])); };
  const setWeights = w => { for (const g of Object.keys(groupWeights)) delete groupWeights[g]; for (const [g, n] of Object.entries(w || {})) if (Number(n) > 0) groupWeights[String(g).trim()] = Number(n); };   // 改组间权重（设置对话框，2026-12-16h）：只换权重 —— 熔断、sticky 盯住的 key、连接池都不动，不像重新加载 key 池那样清一遍
  return { KEYS, glmExhausted, glmQuota, GROUP_WEIGHTS, GROUP_NOTES: groupNotes, allow, resetModels, holds, disabled, setWeights,
    keyCool, pairCool, knownSources, probeAt, levelCool, pair503, relayGroups, relayGroupAt,
    candidates, weightedPick, earliestKey, pickForced, noteSkip, note503, levelRecovered,
    fbOpenNow, keysOpenNow, relayGroupOf };
}
const fbOpenNow = () => Object.assign({}, ...upstreams.map(d => d.pool.fbOpenNow()));

const isMessages = req => req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(req.url);
// 请求体开头的 model（Claude Code 的请求体第一个键就是它）。只看前 256 字节，不必解析几 MB 的 JSON；
// 括号里是值的原文（可能带转义），值的起点 = 匹配文本长度 - 值的长度 - 1（匹配文本 = 前缀 + 值 + 结尾的引号）。
const MODEL_HEAD = /^\{\s*"model"\s*:\s*"((?:[^"\\]|\\.)*)"/;
// 请求体开头的 model → [归一后的名字, 原文]。原文 = 上游那边的写法（大小写、[1m] 这类后缀都原样）：中转的模型名区分大小写，
// 强制模型（2026-12-16f）改写请求体时要按原文写、可选清单里也按原文列（见 forceModelList）。
function bodyModel(body) {
  const m = MODEL_HEAD.exec(body.subarray(0, 256).toString('utf8'));
  if (m && !m[1].includes('\\')) return [canon(m[1]), m[1]];
  try { const raw = String(JSON.parse(body.toString('utf8')).model ?? ''); return [canon(raw), raw]; } catch { return ['', '']; }
}
function swapModel(body, model) {
  const m = MODEL_HEAD.exec(body.subarray(0, 256).toString('utf8'));
  if (m) {                                            // model 在开头：只把这一个值在字节上换掉。比 JSON.parse + stringify 快 20~30 倍
    const at = m[0].length - m[1].length - 1;         // （实测 AnZhi-PC：5 MB 从 38 ms 降到 1.6 ms），期间也不会占住事件循环、拖慢别人的流式响应
    return Buffer.concat([body.subarray(0, at), Buffer.from(model), body.subarray(at + m[1].length)]);
  }
  const o = JSON.parse(body.toString('utf8'));       // model 不在开头（少见）：退回解析整个请求体
  o.model = model;
  return Buffer.from(JSON.stringify(o));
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

// ---- key 池：组间按权重分担 + 组内随机 / 按权重 + 不可用自动切换 ----
// keys.json：
//   { "group_weights": { "a": 70, "b": 30 },
//     "group_notes": { "a": "rocky", "b": "hxj" },
//     "keys": [ { "key": "sk-…", "group": "a" }, { "key": "sk-…", "group": "b", "weight": 5 }, … ],
//     "allow": ["sk-…", …] }
//   group / group_weights = 两级分担：先在"对这个模型还有可用 key 的组"之间按组权重平滑加权轮询（a:b = 7:3），
//                       某个组的 key 都不可用时它自动退出，流量全落到其它组。不写 group = 都在 default 组。
//   weight             = 组内权重：组里有带 weight 的就按平滑加权轮询分；都没有 weight 就组内随机。
//                        不写 weight 的 key 只在同组带 weight 的都不可用时才用（备用）。
//   group_notes        = 组的备注（组名 → 文字，最长 20 个字），只用于显示，不参与选 key
//   allow              = 额外接受的客户端凭证：客户端拿它进来，由池子代为出 key（本身不参与分担）
// 日志 / 健康检查 / 响应头里只出现"序号(末 4 位)"，不出现 key 本身。
function refreshPool(dest) {
  const { key_pool_file, token_file } = dest.spec;
  const file = key_pool_file || token_file;
  if (!file) { dest.pool ??= makePool(dest, {}); return; }
  try {
    const stat = fs.statSync(file), version = stat.mtimeMs + '/' + stat.size;
    if (version === dest.version) return;
    const text = fs.readFileSync(file, 'utf8').trim();
    // 兼容原 token_file，在入口归一为标准池。所有请求共用同一选组、选 key 和熔断流程。
    const config = key_pool_file ? JSON.parse(text) : { group_weights: { a: 1 }, keys: [{ key: text, group: 'a', weight: 1 }] };
    const pool = makePool(dest, config);
    dest.pool = pool; dest.nextCheck = 0;
    dest.version = version;
    dest.failed = false;
    log(dest.name + ' key 池已加载：' + pool.KEYS.length + ' 个 key，组权重 ' + JSON.stringify(pool.GROUP_WEIGHTS) +
      '；组备注 ' + JSON.stringify(pool.GROUP_NOTES) + '；备用凭证 ' + pool.allow.length + ' 个');
    if (dest === primary) scheduleKeyInfo();
  } catch (e) {
    if (!dest.pool && dest !== primary) throw Error('cannot open pool for ' + dest.name);
    dest.pool ??= makePool(dest, {});
    if (!dest.failed) log(dest.name + ' key 池读取失败，沿用现有池 ' + (e.code || 'invalid config'));
    dest.failed = true;
  }
}
for (const dest of upstreams) refreshPool(dest);
setInterval(() => { hotReload(); for (const dest of upstreams) refreshPool(dest); }, 2000).unref();

// ---- 每个 key 在中转那边的分组和它能用的模型清单：只给查询页面看，不参与选 key ----
// 池子加载完在后台逐个问一遍（每个 key 两个不产生 token 消耗的小请求，一个问完再问下一个，不给中转添并发）：
//   ① 拿一个不存在的模型名发一个最小的 /v1/messages，503 的报文里带着分组名（「分组 X 下模型 …」/「under group X」）；令牌限定了模型范围时这一步是 403，分组读不到；
//   ② GET /v1/models 就是这个令牌能用的模型清单。
// 结果按 key 本身记（不按下标），只放内存；过了 6 小时在下一轮检查时重问。连不上中转问不到的每 5 分钟重试，别的 key 都是新的、不会再发请求。
// 失败只影响页面显示，不影响转发。代理发这两个请求时带 x-relay-proxy-probe 头，中转的日志里认得出来。
const keyInfo = new Map();                              // key → { group, models: [模型名] | null, at }
const KEY_INFO_TTL_MS = 6 * 3600e3, KEY_INFO_RETRY_MS = 5 * 60e3, KEY_INFO_BODY = '{"model":"no-such-model-probe","max_tokens":1,"messages":[{"role":"user","content":"hi"}]}';
let keyInfoBusy = false, keyInfoAgain = false;
function upAsk(key, path, body) {                       // 用池子里的 key 直接问中转一个小请求（和转发共用连接池）；回 { status, text } 或者 null（连不上、超时）
  return new Promise(resolve => {
    let done = false; const end = v => { if (!done) { done = true; resolve(v); } };
    try {
      const req = (UP.protocol === 'https:' ? https : http).request({
        hostname: UP.hostname, port: UP.port || (UP.protocol === 'https:' ? 443 : 80), method: body ? 'POST' : 'GET', path: primary.prefix + path, agent,
        headers: { authorization: 'Bearer ' + key, 'x-api-key': key, 'anthropic-version': '2023-06-01', 'x-relay-proxy-probe': '1', ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) },
      }, res => {
        const cs = []; res.on('data', c => cs.push(c)); res.on('error', () => end(null)); res.on('end', () => end({ status: res.statusCode, text: Buffer.concat(cs).toString('utf8').slice(0, 65536) }));
      });
      req.setTimeout(15000, () => req.destroy(new Error('timeout'))); req.on('error', () => end(null)); req.end(body);
    } catch { end(null); }
  });
}
async function probeKeys() {
  if (nightActive()) return;                            // 夜间规则生效中不调用主站（2026-12-16h）：已经问到的分组和模型清单页面照旧显示；时段过了，下一次定时（每 5 分钟一次）接着问
  if (keyInfoBusy) { keyInfoAgain = true; return; }     // 上一轮还没问完（池子又加载了）：等它结束再补一轮
  keyInfoBusy = true;
  try {
    for (const k of primary.pool.KEYS) {                        // 信息按 key 记：问的过程中池子重新加载、排序变了都没关系
      const old = keyInfo.get(k.key);
      if (old && Date.now() - old.at < KEY_INFO_TTL_MS) continue;
      const info = { group: '', models: null, at: 0 };
      const g = await upAsk(k.key, '/v1/messages', KEY_INFO_BODY), gm = g && /分组\s*(\S+?)\s*下模型|under\s+group\s+(\S+)/i.exec(g.text);
      if (gm) info.group = gm[1] || gm[2];
      const m = await upAsk(k.key, '/v1/models');
      try { if (m && m.status === 200) info.models = JSON.parse(m.text).data.slice(0, 100).map(x => String(x.id)); } catch { /* 没拿到清单就只显示分组 */ }
      if (info.group || info.models) { info.at = Date.now(); keyInfo.set(k.key, info); }   // 两个都没拿到（中转连不上）不记，下一轮再试
    }
  } finally { keyInfoBusy = false; if (keyInfoAgain) { keyInfoAgain = false; probeKeys().catch(() => {}); } }
}
function scheduleKeyInfo() { setTimeout(() => probeKeys().catch(() => {}), 20).unref(); }   // 等这一轮加载落定（同步盘一次保存可能连着触发几次加载）
setInterval(scheduleKeyInfo, KEY_INFO_RETRY_MS).unref();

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

// ---- 本地并发整形：最多 MAXC 个请求同时打上游，其余 FIFO 排队 ----
let inFlight = 0, queued = 0;
const scoped = (name, id) => name === primary.name ? id : name + '/' + id;
// 按实际发送的尝试计数。只在查询时聚合，重试退避、排队和后台探测不占用计数。
const active = new Set();
function concurrency() {
  const models = Object.create(null), keys = Object.create(null), upstreams = Object.create(null);
  for (const tr of active) {
    const model = tr.via || tr.model, key = scoped(tr.upstream, tr.key || '自带凭证');
    models[model] = (models[model] || 0) + 1;
    keys[key] = (keys[key] || 0) + 1;
    upstreams[tr.upstream] = (upstreams[tr.upstream] || 0) + 1;
  }
  return { models, keys, upstreams };
}
function acquire(dest, signal) {
  if (dest.inFlight < dest.limit) { dest.inFlight++; inFlight++; return true; }
  return new Promise(resolve => {
    const enter = () => { signal.removeEventListener('abort', cancel); resolve(true); };
    const cancel = () => { if (dest.queue.delete(enter)) { queued--; resolve(false); } };
    dest.queue.add(enter); queued++;
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}
function release(dest) {
  const next = dest.queue.values().next().value;
  if (!next) { dest.inFlight--; inFlight--; return; }
  dest.queue.delete(next); queued--; next();
}

// 到中转的连接池：keep-alive，最多同时 64 条连接，一条连接用完放回池里给下一个请求复用。
// 实测 AnZhi-PC（2026-12-10）：新建一条连接（TCP + TLS 握手）205 ms，复用只要 76 ms；中转那一侧闲置 105 秒以上也不会主动断开。

const sleep = ms => new Promise(r => setTimeout(r, ms));
const readAll = s => new Promise(res => { const cs = []; s.on('data', c => cs.push(c)); s.on('end', () => res(Buffer.concat(cs))); s.on('error', () => res(Buffer.concat(cs))); });
const readReq = readAll;

// 响应流里的 token 用量（2026-12-14）：流式的有两个带 usage 的事件（开头的 message_start、最后的 message_delta），非流式的在 JSON 末尾。
// 真实中转（2026-12-14 实测）：glm-5.4、MiniMax 的 message_start 里全是 0，真实数字在 message_delta 里；kimi-k3 的 message_start 里就有输入的数字。
// 所以每个字段取"这次响应里出现过的最大值"（usage 是累计量，只会不变或变大；开头的 0 不会盖掉后面的，后面偶发的 0 也不会盖掉前面的）。
// 每块只做一次 indexOf，没有 "usage" 的块什么都不做、不分配；usage 后面是个只含 ASCII 的小对象，按 latin1 取出来、数花括号找到结尾再 JSON.parse；
// 对象正好被切在两块里时（tr.uPart）留到下一块拼上再解析。只取 4 个数，放在 tr.tok = [input, create, read, output]。
function parseUsage(s, b) {                             // s[b] 是 "{"：返回 { end: 对象结尾的下标（不含）, u: 解析出来的对象 }；不完整返回 null，解析不了 u 是 null
  let depth = 0, q = false;
  for (let p = b; p < s.length; p++) {
    const ch = s.charCodeAt(p);
    if (q) { if (ch === 92) p++; else if (ch === 34) q = false; }
    else if (ch === 34) q = true;
    else if (ch === 123) depth++;
    else if (ch === 125 && --depth === 0) { let u = null; try { u = JSON.parse(s.slice(b, p + 1)); } catch { /* ignore */ } return { end: p + 1, u }; }
  }
  return null;
}
const USAGE_FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];
function keepUsage(tr, u) {
  if (!u || typeof u !== 'object') return;
  const t = tr.tok || (tr.tok = [0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) { const v = u[USAGE_FIELDS[i]]; if (Number.isFinite(v) && v > t[i]) t[i] = v; }
}
function noteUsage(tr, c) {
  try {
    if (tr.isSse && !tr.firstTokAt && c.indexOf('"content_block_delta"') >= 0) tr.firstTokAt = Date.now();   // 第一个内容块到达时刻：算输出生成速率的起点（扣掉上传与 prefill）
    if (tr.uPart) { const s = tr.uPart + c.toString('latin1', 0, 2048), r = parseUsage(s, 0); tr.uPart = r ? '' : s; if (r) keepUsage(tr, r.u); }
    for (let i = c.indexOf('"usage"'); i >= 0; i = c.indexOf('"usage"', i + 7)) {
      const s = c.toString('latin1', i, Math.min(c.length, i + 4096)), b = s.indexOf('{', 7);
      if (b < 0) continue;
      const r = parseUsage(s, b);
      if (!r) { tr.uPart = s.slice(b); break; }         // 被切在两块里：留到下一块
      keepUsage(tr, r.u); i += r.end;
    }
  } catch { /* ignore */ }
}

function filterHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    if (['transfer-encoding', 'connection', 'keep-alive', 'content-encoding', 'content-length'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}

// 发给中转的请求体 gzip：zlib 在 libuv 的线程池里压（不占事件循环）；同一个请求体（同一个 Buffer，换 key / 换模型重发时还是它）只压一次。
// 只压 JSON、达到 upstream_gzip_min_bytes 的请求体；客户端自己已经压缩过的不动；中转不收（见 handle）时 10 分钟内不再压。
const gzCache = new WeakMap();
function gzipFor(clientReq, body) {
  if (!GZIP_LEVEL || body.length < Math.max(1, GZIP_MIN) || Date.now() < (clientReq.destination || primary).gzipUntil || !/json/i.test(String(clientReq.headers['content-type'] || '')) || clientReq.headers['content-encoding']) return Promise.resolve({ body, gz: false });
  let p = gzCache.get(body);
  if (!p) {
    p = new Promise((res, rej) => zlib.gzip(body, { level: GZIP_LEVEL }, (e, out) => (e ? rej(e) : res(out.length < body.length ? { body: out, gz: true } : { body, gz: false }))))
      .catch(() => ({ body, gz: false }));            // 压缩出错就按不压缩发，不影响请求
    gzCache.set(body, p);
  }
  return p;
}

// ---- 边收边压边发 ----
// 以前是"收完客户端的请求体 → 压缩 → 再发给中转"，两程串着走（AnZhi-PC 上实测收 2 MB 要半秒、6 MB 要两秒多，这段时间白白加在首字节上）。
// 现在第一次发的时候不等收完：收到多少就压多少、发多少（不带 Content-Length 的分块上传，中转实测收，2026-12-10），收和传同时进行。
// 请求体仍然整份留在内存里：换 key / 换模型重发时用的是完整的 Buffer（走 sendUpstream 的老路）。中转哪天不收分块上传了（见 handle），
// 同一个请求改回"收完再发"重发，10 分钟内不再边收边发；upstream_stream = false 可以彻底关掉。
const canStream = dest => Date.now() >= dest.streamUntil && Date.now() >= dest.gzipUntil;
const streamable = req => STREAM && GZIP_LEVEL && (routes.size || canStream(primary))
  && isMessages(req) && Number(req.headers['content-length']) >= Math.max(1, GZIP_MIN) && /json/i.test(String(req.headers['content-type'] || ''))
  && !req.headers['content-encoding'] && !req.headers.expect;      // 只处理"本来就要 gzip 的那种请求"：客户端声明了长度、JSON、自己没压缩过
const CLIENT_ABORTED = new Error('client aborted during upload');
class StreamBody {
  constructor(req) {
    this.req = req; this.cs = []; this.len = 0; this.tap = null; this.buf = null; this.over = false; this.paused = false; this.headDone = false;
    let head, done;
    this.headP = new Promise(r => { head = r; });
    this.done = new Promise(r => { done = r; });
    const fin = ok => {                               // 客户端的请求体收完了（ok）或者中途断了（!ok）
      if (this.over) return;
      this.over = true;
      const t = this.tap; this.tap = null;
      if (this.paused) { this.paused = false; req.resume(); }
      if (req.trace) { req.trace.readMs = Date.now() - req.trace.t0; req.trace.bytes = this.len; }
      if (!this.headDone) { this.headDone = true; head(this.headOf()); }
      if (t) { if (ok) t.fin(); else t.abort(); }
      done();
    };
    req.on('data', c => {
      this.cs.push(c); this.len += c.length;
      if (!this.headDone && this.len >= 256) { this.headDone = true; head(this.headOf()); }
      if (this.tap) {
        let ok = true;
        try { ok = this.tap.put(c); } catch { ok = true; }                           // 水龙头那边自己出错会走它的失败处理，这里不再喂就是了
        if (ok === false && !this.paused) { this.paused = true; req.pause(); }      // 上游收得慢：让客户端也慢下来（内存里不留两份）
      }
    });
    req.on('end', () => fin(true));
    req.on('error', () => fin(false));
    req.on('close', () => fin(false));
  }
  headOf() { return this.cs.length === 1 ? this.cs[0].subarray(0, 256) : Buffer.concat(this.cs, Math.min(this.len, 256)); }
  head() { return this.headP; }                       // 开头的 256 字节（读 model 用）；请求体更短就是整份
  untap() {                                           // 摘掉水龙头（之后的块只留在内存里）；被暂停的客户端放行
    this.tap = null;
    if (this.paused) { this.paused = false; this.req.resume(); }
  }
  flow() { if (this.paused) { this.paused = false; this.req.resume(); } }
  async full() {                                      // 完整的请求体：客户端还没发完就等它发完（重发 / 改 model 用）
    this.untap();
    await this.done;
    if (!this.buf) {
      this.buf = this.cs.length === 1 ? this.cs[0] : Buffer.concat(this.cs, this.len);
      this.cs = [];
    }
    return this.buf;
  }
  send(dest, options, tr) {
    return new Promise((resolve, reject) => {
      let settled = false, fed = false, out = 0, endOk;
      const ended = new Promise(r => { endOk = r; });         // 请求体已经全部交给上游（req.end 已调用）
      const gz = zlib.createGzip({ level: GZIP_LEVEL, writableHighWaterMark: 1 << 20 });   // 输入侧攒到 1 MB 没压完才算"上游收得慢"（默认 16 KB 比一块请求体还小，会一块一停）
      const req = dest.transport.request(options, async res => {
        if (settled) return;
        if (!fed) {
          if (res.statusCode >= 300 && !this.over) {
            // 中转在客户端发完之前就回了错：不再往上发；这条上游连接带着半截请求体不能复用，应答被读完之后就掐掉。
            // 错误应答不用等：调用方读完它再决定换 key / 换模型，到那时才需要完整请求体（full() 会等客户端发完）
            this.untap();
            const kill = () => { gz.destroy(); req.destroy(); };   // 客户端那边的应答流读完（或断了）之后 'end' / 'close' 都会来，两个都挂上保险
            res.on('end', kill); res.on('close', kill); res.on('error', kill);
          } else {
            await ended; if (settled) return;          // 成功的应答不该早于请求体发完；真遇到了就等发完再交出去（这条连接之后才能干净地复用）
          }
        }
        this.untap();
        if (tr) { tr.bytes = this.len; tr.gzBytes = out; tr.stream = 1; }
        req.streamed = true;
        resolve({ req, res });
      });
      const fail = e => { if (settled) return; settled = true; this.untap(); gz.destroy(); req.destroy(); reject(e); };
      gz.on('data', c => { out += c.length; if (!req.destroyed && !req.write(c)) { gz.pause(); req.once('drain', () => gz.resume()); } });
      gz.on('end', () => { fed = true; endOk(); if (!req.destroyed) req.end(); });
      gz.on('drain', () => this.flow());
      gz.on('error', fail);                            // 压缩流出错：这次发送作废，调用方按网络错误重发
      req.on('error', fail);                           // 连不上 / 对端复位 / 空闲超时（应答开始之后的错由调用方的 res 'error' 处理）
      req.setTimeout(IDLE_MS, () => req.destroy(new Error('upstream idle timeout')));
      for (const c of this.cs) gz.write(c);            // 已经到手的块先压了发出去（它们本来就在内存里，不看背压）
      if (this.over) gz.end(); else this.tap = { put: c => gz.write(c), fin: () => gz.end(), abort: () => fail(CLIENT_ABORTED) };
    });
  }
}

// key 为 null：原样转发客户端的凭证；否则用池子里的 key 覆盖 Authorization / x-api-key。tr = 这次调用的记录（可以不传），填请求体大小
async function sendUpstream(clientReq, body, key, tr) {
  const headers = { ...clientReq.headers };
  delete headers.host; delete headers.connection; delete headers['content-length'];
  delete headers['accept-encoding']; delete headers['proxy-connection'];   // 要 identity：403 body 可读 + SSE 直通
  delete headers['transfer-encoding']; delete headers.trailer;             // 请求体的分块方式由这里重新决定（带 Content-Length 整份发，或者自己分块发）；客户端的 Transfer-Encoding 转发过去会和 Content-Length 打架（2026-12-10 测出会被上游回 400）
  const dest = clientReq.destination || primary;
  const options = { hostname: dest.url.hostname, port: dest.url.port || undefined, agent: dest.agent,
    method: clientReq.method, path: dest.prefix + clientReq.url, headers, signal: clientReq.relaySignal };
  if (dest !== primary) {
    // OpenCode 的 Anthropic 接口使用 Bearer。禁止透传客户端密钥和 Cookie。
    delete headers['x-api-key']; delete headers.cookie; delete headers['proxy-authorization'];
    if (!key) throw Error('missing upstream credential');
    headers.authorization = 'Bearer ' + key;
  } else if (key) { headers['authorization'] = 'Bearer ' + key; headers['x-api-key'] = key; }
  if (body instanceof StreamBody && !canStream(dest)) body = await body.full();
  if (body instanceof StreamBody) {                   // 请求体还在从客户端收：边收边压边发（分块上传，不带 Content-Length）
    headers['content-encoding'] = 'gzip';
    if (tr) { tr.bytes = body.len; tr.stream = 1; }
    return body.send(dest, options, tr);
  }
  const z = await gzipFor(clientReq, body);          // 上行只有约 8 Mbps：大的请求体先 gzip 再发，上传时间只有原来的几分之一
  if (body.length) { headers['content-length'] = z.body.length; if (z.gz) headers['content-encoding'] = 'gzip'; }
  if (tr) { tr.bytes = body.length; tr.gzBytes = z.gz ? z.body.length : 0; }
  return new Promise((resolve, reject) => {
    const req = dest.transport.request(options, res => resolve({ req, res }));
    req.gzipped = z.gz;
    req.setTimeout(IDLE_MS, () => req.destroy(new Error('upstream idle timeout')));
    req.on('error', reject);
    if (z.body.length) req.write(z.body);
    req.end();
  });
}

const NET_RETRYABLE = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND']);

// 把上游的错误响应原样交还客户端（已经读完上游 body）
function passError(clientRes, status, headers, errBody, tr) {
  if (tr && status >= 400 && errBody) tr.errMsg = quotaMsg(errBody);
  const h = filterHeaders(headers);
  h['x-relay-proxy'] = BUILD;
  clientRes.writeHead(status, h);
  clientRes.end(errBody);
}
const kbOf = n => (n >= 102400 ? Math.round(n / 1024) : Math.round(n / 102.4) / 10);   // 字节数 → KB：大了取整，小的留一位小数（不然几百字节会显示成 0）
// 成功的日志行末尾多带一段：请求体多大、gzip 后多大、收请求体用了多久、中转多久开始应答（都从请求到达代理算起），用来看代理有没有拖慢请求
const perfTag = tr => (tr && tr.model ? ` body=${Math.round((tr.bytes || 0) / 1024)}KB${tr.gzBytes ? `(gz ${kbOf(tr.gzBytes)}KB)` : ''}${tr.stream ? ' 边收边发' : ''} read=${tr.readMs || 0}ms ttfb=${tr.headAt ? tr.headAt - tr.t0 : 0}ms` : '');

// 一次请求的走法 —— 优先级：源模型 > 链上下一级 > … > 链尾；同一级内先换 key，换不动了再换模型：
//   ① 这一级有可用的 key → 按权重选一个发出去；
//   ② 这一级所有 key 都在熔断中，但离上次"回探"已超过 PROBE_MS → 放这一个请求回去探一个 key
//      （所以链尾的临时兜底不会变成"一直用"：前面的模型一恢复，最迟一个回探周期就切回去）；
//   ③ 否则直接去下一级；
//   ④ 链也走完：本请求已经打过上游就把最后一次错误原样带回；一次都没打过就强制试一次把错误带回。
// 以消息到达代理的北京时间选路。count_tokens 只读取，不改变会话活跃时间。
const FLASH = 'deepseek-v4.1-flash', GLM = 'glm-5.4', GLM_BACK = 'GLM 全池限额，回到 Flash';   // GLM_BACK = 绑在 GLM 上的会话、GLM 全池限额时这一条回到 Flash 的原因（最近记录的"说明"里；从旧版本的页面 JSON 转过来时靠它认出这个会话还绑在 GLM 上）
function peakHours(time) {
  const local = new Date(time + 8 * 3600e3);
  const day = local.getUTCDay(), hour = local.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}
// 分流和监控共用一份会话记录：留最近 SESSION_MAX 个（= 配置里的 recent_page_count，和"最近调用"是同一个上限，默认 20；2026-12-16d 之前是写死的 40），
// 仍在转发的请求另外保留至响应结束。键 = 会话 ID 的 sha256（64 位）；从旧版本的页面 JSON 转来的会话只有前 12 位，先用 12 位当键，等它下一条请求来了再换成完整的键（绑定按最近记录补过，见 stateImport）。
let SESSION_MAX = 20;
const sessions = new Map();
// 会话备注（2026-12-16h，见文件头 17）：在"会话"tab 的会话摘要后面写一句备注（页面脚本 POST /__relay_proxy_recent?note=1），"调用"tab 的会话摘要一栏跟着显示。
// 键 = 页面上的 12 位会话摘要 → { text, at }。和会话记录分开放：会话被上限淘汰了备注还留着，同一个会话再出现照样显示；跟着落盘（状态文件的 notes）。
const notes = new Map(), NOTE_MAX = 300, NOTE_LEN = 40;      // 最多留 300 条（超出的删最早写的），每条最长 40 个字符
const noteText = v => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NOTE_LEN) : '';   // 备注的文字：控制字符、连续的空白压成一个空格，两头去掉空白，超长截掉
function setNote(id, text) {                            // 给会话摘要 id 写备注；text 空字符串 = 删除
  if (text) {
    if (notes.size >= NOTE_MAX && !notes.has(id)) notes.delete(notes.keys().next().value);
    notes.delete(id); notes.set(id, { text, at: Date.now() });   // 删了再放：刚写过的排在最后（淘汰的是最早写的）
  } else notes.delete(id);
  PERSIST.dirty = true;
}
function adoptSession(id) {                              // id = 完整的 64 位键。这个会话是旧版本的页面 JSON 转来的（只有前 12 位）→ 换成完整的键
  const short = id.slice(0, 12);
  if (sessions.has(id) || !sessions.has(short)) return;
  const entry = sessions.get(short);
  sessions.delete(short);
  sessions.set(id, entry);
}
function touchSession(id) {
  adoptSession(id);
  const entry = sessions.get(id) || {};
  sessions.delete(id);
  sessions.set(id, entry);
  while (sessions.size > SESSION_MAX) evictSession(id);
  return entry;
}
function evictSession(keep) {                          // 超出上限时淘汰最久没活动的会话（sessions 里的顺序就是它）；强制了模型的排在最后，别的都是强制的才淘汰其中最久的。keep = 刚摸过的那个（不能把新来的自己淘汰掉）
  for (const [id, e] of sessions) if (id !== keep && !e.force) { sessions.delete(id); return; }
  sessions.delete(sessions.keys().next().value);
}
// 强制模型（2026-12-16f）：在查询页面"会话"tab 给某个会话指定一个模型，之后这个会话的请求（count_tokens 也算）都改用它发，再走它原本的路由 ——
// 上游、key 池、兜底链全部复用（DeepSeek → OpenCode；glm-5.4 → New API，兜底 kimi-k3）。记在这个会话的记录上（force = { model, as, at }），跟着落盘。
// 强制优先于上面的时段分流：强制的会话不再按时段 / 空闲切 GLM，也不因 GLM 全池限额回 Flash；取消后回到规则。被强制的会话不被上限淘汰。
// model = 归一后的名字（选路、统计、兜底链认它）；as = 写进请求体的原文 = 上游那边的写法。中转报出来的模型名带大小写（线上 key 清单里有 Kimi-K2.6、
// MiniMax-M3.1、MiniMax-M3.1-Flash），写成小写不保证它认；[1m] 这类后缀归一时去掉了，对上游却是有意义的（glm-5.4[1m]）—— 所以强制时写原文，不写归一名字。
const seenNames = new Set();                           // 请求体里见过的模型名原文。最多 200 个；跟着落盘（状态文件的 models，2026-12-16g）
const FORCE_LIST_MAX = 60;                             // 下拉框里最多列几项
const forceNameOk = m => typeof m === 'string' && m.length > 0 && m.length <= 120 && !/[\s"\\\x00-\x1f\x7f]/.test(m);   // 像个模型名：非空、没有空白 / 控制字符 / 引号 / 反斜杠（要原样写进 JSON 的字符串值里）、不超过 120 个字符
function sessionForce(digest) {                        // 这个会话的强制记录 { model, as, at }，没有就 null。键可能是 64 位，或旧版本页面 JSON 转来的 12 位
  if (!FORCE_ON || !digest) return null;
  const e = sessions.get(digest) || (adoptSession(digest), sessions.get(digest));
  return e && e.force ? e.force : null;
}
function forceEntryOf(id) {                            // 按页面上的 12 位会话摘要找会话记录 → [键, 记录]；没有就是 [null, null]
  if (sessions.has(id)) return [id, sessions.get(id)];
  for (const [k, e] of sessions) if (k.length === 64 && k.startsWith(id)) return [k, e];
  return [null, null];
}
function forceModelList() {                            // 能强制成哪些模型和各自的走法，常用的排在前面 → [{ model, as, via, chain }]（没截断；页面和 POST 认前 FORCE_LIST_MAX 项）。
  // 同一个归一名字有几种写法的各算一项（glm-5.4、glm-5.4[1m]），归一名字相同的挨着、不带后缀的在前。
  const via = new Map([...routes].map(([m, d]) => [m, d.name])), names = new Map();   // names：原文 → 归一后的名字
  const add = raw => { const m = canon(raw); if (!m || m === OTHER) return; if (!via.has(m)) via.set(m, primary.name); if (!names.has(raw)) names.set(raw, m); };
  for (const d of upstreams) for (const k of d.pool.keysOpenNow()) for (const raw of k.models || []) add(raw);   // ① key 清单里读到的真实写法（没探测过的上游 = 配置里写的）
  for (const chain of Object.values(FALLBACKS)) chain.forEach(add);                                      // ② 兜底链里写的
  seenNames.forEach(add);                                                                                // ③ 请求体里见过的
  for (const e of sessions.values()) if (e.force && e.force.as !== e.force.model) add(e.force.as);       // ④ 强制记录里的写法：和归一名字不同的，一定是当初从清单里选的真实写法。刚重启、③ 还没回来（或状态文件是 16f 写的、没存过见过的写法）时靠它，
  //   不然 forceAs 会把这个会话的请求换成同一个归一名字的别的写法（glm-5.4[1m] 变成 glm-5.4）
  const known = new Set(names.values());
  for (const s of [...Object.keys(FALLBACKS), ...primary.pool.knownSources, ...useByModel.keys()]) if (!known.has(s)) { add(s); known.add(s); }   // ⑤ 只知道归一名字的（链的起点、处理过的源模型、统计里有的）：已经有真实写法的不重复列
  const pref = ['deepseek-v4.1-flash', 'glm-5.4', 'kimi-k3', 'minimax-m4', 'minimax-m3.1-flash'], rank = m => { const i = pref.indexOf(m); return i < 0 ? 99 : i; };
  return [...names].map(([as, model]) => ({ model, as, via: via.get(model), chain: (Object.hasOwn(CHAINS, model) ? CHAINS[model] : []).slice() }))
    .sort((x, y) => rank(x.model) - rank(y.model) || x.model.localeCompare(y.model) || x.as.localeCompare(y.as));
}
function forceAs(f, list) {                            // 这个强制的请求体里该写的原文：记下的原文还在清单里就用它；不在了、而清单里有同一个归一名字的别的写法，就用清单里排最前的那种
  const l = list || forceModelList();                  //（比如设置的时候 key 清单还没探测回来、只知道归一名字）。清单里一种都没有 = 这个模型已经不在可选范围：照记下的发。list = 已经算好的清单（页面一次算、几个会话共用）
  const hit = l.find(x => x.as === f.as) || l.find(x => x.model === f.model);
  return hit ? hit.as : f.as;
}
function hasRole(body, role) {                           // 请求体（JSON 字节）里有没有某种 role 的消息
  for (let i = body.indexOf('"role"'); i >= 0; i = body.indexOf('"role"', i + 6)) {   // 只看 "role" 这个键后面的值，不解析整个请求体（长会话的请求体有几 MB）
    let j = i + 6;
    while (body[j] === 32 || body[j] === 9 || body[j] === 10 || body[j] === 13) j++;
    if (body[j++] !== 58) continue;                      // 冒号
    while (body[j] === 32 || body[j] === 9 || body[j] === 10 || body[j] === 13) j++;
    if (body[j] !== 34 || body[j + 1 + role.length] !== 34) continue;   // 值两头都是双引号：正文里转义过的 \"role\" 在这里对不上
    if (body.toString('latin1', j + 1, j + 1 + role.length) === role) return true;
  }
  return false;
}
function sessionRouter(c = cfg) {                       // c = 按哪一份配置看开关（热加载时是新读进来的那份；没给就是启动时的）
  if (!c.claude_session_routing || !routes.has(FLASH)) return null;
  if (routes.has(GLM)) throw Error('glm-5.4 must use new-api');
  const busy = new Map();
  return async function select(req, res, body, count) {
    const digest = req.trace.session, now = req.trace.t0;
    if (!digest || !/^claude-cli\//i.test(req.headers['user-agent'] || '')) return false;
    adoptSession(digest);                              // 旧版本的页面 JSON 转来的会话：下一条请求到了就换成完整的键（统计接着数）
    let state = busy.get(digest) || sessions.get(digest)?.binding;
    if (count) return !!state?.glm;
    const peak = peakHours(now);
    if (!state) {
      let first = false;
      if (peak) {
        // 新会话 = 这个会话还没有任何 assistant 回合。Claude Code 的第一条请求有两条消息：user（提示词 + 附带的上下文）和
        // system（环境信息），不是一条（2026-12-16 用 2.1.347 抓包确认；16a/b 按"恰好一条 user"判断，真实的新会话从没被认出来，一直留在 Flash）。
        // subagent 的第一条请求也没有 assistant 消息，但它在主会话派发之后才到，这时主会话已经有绑定，不会再走到这里。
        const raw = await body();
        first = hasRole(raw, 'user') && !hasRole(raw, 'assistant');
      }
      if (res.destroyed) return false;
      state = busy.get(digest) || sessions.get(digest)?.binding || { glm: first, last: now };
    }
    if (res.destroyed) return false;
    if (!state.active && !state.glm && peak && now - state.last >= SESSION_IDLE_MS) state.glm = true;
    state.active = (state.active || 0) + 1;
    busy.set(digest, state);
    res.once('close', () => {
      state.last = Date.now();
      if (--state.active) return;
      busy.delete(digest);
      touchSession(digest).binding = state;
    });
    return !!state.glm;
  };
}
let selectSession = sessionRouter();                    // 2026-12-16h 起会话分流的总开关能热加载：关了换成 null（见 hotReload）

async function handle(clientReq, clientRes, rawBody, quotaReturn = false) {
  const t0 = Date.now();
  const nightNow = !quotaReturn && !!nightDest && nightActive(t0);   // 夜间规则此刻生效（2026-12-16h，见文件头 14）。一进来、还没碰请求体就定下来
  const isMsg = isMessages(clientReq);
  let live = rawBody instanceof StreamBody ? rawBody : null;      // 还没收完的请求体：第一次发的时候边收边压边发
  const count = clientReq.method === 'POST' && /^\/v1\/messages\/count_tokens(\?|$)/.test(clientReq.url);
  let [src, requestedRaw] = isMsg || count ? bodyModel(live ? await live.head() : rawBody) : ['', ''];   // requestedRaw = 请求体里 model 的原文（上游那边的写法）
  if (live && isMsg && !src) { rawBody = await live.full(); [src, requestedRaw] = bodyModel(rawBody); live = null; }   // model 不在开头：等整份请求体再找，按老路发
  const requested = src;
  const target = routes.get(requested), toPrimary = !target;   // toPrimary = 按模型这个请求本来要发主站 New API（没给它配专用上游）
  const allowed = (isMsg || count) && clientKeyAllowed(clientReq);
  if (nightNow && toPrimary) clientReq.destination = nightDest;   // 夜间规则生效、本来要发主站的请求：先把"改发 OpenCode"记下。下面万一出了异常，emergencyForward 看到有指定的上游，只回 502，不会拿客户端的凭证去调主站
  if (nightNow && toPrimary && !allowed) {                        // 改发 OpenCode 的前提是客户端凭证在许可名单里；不在名单里的、和不是 Anthropic 格式改不成的，时段内一律不转发
    log(`夜间规则：不转发 ${clientReq.method} ${clientReq.url}（${isMsg || count ? '凭证不在许可名单里' : '不是 Anthropic 格式的请求'}）`);
    clientRes.writeHead(503, { 'content-type': 'application/json', 'x-relay-proxy': BUILD });
    clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `夜间规则生效中（${nightLabel()}）：这段时间不调用 New API，这个请求没能转发` } }));
    return;
  }
  if (requestedRaw && seenNames.size < 200 && forceNameOk(requestedRaw)) seenNames.add(requestedRaw);   // 记下这个模型在上游那边的写法（强制模型的可选清单用，2026-12-16f）
  if (target && !allowed) {
    clientRes.writeHead(401, { 'content-type': 'application/json' });
    clientRes.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid relay credential' } }));
    return;
  }
  const bufferBody = async () => {
    if (live) { rawBody = await live.full(); live = null; }
    return rawBody;
  };
  if (target) clientReq.destination = target; // 会话判定异常时禁止退回客户端凭证透传
  const swapTo = async model => {                      // 把请求体开头的 model 换成 model：已经边收边发出去的只换第一块（分片恰好切在模型名中间时再用整包）
    if (live && live.cs.length && MODEL_HEAD.test(live.cs[0].subarray(0, 256).toString('utf8'))) {
      const first = live.cs[0];
      live.cs[0] = swapModel(first, model);
      live.len += live.cs[0].length - first.length;
    } else rawBody = swapModel(await bufferBody(), model);
  };
  const onGlm = !quotaReturn && target && requested === FLASH && selectSession ? await selectSession(clientReq, clientRes, bufferBody, count) : false;   // 按时段规则这个会话该不该走 GLM
  const sForce = !quotaReturn && allowed ? sessionForce(clientReq.trace.session) : null;   // 这个会话的强制记录（2026-12-16f）。强制优先于时段分流；上面照样问过 selectSession，只为刷新它的活跃时间和绑定
  const forcedModel = sForce ? sForce.model : '';
  // 夜间规则（2026-12-16h）：这个请求按"原本的安排"要发主站 → 改发 OpenCode。原本的安排依次是：会话强制了模型 → 强制的那个模型走哪；没强制、会话规则说该走 GLM → GLM（主站）；
  // 都不是 → 按请求的模型。会话分流和强制都排在它后面：时段内都发 OpenCode（记录里写明"夜间规则，…暂不生效"）；时段过了各自的安排原样接着用
  const night = nightNow && (forcedModel ? !routes.get(forcedModel) : onGlm || !target);
  const sessionGLM = !!onGlm && !forcedModel && !night;
  if (night) {
    clientReq.trace.night = forcedModel ? 2 : onGlm ? 3 : 1;   // 1 = 普通请求；2 = 这个会话强制了别的模型；3 = 这个会话按规则该走 GLM（页面"调用"tab 的说明里写）
    if (forcedModel) clientReq.trace.forced = forcedModel;
    clientReq.destination = nightDest;                  // 会话规则本来把它派给了主站的 GLM（请求的模型是 Flash，上面记的是 OpenCode）：这里改成夜间规则的那一站
    src = NIGHT_MODEL;                                        // 能走到这里的都是 OpenCode 没配同名模型的（配了的上面就归它管了）：换成 OpenCode 配置里的第一个模型
    if (requestedRaw !== NIGHT_AS) { await swapTo(NIGHT_AS); clientRes.setHeader('x-relay-proxy-model', src); }
    log(`夜间规则 ${requestedRaw || requested} → ${NIGHT_AS}${forcedModel ? `（会话强制的是 ${forcedModel}，夜间规则优先）` : onGlm ? '（按规则该走 GLM，夜间规则优先）' : ''} ${clientReq.url}`);
  } else if (sessionGLM && !primary.pool.glmExhausted(Date.now())) {
    src = GLM; await swapTo(GLM);                      // 已绑定的长会话只改首块，后续上传继续边收边发
    clientReq.destination = primary;
    clientRes.setHeader('x-relay-proxy-model', src);
  } else if (forcedModel) {
    const as = forceAs(sForce);                      // 请求体里写上游那边的原文（大小写、[1m] 这类后缀），不写归一名字；客户端要的本来就是它，就不动请求体
    src = forcedModel;
    clientReq.destination = routes.get(src) || primary;   // 走这个模型原本的上游（DeepSeek → OpenCode）；key 池、兜底链都是那个上游自己的
    clientReq.trace.forced = src;
    if (requestedRaw !== as) { await swapTo(as); clientRes.setHeader('x-relay-proxy-model', src); }
  }
  const dest = clientReq.destination || primary;
  const pool = dest.pool;
  if ((target || night) && !pool.KEYS.length) {
    clientRes.writeHead(503); clientRes.end('upstream pool unavailable'); return;
  }
  const { KEYS, keyCool, pairCool, knownSources, probeAt, levelCool, pair503, relayGroups, relayGroupAt,
    candidates, weightedPick, earliestKey, pickForced, noteSkip, note503, levelRecovered, relayGroupOf } = pool;

  if (isMsg && src) knownSources.add(src);
  const chain = isMsg ? (clientReq.trace.forced ? CHAINS[src] || [] : Object.hasOwn(FALLBACKS, src) ? FALLBACKS[src] : []) : [];   // 强制的会话用有效兜底链（CHAINS，含按链成员推导出来的）；其余请求只认配置里写的那几条
  const pooled = allowed && KEYS.length > 0 && (isMsg || !!target || night);   // 夜间规则改发的 count_tokens 也归 OpenCode 的池子出 key（这种请求的模型不在专用上游的路由表里，光看 target 认不出来）
  const fbOn = isMsg && (chain.length > 0 || pooled);
  const tr = clientReq.trace;
  tr.model = isMsg ? src : '';
  tr.requested = night && forcedModel ? forcedModel : requested;   // 夜间规则改发、会话又强制了别的模型时，记录里"要的是哪个"写强制的那个（页面：glm-5.4 → deepseek-v4.1-flash（夜间规则，强制暂不生效））
  tr.upstream = dest.name;
  if (quotaReturn || (sessionGLM && src === FLASH)) {
    tr.reason = GLM_BACK;
    clientRes.setHeader('x-relay-proxy-model', FLASH);
  }
  clientRes.setHeader('x-relay-proxy-upstream', dest.name);
  let body = null;                                    // 这一次要发出去的请求体；发送前才由 prepare() 准备
  let sentOnce = false, fullBuf = null;               // sentOnce = 这个请求已经发过一次（之后一律发完整的请求体，不再边收边发）
  const whole = async () => fullBuf || (fullBuf = live ? await live.full() : rawBody);   // 完整的、没改过 model 的请求体
  const prepare = async () => body || (body = level > 0 ? swapModel(await whole(), via) : (live && !sentOnce) ? live : await whole());
  let via = '';                                     // via 非空 = 本次请求已改用兜底模型
  let level = 0, curKey = NO_KEY;                   // level = 当前发往链上第几级（0 = 源模型本身）
  let haveKey = false, forced = false, probing = false;
  let fails = 0, failMs = 0, sentAt = t0, levelDone = false;   // 当前这一级上，本请求已失败几次 / 失败累计耗时；达到 KEY_PROBES 次或 KEY_PROBE_BUDGET_MS 就不再在这一级选 key。levelDone = 已决定本请求不再回到这一级（即使某个 key 的熔断在等待期间过期了）
  let attempted = false, lastErr = null;            // attempted = 本请求已打过上游；lastErr = 最近一次失败的上游响应
  const setLevel = L => { level = L; fails = 0; failMs = 0; levelDone = false; via = L > 0 ? modelAt(src, chain, L) : ''; body = null; };   // 请求体留到发送前再准备（可能是还没收完的 StreamBody）
  if (chain.length && FB_FORCE.has(src)) setLevel(1);   // 仅供联调：强制从第 1 级兜底模型开始
  // 定时分流最多检查一轮活动池，仍受总探测时长限制。其他模型沿用原预算。
  const probes = sessionGLM && src === GLM ? Math.max(KEY_PROBES, KEYS.length) : KEY_PROBES;
  const kLabel = () => (pooled && KEYS[curKey] ? ` [key ${KEYS[curKey].label}]` : '');
  const tag = () => `${dest !== primary ? ' [' + dest.name + ']' : ''}${via ? ` [模型 ${src}→${via}]` : src ? ` [模型 ${src}]` : ''}${tr.forced ? ' [会话强制]' : ''}${tr.night ? ' [夜间规则]' : ''}${kLabel()}`;
  for (let attempt = 0; ; attempt++) {
    if (clientRes.destroyed) return;                // 客户端已断开（如用户中断），不再重发
    if (live && sentOnce) {                           // 重发：用完整的请求体（客户端还没发完就等它发完；等的过程中客户端断了就不发了）
      fullBuf = await live.full(); live = null; if (level === 0) body = null;
      if (clientRes.destroyed) return;
    }
    forced = false; probing = false;
    if (!haveKey) {
      if (sessionGLM && src === GLM && pool.glmExhausted(Date.now())) {
        const original = swapModel(await whole(), FLASH);
        if (clientRes.destroyed) return;
        // 只回一次。重新选择 Flash 池、凭证及并发槽，不再执行时段判定。
        return handle(clientReq, clientRes, original, true);
      }
      for (;;) {
        const now = Date.now();
        const avail = levelDone ? [] : candidates(src, level, pooled, now);   // 这一级现在可用的 key；本请求已放弃这一级则视为没有
        if (avail.length && fails < probes) { curKey = weightedPick(avail); break; }   // 本请求在这一级的试 key 额度用完就不再选
        if (!avail.length && fbOn && !(attempted && KEYS.length === 1 && !chain.length && dest !== primary) && now - (probeAt.get(levelKey(src, level)) || 0) >= PROBE_MS) {
          const pk = pooled ? earliestKey(src, level) : NO_KEY;     // 回探：挑最久没试过的那个 key
          if (pk !== null) {
            probing = true;
            probeAt.set(levelKey(src, level), now);
            curKey = pk;
            log(`回探 ${modelAt(src, chain, level)}：${pooled ? `用 key ${KEYS[pk].label}` : ''}试一次，成功就切回 ${clientReq.url}`);
            break;
          }
        }
        if (!avail.length) noteSkip(src, level, pooled);          // 只记"整级都没有可用 key"的情况；"本请求额度用完"上面已经记过
        if (level < chain.length) { setLevel(level + 1); continue; }
        if (attempted && lastErr) {
          log(`优先级链走完（${src}${chain.length ? ` → ${chain.join(' → ')}` : ''}），把最后一次上游错误 ${lastErr.status} 原样带回 ${clientReq.url}${tag()}`);
          passError(clientRes, lastErr.status, lastErr.headers, lastErr.body, tr);
          return;
        }
        curKey = pooled ? pickForced(src, level) : NO_KEY; forced = true;
        break;
      }
    }
    haveKey = false;
    attempted = true;
    if (!await acquire(dest, clientReq.relaySignal)) return;
    let released = false;
    const finish = () => { if (!released) { released = true; active.delete(tr); release(dest); } };
    try {
      if (clientRes.destroyed) { finish(); return; }
      sentAt = Date.now();
      tr.via = via; tr.key = pooled && KEYS[curKey] ? KEYS[curKey].tag : ''; tr.group = pooled && KEYS[curKey] ? KEYS[curKey].group : ''; tr.keyRaw = pooled && KEYS[curKey] ? KEYS[curKey].key : ''; tr.relayGroup = pooled && KEYS[curKey] ? (relayGroupOf(KEYS[curKey], curKey) || '') : ''; tr.lastSentAt = sentAt;   // 这次发往上游用的是哪个 key 和它在中转的分组（页面要显示；key 池随时可能热加载，所以记字符串不记下标；keyRaw 只在内存里用来结束时补查 keyInfo，绝不进 RECENT / 日志）
      if (!tr.sentAt) tr.sentAt = Date.now();
      const b = await prepare();
      if (clientRes.destroyed) { finish(); return; }
      if (isMsg && src) active.add(tr);
      sentOnce = true;                              // 这次发送就算失败也不回头流式了：之后一律发完整的请求体
      const { req, res } = await sendUpstream(clientReq, b, pooled && KEYS[curKey] ? KEYS[curKey].key : null, tr);
      if (!tr.firstHead) tr.firstHead = Date.now();
      if (pooled && canon(via || src) === GLM && res.statusCode >= 200 && res.statusCode < 300) pool.glmQuota.delete(curKey);

      if (res.statusCode === 403) {
        const errBody = (await readAll(res)).toString('utf8');
        finish();                                    // 403 响应已收完，连接结束
        const concurrent = /concurrent/i.test(errBody);
        if (concurrent) tr.reason = '并发限流';
        if (concurrent && attempt < WAITS.length) {
          const w = WAITS[attempt];
          log(`403-concurrent ${clientReq.method} ${clientReq.url} → 重试第 ${attempt + 1} 次，休眠 ${w}ms${kLabel()}`);
          await sleep(w);
          continue;
        }
        if (concurrent) {
          // 本地退避已耗尽：伪装成 429 限流交还 Claude Code 原生重试循环，避免回合被 403 杀死
          tr.errMsg = quotaMsg(errBody);
          log(`403-concurrent ${clientReq.method} ${clientReq.url} → 本地重试耗尽(${WAITS.length}次/${WAITS.reduce((a, b) => a + b, 0)}ms)，转 429 交给客户端重试${kLabel()}`);
          clientRes.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': String(cfg.final_retry_after_s ?? 15),
            'x-relay-proxy': 'concurrent-limit-exhausted',
          });
          clientRes.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Upstream concurrent limit still hit after local retries (relay-retry-proxy).' } }));
          return;
        }
        lastErr = { status: 403, headers: res.headers, body: errBody };
        if (pooled && !forced && KEY_PATTERN.test(errBody)) {
          // 这个 key 自身的问题（被封禁 / 额度用尽 / 分组下没有这个模型 / 令牌没开这个模型…）：熔断它，同一个请求换下一个 key 重发
          // keyOnly = 只是"这个 key × 这个模型"不行（别的模型还能用它），其余的是这个 key 对所有模型都先不用
          const now = Date.now();
          if (QUOTA_RE.test(errBody)) recordQuota(pool, KEYS[curKey], modelAt(src, chain, level), 'key', errBody, curKey);   // 报文是"额度 / 频率限额"的才记进"额度限制"（被封、没权限、没渠道的不算）
          const keyOnly = /无可用渠道|无权访问|无权使用|no access to model|no available channel/.test(errBody);
          const until = /封禁|banned/.test(errBody) ? now + KEY_BANNED_MS : keyOnly ? now + KEY_NOMODEL_MS : Math.max(coolUntil(errBody), now + FB_COOLDOWN_MS);
          if (!keyOnly && QUOTA_RE.test(errBody)) pool.glmQuota.set(curKey, until);
          if (keyOnly) pairCool.set(pairKey(curKey, src, level), until); else keyCool.set(curKey, until);
          tr.reason = 'key 不可用（403）'; tr.switches++;
          log(`key 切换 ${KEYS[curKey].label}：上游 403「${logError(errBody)}」；${mins(until - now)}内${keyOnly ? `不用它请求 ${modelAt(src, chain, level)}` : '不使用它'}`);
          attempt = -1;
          continue;
        }
        log(`403-其他(透传) ${clientReq.method} ${clientReq.url}${tag()} ${quotaMsg(errBody).slice(0, 120)}`);
        log(`403 ${clientReq.method} ${clientReq.url} ${Date.now() - t0}ms${tag()} inFlight=${inFlight} queued=${queued}`);
        passError(clientRes, 403, res.headers, errBody, tr);
        return;
      }

      if (pooled && !forced && res.statusCode === 401) {
        // 401 = key 无效 / 过期：这个 key 对所有模型都不用了，同一个请求换下一个 key 重发
        const errBody = (await readAll(res)).toString('utf8');
        finish();
        lastErr = { status: 401, headers: res.headers, body: errBody };
        const now = Date.now(), until = now + KEY_INVALID_MS;
        keyCool.set(curKey, until);
        tr.reason = 'key 无效（401）'; tr.switches++;
        log(`key 切换 ${KEYS[curKey].label}：上游 401「${logError(errBody)}」；${mins(until - now)}内不使用它`);
        attempt = -1;
        continue;
      }

      if (res.statusCode === 503 && fbOn && !forced) {
        // 中转对这个模型回 503：多半是"某个分组下模型没有可用渠道"，也可能是别的 503。不看报文是中文还是英文，503 一律按"这个模型这次没应答"处理。
        // 以前只认中文的"无可用渠道"，报文是英文时把 503 原样交回了客户端（2026-12-11 minimax-m4 上游下线时就这样）。
        // ① 报文里带着中转的分组名（"分组 huyi 下模型 …" / "… under group huyi"）：同一个分组的 key 对同一个模型是一起没有渠道的，一起熔断 30 分钟；
        // ② 池子里的请求先换一个别的 key 再试（次数 / 耗时和额度错误共用一份额度），因为可能只是这一个分组没有这个模型；
        // ③ 短时间内有 2 个不同的分组（报文里没有分组名就是 2 个不同的 key）都回 503，自带凭证的请求 1 次：按整个模型不可用处理——
        //    链上还有下一级时，这一级只留给回探，本请求直接走下一级；没有下一级可退时照旧换 key，不整级跳过。
        const errBody = (await readAll(res)).toString('utf8');
        finish();
        const from = modelAt(src, chain, level), lk = levelKey(src, level), now = Date.now();
        const gm = /分组\s*(\S+?)\s*下模型|under\s+group\s+(\S+)/i.exec(errBody);
        if (gm && pooled && dest === primary) { relayGroups.set(curKey, gm[1] || gm[2]); relayGroupAt.set(curKey, now); }       // 记住这个 key 在中转那边的分组
        const nomodel = /model_not_found|无可用渠道|no available channel/i.test(errBody);
        const until = now + (nomodel ? KEY_NOMODEL_MS : FB_COOLDOWN_MS);
        fails++; failMs += now - sentAt;
        lastErr = { status: 503, headers: res.headers, body: errBody };
        if (pooled) {
          const g = relayGroups.get(curKey);
          KEYS.forEach((k, i) => { if (i === curKey || (gm && g && relayGroups.get(i) === g)) { pairCool.set(pairKey(i, src, level), until); pair503.add(pairKey(i, src, level)); } });
        }
        const down = note503(lk, (pooled && relayGroups.get(curKey)) || `#${curKey}`, pooled ? 2 : 1, now) && level < chain.length;
        tr.reason = (nomodel ? '模型无可用渠道（503）' : '上游 503') + (down ? '，改用兜底模型' : '');
        if (pooled && KEYS.length > 1 && !down && fails < probes && failMs < KEY_PROBE_BUDGET_MS) {
          tr.switches++;
          log(`key 切换 ${KEYS[curKey].label}：上游 503「${logError(errBody)}」；${mins(until - now)}内不用它请求 ${from}`);
          attempt = -1;
          continue;
        }
        levelDone = true; probeAt.set(lk, now);     // 本请求放弃这一级；也免得循环顶部马上把它当成一次回探再打一遍
        if (down) levelCool.set(lk, now + LEVEL_DOWN_MS);   // 判为整级不可用：之后只按 PROBE_MS 的节奏放请求回去探
        log(`${from} 回 503${pooled ? `（key ${KEYS[curKey].label}${gm && pooled ? `，中转分组 ${relayGroups.get(curKey)}` : ''}${down ? '；短时间内多个分组都这样，按整个模型不可用处理' : ''}）` : ''}，这个请求改用${level < chain.length ? '下一级' : '别的 key 也没用，把 503 交回'}${down ? `；${mins(LEVEL_DOWN_MS)}内只放回探` : ''} ${clientReq.url}${tag()}`);
        attempt = -1;
        continue;
      }

      if (fbOn && res.statusCode === 429) {
        const errBody = (await readAll(res)).toString('utf8');
        finish();
        const from = modelAt(src, chain, level);
        const now = Date.now();
        lastErr = { status: 429, headers: res.headers, body: errBody };
        if (pooled && !forced && (KEY_PATTERN.test(errBody) || dest !== primary)) {
          // 中转侧对这个 key / 用户的频率或额度限制：换 key 就能解决，不算"模型的额度用尽"
          if (dest !== primary || QUOTA_RE.test(errBody)) recordQuota(pool, KEYS[curKey], from, 'key', errBody, curKey);   // 报文是"额度 / 频率限额"的才记进"额度限制"
          const until = Math.max(coolUntil(errBody), now + FB_COOLDOWN_MS);
          keyCool.set(curKey, until);
          pool.glmQuota.set(curKey, until);
          tr.reason = 'key 自身限额（429）'; tr.switches++;
          log(`key 切换 ${KEYS[curKey].label}：上游 429「${logError(errBody)}」；${mins(until - now)}内不使用它`);
          attempt = -1;
          continue;
        }
        if (FB_PATTERN.test(errBody) || (sessionGLM && /1308|quota|限额|额度|rate.?limit/i.test(errBody))) {
          // 额度类错误：熔断"这个 key × 这个模型"，同一个请求先换一个 key 试，不行再换模型
          // （429 表示请求未被处理，重发没有副作用）
          recordQuota(pool, pooled ? KEYS[curKey] : null, from, 'quota', errBody, pooled ? curKey : -1);   // 记进"额度限制"：近 24 小时哪个 key × 模型被额度拒过（自带凭证的请求记成一项）
          { const ec = /\[(\d{4})\]| \((\d{4})\)/.exec(errBody); tr.reason = '额度错误' + (ec ? ' ' + (ec[1] || ec[2]) : ''); }
          const until = coolUntil(errBody);
          const failed = curKey;
          pairCool.set(pairKey(curKey, src, level), until);
          if (pooled && canon(from) === GLM) pool.glmQuota.set(curKey, until);
          fails++;
          failMs += Date.now() - sentAt;
          // 失败回得快（几百毫秒，多半是这个 key 自己的限额）就继续在这个模型上多试几个 key，力争一次请求内找到能用的；
          // 失败回得慢（十几秒，多半是整条通道被限）就不再多试，尽快换下一级模型
          if (pooled && !forced && fails < probes && failMs < KEY_PROBE_BUDGET_MS) {
            const rest = probing ? [earliestKey(src, level)] : candidates(src, level, true, now);
            const nxt = rest.length ? weightedPick(rest) : null;
            if (nxt !== null && nxt !== failed) {
              curKey = nxt; haveKey = true; tr.switches++;
              log(`key 轮换 ${KEYS[failed].label} → ${KEYS[nxt].label}：${from} 报额度错误 ${clientReq.url}；${new Date(until).toISOString()} 之前不用 ${KEYS[failed].label} 请求 ${from}`);
              attempt = -1;
              continue;
            }
          }
          // 这一级这一轮不再试（换 key 也不行，或没有别的 key 可换）；过了 PROBE_MS 才回来探，回到循环顶部决定下一级
          levelDone = true;
          probeAt.set(levelKey(src, level), now);
          log(`fallback ${from} 报额度错误${pooled ? `（key ${KEYS[failed].label}，这个请求在 ${from} 上已试 ${fails} 个 key）` : ''}，暂不请求 ${from} ${clientReq.url}`);
          attempt = -1;
          continue;
        }
        log(`429-其他(透传，不触发兜底) ${clientReq.method} ${clientReq.url}${tag()} ${logError(errBody)}`);
        log(`429 ${clientReq.method} ${clientReq.url} ${Date.now() - t0}ms${tag()}${via ? '(兜底模型上的非额度 429)' : ''} inFlight=${inFlight} queued=${queued}`);
        passError(clientRes, 429, res.headers, errBody, tr);
        return;
      }

      if (req.streamed && (res.statusCode === 400 || res.statusCode === 411 || res.statusCode === 415)) {
        // 我们是分块上传（不带 Content-Length）的。中转这次没收（回的是"请求体不是 JSON"、"要求 Content-Length"这类）：同一个请求改回
        // "收完再发"重发，10 分钟内不再边收边发。这个响应体已经读掉了：要么重发，要么只能由这里原样交还（下面的透传不适用）
        const errBody = (await readAll(res)).toString('utf8');
        finish();
        if (/json|请求体|request body|media type|length required|chunked/i.test(errBody)) {
          dest.streamUntil = Date.now() + 10 * 60e3;
          tr.reason = '中转不收分块上传，改收完再发';
          log(`中转没收分块上传的请求体（${res.statusCode}「${logError(errBody)}」），改用整份重发 ${clientReq.url}${tag()}；10 分钟内不再边收边发`);
          haveKey = true; attempt = -1;
          continue;
        }
        log(`${res.statusCode}(分块上传的请求体，原样交还) ${clientReq.method} ${clientReq.url} ${Date.now() - t0}ms${tag()}`);
        passError(clientRes, res.statusCode, res.headers, errBody, tr);
        return;
      }

      if (req.gzipped && (res.statusCode === 400 || res.statusCode === 415)) {
        // 我们把请求体 gzip 了，而中转这次没解开（回的是"请求体不是 JSON"这类）：同一个请求改用不压缩重发，10 分钟内不再压缩。
        // 这个响应体已经读掉了：要么重发，要么只能由这里原样交还（下面的透传不适用）
        const errBody = (await readAll(res)).toString('utf8');
        finish();
        if (/json|请求体|request body|media type/i.test(errBody)) {
          dest.gzipUntil = Date.now() + 10 * 60e3;
          tr.reason = '中转没解开 gzip，改不压缩重发';
          log(`中转没解开 gzip 压缩的请求体（${res.statusCode}「${logError(errBody)}」），改用不压缩重发 ${clientReq.url}${tag()}；10 分钟内不再压缩`);
          haveKey = true; attempt = -1;
          continue;
        }
        log(`${res.statusCode}(压缩过的请求体，原样交还) ${clientReq.method} ${clientReq.url} ${Date.now() - t0}ms${tag()}`);
        passError(clientRes, res.statusCode, res.headers, errBody, tr);
        return;
      }

      // 正常透传（含 SSE 流式）；并发槽持有到响应流结束
      if (probing) { pairCool.delete(pairKey(curKey, src, level)); levelRecovered(levelKey(src, level)); }   // 回探成功：这个组合恢复可用，之后的请求直接用它（切回优先级更高的模型）；因 503 被整级跳过的也一起恢复
      const outHeaders = filterHeaders(res.headers);
      if (via) outHeaders['x-relay-proxy-model'] = via;
      if (pooled && KEYS[curKey]) outHeaders['x-relay-proxy-key'] = KEYS[curKey].tag;   // 只有序号和末 4 位，且必须是 ASCII（头里不能有非 Latin-1 字符）
      outHeaders['x-relay-proxy'] = BUILD;            // 版本标记：任意客户端都能据此确认请求经过了代理（不含任何敏感信息）
      tr.served = res.statusCode;                     // 上游用这个状态码开始应答了（查询页面的 24h 用量按它判断这次调用算不算数）
      tr.headAt = Date.now();                         // 中转开始应答的时刻（查询页面的"首字节"）
      tr.isSse = /event-stream/i.test(String(res.headers['content-type'] || ''));
      clientRes.writeHead(res.statusCode, outHeaders);
      res.pipe(clientRes);
      if (isMsg) {
        if (res.statusCode >= 200 && res.statusCode < 300) res.on('data', c => noteUsage(tr, c));   // /v1/messages 2xx：顺手从响应流里读 token 用量（见 noteUsage）
        else if (res.statusCode >= 400) { tr.errBufs = []; tr.errLen = 0; res.on('data', c => { if (tr.errLen < 4096) { tr.errBufs.push(c); tr.errLen += c.length; } }); }   // /v1/messages 4xx/5xx（如 500/502/504）：顺手收前 4KB 报错原文供日志和页面点击查看，不动转发
      }
      res.on('end', () => {
        tr.endAt = Date.now();
        if (tr.errBufs && tr.errBufs.length) { tr.errMsg = quotaMsg(Buffer.concat(tr.errBufs, Math.min(tr.errLen, 4096)).toString('utf8')); tr.errBufs = null; }
        finish();
        log(`${res.statusCode} ${clientReq.method} ${clientReq.url} ${Date.now() - t0}ms${tag()}${probing ? '(回探成功)' : ''}${attempt ? `(含重试${attempt}次)` : ''}${perfTag(tr)}${res.statusCode >= 400 && tr.errMsg ? ` err=「${tr.errMsg.slice(0, 120)}」` : ''} inFlight=${inFlight} queued=${queued}`);
      });
      res.on('error', e => { finish(); log(`上游流错误 ${e.message} ${clientReq.url}`); clientRes.destroy(); });
      clientRes.on('close', () => { if (!clientRes.writableEnded) { req.destroy(); } finish(); });
      return;
    } catch (e) {
      finish();
      if (e === CLIENT_ABORTED || clientRes.destroyed) return;   // 客户端在发请求体的途中就断了：上游那边已经掐掉，没什么可重发的
      if (attempt < WAITS.length && (NET_RETRYABLE.has(e.code) || /idle timeout/.test(e.message))) {
        const w = WAITS[attempt];
        log(`网络错误 ${e.code || e.message} ${clientReq.url} → 休眠 ${w}ms 后重试`);
        await sleep(w);
        continue;
      }
      tr.reason = '网络错误 ' + (e.code || e.message);
      tr.errMsg = quotaMsg(`relay-retry-proxy upstream error: ${e.code || e.message}`);
      log(`失败 ${e.code || e.message} ${clientReq.method} ${clientReq.url}`);
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `relay-retry-proxy upstream error: ${e.code || e.message}` } }));
      } else clientRes.destroy();
      return;
    }
  }
}

// 兜底链 / key 池逻辑自身出了意外（bug）：还没给客户端回任何内容时，退化成"原样转发"（用客户端自己的凭证），
// 不让整个入口 500。2026-12-08 重写时就有一个"声明漏掉"的 bug 在测试里触发了这条路径的价值。
async function emergencyForward(clientReq, clientRes, body, e) {
  log('handler 异常，退化成原样转发：' + ((e && e.stack) || e));
  if (clientReq.trace) clientReq.trace.emg = 1;        // 这次是用客户端自己的凭证原样转发的，不算池子里哪个 key 应答的
  if (clientRes.headersSent || clientRes.destroyed) { try { clientRes.destroy(); } catch { } return; }
  if (clientReq.destination || (routes.size && !clientReq.trace.model && isMessages(clientReq))) {
    clientRes.writeHead(502); clientRes.end('relay route failed'); return;
  }
  if (body instanceof StreamBody) body = await body.full();   // 请求体可能还在收：等收完，按老路整份发
  try {
    const { req, res } = await sendUpstream(clientReq, body, null);
    if (clientReq.trace) clientReq.trace.served = res.statusCode;
    const outHeaders = filterHeaders(res.headers);
    outHeaders['x-relay-proxy'] = BUILD + '+emergency';
    clientRes.writeHead(res.statusCode, outHeaders);
    res.pipe(clientRes);
    res.on('error', () => { try { clientRes.destroy(); } catch { } });
    clientRes.on('close', () => { if (!clientRes.writableEnded) req.destroy(); });
  } catch (e2) {
    log('原样转发也失败：' + ((e2 && e2.code) || e2));
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `relay-retry-proxy upstream error: ${(e2 && e2.code) || e2}` } }));
    } else clientRes.destroy();
  }
}

// ---- 查询页面：各分组的权重 + 最近 N 条 /v1/messages 调用。记录只放内存；配了 persist_file 才另外落盘（见下面"落盘"一段），重启后读回来 ----
// 记录里只有"序号(末 4 位)"、分组、模型、状态码、耗时、换 key 次数和失败原因，不含 key 本身。
const RECENT = [];                                    // 最近的调用，新的在后面，最多 RECENT_MAX 条
let RECENT_MAX = 20, RECENT_USER = '', RECENT_HASH = '';
function recentCfg(c) {
  const n = Math.floor(Number(c.recent_page_count ?? 20)), keep = Number.isFinite(n) && n > 0 ? Math.min(n, 500) : 20;   // recent_page_count = "最近调用"和"会话"共用的上限（会话那边是 SESSION_MAX）
  return { RECENT_MAX: keep, SESSION_MAX: keep, RECENT_USER: String(c.recent_page_user ?? '').trim(), RECENT_HASH: String(c.recent_page_pass_sha256 ?? '').trim().toLowerCase() };
}
({ RECENT_MAX, SESSION_MAX, RECENT_USER, RECENT_HASH } = recentCfg(cfg));
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const isLocalHost = req => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host || '').trim());
function recentAllowed(req) {                         // 本机直连不用口令；经入口进来的要配了口令并通过 Basic Auth
  if (isLocalHost(req)) return true;
  if (!RECENT_USER || !RECENT_HASH) return false;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  const plain = Buffer.from(m[1], 'base64').toString('utf8'), i = plain.indexOf(':');
  return i > 0 && secretEq(plain.slice(0, i), RECENT_USER) && secretEq(sha256(plain), RECENT_HASH);
}
// 仅保留聚合数字。大幅缩短后再观察一轮，过滤临时旁路请求和并发交错。
function observeSession(tr, tok, at) {
  const id = tr.session.slice(0, 12), model = String(tr.via || tr.model).slice(0, 60);
  const entry = touchSession(tr.session);
  const s = entry.stats ||= { id, calls: 0, peak: null, drops: 0, lastDrop: null, averageMs: null };
  const input = tok && (tok.input + tok.create + tok.read || null);
  const comparable = s.at <= tr.t0 && model === s.model && tr.upstream === s.upstream && input && tr.bytes;
  const p = s.pending;
  s.pending = null;
  if (comparable && p && input < p.before * .8 && tr.bytes < p.bytes * .9) {
    if (!s.drops++) s.firstDropAt = p.at;
    s.lastDrop = { at: p.at, before: p.before, after: p.after };
    if (s.drops > 1) s.averageMs = Math.round((p.at - s.firstDropAt) / (s.drops - 1));
  } else if (comparable && s.input - input >= 16000 && input <= s.input * .6 && tr.bytes <= s.bytes * .75) {
    s.pending = { at: tr.t0, before: s.input, after: input, bytes: s.bytes };
  }
  s.calls++;
  s.peak = input ? Math.max(s.peak || 0, input) : s.peak;
  Object.assign(s, { at, model, upstream: tr.upstream, input, bytes: tr.bytes });
}
function noteRecent(tr, clientRes) {                  // 响应结束（或连接断开）时记一条；统计出任何问题都不能影响转发
  try {
    if (!tr || !tr.model) return;                     // 只记 /v1/messages
    const status = clientRes.writableEnded ? clientRes.statusCode : 499;        // 499 = 客户端提前断开 / 流被中断
    const cut = (s, n) => String(s ?? '').slice(0, n), emg = tr.emg === 1;      // emg = 池子自己出了意外、改用客户端的凭证原样转发：不是哪个 key 应答的
    const key = emg ? '' : cut(tr.key, 16), group = emg ? '' : cut(tr.group, 16);
    const infoNow = tr.upstream === primary.name && !emg && tr.keyRaw ? keyInfo.get(tr.keyRaw) : null;
    const relayGroup = emg ? '' : (safeGroupName(tr.relayGroup || (infoNow && infoNow.group) || '') || '');   // 这个 key 在中转那边的分组（发请求时没探到、结束时已经探到就顺手补上）
    const tok = tr.served >= 200 && tr.served < 300 && tr.tok ? normTok(tr.tok) : null;
    const tokens = tok && (tok.read || tok.create || tok.input || tok.output) ? tok : null;   // 流中途断开只收到全 0 的 message_start 时不记成 0/0，留 null
    // 输出速率（tokens/s）：流式优先按"第一个 content_block_delta（无则响应头）到流结束"的生成耗时算（扣掉上传与 prefill）；非流式或单包瞬间完结（生成耗时 < 50ms）退回总耗时 ms（至少 50ms 才算，避免瞬回飙出假峰值）
    const endAt = tr.endAt || Date.now(), ms = Date.now() - tr.t0;
    const rawGen = tr.isSse && (tr.firstTokAt || tr.headAt) && endAt > (tr.firstTokAt || tr.headAt) ? endAt - (tr.firstTokAt || tr.headAt) : 0;
    const gen = status < 300 && tokens && tokens.output > 0 && rawGen >= 50 ? rawGen : 0;
    const tpsDen = gen || (status < 300 && tokens && tokens.output > 0 && ms >= 50 ? ms : 0);
    const tps = tpsDen ? Math.round(tokens.output * 10000 / tpsDen) / 10 : null;
    const rawErr = tr.errMsg || (tr.errBufs && tr.errBufs.length ? quotaMsg(Buffer.concat(tr.errBufs, Math.min(tr.errLen, 4096)).toString('utf8')) : '');
    const err = status >= 400 ? rawErr : '';
    if (tr.session && status >= 200 && status < 300) observeSession(tr, tokens, endAt);
    RECENT.push({ session: tr.session.slice(0, 12), upstream: tr.upstream, requested: tr.requested, forced: !!tr.forced, night: tr.night || 0, at: Date.now(), ms, model: cut(tr.model, 60), via: status < 300 ? cut(tr.via, 60) : '', key, group, relayGroup, status, switches: tr.switches || 0, reason: cut(tr.reason, 60), err, kb: Math.round((tr.bytes || 0) / 1024), gz: tr.gzBytes ? kbOf(tr.gzBytes) : 0, read: tr.readMs || 0, ttfb: tr.headAt ? tr.headAt - tr.t0 : 0, tokens, tps, gen });   // kb / gz = 请求体大小、gzip 后大小；read = 收完请求体用了多久；ttfb = 中转多久开始应答（都从请求到达代理算起）；tokens = 本次调用的四项 token；tps = 输出速率（tok/s）；gen = 流式生成耗时（ms，0 = 按总耗时估）；err = 非 2xx 报错原文（脱敏）
    if (RECENT.length > RECENT_MAX) RECENT.splice(0, RECENT.length - RECENT_MAX);
    PERSIST.dirty = true;
    // 近 24 小时用量：上游用 2xx 开始应答了才算一次，记在应答的那个组、请求开始的那个 10 分钟。开始应答后客户端才断开的也算（上游那边已经在算了）。
    if (tr.served >= 200 && tr.served < 300) { noteUse(tr.upstream, group || OWN, tr.t0); noteUseModel(tr.via ? canon(tr.via) : tr.model, !!tr.via, tr.t0); if (tok) noteTokens(tr.via ? canon(tr.via) : tr.model, tok, tr.t0, gen); } else useFail[useSlot(tr.t0)]++;
  } catch { /* ignore */ }
}
// ---- 固定配色（写死在代码里，不随数据变）。要求：组与组、key 与 key、模型与模型之间都不相近；组和 key 之间允许相近 ----
// 12 色主盘。顺序有意义：组按名字 a→l 依次取，越靠前越要分得开（现在只有 a–d，它们也是 24h 图表里的系列）。
// 这 12 个值不是手挑的，是按 OKLab 色差搜出来的（tools/palette-search.mjs，度量同 dataviz 技能的 validate_palette.js）；
// 改了这里就跑一遍 tools/palette-check.mjs 复核：12 色两两色差 ≥ 15；前 4 色两两 ≥ 20，红绿色盲模拟下也 ≥ 11。
// 亮度特意在 0.64–0.94 之间拉开档次：既是深色页面上的文字色，也靠亮度差把色相相近的颜色分开。
const PALETTE = ['#e94287', '#eebe00', '#00e799', '#a2a8ff', '#00b6af', '#ffbff8', '#a264f6', '#dafe35', '#77ebff', '#008ff4', '#ff8b79', '#f877ef'];
const GROUP_COLORS = { a: '#e94287', b: '#eebe00', c: '#00e799', d: '#a2a8ff', e: '#00b6af', f: '#ffbff8', g: '#a264f6', h: '#dafe35', i: '#77ebff', j: '#008ff4', k: '#ff8b79', l: '#f877ef' };   // 组名 → 颜色；表里没有的组名按哈希取主盘
const MODEL_COLORS = { 'minimax-m4': '#a264f6', 'minimax-m3.1-flash': '#77ebff', 'glm-5.4': '#dafe35', 'glm-5.3-flash': '#00b6af', 'kimi-k3': '#f877ef' };   // 常用模型手工定（都取自主盘靠后的位置，不跟 a–d 撞色）；其它模型按哈希取主盘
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
// 常用的 5 个模型两两都分得开（最差 8.8），a–d 四个组也是；这里是为了别的模型偶尔出现在图上时不撞色。挑不出来的由调用方用灰色。
const CVD_CLOSE = [[0, 4], [2, 10], [3, 11], [4, 10], [5, 8], [6, 9], [9, 11]];
function modelColorMap(names) {
  const used = new Set(), out = new Map(), close = c => [...used].some(u => CVD_CLOSE.some(([a, b]) => (a === c && b === u) || (b === c && a === u)));
  for (const n of names) { const c = MODEL_COLORS[n]; if (c && !out.has(n)) { out.set(n, c); used.add(PALETTE.indexOf(c)); } }   // 先把写死的颜色占住
  for (const n of names) if (!out.has(n)) for (let k = 0; k < PALETTE.length; k++) { const c = (hashOf(n) + k) % PALETTE.length; if (!used.has(c) && !close(c)) { used.add(c); out.set(n, PALETTE[c]); break; } }
  return out;
}

// ---- 近 24 小时用量：每个组成功应答了几次 /v1/messages。只有 144 个"10 分钟"桶，都在内存里（配了 persist_file 才落盘） ----
// 某个桶过去 24 小时后，它的槽位被新的桶盖掉，所以不需要定时清理。按组名记，换 key 池（热加载）不影响这里。
const USE_STEP = 600e3, USE_N = 144, USE_PRICE = 0.01, OWN = '(own)';   // 10 分钟一个点 × 144 = 24 小时；每次调用按 0.01 美元估；OWN = 不经池子、用客户端自带凭证成功的那一类（JSON 里不能拿空字符串当名字）
const useTick = new Int32Array(USE_N);                   // 每个槽位现在是哪个桶（本地时间，1970 年以来的第几个 10 分钟）；0 = 空的
const useFail = new Int32Array(USE_N);                   // 没成功的调用（上游没给出 2xx），不计入任何组
const useByUpstream = new Map();
const useBy = new Map();                                 // 组名 → Int32Array(USE_N)
const useByModel = new Map();                            // 实际应答的模型名 → Int32Array(USE_N)（被兜底的算在兜底模型上）
const useFbModel = new Map();                            // 模型名 → Int32Array(USE_N)：其中是别的模型兜底过来的次数
const OTHER = '(other)';                                 // 一天里用到的模型太多时，剩下的并成"其他"（JSON 里不能拿空字符串当名字）
const useZone = ms => new Date(ms).getTimezoneOffset() * 60e3;                          // 本地时间和 UTC 差多少毫秒
const useIndexOf = at => Math.floor((at - useZone(at)) / USE_STEP);                      // 本地时间的"第几个 10 分钟"
const useStartOf = h => { const ms = h * USE_STEP; return ms + useZone(ms + useZone(ms)); };   // 桶序号 → 这一刻的时间戳（时区偏移取两遍，夏令时切换的那一小时也准）
function useSlot(at) {
  const h = useIndexOf(at), s = h % USE_N;
  if (useTick[s] !== h) { useTick[s] = h; useFail[s] = 0; for (const a of useByUpstream.values()) a[s] = 0; for (const a of useBy.values()) a[s] = 0; for (const a of useByModel.values()) a[s] = 0; for (const a of useFbModel.values()) a[s] = 0; for (const a of useTok.values()) for (let j = 0; j < 6; j++) a[j][s] = 0; for (const r of useQuota.values()) for (const a of r.codes.values()) a[s] = 0; }
  return s;
}
const bump = (m, name, s) => (m.get(name) || m.set(name, new Int32Array(USE_N)).get(name))[s]++;
function noteUse(name, group, at) {
  const slot = useSlot(at);
  bump(useByUpstream, name, slot);
  bump(useBy, scoped(name, group), slot);
}
function noteUseModel(model, fb, at) { const s = useSlot(at); bump(useByModel, model, s); if (fb) bump(useFbModel, model, s); }
// ---- token 用量（近 24 小时，2026-12-14）：每个模型 4 个数 × 144 个槽位 —— 输入里从缓存读的、写进缓存的、没走缓存的，以及输出 ----
// 数字来自中转应答里的 usage（见 noteUsage），记在**实际应答的模型**上、请求开始的那个 10 分钟（和调用次数同一格）。
// 口径：cache_read_input_tokens = 从缓存读的；cache_creation_input_tokens = 这一次写进缓存的（也算没走缓存的输入）；
// input_tokens = 没走缓存的部分（Anthropic 的定义；2026-12-14 实测 glm、kimi、MiniMax 都是这样，流式非流式一致）。
// 例外：kimi-k3 流式、整段命中时报成 input_tokens = cache_read_input_tokens（其实是总数，没走缓存的是 0）——两个数恰好相等时按 0 算。
// 客户端中途断开、流里没走到 message_delta 的，这一次的 token 数记不到（调用次数照记）。glm-5.4 的 cache_read 目前一直是 0（没有缓存读）。
const useTok = new Map();                               // 模型名 → [read, create, input, output, tpsOut, tpsMs]，每个是 Int32Array(USE_N)（后两项只累测到流式生成耗时 ≥ 50ms 的调用）
const TOK_KEYS = ['read', 'create', 'input', 'output'];
function normTok(t) {                                   // t = tr.tok = [input, create, read, output] → 归一后的四项（24h 汇总和单条最近记录共用这一份口径）
  if (!t) return null;
  const cached = t[1] + t[2], uncached = cached > 0 && t[0] === cached ? 0 : t[0];
  return { read: t[2], create: t[1], input: uncached, output: t[3] };
}
function noteTokens(model, tok, at, gen) {              // tok = normTok(tr.tok)；gen = 流式生成耗时(ms)，≥ 50ms 才计入模型平均输出速率（免被非流式 prefill 拉低）
  const s = useSlot(at);
  const a = useTok.get(model) || useTok.set(model, [0, 1, 2, 3, 4, 5].map(() => new Int32Array(USE_N))).get(model);
  a[0][s] += tok.read; a[1][s] += tok.create; a[2][s] += tok.input; a[3][s] += tok.output;
  if (gen >= 50 && tok.output > 0) { a[4][s] += tok.output; a[5][s] += gen; }
}
// ---- 额度限制（近 24 小时）：哪个组 / key / 模型被中转以"额度 / 限额"拒过。和用量共用同一圈 144 个 10 分钟槽位（换到新一格时一起清），重启清零 ----
// 只记代理认出来的两种（记的地方在 handle 里）：额度类 429（FB_PATTERN）和这个 key 自身的额度 / 频率限额（KEY_PATTERN 命中、报文里带"额度 / 请求数限制"的 429 / 403）。
// 503（无可用渠道）、403 并发限流、401 不算。每次上游报错算一次：同一个请求换 key 再试、每 PROBE_MS 一次的回探，都各算各的。
const useQuota = new Map();                             // "组␀key 标签␀模型" → { group, key, relayGroup, model, last, codes: Map(错误 → 每个槽位的次数), msgs: [{ at, code, msg }] }；错误 = 报文里的 4 位错误码，没有就写"额度" / "限额"
const QUOTA_MAX = 400, QUOTA_KINDS = 8, QUOTA_MSGS = 1; // 最多记多少个 key × 模型、每个组合最多多少种错误、每个组合留最新 1 条报错原文
const QUOTA_RE = /额度|quota|请求数限制|rate.?limit|速率限制|频率/i;   // KEY_PATTERN 命中的报文里，哪些是"这个 key 的额度 / 频率限额"（令牌无效、被封、没权限、没渠道不算额度限制）
function logError(body) {
  return String(body).replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-***').replace(/\s+/g, ' ').slice(0, 110);
}
function quotaMsg(body) {                               // 从上游错误响应体里提取可读报错原文，限长并脱敏掉长得像 key 的串
  let s = '';
  try { const o = JSON.parse(body); s = String((o && ((o.error && o.error.message) || o.message)) || ''); } catch { /* 非 JSON 用原文 */ }
  if (!s) s = String(body ?? '');
  s = s.replace(/\s+/g, ' ').trim().replace(/sk-[A-Za-z0-9]{12,}/g, 'sk-***');
  return s.slice(0, 400) || '（上游未返回错误信息）';
}
function recordQuota(pool, k, model, kind, body, idx = -1) {    // k = 被拒的那个 key（null = 客户端自带凭证）；kind = 'quota'（额度类 429）/ 'key'（key 自身的限额）
  try {
    const ec = /\[(\d{4})\]| \((\d{4})\)/.exec(body), code = ec ? ec[1] || ec[2] : '', now = Date.now(), id = `${k ? scoped(k.upstream, k.group) : ''}\u0000${k ? k.tag : ''}\u0000${canon(model)}`;
    const rg = k ? (pool.relayGroupOf(k, idx) || '') : '';
    let r = useQuota.get(id);
    if (!r) { if (useQuota.size >= QUOTA_MAX) return; const [group, key, m] = id.split('\u0000'); useQuota.set(id, r = { upstream: k?.upstream || primary.name, group, key, relayGroup: rg, model: m, last: now, codes: new Map(), msgs: [] }); }
    else if (rg) r.relayGroup = rg;
    const what = kind === 'key' ? (code ? `限额 ${code}` : '限额') : code || '额度';
    let a = r.codes.get(what);
    if (!a) { if (r.codes.size >= QUOTA_KINDS) return; r.codes.set(what, a = new Int32Array(USE_N)); }
    r.last = now; a[useSlot(now)]++;
    r.msgs.unshift({ at: now, code: what, msg: quotaMsg(body) });
    if (r.msgs.length > QUOTA_MSGS) r.msgs.length = QUOTA_MSGS;
    PERSIST.dirty = true;
  } catch { /* ignore */ }
}
// ---- 落盘（2026-12-16d）：把内存里的统计和会话绑定写成一份 JSON，重启后读回来。没配 persist_file 时这一块一行都不执行 ----
// 文件里只有查询页面上看得到的东西：最近记录（key 只有"序号(末 4 位)"，报错原文记的时候已经脱敏）、144 个 10 分钟格的各项计数、额度限制、会话的绑定和统计。
// 每一圈 Int32Array(144) 只记非 0 的格子，写成 [槽位, 次数, 槽位, 次数, …]。
// 读回来的时候每一项单独检查，不合法的只丢那一项：状态文件有问题顶多少几条记录，不能让代理起不来。
const STATE_V = 1;
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const sparse = a => { const o = []; for (let i = 0; i < USE_N; i++) if (a[i]) o.push(i, a[i]); return o; };
const sparseMap = m => Object.fromEntries([...m].map(([k, a]) => [k, sparse(a)]));
function dense(v) {                                      // [槽位, 次数, …] → Int32Array(144)；有一项不合法就整个不要（返回 null）
  if (!Array.isArray(v) || v.length % 2) return null;
  const a = new Int32Array(USE_N);
  for (let i = 0; i < v.length; i += 2) { const s = v[i], n = v[i + 1]; if (!Number.isInteger(s) || s < 0 || s >= USE_N || !Number.isInteger(n) || n <= 0 || n > 0x7fffffff) return null; a[s] = n; }
  return a;
}
function stateSnapshot(now = Date.now()) {                  // 此刻内存里的全部统计（纯对象，可以直接 JSON.stringify）
  return { v: STATE_V, build: BUILD, savedAt: now, recent: RECENT,
    sessions: [...sessions].map(([id, e]) => [id, e.binding ? { glm: !!e.binding.glm, last: isNum(e.binding.last) ? e.binding.last : 0 } : null, e.stats || null, e.force ? { model: e.force.model, as: e.force.as, at: e.force.at } : null]),   // 顺序 = 最久没活动 → 最近；绑定里只存"是不是绑在 GLM 上"和最后一次活动时间（在途计数不存）；第四项 = 强制模型（2026-12-16f）
    models: [...seenNames],                              // 请求体里见过的模型名原文（2026-12-16g）：重启后"强制模型"的下拉框里照样有这些写法。只有模型名，没有别的东西
    notes: [...notes].map(([id, n]) => [id, n.text, n.at]),   // 会话备注（2026-12-16h）：[会话摘要, 文字, 写下的时刻]，最早写的在前。只有页面上显示的那句话
    use: { tick: Array.from(useTick), fail: sparse(useFail), upstream: sparseMap(useByUpstream), group: sparseMap(useBy), model: sparseMap(useByModel), fb: sparseMap(useFbModel),
      tok: Object.fromEntries([...useTok].map(([k, a]) => [k, a.map(sparse)])),
      quota: [...useQuota.values()].map(r => ({ ...r, codes: Object.fromEntries([...r.codes].map(([w, a]) => [w, sparse(a)])) })) } };
}
const deKey = s => typeof s === 'string' ? s.replace(/sk-[A-Za-z0-9]{12,}/g, 'sk-***') : '';   // 从文件读出来的文字里长得像 key 的串一律脱敏（存的时候已经脱过，防的是文件被手工改过）
const txt = (v, n) => typeof v === 'string' ? v.slice(0, n) : '', num = v => Number.isFinite(v) ? v : 0, may = v => Number.isFinite(v) ? v : null;   // 读回来的字段：类型不对的按"没有"算
const dropOf = d => d && typeof d === 'object' ? { at: num(d.at), before: may(d.before), after: may(d.after) } : null;
const stateName = k => typeof k === 'string' && k.length > 0 && k.length <= 80 && k !== '__proto__';   // 能当 Map 键用的名字（组名、上游名、模型名、错误种类）
const tokRings = () => [0, 1, 2, 3, 4, 5].map(() => new Int32Array(USE_N));
const recentOf = r => {                                    // 文件里的一条最近记录 → 内存里的记录：只认页面用得到的那些字段，一个字段一个字段地取（类型不对的按"没有"算，多出来的不要）；不像一条记录的返回 null
  if (!(r && typeof r === 'object' && typeof r.model === 'string' && typeof r.upstream === 'string' && isNum(r.at) && isNum(r.status) && isNum(r.ms))) return null;
  const t = r.tokens && typeof r.tokens === 'object' ? r.tokens : null;
  return { session: txt(r.session, 12), upstream: txt(r.upstream, 60), requested: txt(r.requested, 60), forced: r.forced === true, night: r.night === 1 || r.night === 2 || r.night === 3 ? r.night : 0, at: r.at, ms: r.ms, model: txt(r.model, 60), via: txt(r.via, 60), key: txt(deKey(r.key), 16), group: txt(r.group, 16), relayGroup: txt(r.relayGroup, 16),
    status: r.status, switches: num(r.switches), reason: txt(deKey(r.reason), 60), err: deKey(txt(r.err)), kb: num(r.kb), gz: num(r.gz), read: num(r.read), ttfb: num(r.ttfb),
    tokens: t && (t.read || t.create || t.input || t.output) ? { read: num(t.read), create: num(t.create), input: num(t.input), output: num(t.output) } : null, tps: may(r.tps), gen: num(r.gen) };
};
const quotaMsgs = a => (Array.isArray(a) ? a : []).filter(m => m && isNum(m.at) && typeof m.msg === 'string' && typeof m.code === 'string').slice(0, QUOTA_MSGS).map(m => ({ at: m.at, code: txt(m.code, 60), msg: deKey(m.msg).slice(0, 400) }));
const sessionStatsOf = st => {                             // 文件 / 页面 JSON 里的一份会话统计 → 内存里的统计：字段和 observeSession 里新建的一一对应，类型不对的按"没有"算；不像统计的返回 null
  if (!st || typeof st !== 'object' || !Number.isInteger(st.calls) || st.calls <= 0) return null;
  const p = st.pending, stats = { id: txt(st.id, 12), calls: st.calls, peak: may(st.peak), drops: num(st.drops), lastDrop: dropOf(st.lastDrop), averageMs: may(st.averageMs), at: num(st.at), model: txt(st.model, 60), upstream: txt(st.upstream, 60), input: may(st.input), bytes: num(st.bytes),
    pending: p && typeof p === 'object' ? { at: num(p.at), before: num(p.before), after: num(p.after), bytes: num(p.bytes) } : null };   // pending = 等下一轮验证的疑似压缩
  if (Number.isFinite(st.firstDropAt)) stats.firstDropAt = st.firstDropAt;
  return stats;
};
function stateRestore(o) {
  const info = { recent: 0, sessions: 0, slots: 0, quota: 0 };
  if (Array.isArray(o.models)) for (const m of o.models.slice(0, 200)) if (forceNameOk(m)) seenNames.add(m);   // 见过的模型名原文（2026-12-16g；更早的版本写的文件里没有这一项）
  if (Array.isArray(o.notes)) for (const n of o.notes) {   // 会话备注（2026-12-16h；更早的版本写的文件里没有这一项）：[会话摘要, 文字, 时刻]，哪一项不合法只丢那一项
    const text = noteText(Array.isArray(n) ? n[1] : '');
    if (notes.size < NOTE_MAX && text && Array.isArray(n) && /^[\da-f]{12}$/.test(String(n[0]))) notes.set(String(n[0]), { text, at: isNum(n[2]) ? n[2] : 0 });
  }
  if (Array.isArray(o.recent)) for (const r of o.recent) { const x = recentOf(r); if (x) RECENT.push(x); }
  if (RECENT.length > RECENT_MAX) RECENT.splice(0, RECENT.length - RECENT_MAX);
  info.recent = RECENT.length;
  if (Array.isArray(o.sessions)) for (const s of o.sessions) {   // [键, 绑定, 统计]；绑定和统计缺哪项都行（那个会话只剩另一半）
    if (!Array.isArray(s) || sessions.size >= SESSION_MAX) continue;
    const key = String(s[0]), stats = sessionStatsOf(s[2]);   // 键 = 会话 ID 的 sha256（和请求里算的一样）；只有前 12 位的 = 旧版本的页面 JSON 转来的、还没等到这个会话的下一条请求
    if (/^[\da-f]{12}$/.test(key) ? !stats || stats.id !== key : !/^[\da-f]{64}$/.test(key)) continue;   // 12 位的键必须就是统计里的会话摘要
    const b = s[1], binding = b && typeof b === 'object' ? { glm: b.glm === true, last: isNum(b.last) ? b.last : 0, active: 0 } : null;   // 在途计数（active）从 0 起
    if (!binding && !stats) continue;                 // 两样都没有（存盘那一刻刚进来、还没应答的会话）：不用留
    // 强制模型（2026-12-16f）：只核对"像个模型名"（非空、没有空白和控制字符、不超过 120 个字符），**不核对可选清单**——刚启动时清单本来就不全（池子的模型清单要探测过才有、
    // 处理过的源模型也还是空的），拿它核对会把强制到 DeepSeek（不在任何一条链上）或池里别的模型的会话弄丢。模型后来不在可选范围里的，页面上标「已不在可选范围」，选回「跟随规则」即可。
    const f = Array.isArray(s) && s[3] && typeof s[3] === 'object' ? s[3] : null, fm = f ? canon(f.model) : '';
    // 原文 as：没有（更早的 16f 测试版写的）、或者和 model 对不上（归一以后不是同一个模型）的，按 model 算
    const force = forceNameOk(f && f.model) && forceNameOk(fm) ? { model: fm, as: forceNameOk(f.as) && canon(f.as) === fm ? f.as : fm, at: isNum(f.at) ? f.at : 0 } : null;
    sessions.set(key, { binding, stats, ...(force ? { force } : {}) });
    if (stats) info.sessions++;
  }
  const u = o.use;
  if (u && Array.isArray(u.tick) && u.tick.length === USE_N && u.tick.every(h => Number.isInteger(h))) {
    const put = (map, obj) => { for (const [k, v] of Object.entries(obj && typeof obj === 'object' ? obj : {})) { if (!stateName(k) || map.has(k)) continue; const a = dense(v); if (a) map.set(k, a); } };
    for (let i = 0; i < USE_N; i++) useTick[i] = u.tick[i];
    useFail.set(dense(u.fail) || new Int32Array(USE_N));
    put(useByUpstream, u.upstream); put(useBy, u.group); put(useByModel, u.model); put(useFbModel, u.fb);
    for (const [k, arr] of Object.entries(u.tok && typeof u.tok === 'object' ? u.tok : {})) { if (!stateName(k) || useTok.has(k) || !Array.isArray(arr) || arr.length !== 6) continue; const a = arr.map(dense); if (a.every(Boolean)) useTok.set(k, a); }
    for (const h of useTick) if (h) info.slots++;
  }
  if (u && Array.isArray(u.quota)) for (const r of u.quota) {
    if (!r || typeof r.group !== 'string' || typeof r.key !== 'string' || typeof r.model !== 'string' || !r.model || useQuota.size >= QUOTA_MAX) continue;
    const codes = new Map();
    for (const [w, v] of Object.entries(r.codes && typeof r.codes === 'object' ? r.codes : {})) { if (!stateName(w) || codes.size >= QUOTA_KINDS) continue; const a = dense(v); if (a) codes.set(w, a); }
    if (!codes.size) continue;
    useQuota.set(`${r.group}\u0000${r.key}\u0000${r.model}`, { upstream: typeof r.upstream === 'string' && r.upstream ? r.upstream : primary.name, group: r.group, key: r.key, relayGroup: typeof r.relayGroup === 'string' ? r.relayGroup : '', model: r.model, last: isNum(r.last) ? r.last : 0, codes, msgs: quotaMsgs(r.msgs) });
    info.quota++;
  }
  return info;
}
function stateImport(o) {                                  // 查询页面的 JSON（旧版本实例的 ?json=1）→ 内存里的统计。第一次从没有落盘的版本换过来时用：切换脚本停旧实例前把它的这份 JSON 原样存成状态文件，这里认出来转过去，下一次保存写成正式的状态文件
  // 逐格的数（失败、各组 / 上游 / 模型的次数、兜底、每格的输出速率）和最近记录是准的；只有合计的数（每个模型的 token、每种错误在每一格里各几次）只能按合理的样子摊回各格。
  // 会话：页面 JSON 里每个会话只有统计（会话 ID 只给前 12 位），没有绑定。统计原样放回来，先拿这 12 位当键；等这个会话下一条请求来了换成完整的键，统计接着数。
  // 绑定从最近记录里补：这个会话最后一条成功的记录请求的是 Flash、却记在 glm-5.4 上（或者说明里是"GLM 全池限额，回到 Flash"）= 那时它绑在 GLM 上，照旧绑 GLM；
  // 其余的绑在 Flash 上（有统计的会话都不是新会话，不按新会话的规矩重分）。有记录可查的以记录为准，查不到记录的（很久没调用、记录已经挤掉了）按 Flash 算。最后活动时间 = 统计里的。
  const info = { recent: 0, sessions: 0, onGlm: 0, slots: 0, quota: 0 }, u = o.usage && typeof o.usage === 'object' ? o.usage : {}, first = useIndexOf(Date.now()) - USE_N + 1, last = new Map();   // last = 每个模型最后一次有调用的槽位
  const round = v => Math.max(0, Math.round(Number(v) || 0));
  if (Array.isArray(o.recent)) for (let i = o.recent.length - 1; i >= 0; i--) { const x = recentOf(o.recent[i]); if (x) RECENT.push(x); }   // 页面 JSON 里新的在前，这里要旧的在前
  if (RECENT.length > RECENT_MAX) RECENT.splice(0, RECENT.length - RECENT_MAX);
  info.recent = RECENT.length;
  const ss = (Array.isArray(o.sessions) ? o.sessions : []).map(sessionStatsOf).filter(st => st && /^[\da-f]{12}$/.test(st.id)).slice(0, SESSION_MAX);   // 页面 JSON 里新的在前：放不下的（超出上限的）是最久没活动的，不收
  const lastOf = new Map();
  for (const r of RECENT) if (r.session && r.status < 300) lastOf.set(r.session, r);   // 每个会话最新的一条成功记录（RECENT 旧的在前，后写的覆盖先写的）
  for (let i = ss.length - 1; i >= 0; i--) {           // 先放旧的：之后淘汰的顺序和原来一样（最久没活动的先走）
    const st = ss[i], r = lastOf.get(st.id), glm = !!r && r.requested === FLASH && (r.model === GLM || (r.model === FLASH && r.reason === GLM_BACK));
    if (glm) info.onGlm++;
    sessions.set(st.id, { binding: { glm, last: st.at, active: 0 }, stats: st });
  }
  info.sessions = ss.length;
  const add = (map, k, s, n) => { if (!stateName(k) || !(n > 0)) return; let a = map.get(k); if (!a) map.set(k, a = new Int32Array(USE_N)); a[s] += round(n); };
  for (const b of Array.isArray(u.buckets) ? u.buckets : []) {
    if (!(b && typeof b === 'object' && isNum(b.at))) continue;
    const h = useIndexOf(b.at), s = h % USE_N;
    if (h < first || useTick[s]) continue;                 // 已经出了 24 小时窗口的不要；同一个槽位只收一次
    useTick[s] = h; useFail[s] = round(b.failed); info.slots++;
    const g = b.g && typeof b.g === 'object' ? b.g : {}, m = b.m && typeof b.m === 'object' ? b.m : {};
    for (const [k, n] of Object.entries(g)) { add(useBy, k, s, n); add(useByUpstream, k.includes('/') ? k.slice(0, k.indexOf('/')) : primary.name, s, n); }   // 组名：主上游的不带前缀，其余是"上游/组"
    for (const [k, n] of Object.entries(m)) { add(useByModel, k, s, n); if (n > 0 && stateName(k)) last.set(k, s); }
    for (const [k, n] of Object.entries(b.fb && typeof b.fb === 'object' ? b.fb : {})) add(useFbModel, k, s, n);
    for (const [k, v] of Object.entries(b.tps && typeof b.tps === 'object' ? b.tps : {})) {   // 每格的速率：页面 JSON 只有平均值（tok/s，一位小数）→ 还原成"输出 token 数 ÷ 耗时"，耗时按这一格的调用次数算权重；这一格的平均值和原来一样
      if (!(v > 0) || !stateName(k)) continue;
      const ms = Math.min(1e6, round(m[k]) * 1e4), a = useTok.get(k) || useTok.set(k, tokRings()).get(k);   // v = 每秒多少 token = 输出 × 1000 ÷ 耗时(ms)
      a[4][s] = Math.round(v * ms / 1000); a[5][s] = ms;
    }
  }
  for (const x of Array.isArray(u.models) ? u.models : []) {   // 每个模型的 token 合计（页面 JSON 只有 24 小时的总数）：记在它最后一次有调用的那一格——页面上 token 只显示合计
    const s = x && last.get(x.model), tk = x && x.tokens;
    if (!(s >= 0) || !tk || typeof tk !== 'object') continue;
    const a = useTok.get(x.model) || useTok.set(x.model, tokRings()).get(x.model);
    TOK_KEYS.forEach((k, i) => { a[i][s] = round(tk[k]); });
  }
  for (const r of u.quota && typeof u.quota === 'object' && Array.isArray(u.quota.rows) ? u.quota.rows : []) {
    if (!r || typeof r.group !== 'string' || typeof r.key !== 'string' || typeof r.model !== 'string' || !r.model || useQuota.size >= QUOTA_MAX || !r.codes || typeof r.codes !== 'object') continue;
    const left = new Map(Object.entries(r.codes).map(([w, n]) => [w, round(n)]).filter(([w, n]) => stateName(w) && n > 0)), codes = new Map();   // 每种错误还有几次没安放
    for (const [at, cnt] of Array.isArray(r.slots) ? r.slots : []) {   // 页面 JSON 只给了每一格几次（几种错误合在一起）→ 按顺序往还剩次数的错误里记
      let n = isNum(at) && cnt > 0 ? round(cnt) : 0;
      const h = useIndexOf(at);
      if (!n || h < first) continue;
      const s = h % USE_N;
      for (const [w, rest] of left) { const take = Math.min(n, rest); if (take > 0) { (codes.get(w) || codes.set(w, new Int32Array(USE_N)).get(w))[s] += take; left.set(w, rest - take); n -= take; } if (!n) break; }
    }
    if (!codes.size) continue;
    useQuota.set(`${r.group}\u0000${r.key}\u0000${r.model}`, { upstream: typeof r.upstream === 'string' && r.upstream ? r.upstream : primary.name, group: r.group, key: r.key, relayGroup: typeof r.relayGroup === 'string' ? r.relayGroup : '', model: r.model, last: isNum(r.last) ? r.last : 0, codes, msgs: quotaMsgs(r.msgs) });
    info.quota++;
  }
  return info;
}
let persistOwn = false;                                  // 本实例是不是正在监听的那个。端口被占时自己是多余的那个：直接退出，绝不能把空数据盖到文件上
function savePersist(reason, quiet, onlyDirty) {         // 同步写（文件几十 KB，几毫秒）：先写 .tmp 再改名，任何时刻文件都是完整的一份。quiet = 不写日志
  if (!PERSIST.file || !persistOwn || (onlyDirty && !PERSIST.dirty && PERSIST.savedAt)) return { ok: false, why: PERSIST.file ? 'skipped' : 'off' };
  const t0 = Date.now();
  try {
    const text = JSON.stringify(stateSnapshot(t0)), bytes = Buffer.byteLength(text), tmp = PERSIST.file + '.tmp';   // 文件里的 savedAt 和 health 里的是同一个数
    fs.mkdirSync(path.dirname(PERSIST.file), { recursive: true });
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, PERSIST.file);
    Object.assign(PERSIST, { savedAt: t0, savedBuild: BUILD, bytes, saves: PERSIST.saves + 1, dirty: false, error: '' });
    if (!quiet) log(`统计已落盘（${reason}）：${bytes} 字节，用时 ${Date.now() - t0} ms`);
    return { ok: true, file: PERSIST.file, bytes, savedAt: PERSIST.savedAt, ms: Date.now() - t0, saves: PERSIST.saves };
  } catch (e) {
    const msg = `${e.code || ''} ${e.message}`.trim();
    if (PERSIST.error !== msg) log(`统计落盘失败（${reason}）：${msg}`);
    PERSIST.error = msg;
    return { ok: false, why: msg };
  }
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
    const o = JSON.parse(text), page = o && typeof o === 'object' && o.v !== STATE_V;   // page = 查询页面的 JSON（旧版本实例的 ?json=1），不是状态文件
    if (page ? !(o.usage && Array.isArray(o.usage.buckets) && Array.isArray(o.recent) && isNum(o.now)) : !o || typeof o !== 'object' || !o.use || typeof o.use !== 'object') throw Error(`不像状态文件（v=${o && o.v}）`);
    const info = page ? stateImport(o) : stateRestore(o), at = isNum(o.savedAt) ? o.savedAt : isNum(o.now) ? o.now : 0;
    PERSIST.loadedAt = Date.now();
    if (page) PERSIST.dirty = true;                       // 导入完内存里就是一份完整的状态：下一秒起按状态格式写回文件
    PERSIST.loadedBuild = typeof o.build === 'string' ? o.build : '';
    PERSIST.savedAt = page ? 0 : at;                      // 导入的不算"存过"：下一秒就按状态格式把文件重写一遍
    if (page) log(`状态文件是旧版本的页面 JSON（存于 ${new Date(at).toISOString()}，build ${PERSIST.loadedBuild || '?'}），已转成统计：最近记录 ${info.recent} 条、会话 ${info.sessions} 个（统计原样回来；绑定按各自的最近记录补，其中 ${info.onGlm} 个在 GLM 上）、用量 ${info.slots} 格、额度限制 ${info.quota} 项`);
    else log(`已读取落盘数据 ${PERSIST.file}（存于 ${new Date(at).toISOString()}，build ${PERSIST.loadedBuild || '?'}）：最近记录 ${info.recent} 条、会话 ${info.sessions} 个、用量 ${info.slots} 格、额度限制 ${info.quota} 项`);
  } catch (e) {
    log(`落盘文件不能用，从空开始（坏文件另存为 .bad）：${e.message}`);
    try { fs.renameSync(PERSIST.file, PERSIST.file + '.bad'); } catch { /* 改不了名也无妨：下一次保存会覆盖它 */ }
  }
}
function persistInfo() {                                 // 健康检查和 JSON 里的 persist：没开就是 null
  if (!PERSIST.file) return null;
  return { file: PERSIST.file, intervalS: PERSIST.everyMs / 1000, savedAt: PERSIST.savedAt ? new Date(PERSIST.savedAt).toISOString() : null, savedBuild: PERSIST.savedBuild, bytes: PERSIST.bytes, saves: PERSIST.saves,
    loadedAt: PERSIST.loadedAt ? new Date(PERSIST.loadedAt).toISOString() : null, loadedBuild: PERSIST.loadedBuild, dirty: PERSIST.dirty, error: PERSIST.error };
}
setInterval(() => { if (PERSIST.file && PERSIST.dirty && Date.now() - PERSIST.savedAt >= PERSIST.everyMs) savePersist('定时', true); }, 1000).unref();   // 每秒看一眼：有新记录、且离上次保存够了间隔才写
function chainOrder() {                                 // 模型的固定顺序：兜底链上的按"源模型、它的兜底模型"排（链长的主力链在前）
  const order = [];
  for (const [src, ch] of [...Object.entries(FALLBACKS)].sort((a, b) => b[1].length - a[1].length)) for (const n of [src, ...ch]) { const c = canon(n); if (!order.includes(c)) order.push(c); }
  return order;
}
function usageData(now) {
  const { KEYS, GROUP_WEIGHTS, GROUP_NOTES, relayGroupOf } = primary.pool;
  const cur = useIndexOf(now), buckets = [], mCalls = new Map();
  const slot = i => { const h = cur - USE_N + 1 + i, s = h % USE_N; return useTick[s] === h ? s : -1; };   // 这一格对应的槽位；-1 = 这个桶已经不在窗口里
  for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0) for (const [name, a] of useByModel) if (a[s]) mCalls.set(name, (mCalls.get(name) || 0) + a[s]); }
  const order = chainOrder();                            // 用量图的模型顺序；其余的按调用次数
  const all = [...mCalls.keys()].sort((a, b) => { const x = order.indexOf(a), y = order.indexOf(b); return (x < 0) !== (y < 0) ? (x < 0 ? 1 : -1) : x >= 0 ? x - y : mCalls.get(b) - mCalls.get(a); });
  const keep = new Set(all.length > 8 ? all.slice(0, 7) : all);   // 一天里用到 8 个以上的模型：前 7 个各画一条线，其余并成"其他"
  const fold = m => (keep.has(m) ? m : OTHER);
  for (let i = 0; i < USE_N; i++) {
    const s = slot(i), g = Object.create(null), m = Object.create(null), fb = Object.create(null), tps = Object.create(null);
    if (s >= 0) {
      for (const [name, a] of useBy) if (a[s]) g[name] = a[s];
      for (const [name, a] of useByModel) if (a[s]) { const k = fold(name); m[k] = (m[k] || 0) + a[s]; }
      for (const [name, a] of useFbModel) if (a[s]) { const k = fold(name); fb[k] = (fb[k] || 0) + a[s]; }
      const tOut = Object.create(null), tMs = Object.create(null);
      for (const [name, a] of useTok) if (a[5][s] > 0 && a[4][s] > 0) { const k = fold(name); tOut[k] = (tOut[k] || 0) + a[4][s]; tMs[k] = (tMs[k] || 0) + a[5][s]; }
      for (const k in tMs) tps[k] = Math.round(tOut[k] * 10000 / tMs[k]) / 10;
    }
    buckets.push({ at: useStartOf(cur - USE_N + 1 + i), n: Object.values(g).reduce((x, y) => x + y, 0), failed: s >= 0 ? useFail[s] : 0, g, m, fb, tps });
  }
  const calls = new Map(), peak = new Map();
  for (const b of buckets) for (const [name, v] of Object.entries(b.g)) { calls.set(name, (calls.get(name) || 0) + v); peak.set(name, Math.max(peak.get(name) || 0, v)); }
  const names = [...new Set([...Object.keys(GROUP_WEIGHTS), ...calls.keys()])].filter(g => g !== OWN && calls.has(g));   // 先按配置里的顺序，再按第一次出现的顺序
  if (calls.has(OWN)) names.push(OWN);
  const series = names.map(g => ({ group: g, calls: calls.get(g), peak: peak.get(g), note: g === OWN ? '' : GROUP_NOTES[g] || '' })), total = series.reduce((a, s) => a + s.calls, 0);
  const mTot = new Map(), mPeak = new Map(), mFb = new Map();
  for (const b of buckets) for (const [name, v] of Object.entries(b.m)) { mTot.set(name, (mTot.get(name) || 0) + v); mPeak.set(name, Math.max(mPeak.get(name) || 0, v)); mFb.set(name, (mFb.get(name) || 0) + (b.fb[name] || 0)); }
  const st503 = new Set(), stSkip = new Set();          // 模型当前的状态：因 503 整级不请求 / 因熔断被跳过（来自 fallbackOpen）
  for (const o of Object.values(fbOpenNow())) { for (const m of o.down503 || []) st503.add(canon(m)); for (const m of o.skip) stSkip.add(canon(m)); }
  const seen = new Set(), models = [];                 // 线的顺序：和 all 一致（兜底链上的在前），"其他"一定排最后
  for (const m of all) { const k = fold(m); if (mTot.has(k) && !seen.has(k)) { seen.add(k); models.push(k); } }
  // token 用量与流式输出速率（窗口内各模型的合计）："其他模型"那条线是并进去的几个模型的合计
  const tokBy = new Map(), tpsBy = new Map(), tokens = { read: 0, create: 0, input: 0, output: 0 };
  let tpsOut = 0, tpsMs = 0;
  for (const [name, a] of useTok) {
    const t = { read: 0, create: 0, input: 0, output: 0 }; let any = false, o = 0, ms = 0;
    for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0) { for (let j = 0; j < 4; j++) { const x = a[j][s]; if (x) { any = true; t[TOK_KEYS[j]] += x; } } if (a[5][s] > 0 && a[4][s] > 0) { o += a[4][s]; ms += a[5][s]; } } }   // useTok 里是 [read, create, input, output, tpsOut, tpsMs]
    if (any) { tokBy.set(name, t); for (const k of TOK_KEYS) tokens[k] += t[k]; }
    if (ms > 0) { tpsBy.set(name, { out: o, ms }); tpsOut += o; tpsMs += ms; }
  }
  const tokOf = m => {                                 // 某条线（一个模型，或并起来的"其他模型"）的 token 合计；没有数据的是 null（升级前的调用、流没走完的）
    if (tokBy.has(m)) return tokBy.get(m);
    if (m !== OTHER) return null;
    const t = { read: 0, create: 0, input: 0, output: 0 }; let any = false;
    for (const [name, p] of tokBy) if (fold(name) === OTHER) { any = true; for (const k in t) t[k] += p[k]; }
    return any ? t : null;
  };
  const tpsOf = m => {                                 // 某条线的流式加权平均输出速率（总输出 token ÷ 总流式生成耗时）
    let o = 0, ms = 0;
    if (tpsBy.has(m)) { ({ out: o, ms } = tpsBy.get(m)); }
    else if (m === OTHER) { for (const [name, p] of tpsBy) if (fold(name) === OTHER) { o += p.out; ms += p.ms; } }
    return { tps: ms > 0 ? Math.round(o * 10000 / ms) / 10 : null, tpsOut: o, tpsMs: ms };
  };
  const mSeries = models.map(m => ({ model: m, calls: mTot.get(m), peak: mPeak.get(m), fallbacks: mFb.get(m) || 0, tokens: tokOf(m), ...tpsOf(m), state: m !== OTHER && st503.has(m) ? '503 暂不请求' : m !== OTHER && stSkip.has(m) ? '熔断中' : '' }));
  const tps = tpsMs > 0 ? Math.round(tpsOut * 10000 / tpsMs) / 10 : null;
  // 额度限制：一个"组 × key × 模型"一项（它的几种错误合在一起），窗口里一次都没有的组合不列；顺序 = 组（配置里的顺序，客户端自带凭证排最后）→ key 序号 → 模型（同上面）
  const mOrder = chainOrder(), gNames = Object.keys(GROUP_WEIGHTS), winStart = useStartOf(cur - USE_N + 1);
  const gRank = g => (g ? gNames.indexOf(g) + 1 || gNames.length + 1 : 1e9), kRank = k => Number(/^#(\d+)/.exec(k)?.[1]) || 1e9, mRank = m => (mOrder.includes(m) ? mOrder.indexOf(m) : mOrder.length);   // 组：配置里有权重的前（按配置顺序），其余在后，自带凭证（组名是空串）最后；key 按序号
  const qRgByTail = new Map(KEYS.map((k, i) => [keyTail(k.label), relayGroupOf(k, i) || '']));   // 报错时还没探到分组的条目，探到后自动补齐
  const qRows = [];
  for (const { upstream, group, key, relayGroup, model, last, codes, msgs } of useQuota.values()) {
    const rg = relayGroup || (key && upstream === primary.name ? qRgByTail.get(keyTail(key)) || '' : '');
    const row = { upstream, group, key, relayGroup: rg, model, calls: 0, last, codes: Object.create(null), slots: [], msgs: msgs.filter(m => m.at >= winStart) };   // slots = 窗口里有过的每一格：[这一格的起点, 次数]；msgs = 窗口内最近几条报错原文
    for (const [what, a] of codes) {
      let n = 0;
      for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0 && a[s]) { n += a[s]; row.slots.push([useStartOf(cur - USE_N + 1 + i), a[s]]); } }
      if (n) { row.calls += n; row.codes[what] = n; }
    }
    if (row.calls) { row.slots.sort((x, y) => x[0] - y[0]); qRows.push(row); }
  }
  qRows.sort((a, b) => gRank(a.group) - gRank(b.group) || a.group.localeCompare(b.group) || kRank(a.key) - kRank(b.key) || mRank(a.model) - mRank(b.model) || a.model.localeCompare(b.model));
  const quota = { total: qRows.reduce((x, r) => x + r.calls, 0), rows: qRows };
  const providers = upstreams.map(dest => {
    let calls = 0;
    const values = useByUpstream.get(dest.name);
    if (values) for (let i = 0; i < USE_N; i++) calls += values[slot(i)] || 0;
    return { name: dest.name, calls, inFlight: dest.inFlight, queued: dest.queue.size,
      maxConcurrent: Number.isFinite(dest.limit) ? dest.limit : null,
      quotaErrors: qRows.reduce((n, row) => n + (row.upstream === dest.name ? row.calls : 0), 0),
      quota: dest.pool.KEYS.some(k => k.quota) ? dest.pool.KEYS.map(k => k.quota || null) : null };
  });
  return { upstreams: providers, hours: 24, step_min: USE_STEP / 60e3, price: USE_PRICE, total, cost: Math.round(total * USE_PRICE * 100) / 100, failed: buckets.reduce((a, b) => a + b.failed, 0), series, models: mSeries, buckets, quota, tokens, tps, tpsOut, tpsMs };
}

// 只有查看监控页时才刷新官方额度，所有访问者共享一份缓存。接口异常保留上次快照。
const go = upstreams.find(d => d.name === 'opencode' && d.url.origin === 'https://opencode.ai');
const windows = { rolling: '5 小时', weekly: '本周', monthly: '本月' };
async function refreshQuotas(dest) {
  if (dest.checkingQuota || Date.now() < (dest.nextCheck || 0)) return;
  dest.checkingQuota = true;
  const pool = dest.pool;
  try {
    for (const k of pool.KEYS) {
      if (dest.pool !== pool) break;
      await refreshGoQuota(k);
    }
    if (dest.pool === pool) dest.nextCheck = Date.now() + 60000;
  } finally { dest.checkingQuota = false; }
}
async function refreshGoQuota(key) {

  try {
    const res = await fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { authorization: 'Bearer ' + key.key }, redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) { await res.body?.cancel(); throw Error('usage unavailable'); }
    const { usage } = await res.json(), meters = {};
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
function poolGroups(dest, now, kc) {
  const { KEYS, pairCool, GROUP_WEIGHTS, GROUP_NOTES, keysOpenNow } = dest.pool;
  const groups = new Map(), part = new Map(), count = new Map();
  for (const [pk, until] of pairCool) {
    if (until <= now) continue;
    const [ki, src, lv] = pk.split('|'), i = Number(ki);
    if (!KEYS[i]) continue;
    const model = lv === '0' ? src : ((CHAINS[src] || [])[Number(lv) - 1] || src);         // 兜底链上第 N 级失败 = 实际是链上那个模型不可用
    const m = part.get(i) || new Map(); m.set(model, Math.max(m.get(model) || 0, until)); part.set(i, m);
  }
  for (const r of RECENT) if (r.group && r.upstream === dest.name) count.set(r.group, (count.get(r.group) || 0) + 1);      // 最近记录里每个组各几条
  for (const g of Object.keys(GROUP_WEIGHTS)) groups.set(g, { group: g, keys: [] });          // 先按配置里的顺序列出有权重的组
  keysOpenNow().forEach((k, i) => {
    const p = part.get(i), active = k.state === 'active';
    if (p && p.size && active) k.state = '暂不用于 ' + [...p].map(([m, u]) => `${m}（${Math.max(1, Math.ceil((u - now) / 60e3))} 分钟）`).join('、');
    else if (!active) k.state = k.state.replace(/^cooling (\d+)min$/, '所有模型暂停 $1 分钟');
    else k.state = '可用';
    k.usable = active && !(p && p.size);
    k.quota = KEYS[i].quota || null;
    k.color = kc.get(scoped(dest.name, keyTail(k.label))) || PALETTE[hashOf(k.label) % PALETTE.length];
    if (!groups.has(k.group)) groups.set(k.group, { group: k.group, keys: [] }); groups.get(k.group).keys.push(k);
  });
  const out = [...groups.values()];
  for (const g of out) g.weight = GROUP_WEIGHTS[g.group] > 0 ? GROUP_WEIGHTS[g.group] : 1;   // 没配权重的组按 1 算，和选 key 时一致
  const total = out.reduce((a, g) => a + g.weight, 0);
  for (const g of out) { g.upstream = dest.name; g.share = total ? g.weight / total : 0; g.color = groupColor(scoped(dest.name, g.group)); g.recent = count.get(g.group) || 0; g.note = GROUP_NOTES[g.group] || ''; }
  return out;
}
function nightInfo() {                                  // JSON 顶上的 night / 健康检查里的 night / 设置里的 night：夜间规则此刻的样子
  return { enabled: NIGHT.on, from: NIGHT.hm[0], to: NIGHT.hm[1], active: !!nightDest && nightActive(), model: NIGHT_AS, upstream: nightDest ? nightDest.name : '' };   // upstream 空 = 没有叫 opencode 的模型上游，规则不生效
}
const noteMap = d => {                                  // 页面要显示的会话备注：{ 会话摘要: 文字 }（最近记录里和"会话"tab 里出现过的会话）
  const o = {};
  for (const r of d.recent) if (r.session) { const t = notes.get(r.session)?.text; if (t) o[r.session] = t; }
  for (const s of d.sessions || []) { const t = notes.get(s.id)?.text; if (t) o[s.id] = t; }
  return o;
};
function sessionList(fl) {                             // "会话"tab / JSON 里的会话列表（新的在前）：每项 = 统计，有强制带 force（2026-12-16f），有备注带 note（2026-12-16h）
  return Array.from(sessions.values(), e => {
    if (!e.stats) return null;
    const note = notes.get(e.stats.id)?.text || '';
    if (!e.force && !note) return e.stats;
    return { ...e.stats, ...(e.force ? { force: { model: e.force.model, as: forceAs(e.force, fl), at: e.force.at } } : {}), ...(note ? { note } : {}) };
  }).filter(Boolean).reverse();
}
function recentData() {
  if (go) void refreshQuotas(go);
  const goQuota = go?.pool.KEYS[0]?.quota || null;
  const now = Date.now(), kc = keyColorMap(upstreams.flatMap(d => d.pool.KEYS));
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
  return { build: BUILD, started: START.toISOString(), now: Date.now(), goQuota, concurrency: counts, inFlight, queued, recentMax: RECENT_MAX, refreshS: REFRESH_S, night: nightInfo(), groups: out, colors, palettes: { groups: GROUP_COLORS, keys: PALETTE, models: MODEL_COLORS }, recent, usage, persist: persistInfo() };
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtClock = ms => { const d = new Date(ms); return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':'); };
const fmtInt = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fmtMoney = c => '$' + (Math.round(c * 100) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fmtHour = ms => String(new Date(ms).getHours()).padStart(2, '0');
const fmtMin = ms => String(new Date(ms).getMinutes()).padStart(2, '0');
const fmtDay = ms => `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()}`;
const niceCeil = n => { const p = 10 ** Math.floor(Math.log10(Math.max(1, n))), m = n / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };   // 纵轴上限取 1 / 2 / 5 × 10ⁿ
const fmtSize = kb => (kb >= 1024 ? (kb / 1024).toFixed(1) + 'M' : kb + 'K');   // 请求体大小：≥ 1 MB 写成 x.xM，其余写 KB（小的带一位小数）
const fmtTok = n => !Number.isFinite(n) ? '' : n < 1000 ? String(n) : n < 1e4 ? (n / 1e3).toFixed(1) + 'K' : n < 1e6 ? Math.round(n / 1e3) + 'K' : n < 1e8 ? (n / 1e6).toFixed(2) + 'M' : Math.round(n / 1e6) + 'M';   // token 数：999 以内原样，不到 1 万带一位小数（2.0K），不到 100 万取整（45K），再往上是 M
const fmtTps = n => !Number.isFinite(n) || n <= 0 ? '' : n >= 100 ? String(Math.round(n)) : n.toFixed(1);   // 输出速率（tok/s）：100 以上取整，以下留一位小数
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
const tabOf = t => (t === 'recent' || t === 'groups' || t === 'sessions' ? t : 'usage');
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
  const upstreamName = id => id === 'new-api' ? 'New API' : id === 'opencode' ? 'OpenCode' : esc(id);
  const upstreamBadge = id => `<span class="provider${id === primary.name ? '' : ' alt'}">${upstreamName(id)}</span>`;
  const counts = d.concurrency;
  // 实时并发（2026-12-16d 从页头挪进下面两张图例的"并发"一栏）：此刻正在发往上游的请求数，排队、退避和后台探测不计。模型那栏记在实际应答的模型上，图例里没有的模型
  // （近 24 小时还没成功过）并到"其他模型"那一行；组那栏列出这个组里正在用的 key 和各自的数，客户端自带凭证的记在"自带凭证"那一行。合计 = 全部在途请求数。
  const liveM = new Map(u.models.map(s => [s.model, 0])), liveTotal = Object.values(counts.models).reduce((a, n) => a + n, 0);
  for (const [m, n] of Object.entries(counts.models)) { const k = liveM.has(m) ? m : OTHER; liveM.set(k, (liveM.get(k) || 0) + n); }
  const liveTh = (what, num = true) => `<th${num ? ' class="n"' : ''} title="当前并发：${what}">并发</th>`, liveSum = `<td class="n">${fmtInt(liveTotal)}</td>`;   // num = 数字那栏（右对齐）；按组那栏放的是 key，表头跟着左对齐
  const overview = u.upstreams.map(({name,calls,queued,quotaErrors,quota},i) => {
    const keys = upstreams[i].pool.KEYS, isGo = !!go && name === go.name;
    const qHtml = !isGo ? '<span class="qna" title="该上游没有提供官方剩余额度接口">无官方数据</span>'
      : quota && quota.some(Boolean) ? quota.map((q,j) => quotaStrip(q, keys.length > 1 ? keys[j].tag : '')).join('') : '<span class="qna">额度查询中…</span>';
    return `<section class="up${isGo ? ' wide' : ''}"><div class="uph">${upstreamBadge(name)}<span class="un" title="成功调用次数"><b>${fmtInt(calls)}</b> 次</span><span class="un" title="当前正在发往上游的请求数${queued ? `；另有 ${queued} 个在等本地并发槽` : ''}">并发 <b>${counts.upstreams[name] || 0}</b></span>${queued ? `<span class="un" title="达到本地并发上限（max_concurrent）后等待空位的请求数">排队 <b>${queued}</b></span>` : ''}<span class="un" title="这个上游的活动 key 数">key <b>${keys.length}</b></span><span class="un qerr" title="因额度 / 限额被上游拒绝的次数（含换 key 重试与回探）">限额错误 <b>${fmtInt(quotaErrors)}</b></span></div><div class="upq"><span class="qlabel">${isGo ? '官方剩余额度' : '剩余额度'}</span>${qHtml}</div></section>`;
  }).join('');
  const peakNow = peakHours(d.now), glmOut = primary.pool.glmExhausted(d.now);
  const forcedN = [...sessions.values()].filter(e => e.force && e.stats).length;   // 强制了模型的会话数（"会话"tab 里设的，2026-12-16f）
  const routeRow = selectSession ? `<div class="srow" title="北京时间（UTC+8）周一至周五 09:00–12:00、14:00–18:00 · 高峰窗口内新会话走 GLM；Flash 会话空闲满 ${SESSION_IDLE_MS / 60000} 分钟可转 GLM；GLM 全池限额时回 Flash；「会话」tab 里可以给单个会话强制模型，优先于这里的规则"><span class="sk">会话分流</span><span class="sv">${peakNow ? (glmOut ? '高峰 · GLM 限额' : '高峰窗口') : '非高峰'} · 新会话 → <b>${peakNow && !glmOut ? 'GLM' : 'Flash'}</b>${forcedN ? ` · 强制 <b>${forcedN}</b>` : ''}</span></div>` : '';
  const nightRow = nightDest ? `<div class="srow" title="夜间规则（2026-12-16h，北京时间）：生效时段内不调用 New API —— 按模型本来要发往 New API 的请求改发 OpenCode（OpenCode 没配同名模型的换成 ${esc(NIGHT_AS)}），优先于会话分流和「强制模型」；本来就走 OpenCode 的请求不受影响。右上角「设置」里能改开关和时段"><span class="sk">夜间规则</span><span class="sv">${!NIGHT.on ? '关' : (nightActive(d.now) ? '<b>生效中</b>' : '未到时段') + ` · ${esc(nightLabel())} · New API 的请求改发 <b>${esc(NIGHT_AS)}</b>`}</span></div>` : '';   // 页头的"夜间规则"一行（没有叫 opencode 的模型上游时规则不生效，这一行不显示）
  const gRows = d.groups.map(g => {
    const bad = g.keys.filter(k => !k.usable), okN = g.keys.length - bad.length;   // 状态一栏只写不可用的 key，省地方
    const state = !g.keys.length ? '<span class="dim">没有 key</span>' : !bad.length ? '<span class="dim">全部可用</span>' : bad.map(k => `${keyChip(k.label, true, "", g.upstream)} ${esc(k.state)}`).join('；') + (okN ? `<span class="dim">；其余 ${okN} 个可用</span>` : '');
    return `<tr class="gr">${upstreams.length > 1 ? `<td>${upstreamBadge(g.upstream)}</td>` : ""}<td>${groupBadge(g.group, scoped(g.upstream, g.group))}${noteHtml(scoped(g.upstream, g.group))}</td><td class="n">${g.weight}</td><td class="n">${pct(g.share)}</td><td class="n">${g.recent}</td><td>${g.keys.map(k => keyChip(k.label, !k.usable, "", g.upstream) + relayTag(k) + `<span class="kn" title="当前并发">×${k.inFlight}</span>`).join(' ')}</td><td class="st">${state}</td></tr>`;   // 行的类名用 gr：g 已经是组徽章的类名（inline-block），不能再给 tr 用
  }).join('');
  // 计费 token（2026-12-16c 起两列并成一列）= 输入（非缓存读 + 缓存读）+ 输出。三部分单价不同（缓存读最便宜），这里只是 token 数、不是费用；四项明细放在悬停里。
  const uncachedOf = t => t.input + t.create, inputOf = t => t.input + t.create + t.read, billOf = t => inputOf(t) + t.output;
  const tokTip = (t, scope = '') => `${scope}共 ${fmtInt(billOf(t))} = 输入 ${fmtInt(inputOf(t))}（非缓存读 ${fmtInt(uncachedOf(t))} = 输入 ${fmtInt(t.input)} + 写缓存 ${fmtInt(t.create)}；缓存读 ${fmtInt(t.read)}）+ 输出 ${fmtInt(t.output)}`;
  const billCell = (t, scope = '') => t ? `<td class="n" title="${esc(tokTip(t, scope))}">${fmtTok(billOf(t))}</td>` : '<td class="n"></td>';   // 用量图例的格子：只写总数。没有 token 数据的留空
  const relayOfTail = new Map(d.groups.flatMap(g => g.keys.map(k => [scoped(g.upstream, keyTail(k.label)), k])));   // 最近记录里的 key 只写"序号(*末 4 位)"：按末 4 位找到它的信息，放进鼠标提示
  const rRows = d.recent.map(r => {
    const ok = r.status < 300, type = ok ? (r.via ? 'fb' : 'ok') : 'er', name = { ok: '正常', fb: '兜底', er: '错误' }[type];
    // 说明一栏的头一段：兜底 / 会话分流 / 强制（以前就有）；夜间规则改发的（2026-12-16h）写"原模型 → 实际发的模型（夜间规则…）"，并写明哪一样安排暂不生效
    const nWhy = r.night === 2 ? "，强制暂不生效" : r.night === 3 ? "：按会话分流本该走 glm-5.4，暂不生效" : "", rNote = (d.notes || {})[r.session] || "";
    const detail = [r.night ? (r.night === 3 || !r.requested ? r.model : r.requested + " → " + r.model) + "（夜间规则" + nWhy + "）" : r.requested && r.requested !== r.model ? r.requested + " → " + r.model + (r.forced ? "（强制）" : "（会话分流）") : r.forced ? "强制 " + r.model : "", r.reason, r.switches ? `换 key ${r.switches} 次` : ''].filter(Boolean).join('，') + (ok && r.reason ? '，重试后成功' : '');
    const ki = r.key ? relayOfTail.get(scoped(r.upstream, keyTail(r.key))) : null;
    const rgTip = r.key ? (ki && (!r.relayGroup || ki.relayGroup === r.relayGroup) ? relayTitle(ki) : r.relayGroup ? `中转分组 ${r.relayGroup}` : relayTitle(null)) : '';
    const sidCell = r.session ? `<code class="sid">${esc(r.session)}</code>${rNote ? `<span class="sn" title="备注：${esc(rNote)}">${esc(rNote)}</span>` : ''}` : '<span class="dim">无</span>';   // 会话摘要：和"会话"tab 里的是同一个（会话 ID 的 sha256 前 12 位）；后面灰色的是备注（2026-12-16h，在"会话"tab 里写）
    // 组和中转分组合成一格（2026-12-16d）："组 - 中转分组"。没有中转分组（不带 key、别的上游、或者还没读到）的只写组；"还没读到"的原因放在这一格的鼠标提示里
    const noRg = r.key && r.upstream === primary.name ? ' title="中转分组还没读到（令牌限定了模型范围时读不到）"' : '';
    const rgCell = r.group ? `<td${r.relayGroup ? '' : noRg}>${groupBadge(r.group, scoped(r.upstream, r.group))}${r.relayGroup ? `<span class="sep">-</span><span class="rgc" title="${esc(rgTip)}">${esc(r.relayGroup)}</span>` : ''}</td>` : '<td><span class="dim">无</span></td>';
    const tpsTip = r.tps && r.tokens ? `输出 ${fmtInt(r.tokens.output)} token ÷ ${((r.gen || r.ms) / 1000).toFixed(2)}s（${r.gen ? '生成耗时' : '按总耗时，非流式或单包'}） = ${r.tps} tok/s` : '';
    const tpsCell = r.tps ? `<td class="n" title="${esc(tpsTip)}">${fmtTps(r.tps)}<span class="dim"> tok/s</span></td>` : '<td class="n"></td>';
    const tokCell = !r.tokens ? '<td class="n"></td>' : `<td class="n" title="${esc(tokTip(r.tokens))}">${fmtTok(billOf(r.tokens))}<span class="dim"> · 非缓存读 ${fmtTok(uncachedOf(r.tokens))} · 缓存读 ${fmtTok(r.tokens.read)} · 出 ${fmtTok(r.tokens.output)}</span></td>`;   // 计费 token 总数在前，灰色的是其中的三部分：非缓存读（输入 + 写缓存）、缓存读、输出（2026-12-16e 起三样都列出来）；没有 usage（失败、中断）的留空
    const hasErr = !ok && !!r.err, stText = r.status === 499 ? '中断' : String(r.status);
    const errAttrs = hasErr ? ` tabindex="0" role="button" data-qid="${esc(`r|${r.at}|${r.key}|${r.model}`)}" data-q="${esc(JSON.stringify({ head: `${fmtClock(r.at)} · ${r.key || '客户端自带'}${r.relayGroup ? ` · ${r.relayGroup}` : ''} · ${r.model} · HTTP ${stText}`, msgs: [{ t: fmtClock(r.at), code: r.status === 499 ? '中断' : `HTTP ${stText}`, msg: r.err }] }))}"` : '';
    const badgeHtml = `<span class="b ${type}"${hasErr ? ' title="点击查看报错原文"' : ''}>${name}${hasErr ? ' ▾' : ''}</span>`;
    const errHint = hasErr ? `<span class="ehint">${detail ? ' · 详情' : '点击看报错'}</span>` : '';
    return `<tr class="r" style="--gc:${colorOfGroup(scoped(r.upstream, r.group))}"${errAttrs}><td class="t" title="${fmtDay(r.at)} ${fmtClock(r.at)}">${fmtClock(r.at)}</td><td>${sidCell}</td><td>${upstreamBadge(r.upstream)}</td><td class="m">${modelName(r.model)}${r.via ? `<span class="arrow">→</span>${modelName(r.via)}` : ''}</td><td>${r.key ? keyChip(r.key, false, relayTitle(ki), r.upstream) : r.upstream !== primary.name ? '<span class="dim">专用</span>' : '<span class="dim">客户端自带</span>'}</td>${rgCell}<td>${badgeHtml}</td>${tokCell}<td class="n">${r.kb ? fmtSize(r.kb) : ''}${r.gz ? `<span class="dim"> →${fmtSize(r.gz)}</span>` : ''}</td><td class="n">${r.ttfb ? (r.ttfb / 1000).toFixed(1) + 's' : ''}</td><td class="n">${(r.ms / 1000).toFixed(1)}s</td>${tpsCell}<td class="d">${ok ? '' : `<span class="code">${stText}</span> `}${esc(detail)}${errHint}</td></tr>`;   // 这一行左侧的色条 = 组的颜色，扫一眼就能看出哪些行是同一个组；带报错原文的错误行点击弹出对话框
  }).join('');
  const gLive = new Map(u.series.map(s => [s.group, '']));   // "按组"图例的每一行：这个组里正在用的 key 和各自的并发（HTML；没有在途请求的是空的）
  for (const g of d.groups) { const row = scoped(g.upstream, g.group), html = g.keys.filter(k => k.inFlight).map(k => `<span class="lk">${keyChip(k.label, false, '', g.upstream)}<span class="kn" title="当前并发">×${k.inFlight}</span></span>`).join(''); if (html && gLive.has(row)) gLive.set(row, html); }
  for (const [k, n] of Object.entries(counts.keys)) if (/自带凭证$/.test(k)) { const row = k.replace(/自带凭证$/, OWN); gLive.set(row, (gLive.get(row) || '') + `<span class="lk"><span class="dim">自带凭证</span><span class="kn" title="当前并发">×${n}</span></span>`); }
  const uRows = u.series.map(s => `<tr><td class="swc"><i class="sl" style="background:${colorOfSeries(s.group)}"></i></td><td>${s.group === OWN ? '自带凭证' : esc(s.group) + noteHtml(s.group)}</td><td class="n">${fmtInt(s.calls)}</td><td class="n">${fmtMoney(s.calls * u.price)}</td><td class="n">${u.total ? pct(s.calls / u.total) : ''}</td><td class="lv">${gLive.get(s.group) || ''}</td><td class="n">${s.peak || ''}</td></tr>`).join('');
  const mColors = modelColorMap([...u.models.map(s => s.model).filter(m => m !== OTHER), ...u.quota.rows.map(r => r.model)]), colorOfModel = m => mColors.get(m) || '#8a93a6';   // 用量里有的模型在前（和 JSON 的 colors.models 一致），只有额度限制里才出现的模型在后，不会挤掉前者的颜色
  const avgTpsCell = (tps, out, ms) => (tps ? `<td class="n" title="${esc(`流式输出 ${fmtInt(out)} token ÷ ${(ms / 1000).toFixed(1)}s = ${tps} tok/s`)}">${fmtTps(tps)}<span class="dim"> tok/s</span></td>` : '<td class="n"></td>');
  const mRows = u.models.map(s => `<tr><td class="swc"><i class="sl" style="background:${colorOfModel(s.model)}"></i></td><td>${s.model === OTHER ? '其他模型' : esc(s.model)}${s.state ? `<span class="ms ${s.state.startsWith('503') ? 'er' : 'fb'}">${esc(s.state)}</span>` : ''}</td><td class="n">${fmtInt(s.calls)}</td><td class="n">${fmtMoney(s.calls * u.price)}</td><td class="n">${u.total ? pct(s.calls / u.total) : ''}</td><td class="n">${liveM.get(s.model) || ''}</td><td class="n">${s.fallbacks ? fmtInt(s.fallbacks) : ''}</td>${billCell(s.tokens, '近 24 小时')}${avgTpsCell(s.tps, s.tpsOut, s.tpsMs)}<td class="n">${s.peak || ''}</td></tr>`).join('');
  // extra = 多出来的表头（可以有好几列），sum = 合计行里对应这几列的内容（不给就是空格子）
  const legend = (what, rows, extra = '', sum = '') => { const n = (extra.match(/<th/g) || []).length; return `<table class="ut"><tr><th></th><th>${what}</th><th class="n">调用次数</th><th class="n">≈费用</th><th class="n">占比</th>${extra}<th class="n">峰值 / 10 分钟</th></tr>${rows || `<tr><td class="swc"></td><td colspan="${5 + n}" class="dim">还没有记录</td></tr>`}<tr class="sum"><td class="swc"></td><td>合计</td><td class="n">${fmtInt(u.total)}</td><td class="n">${fmtMoney(u.total * u.price)}</td><td class="n">${u.total ? '100%' : ''}</td>${sum || '<td class="n"></td>'.repeat(n)}<td class="n"></td></tr></table>`; };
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
  const fLines = fModels.filter(m => !fSeen.has(m.model) && fSeen.add(m.model));   // 「强制后各走哪里」按归一名字一种写一行（glm-5.4 和 glm-5.4[1m] 走法一样，写排在前面那种）
  const forceCell = s => {
    const missing = s.force && !fModels.some(m => m.as === s.force.as);   // 强制的写法已经不在清单里（JSON 里的 as 按清单换算过，见 forceAs）
    return `<td class="fc"><select class="fm${s.force ? ' on' : ''}" data-sid="${esc(s.id)}" aria-label="强制模型"${FORCE_ON ? '' : ' disabled'} title="${s.force ? `自 ${fmtDay(s.force.at)} ${fmtClock(s.force.at)} 起强制；选「跟随规则」取消` : '给这个会话指定模型；选了之后走该模型原本的路由'}"><option value="">跟随规则</option>${s.force && missing ? `<option value="${esc(s.force.as)}" selected>${esc(s.force.as)}（已不在可选范围）</option>` : ''}${fModels.map(m => `<option value="${esc(m.as)}"${s.force && s.force.as === m.as ? ' selected' : ''}>${esc(m.as)}</option>`).join('')}</select></td>`;
  };
  const sessionRows = cur === 'sessions' && d.sessions.map(s => {
    // 数值和"调用"tab 一样带 K / M（2026-12-16e），鼠标停上去是精确数；"时间"只写时刻，日期在鼠标提示里（最近压缩那一格隔着几天，日期照写）
    const n = v => v == null ? '无' : fmtTok(v), tip = v => v == null ? '' : ` title="${fmtInt(v)}"`;
    const when = t => fmtDay(t) + ' ' + fmtClock(t);
    const drop = s.lastDrop, dropTip = drop && Number.isFinite(drop.before) && Number.isFinite(drop.after) ? ` title="${fmtInt(drop.before)} → ${fmtInt(drop.after)}"` : '';
    const avg = s.averageMs == null ? '无' : s.averageMs < 60000 ? (s.averageMs / 1000).toFixed(1) + ' 秒' : (s.averageMs / 60000).toFixed(1) + ' 分钟';
    const note = (d.notes || {})[s.id] || '';   // 会话备注（2026-12-16h）：显示在会话摘要后面；✎ 点开是输入框（页面脚本 noteEdit）。备注单独存，所以写进了 data-note
    // 行的样式和"最近调用"一样（2026-12-16d）：时间灰色、圆角、鼠标停上去高亮，左侧一条色条 —— 这里是上游的颜色（New API 蓝、OpenCode 紫；调用那边是组的颜色，会话不记组）
    return `<tr class="sr${s.upstream === primary.name ? ' p1' : ' p2'}"><td class="t" title="${when(s.at)}">${fmtClock(s.at)}</td><td class="nc" data-sid="${esc(s.id)}" data-note="${esc(note)}"><code class="sid">${esc(s.id)}</code>${note ? `<span class="snt" title="备注：${esc(note)}">${esc(note)}</span>` : ''}<button type="button" class="nb" title="${note ? '编辑备注' : '给这个会话写一句备注'}" aria-label="${note ? '编辑' : '写'}会话 ${esc(s.id)} 的备注">✎</button></td><td>${upstreamBadge(s.upstream)}</td><td>${modelName(s.model)}</td><td class="n">${fmtInt(s.calls)}</td><td class="n"${tip(s.input)}>${n(s.input)}</td><td class="n"${tip(s.peak)}>${n(s.peak)}</td><td class="n">${s.peak ? s.drops : '无'}</td><td class="n">${avg}</td><td class="n">${s.peak ? Math.max(0,s.drops-1) : '无'}</td><td>${drop ? when(drop.at) : '无'}</td><td class="n"${dropTip}>${drop ? n(drop.before) + ' → ' + n(drop.after) : '无'}</td>${forceCell(s)}</tr>`;
  }).join('');
  const panes = {
    sessions: `<h2>会话统计<span title="同上游同模型，输入减少至少 40% 且至少 16,000 token，请求体缩小至少 25%，下一轮未明显反弹。回退或切换分支也可能触发。">最近 ${SESSION_MAX} 个 · 左侧色条 = 上游 · 输入含缓存 · 疑似压缩需下一轮验证 · 平均压缩间隔含空闲时间 · ${d.persist ? '重启不丢' : '重启清空'} · 最后一列可以强制模型 · 会话摘要后面的 ✎ 可以写备注</span></h2><div class="wrap"><table><tr><th title="最后一次成功调用的时刻；鼠标停上去看日期">时间</th><th title="会话 ID 的 sha256 前 12 位。后面的 ✎ 是给这个会话写一句备注（回车保存、Esc 取消），“调用”tab 的会话摘要一栏也跟着显示">会话摘要</th><th>上游</th><th>模型</th><th class="n">成功</th><th class="n" title="最近一次成功调用的输入 token（非缓存读 + 缓存读），和调用 tab 一样带 K / M，悬停看精确数">最近输入</th><th class="n" title="输入 token 的峰值，悬停看精确数">峰值</th><th class="n" title="输入明显回落且下一轮没有反弹的疑似压缩次数（回退或切换分支也可能触发）">疑似压缩次数</th><th class="n" title="相邻两次疑似压缩之间的平均间隔（含空闲时间）">平均压缩间隔</th><th class="n" title="用来计算平均压缩间隔的间隔数：相邻两次疑似压缩算 1 个，= 疑似压缩次数 - 1">压缩间隔数</th><th title="最近一次疑似压缩发生的时间">最近压缩</th><th class="n" title="最近一次疑似压缩前后这一轮的输入 token">压缩前 → 后</th><th title="给这个会话指定模型（2026-12-16f）：之后它的请求都改用这个模型发，再走这个模型原本的路由（上游、key 池、兜底链都复用）；强制的会话不再按时段 / 空闲切 GLM。选「跟随规则」= 取消">强制模型</th></tr>${sessionRows || '<tr><td colspan="13">无</td></tr>'}</table>${fModels.length ? `<details class="fr"><summary>强制后各走哪里（都是现有的路由，共 ${fLines.length} 个模型${fModels.length > fLines.length ? `、${fModels.length} 种写法` : ''}可选）</summary><p>${fLines.map(m => `<b>${esc(m.as)}</b> → ${esc(upstreamName(m.via))}${m.chain.length ? `，兜底 ${m.chain.map(esc).join(' → ')}` : ''}`).join('；')}</p></details>` : ''}</div>`,
    usage: `<h2>用量<span>每 10 分钟一个点 · 每次调用 ≈ $${u.price.toFixed(2)} · ${d.persist ? '落盘保存，重启不丢' : '只放内存，重启清零'}${u.failed ? ` · 另有 ${fmtInt(u.failed)} 次没成功，不计` : ''} · <a href="?json=1">数据（JSON）</a></span></h2>
<div class="uu">
<section class="u"><h3>按组<span>每个组一条线，颜色 = 组的固定颜色</span></h3>${usageChart(u, { series: u.series.map(s => ({ name: s.group, calls: s.calls })), of: (b, name) => b.g[name], colorOf: colorOfSeries, nameOf: g => (g === OWN ? '自带' : g), what: '每 10 分钟的成功调用次数，每个组一条线' })}${legend('组', uRows, liveTh('这个组里正在用的 key 和各自的在途请求数（× 后面的数）；排队、退避和后台探测不计', false), liveSum)}</section>
<section class="u"><h3>按模型<span>每个模型一条线 · 记在实际应答的模型上 · "其中兜底" = 替别的模型接住的次数</span></h3>${usageChart(u, { series: u.models.map(s => ({ name: s.model, calls: s.calls })), of: (b, name) => b.m[name], colorOf: colorOfModel, nameOf: m => (m === OTHER ? '其他' : m), noteOf: (b, name) => { const ps = []; if (b.fb[name]) ps.push(`兜底 ${b.fb[name]}`); if (b.tps && b.tps[name]) ps.push(`${fmtTps(b.tps[name])} tok/s`); return ps.length ? `（${ps.join('，')}）` : ''; }, what: '每 10 分钟的成功调用次数，每个模型一条线' })}${legend('模型', mRows, `${liveTh('此刻正在发往上游的请求数，记在实际应答的模型上；排队、退避和后台探测不计')}<th class="n">其中兜底</th><th class="n" title="近 24 小时计费的 token 总数 = 输入（非缓存读 + 缓存读）+ 输出；悬停看明细。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="流式输出平均速率（tokens/s）：总流式输出 token ÷ 总生成耗时">速率</th>`, `${liveSum}<td class="n"></td>${u.tokens && billOf(u.tokens) ? billCell(u.tokens, '近 24 小时') : '<td class="n"></td>'}${avgTpsCell(u.tps, u.tpsOut, u.tpsMs)}`)}</section>
</div>
<section class="q"><h3>额度限制<span>哪个 key × 模型被额度 / 限额拒过 · 每次上游报错算一次（含回探）${u.quota.total ? ` · 共 ${fmtInt(u.quota.total)} 次` : ''} · 悬停或点击看报错原文 · 小条 = 过去各小时各几次（最右是当前小时）</span></h3>${quotaList()}</section>`,
    recent: `<h2>最近调用<span>最近 ${d.recentMax} 条 · 新的在前 · 请求大小为压缩前 → 后 · 悬停查看 token 明细 · 点击错误行查看原文</span></h2>
<div class="wrap">${rRows ? `<table><tr><th>时间</th><th title="会话摘要 = 会话 ID（请求头 x-claude-code-session-id）的 sha256 前 12 位，和“会话”tab 里的是同一个；后面灰色的是这个会话的备注（在“会话”tab 的会话摘要后面点 ✎ 写）">会话摘要</th><th>上游</th><th>模型</th><th>key</th><th title="组（key 池里的分组，颜色 = 组的固定颜色）- 这个 key 在中转那边的分组（鼠标停在中转分组上可看可用模型清单）；没有中转分组的只显示组">组 - 中转分组</th><th>结果</th><th class="n" title="本次计费的 token 总数（来自上游应答的 usage）= 输入（非缓存读 + 缓存读）+ 输出；灰色的依次是其中的 非缓存读 / 缓存读 / 输出。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="HTTP 请求体的大小（KB）：压缩前 → 实际发给上游的（gzip 后）。只是传输量，不是 token，不参与计费">请求大小</th><th class="n">首字节</th><th class="n">耗时</th><th class="n" title="输出生成速率（tokens/s）：流式按第一个内容块到流结束的生成耗时算；非流式或单包按本次耗时算">速率</th><th>说明</th></tr>${rRows}</table>` : '<div class="empty">还没有记录</div>'}</div>`,
    groups: `<h2>分组负载<span>各上游独立轮询 · 占比按站内权重计算 · × 数字为当前并发 · 悬停中转分组查看模型清单</span></h2>
<div class="wrap"><table class="tg"><tr>${upstreams.length > 1 ? "<th>上游</th>" : ""}<th>组${d.groups.some(g => g.note) ? ' · 备注' : ''}</th><th class="n">权重</th><th class="n">占总流量</th><th class="n" title="最近 ${d.recentMax} 条记录里这个组的调用数">最近调用</th><th>key（序号 · 末 4 位）· 中转分组</th><th>状态</th></tr>${gRows}</table></div>`,
  };
  const tabs = [['usage', '用量'], ['recent', '调用'], ['sessions', '会话'], ['groups', '分组负载']].map(([k, name]) => `<a${k === cur ? ' class="on"' : ''} href="?tab=${k}">${name}</a>`).join('');
  const head = `<h1>relay-dashboard 中转看板</h1><div class="stats"><span>版本 <b>${esc(d.build)}</b></span><span>在途 <b>${d.inFlight}</b></span><span>排队 <b>${d.queued}</b></span><span title="${d.persist ? `统计落在 ${esc(d.persist.file)}：有新记录时最多每 ${d.persist.intervalS} 秒存一次，重启后读回；调用记录只保留最近 ${d.recentMax} 条` : `统计全部只放内存、不写硬盘，重启清零；调用记录只保留最近 ${d.recentMax} 条`}">近 24h 数据 <b>${d.persist ? '已落盘' : '仅内存'}</b></span><span>刷新于 <b>${fmtClock(d.now)}</b>（每 ${REFRESH_S} 秒自动刷新）</span></div><div class="live">${overview}${routeRow || nightRow ? `<section class="side">${routeRow}${nightRow}</section>` : ''}</div>`;   // 2026-12-16d：页头原来的"实时并发"一行挪进了用量图例（见上面 liveM / gLive）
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
  var dlg = document.getElementById('dlg'), gear = document.getElementById('gear');
  var last = {}, busy = false, timer = 0, hov = -1, qPin = false, qId = '', qHide = 0, qRaw = '';
  var gap = Number(window.__ri) || 10, set = null;      // gap = 自动刷新间隔（秒）：页头引导脚本里带的是现在的值，之后每次取数跟着 ajax 的 refreshS 走（见 ⑨）；set = 设置对话框最近一次取到的内容（"还原"用）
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
  function tab() { var t = new URLSearchParams(location.search).get('tab'); return t === 'recent' || t === 'groups' || t === 'sessions' ? t : 'usage'; }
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
  function show(d) {
    if (d.tab !== tab()) return;
    if (d.build && d.build !== window.__rb) { location.reload(); return; }   // 代理换过版本：整页重载拿新样式新脚本（见 ⑦），只此一次，不会循环
    if (d.refreshS && d.refreshS !== gap) { gap = d.refreshS; tick(); }   // 间隔改了（"设置"里改的）：从现在起按新的间隔重新计时
    err.textContent = ''; pane.classList.remove('loading');
    if (d.head !== last.head) { head.innerHTML = d.head; last.head = d.head; }
    if (d.tabs !== last.tabs) { tabs.innerHTML = d.tabs; last.tabs = d.tabs; }
    // "会话"tab 的强制模型下拉框正被操作、或者正在写备注时不换 pane（换了会把打开的下拉框关掉、把写了一半的备注冲掉）；失焦以后下一轮再换（2026-12-16f / 16h）
    if (d.pane !== last.pane && !(document.activeElement && (document.activeElement.tagName === 'SELECT' || document.activeElement.tagName === 'INPUT') && pane.contains(document.activeElement))) {
      pane.innerHTML = d.pane; last.pane = d.pane;
      var c = cols(); if (hov >= 0 && c[hov]) c[hov].classList.add('hov');
      fit();
      if (qpop && !qpop.hidden && qId) {
        var qis = pane.querySelectorAll('[data-qid]'), hit = null;
        for (var j = 0; j < qis.length; j++) if (qis[j].getAttribute('data-qid') === qId) { hit = qis[j]; break; }
        if (hit) qOpen(hit, qPin, true); else qClose();
      }
    }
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
      .then(function () { clearTimeout(kill); busy = false; });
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
    var nb = e.target.closest('button.nb');             // "会话"tab 的 ✎：写会话备注（2026-12-16h）
    if (nb) { e.stopPropagation(); clearTimeout(qHide); noteEdit(nb.closest('td.nc')); return; }
    var qi = e.target.closest('.qi,tr.r[data-q]'); if (!qi) return;
    e.stopPropagation(); clearTimeout(qHide);
    var id = qi.getAttribute('data-qid') || '';
    if (qPin && qId === id && !qpop.hidden) qClose(); else qOpen(qi, true, false);
  });
  pane.addEventListener('change', function (e) {       // "会话"tab 的强制模型（2026-12-16f）：POST 回代理，成功后马上取一次；失败就在右上角提示，下一轮刷新把下拉框改回去
    var s = e.target.closest('select.fm');
    if (!s) return;
    var model = s.value;
    s.disabled = true;
    post('?force=1', { session: s.getAttribute('data-sid'), model: model })
      .then(function () { err.textContent = ''; if (s.blur) s.blur(); load(); })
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
    qpop.addEventListener('click', function (e) { if (e.target.closest('.qpx')) qClose(); });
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
  function fill(s) {                                    // 设置对话框：按代理给的那一份（GET ?settings=1 的内容）填表
    set = s;
    el('s_refresh').value = s.refreshS; el('s_night').checked = !!s.night.enabled; el('s_from').value = s.night.from; el('s_to').value = s.night.to;
    el('s_route').checked = !!s.session.routing; el('s_force').checked = !!s.session.force; el('s_idle').value = s.session.idleMinutes;
    el('s_pick').value = s.pool.pick; el('s_hold').value = s.pool.holdSeconds;
    el('s_groups').innerHTML = s.groupsHtml || '';      // "各分组的负载"：代理那边拼好的几行（组徽章 · 几把 key · 权重输入框 · 占比）
    el('s_json').value = JSON.stringify(s.routing, null, 2);
    el('s_nm').textContent = s.night.upstream ? s.night.model : '（没有配置名为 opencode 的模型上游，这条规则不生效）';
    el('s_nstat').textContent = !s.night.enabled || !s.night.upstream ? '' : s.night.active ? '现在就在生效时段内' : '现在不在生效时段内';
    say(s.restartNeeded ? '配置里的"模型上游"有一份改动，要重启代理才生效' : s.cli && s.cli.length ? '这几项被启动参数覆盖着，页面上改不了：' + s.cli.join('、') : '', '');
  }
  function openSet() {
    var ah = auth();
    err.textContent = '';
    fetch(location.origin + location.pathname + '?settings=1', Object.assign({ cache: 'no-store' }, ah))
      .then(function (r) { if (!r.ok) throw new Error(r.status === 401 ? '口令不对（HTTP 401）' : 'HTTP ' + r.status); return r.json(); })
      .then(function (s) {
        if (!dlg || !dlg.showModal) throw new Error('这个浏览器不支持设置对话框');
        fill(s);
        if (!dlg.open) dlg.showModal();
        el('s_refresh').focus();
      })
      .catch(function (e) { err.textContent = ''; err.appendChild(document.createTextNode('设置打不开（' + e.message + '）')); });
  }
  function saveSet() {
    var routing, gw = {}, ins = el('s_groups') ? el('s_groups').querySelectorAll('input.gw') : [], body = { refreshS: Number(el('s_refresh').value), night: { enabled: el('s_night').checked, from: el('s_from').value || '23:00', to: el('s_to').value || '08:59' }, session: { routing: el('s_route').checked, force: el('s_force').checked, idleMinutes: Number(el('s_idle').value) }, pool: { pick: el('s_pick').value, holdSeconds: Number(el('s_hold').value) } };
    for (var gi = 0; gi < ins.length; gi++) gw[ins[gi].getAttribute('data-g')] = ins[gi].value === '' ? 0 : Number(ins[gi].value);   // 各分组的权重：留空的发 0（= 不单设，按 1 算）
    body.groups = { weights: gw };
    say('');
    try { routing = JSON.parse(el('s_json').value); } catch (e) { say('没有保存：路由配置不是合法的 JSON：' + e.message, 'bad'); el('s_json').focus(); return; }
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) { say('路由配置要是一个 JSON 对象（{ … }）', 'bad'); el('s_json').focus(); return; }
    body.routing = routing;
    el('dsave').disabled = true;
    post('?settings=1', body)
      .then(function (j) { var re = j.restart && j.restart.length; el('dsave').disabled = false; fill(j.settings); say(j.changed && j.changed.length ? '已保存：' + j.changed.join('、') + (re ? '（' + j.restart.join('、') + ' 要重启代理才生效）' : '') : '没有要改的', re ? '' : 'ok'); load(); })
      .catch(function (e) { el('dsave').disabled = false; say('没有保存：' + e.message, 'bad'); });
  }
  if (gear) gear.addEventListener('click', openSet);
  if (dlg) {
    dlg.addEventListener('click', function (e) { if (e.target === dlg) dlg.close(); });   // 点到卡片外面（半透明遮罩）= 关闭；Esc 由浏览器自己关
    dlg.addEventListener('keydown', function (e) { if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); saveSet(); } });   // 数字、时间框里回车 = 保存（文本域里回车是换行）
    el('dgx').addEventListener('click', function () { dlg.close(); });
    el('dreset').addEventListener('click', function () { if (set) { fill(set); say('已还原成代理里现在的设置', ''); } });
    el('dsave').addEventListener('click', saveSet);
  }
  fit();                                              // 首屏的服务端 HTML 已经在页面里了：一上来就量一次，图的高度不用等第一次取数（最多一个刷新间隔）才对
  tick();
})();
</script>`;
function recentHtml(d, tab) {
  const p = pageParts(d, tabOf(tab));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>relay-dashboard 中转看板</title>
<style>
:root{color-scheme:dark;--bg:#0b0d12;--card:#12151c;--fg:#d7dbe2;--dim:#8a93a6;--line:#232a36;--ok:#7ee2a0;--okbg:#16381f;--fb:#f5c451;--fbbg:#3a2f10;--er:#ff8f86;--erbg:#3f181a}
*{box-sizing:border-box}body{margin:0;padding:10px 14px 16px;background:var(--bg);color:var(--fg);font:12px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
a{color:var(--dim)}
.top{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 16px;margin-bottom:2px}#head{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 16px}h1{font-size:14px;margin:0}
.stats{display:flex;flex-wrap:wrap;gap:2px 16px;color:var(--dim)}.stats b{color:var(--fg);font-weight:600;font-variant-numeric:tabular-nums}.err{color:var(--er)}
.tabs{display:flex;gap:2px;margin:6px 0 8px;border-bottom:1px solid var(--line)}
.tabs a{display:block;padding:3px 12px;border:1px solid transparent;border-bottom:0;border-radius:6px 6px 0 0;color:var(--dim);text-decoration:none}
.tabs a:hover{color:var(--fg);background:rgba(255,255,255,.04)}.tabs a.on{color:var(--fg);background:var(--card);border-color:var(--line);font-weight:600}
h2{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;font-size:12px;font-weight:600;margin:8px 0 4px}h2 span{color:var(--dim);font-weight:400}h2 a{color:var(--dim)}
h3{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;font-size:12px;font-weight:600;margin:10px 0 2px}h3 span{color:var(--dim);font-weight:400}
.ms{margin-left:6px;padding:0 6px;border-radius:999px;font-size:12px;line-height:16px}.ms.er{background:var(--erbg);color:var(--er)}.ms.fb{background:var(--fbbg);color:var(--fb)}
#pane{transition:opacity .15s}#pane.loading{opacity:.45}
/* 近 24 小时用量：两张图并排（左"按组"、右"按模型"），各自的图例在图的下面居中；窗口不到 1040 px 宽时改成上下排。
   --lh = 图例的高度、--qh = 图下面"额度限制"那一块的高度（都是页面脚本量的；没有脚本时图例按最多的 10 行估 190px、额度限制按空的那一行估 60px）；
   --ch = 图最多画多高 = 窗口高度减去页头、标题、图例和额度限制，再留一点余量。图按 660 : 290 的比例跟着这个上限缩放（max-width = 高度 × 2.2759），
   所以窗口再矮整页也不用滚动（图最小 200px 高，再矮才滚） */
.uu{display:grid;grid-template-columns:1fr 1fr;gap:0 28px;align-items:start}
.u{display:grid;justify-items:center;--ch:max(200px,calc(100vh - 160px - var(--lh,190px) - var(--qh,60px)))}
.u h3{justify-self:stretch;margin-top:2px}
.u svg{display:block;width:100%;max-width:calc(var(--ch)*2.2759);margin:0 auto}
.u .ax{fill:var(--dim);font-size:11px}.u .ax.now{fill:var(--fg);font-weight:600}.u .gl{stroke:var(--line);stroke-width:1;vector-effect:non-scaling-stroke}
.u .ln{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}.u .ln.part{opacity:.45}.u .pt{fill:var(--bg);stroke-width:2;vector-effect:non-scaling-stroke}
.u .hit{fill:transparent;pointer-events:all}.u .ro{fill:var(--fg);font-size:12px;font-weight:600;opacity:0;pointer-events:none;paint-order:stroke;stroke:var(--bg);stroke-width:3px}.u .ro tspan+tspan{fill:var(--dim);font-weight:400}
.u .x:hover .hit,.u .x.hov .hit{fill:rgba(255,255,255,.07)}.u .x:hover .ro,.u .x.hov .ro{opacity:1}
/* 额度限制（两张图的下面）：一项 = 一个 key × 模型，排满一行换下一列（每列至少 470 px）。.q 是 grid 容器，小标题的外边距算在它的 offsetHeight 里 ——
   页面脚本量的就是这个高度（--qh，见 .u 的 --ch）。一项里依次是：组 + 备注（64px）· key · 中转分组 · 模型（占剩下的宽度，放不下才省略）· 错误码 × 次数 · 最近一次 · 24 根小条 */
.q{display:grid}.qz{color:var(--dim);line-height:18px}
.ql{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(470px,100%),1fr));gap:1px 28px}
.qi{display:grid;grid-template-columns:64px max-content max-content minmax(0,1fr) max-content max-content 72px;align-items:center;gap:0 5px;height:19px;padding:0 7px;background:var(--card);border-radius:6px;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer}
.qi:hover,.qi.act{background:#1b212d}
.qi .k,.qi .g{margin:0}
.qrg{color:var(--dim);max-width:68px;overflow:hidden;text-overflow:ellipsis}
.qw,.qi .mn{overflow:hidden;text-overflow:ellipsis}
.qe{text-align:right;color:var(--fb)}.qt{color:var(--dim);text-align:right;font-variant-numeric:tabular-nums}
.qs{display:block;width:72px;height:12px}.qs line{stroke:var(--line)}
.qpop{position:fixed;z-index:50;width:min(560px,calc(100vw - 28px));max-height:min(340px,60vh);display:flex;flex-direction:column;background:#171c26;border:1px solid #354055;border-radius:8px;box-shadow:0 12px 32px rgba(0,0,0,.6);font-size:12px;line-height:1.5;overflow:hidden}
.qpop[hidden]{display:none}.qpop.pin{border-color:#536485}
.qph{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;background:#1d2330;border-bottom:1px solid var(--line);font-weight:600}
.qpht{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qphx{color:var(--dim);font-weight:400;font-size:11px;flex-shrink:0}
.qpx{background:none;border:0;color:var(--dim);font-size:16px;line-height:1;padding:2px 8px;cursor:pointer;border-radius:4px}.qpx:hover{color:var(--fg);background:rgba(255,255,255,.08)}
.qpb{padding:8px 10px;overflow-y:auto;display:grid;gap:8px}
.qpm+.qpm{padding-top:8px;border-top:1px solid var(--line)}
.qpmh{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:3px;font-size:11px}
.qpmc{color:var(--fb);font-weight:600}.qpmt{color:var(--dim);font-variant-numeric:tabular-nums}
.qpmm{margin:0;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Consolas,monospace;color:var(--fg);user-select:text}
table{width:100%;border-collapse:separate;border-spacing:0 1px}th{text-align:left;color:var(--dim);font-weight:500;font-size:12px;padding:0 8px;white-space:nowrap}
td{background:var(--card);padding:2px 8px;vertical-align:middle;white-space:nowrap}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.ut{width:auto;min-width:270px;align-self:center;margin-top:2px}.ut th,.ut td{padding:0 6px}.ut td.swc{padding-right:2px}.ut td.lv{white-space:normal;min-width:96px}/* .lv = "按组"图例的并发一栏：正在用的 key 多了在这格里换行，不把表撑宽 */.ut tr.sum td{color:var(--fg);font-weight:600}.sl{display:inline-block;width:14px;height:3px;border-radius:2px}
.nt{color:var(--dim);margin-left:6px}/* 组的备注，跟在组名后面 */
.rg{color:var(--dim);margin:0 8px 0 4px}.rgc{color:var(--dim)}/* key 在中转那边的分组：分组页跟在 key 标签后面（.rg），最近记录页单列（.rgc）；鼠标停上去是模型清单 */
.wrap{overflow-x:auto}.tg{min-width:900px}/* 分组表窄屏时横向滚动，不把状态一栏挤成一条 */
tr.gr td:first-child{border-radius:6px 0 0 6px}tr.gr td:last-child{border-radius:0 6px 6px 0}tr.gr td.st{white-space:normal;min-width:160px;max-width:560px;font-size:12px}
tr.r td:first-child,tr.sr td:first-child{box-shadow:inset 3px 0 0 var(--gc);border-radius:6px 0 0 6px;padding-left:12px}tr.r td:last-child,tr.sr td:last-child{border-radius:0 6px 6px 0}
tr.sr.p1 td:first-child{--gc:var(--up)}tr.sr.p2 td:first-child{--gc:var(--up2)}/* "会话"tab 的行（sr）：和"最近调用"一个样式，左侧色条 = 上游的颜色 */
code.sid{font:12px ui-monospace,Consolas,"Courier New",monospace;color:var(--fg)}
.fm{max-width:150px;width:100%;min-width:96px;background:var(--card);color:var(--dim);border:1px solid var(--line);border-radius:6px;padding:2px 6px;font-size:12px;font-family:inherit;cursor:pointer;text-overflow:ellipsis}
.fm:hover{border-color:var(--dim)}
.fm.on{color:var(--accent);border-color:var(--accent);font-weight:600}
.fm:disabled{opacity:.6;cursor:default}
.fr{margin:8px 2px 0;color:var(--dim);font-size:12px}
.fr summary{cursor:pointer}
.fr p{margin:6px 0 0;line-height:1.7}.sep{color:var(--dim);margin:0 7px}/* 会话摘要；"组 - 中转分组"里的横线 */
tr.r[data-q]{cursor:pointer}tr.r[data-q]:hover td,tr.r.act td{background:#1b212d}.ehint{color:#8fb4ff;font-size:11px}
td.t{color:var(--dim);font-variant-numeric:tabular-nums}td.d{white-space:normal;color:var(--dim);font-size:12px;min-width:200px}
.k,.g,.b{display:inline-block;border-radius:999px;padding:0 8px;font-size:12px;line-height:18px;margin:1px 2px 1px 0}
.k{border:1px solid;font-family:ui-monospace,Consolas,monospace}.k.off{opacity:.6;text-decoration:line-through}
.g{color:#0b0d12;font-weight:700}.b.ok{background:var(--okbg);color:var(--ok)}.b.fb{background:var(--fbbg);color:var(--fb)}.b.er{background:var(--erbg);color:var(--er)}
.m{font-weight:600}.mn{white-space:nowrap}.dot{font-size:9px;vertical-align:1px;margin-right:4px}.arrow{color:var(--dim);margin:0 6px}
.dim{color:var(--dim)}.code{color:var(--er);font-weight:600}.empty{color:var(--dim);padding:8px;background:var(--card);border-radius:6px}
@media (max-width:1040px){.uu{grid-template-columns:minmax(0,1fr)}}/* 窄屏：两张图上下排 */
:root{--bg:#0b1018;--card:#131c29;--line:#253449;--dim:#98a9bf;--fg:#e2ebf5;--accent:#5eead4;--up:#93c5fd;--up2:#c4b5fd}/* --up / --up2 = 两个上游的名字颜色（主上游蓝、OpenCode 紫），会话 tab 的色条也用它 */
body{padding:6px 10px;font-variant-numeric:tabular-nums}
#head{width:100%;gap:3px 16px}h1{letter-spacing:.2px}h1:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent);margin:0 7px 2px 1px}
.live{width:100%;display:flex;flex-wrap:wrap;align-items:stretch;gap:6px;color:var(--dim)}
.up,.side{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:3px 9px;min-width:0}
.up{flex:1 1 280px;display:flex;flex-direction:column;justify-content:center;gap:1px}
.up.wide{flex:1.5 1 430px}
.uph,.upq,.srow{display:flex;align-items:center;flex-wrap:wrap;gap:1px 9px;min-width:0}
.uph,.srow{white-space:nowrap}
.uph .provider{font-size:12px}.un{white-space:nowrap}.un em{font-style:normal;color:var(--dim)}
.live b{color:var(--fg)}.qerr{margin-left:auto}.qerr b{color:var(--fb)}
.upq{color:var(--dim);min-height:16px}.qlabel{color:var(--dim)}
.qna{color:var(--dim)}.qkey{color:var(--dim)}.qmeters{display:inline-flex;align-items:center;flex-wrap:wrap;gap:2px 9px}
.meter{display:inline-flex;align-items:center;gap:4px;cursor:help;white-space:nowrap}.meter .ml{color:var(--dim)}
.meter i{width:46px;height:4px;border-radius:2px;background:linear-gradient(to right,var(--hue) var(--pct),#334155 var(--pct))}
.side{flex:0 1 auto;display:flex;flex-direction:column;justify-content:center;gap:1px}
.sk{color:var(--dim);flex:0 0 4em}.sv{color:var(--dim);min-width:0}.sv b{color:var(--accent)}
.kn{color:var(--accent)}
.lk{white-space:nowrap}/* 用量图例"并发"一栏里的一个 key × 它的在途数：一对不拆开，放不下整对换行 */
.provider{color:var(--up);font-weight:600;white-space:nowrap}.provider.alt{color:var(--up2)}
.tabs{margin:3px 0}.tabs a{padding:2px 11px}.tabs a.on{color:var(--accent);box-shadow:inset 0 -2px var(--accent)}
h2,h3{margin:4px 0 2px}.uu{gap:0 14px;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.u{min-width:0;overflow-x:auto}
.ql{column-gap:10px}.ut th,.ut td{padding:0 4px}th,td{padding:1px 5px}.k,.g,.b{margin:0;padding:0 5px;line-height:16px}
tr.r:hover td,tr.gr:hover td,.ut tr:hover td,tr.sr:hover td{background:#1c2b3e}td.d{min-width:120px}.rg{margin-right:3px}.kn{margin-right:8px;font-size:11px}.tg td:nth-child(5){white-space:normal}
@media(max-width:1040px){.uu{grid-template-columns:minmax(0,1fr)}}
/* tab 栏右边的"设置"按钮和设置对话框（2026-12-16h）；会话摘要后面的备注。
   .bar：上下留白由它负责（3px，和以前 .tabs 自己的一样），tab 栏不再带边距；.gear 的下边距 2px = 按钮底边和 tab 链接的底边齐平、这一行不多出高度 ——
   图的高度上限 --ch 是按"页头等固定占 160px"算的，这里多 1px，窗口矮的时候整页就要滚动 */
.bar{display:flex;align-items:flex-end;min-width:0;margin:3px 0}.bar .tabs{flex:1 1 auto;min-width:0;margin:0}
.gear{flex:0 0 auto;margin:0 0 2px;padding:2px 11px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--dim);font:inherit;cursor:pointer}.gear:hover{color:var(--fg);border-color:var(--dim)}
.dlg{width:min(660px,calc(100vw - 28px));max-height:calc(100vh - 40px);padding:0;border:1px solid #354055;border-radius:10px;background:#12171f;color:var(--fg);box-shadow:0 16px 40px rgba(0,0,0,.65)}
.dlg[open]{display:flex;flex-direction:column}.dlg::backdrop{background:rgba(4,6,10,.66)}
.dh{display:flex;align-items:baseline;gap:2px 12px;padding:8px 12px;border-bottom:1px solid var(--line);background:#171d27;border-radius:10px 10px 0 0}.dh b{font-size:13px;flex:0 0 auto;white-space:nowrap}.dh span{color:var(--dim);flex:1 1 auto;min-width:0}   /* 标题不参与收缩：窄屏下让后面的说明换行，标题不被挤成两行 */
.dx{flex:0 0 auto;align-self:center;background:none;border:0;color:var(--dim);font-size:18px;line-height:1;padding:2px 8px;cursor:pointer;border-radius:4px}.dx:hover{color:var(--fg);background:rgba(255,255,255,.08)}
.db{padding:2px 12px 8px;overflow-y:auto;min-height:0}.ds{padding:7px 0;border-bottom:1px solid var(--line)}.ds:last-child{border-bottom:0}
.dlg h4{margin:0 0 4px;font-size:12px;font-weight:600;display:flex;align-items:baseline;gap:2px 12px}
.dlg p{margin:2px 0 4px;line-height:1.5}
.fld{display:inline-flex;align-items:center;gap:4px;margin:0 16px 2px 0;white-space:nowrap}
.dlg input{font:inherit;font-size:12px;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:2px 6px}
.dlg input[type=number]{width:64px;text-align:right}.dlg input[type=time]{padding:1px 4px}
.dlg input:focus{outline:none;border-color:var(--accent)}.dlg input[type=checkbox]{accent-color:var(--accent);margin:0 4px 0 0;padding:0}
.dlg select{font:inherit;font-size:12px;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:2px 6px}.dlg select:focus{outline:none;border-color:var(--accent)}
.chk{display:inline-flex;align-items:center;font-weight:400;color:var(--fg);margin-right:14px}
.grp{display:flex;flex-wrap:wrap;gap:2px 20px;margin:2px 0 4px}.gwr{display:flex;align-items:center;gap:6px;white-space:nowrap}/* 设置对话框里"各分组的负载"：一组一行（组徽章 · 几把 key · 权重输入框 · 占比） */
.tj{display:block;width:100%;height:170px;margin-top:6px;padding:6px 8px;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:6px;font:12px/1.5 ui-monospace,Consolas,monospace;resize:vertical;tab-size:2}
.tj:focus{outline:none;border-color:var(--accent)}
.df{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--line);background:#171d27;border-radius:0 0 10px 10px}
.dmsg{flex:1 1 auto;min-width:0;max-height:60px;overflow:auto;color:var(--dim)}.dmsg.ok{color:var(--accent)}.dmsg.bad{color:var(--er)}
.dbtn{flex:0 0 auto;padding:3px 16px;border:1px solid var(--accent);border-radius:6px;background:var(--accent);color:#06201c;font:inherit;font-weight:600;cursor:pointer}.dbtn:hover{filter:brightness(1.08)}.dbtn:disabled{opacity:.6;cursor:default}
.dbtn.ghost{background:none;color:var(--fg);border-color:var(--line);font-weight:400}.dbtn.ghost:hover{border-color:var(--dim);filter:none}
.nc{max-width:300px;overflow:hidden;text-overflow:ellipsis}/* "会话"tab 的会话摘要那一格：摘要 + 备注 + ✎；备注太长省略，鼠标停上去看全文 */
.nb{margin-left:5px;padding:0 5px;border:1px solid var(--line);border-radius:5px;background:none;color:var(--dim);font:12px/15px ui-monospace,Consolas,monospace;cursor:pointer;vertical-align:1px}.nb:hover{color:var(--fg);border-color:var(--dim)}
.snt{margin-left:6px;color:var(--dim)}/* 会话备注："会话"tab 里跟在摘要后面 */
.sn{display:inline-block;max-width:150px;margin-left:6px;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom;color:var(--dim)}/* "调用"tab 里跟在摘要后面的备注 */
.ni{width:170px;max-width:100%;background:var(--bg);color:var(--fg);border:1px solid var(--accent);border-radius:6px;padding:1px 6px;font-family:inherit;font-size:12px}
.upq em{font-style:normal}.upq em.upd{color:var(--dim)}/* 官方额度：更新中…（灰） / 更新失败（红，沿用 .err） */
@media(max-width:720px){
  body{padding:5px 7px 12px}
  h1{font-size:13px}
  .stats{gap:1px 10px;font-size:11px}
  .tabs{overflow-x:auto;scrollbar-width:none}.bar{margin-bottom:4px}
  .tabs a{padding:3px 10px;white-space:nowrap}
  .live{gap:4px}
  .up,.up.wide,.side{flex:1 1 100%}
  .up,.side{padding:3px 8px}
  .uph,.srow{white-space:normal}
  .upq{gap:1px 6px}
  .qmeters{gap:1px 7px}
  .meter i{width:34px}
  h2 span,h3 span{font-size:11px}
  .u{--ch:max(180px,calc(100vh - 250px - var(--lh,190px) - var(--qh,60px)))}
  .ut{min-width:0}
  .wrap{-webkit-overflow-scrolling:touch}
  .tg{min-width:620px}
  th,td{padding:1px 4px}
  .ql{grid-template-columns:minmax(0,1fr)}
  .qi{display:flex;flex-wrap:wrap;height:auto;min-height:19px;white-space:normal;padding:2px 6px;column-gap:5px;row-gap:0}
  .qi .mn{flex:0 1 auto;min-width:0}
  .qe,.qt{margin-left:auto}
  .qs{flex:0 0 72px}
  .qpop{width:calc(100vw - 16px);max-height:60vh}
  .dlg{width:calc(100vw - 16px);max-height:calc(100vh - 20px)}
  .fld{margin-right:10px}
}
</style></head><body>
<div class="top"><div id="head">${p.head}</div><span id="err" class="err"></span></div>
<div class="bar"><nav id="tabs" class="tabs">${p.tabs}</nav><button type="button" id="gear" class="gear" title="设置：自动刷新、夜间规则、会话、路由配置" aria-haspopup="dialog">设置</button></div>
<div id="pane">${p.pane}</div>
<dialog id="dlg" class="dlg" aria-labelledby="dlgh">
<div class="dcard">
<div class="dh"><b id="dlgh">设置</b><span>保存后立即生效，不用重启代理（"模型上游"那一项除外）</span><button type="button" class="dx" id="dgx" aria-label="关闭">×</button></div>
<div class="db">
<section class="ds"><h4>页面</h4><label class="fld">自动刷新间隔 <input id="s_refresh" type="number" min="3" max="300" step="1"> 秒</label><span class="dim">3 ~ 300 秒</span></section>
<section class="ds"><h4>夜间规则 <label class="chk"><input id="s_night" type="checkbox">开启</label></h4>
<p class="dim">生效时段内不调用 New API：原本发往 New API 的请求改发 OpenCode，模型换成 <b id="s_nm"></b>。优先于下面的会话分流和"强制模型"；本来就走 OpenCode 的请求不受影响。</p>
<label class="fld">从 <input id="s_from" type="time" step="60"> 到 <input id="s_to" type="time" step="60"></label><span class="dim">含结尾那一分钟（北京时间）；"从"晚于"到"就是跨零点</span><span id="s_nstat" class="dim"></span></section>
<section class="ds"><h4>会话</h4><label class="chk"><input id="s_route" type="checkbox">按时段分流（高峰窗口内的新会话走 GLM）</label><label class="chk"><input id="s_force" type="checkbox">允许给会话强制模型</label><label class="fld">Flash 会话空闲 <input id="s_idle" type="number" min="0" max="1440" step="1"> 分钟后可转 GLM</label></section>
<section class="ds"><h4>New API 分组里的 key</h4><label class="fld">组内选 key 的策略 <select id="s_pick"><option value="random">随机</option><option value="sticky">最小时长</option></select></label><label class="fld">最小时长 <input id="s_hold" type="number" min="1" max="86400" step="1"> 秒</label><span class="dim">随机 = 每次按权重轮询；最小时长 = 一个组盯住一个 key 连续用满上面的时长才换下一个，它被限流时马上换。组与组之间照旧按组权重</span></section>
<section class="ds"><h4>New API 各分组的负载<span class="dim">组间权重 · 按比例分担</span></h4><div id="s_groups" class="grp"></div><span class="dim">权重填 0 或留空 = 不单设，按 1 算。保存后写回 key 池文件（keys.json）的 group_weights，key 本身不动，马上生效</span></section>
<section class="ds"><h4>路由配置（JSON）</h4><span class="dim">兜底链、熔断、重试、换 key 的次数、模型上游。只认这里列出来的项；某一项写成 null = 删掉它、回到默认值。保存时整份校验，不通过就不会写入。"模型上游"（model_upstreams）改了要重启代理才生效。</span><textarea id="s_json" class="tj" spellcheck="false" aria-label="路由配置（JSON）"></textarea></section>
</div>
<div class="df"><span id="s_msg" class="dmsg"></span><button type="button" class="dbtn ghost" id="dreset">还原</button><button type="button" class="dbtn" id="dsave">保存</button></div>
</div>
</dialog>
<div id="qpop" class="qpop" role="dialog" hidden></div>
<noscript><meta http-equiv="refresh" content="30"></noscript>
<script>window.__rb=${JSON.stringify(BUILD)};window.__ri=${REFRESH_S}</script>
${PAGE_JS}
</body></html>`;
}
function serveJsonPost(req, res, limit, handler) {    // 查询页面上的写操作（POST，JSON 请求体；口令和看页面是同一套）共用的开头：口令 → 只收 JSON → 大小上限 → 解析成一个对象交给 handler(o, answer)。返回 true = 已经回应
  if (!recentAllowed(req)) {
    if (!RECENT_USER || !RECENT_HASH) return false;   // 和页面一样：没配口令、又不是本机直连 = 不对外提供
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'www-authenticate': 'Basic realm="relay-retry-proxy", charset="UTF-8"' });
    res.end('需要用户名和口令（relay-proxy.config.json 里的 recent_page_user / recent_page_pass_sha256）');
    return true;
  }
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
const ROUTING_KEYS = ['fallbacks', 'fallback_error_pattern', 'fallback_cooldown_ms', 'fallback_probe_ms', 'retry_waits_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'key_error_pattern', 'model_upstreams'];   // "路由配置"里能改的配置项（白名单）。口令的哈希（recent_page_pass_sha256）、key 池 / 令牌文件的路径、日志路径、监听端口这些不在里面，页面既看不到也改不了；key_pick / key_hold_seconds 也不在（它们是表单上的两个控件，一项只留一个入口 —— 两边都有的话，文本域里那份会把下拉框选的盖掉）
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const restartNeeded = () => {                          // 配置文件里的 model_upstreams 和启动时读的那份不一样 = 有一份改动要重启代理才生效
  try { return JSON.stringify(JSON.parse(fs.readFileSync(cfgPath, 'utf8'))?.model_upstreams ?? null) !== START_UPSTREAMS; } catch { return false; }
};
function settingsInfo() {                              // 设置对话框里的那一份数据（GET ?settings=1；保存以后回的也是这一份）：前两块取内存里正在用的值，"路由配置"取配置文件里现在写的
  let c = {};
  try { c = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* 文件正被替换、或者写坏了：路由那一块先按空的显示，保存的时候会再读一次 */ }
  c = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  const routing = {};
  for (const k of ROUTING_KEYS) if (hasOwn(c, k)) routing[k] = c[k];
  return { refreshS: REFRESH_S, night: nightInfo(), session: { routing: ROUTER_ON, force: FORCE_ON, idleMinutes: SESSION_IDLE_MS / 60000 }, pool: { pick: KEY_PICK, holdSeconds: KEY_HOLD_MS / 1000 }, groups: groupInfo().list, groupsHtml: groupHtml(), routing, restartNeeded: restartNeeded(), file: path.basename(cfgPath), cli: HOT_KEYS.filter(k => hasOwn(cli, k)) };
}
function checkModelUpstreams(c) {                      // model_upstreams 这份配置重启以后起不起得来：启动时检查的那几项（见 makeUpstream 下面的启动循环）+ 每个 upstream 的连接池和 key 池真的建得出来（建完就丢，只是检查）
  const models = new Set();                            // + 兜底链不能跨 upstream + glm-5.4 不能离开主站（会话分流要求它在主站）。c = 合并以后的那份完整配置
  for (const [name, spec] of Object.entries(c.model_upstreams && typeof c.model_upstreams === 'object' ? c.model_upstreams : {})) {
    const why = s => Error('model_upstreams.' + name + '：' + s);
    if (name === primary.name || !/^[a-z0-9_-]+$/i.test(name)) throw why('名字只能用字母、数字、_ 和 -，也不能叫 ' + primary.name);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || (!spec.token_file && !spec.key_pool_file)) throw why('要带 token_file（或 key_pool_file）');
    if (!Array.isArray(spec.models) || !spec.models.length) throw why('models 至少要写一个模型');
    if (!spec.key_pool_file && (typeof spec.token_file !== 'string' || !spec.token_file.trim())) throw why('token_file 要是令牌文件的路径');
    let d = null;
    try { d = makeUpstream(name, spec.base_url, spec); } catch { throw why('base_url 不合法（要 http / https 的地址，不带账号、口令、查询参数）'); }
    try {
      const file = spec.key_pool_file || spec.token_file, text = fs.readFileSync(file, 'utf8').trim();
      makePool(d, spec.key_pool_file ? JSON.parse(text) : { group_weights: { a: 1 }, keys: [{ key: text, group: 'a', weight: 1 }] });   // 和 refreshPool 一样的读法；内容不合法的（JSON 坏了、没有 key、组名带 /）在这里抛出来
    } catch { throw why('key 池 / 令牌文件读不了或者内容不合法（' + (spec.key_pool_file || spec.token_file) + '）'); }
    d.agent.destroy();                                 // 只检查：建出来的连接池马上销毁
    for (const id of spec.models) { const m = canon(id); if (!m) throw why('models 里有空的模型名'); if (models.has(m)) throw why('模型 ' + m + ' 重复了（归一以后同名，比如 glm-5.4 和 glm-5.4[1m]）'); models.add(m); }
  }
  for (const [src, chain] of Object.entries(c.fallbacks || {})) {
    const cross = [src, ...[chain].flat()].find(id => models.has(canon(id)));
    if (cross) throw Error('兜底链 ' + src + ' 跨了模型上游：' + cross + ' 重启后会走专用上游，不能出现在兜底链上（也不能当链的起点）');
  }
  if (c.claude_session_routing && models.has(GLM)) throw Error('glm-5.4 被配到了专用上游：会话分流要求它走主站（New API）。去掉 model_upstreams 里的 glm-5.4，或者把关掉会话分流（claude_session_routing = false）');
}
function checkConfig(c) {                              // 一份完整的配置能不能用：热加载会检查的那几项 + model_upstreams 重启后的检查。只检查、不动任何全局状态；不合法就抛错（错误文字给页面看）
  const WHY = { 'fallback crosses model upstream': '兜底链跨了模型上游：链的起点或某一级的模型配了专用上游（model_upstreams）', 'invalid key_pick': 'key_pick 只能是 random 或 sticky', 'invalid key_hold_seconds': 'key_hold_seconds 要是 1 ~ 86400 之间的数（秒）', 'invalid claude_session_idle_minutes': 'claude_session_idle_minutes 要是 0 或者一个正数（分钟）' };   // computeHot 的英文报错 → 页面上看得懂的说法
  try { computeHot(c); } catch (e) { throw Error(e instanceof SyntaxError ? 'fallback_error_pattern / key_error_pattern 不是合法的正则表达式：' + e.message : '有一项不合法：' + (WHY[e.message] || e.message)); }
  recentCfg(c); persistCfg(c);
  const fb = c.fallbacks;
  if (fb !== undefined && (!fb || typeof fb !== 'object' || Array.isArray(fb))) throw Error('fallbacks 要是一个对象：{ "模型": ["兜底模型", …] }');
  for (const [k, v] of Object.entries(fb || {})) if (!(typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string')))) throw Error('fallbacks.' + k + ' 要是一个模型名，或者由模型名组成的数组');
  if (c.retry_waits_ms !== undefined && c.retry_waits_ms !== null && !(Array.isArray(c.retry_waits_ms) && c.retry_waits_ms.every(n => Number.isFinite(Number(n)) && Number(n) >= 0))) throw Error('retry_waits_ms 要是由非负的毫秒数组成的数组');
  if (c.model_upstreams !== undefined && c.model_upstreams !== null && (!c.model_upstreams || typeof c.model_upstreams !== 'object' || Array.isArray(c.model_upstreams))) throw Error('model_upstreams 要是一个对象：{ "opencode": { … } }');
  checkModelUpstreams(c);
}
async function writeFileAtomic(file, text) {          // 整份替换一个 JSON 文件（配置文件、key 池文件）：先写 .tmp，再改名（同一个目录 = 同一块盘，改名是一步到位的，任何时刻文件都是完整的一份）。
  const tmp = path.join(path.dirname(file), '.syncthing.' + path.basename(file) + '.tmp');   // 临时文件名以 .syncthing. 开头：这两个目录都在同步盘里，Syncthing 不会把这个只存在一瞬的文件同步出去
  fs.writeFileSync(tmp, text);
  for (let i = 0; ; i++) {                             // 别的程序正占着这个文件（编辑器、杀毒软件、同步盘的手刚放上去）就稍等再试，最多 3 秒
    try { await fs.promises.rename(tmp, file); return; } catch (e) {
      if (i >= 30) { try { fs.promises.unlink(tmp); } catch { /* 留着的 .tmp 也无害 */ } throw Error(path.basename(file) + ' 正被别的程序占用，写不进去（原文件没有动）'); }
      await sleep(100);
    }
  }
}
const writeConfig = text => writeFileAtomic(cfgPath, text);
// New API 各分组的负载 = key 池文件（keys.json）里的 group_weights（组间分流比例）。对话框里按组填；保存时只改写文件里的这一项，key 本身不碰、也永远不会出现在接口和页面里
function groupInfo() {                                 // key 池里现在有哪些组：各几把 key、组间权重（没配的按 1 算）、按权重占总流量多少。顺序同"分组负载"tab：先列配了权重的，再列其余的
  const { KEYS, GROUP_WEIGHTS, GROUP_NOTES, disabled } = primary.pool, list = new Map();
  for (const g of Object.keys(GROUP_WEIGHTS)) list.set(g, { group: g, weight: GROUP_WEIGHTS[g], keys: 0, note: GROUP_NOTES[g] || '' });
  for (const k of KEYS) { if (!list.has(k.group)) list.set(k.group, { group: k.group, weight: 0, keys: 0, note: GROUP_NOTES[k.group] || '' }); list.get(k.group).keys++; }
  const out = [...list.values()], total = out.reduce((n, g) => n + (g.weight > 0 ? g.weight : 1), 0);
  for (const g of out) g.share = total ? Math.round(1000 * (g.weight > 0 ? g.weight : 1) / total) / 10 : 0;
  return { list: out, disabled };
}
function groupHtml() {                                 // 对话框里"各分组的负载"那一块的 HTML（在代理这边拼：组名、备注都转义过；页面脚本只管放进去、再把输入框的值收上来）
  const { list, disabled } = groupInfo();
  if (!list.length) return '<span class="dim">key 池里还没有分组</span>';
  return list.map(g => `<div class="gr"><span class="g" style="background:${groupColor(g.group)}">${esc(g.group)}</span><span class="dim" title="${esc(g.note ? '备注：' + g.note : '这个组里的 key 数')}">${g.keys ? g.keys + ' 把 key' : '没有 key'}</span><label class="fld">权重 <input class="gw" data-g="${esc(g.group)}" type="number" min="0" max="1000" step="1" value="${g.weight || ''}" placeholder="1" aria-label="组 ${esc(g.group)} 的权重"></label><span class="dim">${g.share}%</span></div>`).join('') + (disabled.length ? `<div class="dim">已停用的组：${disabled.map(esc).join('、')}（在 key 池文件的 disabled_groups 里，这里的设置改不了它）</div>` : '');
}
async function saveGroupWeights(weights) {             // 把组间权重写回 key 池文件的 group_weights：别的一个字节不动（key、allow、停用的组、注释…），写之前先读回来核对。写完直接换进正在用的池子里（不重新加载：重新加载会清掉熔断和 sticky 盯住的 key）。返回真改了的组名
  const file = primary.spec.key_pool_file;
  if (typeof file !== 'string' || !file.trim()) throw Error('主上游用的不是 key 池文件（keys.json），没有分组可设');
  const st0 = fs.statSync(file), synced = primary.version === st0.mtimeMs + '/' + st0.size;   // synced = 内存里的池子就是按现在这个文件加载的（2 秒一次的巡检还没来得及加载更新的内容时不算）
  const raw = fs.readFileSync(file, 'utf8'), bom = raw.charCodeAt(0) === 0xfeff, text = bom ? raw.slice(1) : raw, eol = text.includes('\r\n') ? '\r\n' : '\n', tailNl = text.endsWith(eol) ? eol : '';
  const o = JSON.parse(text), before = { ...o }, was = { ...primary.pool.GROUP_WEIGHTS };
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw Error('key 池文件里不是一个 JSON 对象');
  o.group_weights = weights;
  const body = (bom ? '﻿' : '') + JSON.stringify(o, null, 2).replace(/\n/g, eol) + tailNl;   // 和 add_pool_key.mjs 一个写法：2 个空格缩进，保留 BOM / 换行符 / 结尾的换行
  const back = JSON.parse(bom ? body.slice(1) : body);
  for (const k of Object.keys(before)) if (k !== 'group_weights' && JSON.stringify(back[k]) !== JSON.stringify(before[k])) throw Error('key 池文件写之前核对没通过，没有写入');
  for (const k of Object.keys(back)) if (!hasOwn(before, k) && k !== 'group_weights') throw Error('key 池文件写之前核对没通过，没有写入');
  await writeFileAtomic(file, body);
  if (synced) { primary.pool.setWeights(back.group_weights || {}); primary.version = fs.statSync(file).mtimeMs + '/' + fs.statSync(file).size; }   // 巡检看到版本号对得上就不会重新加载
  return [...new Set([...Object.keys(was), ...Object.keys(weights)])].filter(g => (was[g] || 0) !== (weights[g] || 0));
}
let saving = Promise.resolve();                        // 保存串行化：两次保存撞在一起时排队，后一次在前一次写完的基础上合并
function saveSettings(p) {                             // 页面"设置"保存（串行）：合并进配置文件 → 整份校验 → 写文件 → 立刻热加载。返回 { changed, restart }；任何一步不通过都抛错（错误文字给页面看），配置文件和内存里的配置原样不动
  return (saving = saving.then(() => saveSettingsNow(p), () => saveSettingsNow(p)));
}
async function saveSettingsNow(p) {
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(p)) throw Error('请求格式不对：要是一个 JSON 对象');
  const prevText = fs.readFileSync(cfgPath, 'utf8'), next = JSON.parse(prevText);
  if (!isObj(next)) throw Error('配置文件里不是一个 JSON 对象');
  // 这几项文件里没写的时候代理用的默认值：要写的正好就是它 → 不用往文件里写（对话框每次保存都把整张表发过来，头一回保存才不会把一堆默认值写进配置文件）
  const DEFAULTS = { recent_refresh_s: 10, night_opencode_enabled: true, night_opencode_from: '23:00', night_opencode_to: '08:59', claude_session_routing: false, claude_session_force: true, claude_session_idle_minutes: 10, key_pick: 'random', key_hold_seconds: 300 };
  const touched = new Set();                            // 这次动过的项（表单和路由配置里都写了的只算一次；最后和原来的一比才是真改了的）
  const put = (k, v) => {                              // v === null = 删掉这一项（回到默认值）
    if (v === null) { if (hasOwn(next, k)) delete next[k]; }
    else if (!hasOwn(next, k) && v === DEFAULTS[k]) return;
    else next[k] = v;
    touched.add(k);
  };
  if (p.refreshS !== undefined) { if (!Number.isInteger(p.refreshS) || p.refreshS < 3 || p.refreshS > 300) throw Error('刷新间隔（refreshS）要是 3 ~ 300 之间的整数（秒）'); put('recent_refresh_s', p.refreshS); }
  if (p.night !== undefined) {
    if (!isObj(p.night)) throw Error('night 要是一个对象：{ "enabled": true, "from": "23:00", "to": "08:59" }');
    if (p.night.enabled !== undefined) { if (typeof p.night.enabled !== 'boolean') throw Error('夜间规则的开关（night.enabled）要是 true 或 false'); put('night_opencode_enabled', p.night.enabled); }
    for (const k of ['from', 'to']) if (p.night[k] !== undefined) { const v = String(p.night[k]).trim(); if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) throw Error('时间（night.' + k + '）要写成 HH:MM，如 23:00'); put('night_opencode_' + k, v); }
  }
  if (p.session !== undefined) {
    if (!isObj(p.session)) throw Error('session 要是一个对象：{ "routing": true, "force": true, "idleMinutes": 10 }');
    for (const [k, key] of [['routing', 'claude_session_routing'], ['force', 'claude_session_force']]) if (p.session[k] !== undefined) { if (typeof p.session[k] !== 'boolean') throw Error('session.' + k + ' 要是 true 或 false'); put(key, p.session[k]); }
    if (p.session.idleMinutes !== undefined) { if (!Number.isInteger(p.session.idleMinutes) || p.session.idleMinutes < 0 || p.session.idleMinutes > 1440) throw Error('空闲分钟数（session.idleMinutes）要是 0 ~ 1440 之间的整数'); put('claude_session_idle_minutes', p.session.idleMinutes); }
  }
  if (p.pool !== undefined) {                          // New API 分组里选 key 的策略（见 makePool 的 pickSticky）
    if (!isObj(p.pool)) throw Error('pool 要是一个对象：{ "pick": "random" 或 "sticky", "holdSeconds": 300 }');
    if (p.pool.pick !== undefined) { if (p.pool.pick !== 'random' && p.pool.pick !== 'sticky') throw Error('选 key 的策略（pool.pick）只能是 random（随机）或 sticky（最小时长）'); put('key_pick', p.pool.pick); }
    if (p.pool.holdSeconds !== undefined) { if (!Number.isInteger(p.pool.holdSeconds) || p.pool.holdSeconds < 1 || p.pool.holdSeconds > 86400) throw Error('最小时长（pool.holdSeconds）要是 1 ~ 86400 之间的整数（秒）'); put('key_hold_seconds', p.pool.holdSeconds); }
  }
  let weights = null;                                   // New API 各分组的组间权重（写进 key 池文件，见 saveGroupWeights）：{ 组: 权重 }，0 = 不单设（按 1 算）
  if (p.groups !== undefined) {
    const known = groupInfo().list.map(g => g.group), off = primary.pool.disabled;
    if (!isObj(p.groups) || !isObj(p.groups.weights)) throw Error('groups 要是一个对象：{ "weights": { "a": 2, "b": 4 } }');
    weights = { ...primary.pool.GROUP_WEIGHTS };
    for (const [g, w] of Object.entries(p.groups.weights)) {
      if (off.includes(g)) throw Error('组 ' + g + ' 是停用的，改不了它的权重');
      if (!known.includes(g)) throw Error('key 池里没有叫 ' + g + ' 的分组（现在有：' + (known.join('、') || '没有') + '）');
      if (!Number.isInteger(w) || w < 0 || w > 1000) throw Error('组 ' + g + ' 的权重要是 0 ~ 1000 的整数（0 = 不单设，按 1 算）');
      if (w > 0) weights[g] = w; else delete weights[g];
    }
  }
  if (p.routing !== undefined) {
    if (!isObj(p.routing)) throw Error('routing（路由配置）要是一个 JSON 对象（{ … }）');
    for (const [k, v] of Object.entries(p.routing)) { if (!ROUTING_KEYS.includes(k)) throw Error('路由配置里不认识这一项：' + k + '（只能改 ' + ROUTING_KEYS.join('、') + '）'); put(k, v === undefined ? null : v); }
  }
  const orig = JSON.parse(prevText), changed = [...touched].filter(k => JSON.stringify(next[k]) !== JSON.stringify(orig[k]));   // 真改了的项（动过、但和原来一样的、或者把没有的一项"删"掉的，不算）
  const blocked = changed.filter(k => hasOwn(cli, k));
  if (blocked.length) throw Error('这几项被启动参数覆盖着，页面上改不了：' + blocked.join('、'));
  if (changed.length) {                                 // 配置文件：整份校验 → 写 → 立刻热加载。上面的检查都做完了才走到这儿，校验不通过时文件一个字节都不动
    const check = { ...next };                          // 校验的是"热加载会看到的那份"：命令行覆盖项照样套上（和 hotReload 一样），但不写进文件
    for (const k of HOT_KEYS) if (hasOwn(cli, k)) check[k] = cli[k];
    checkConfig(check);
    await writeConfig(JSON.stringify(next, null, 2) + '\n');   // 两个空格缩进、结尾一个换行、UTF-8 不带 BOM（和手工维护的配置文件同一个样子）
    cfgMtime = 0;                                        // 不靠修改时间判断了：下一次一定重新读
    if (!hotReload()) { await writeConfig(prevText); cfgMtime = 0; hotReload(); throw Error('写进去以后热加载没有通过检查，已经改回原来的配置'); }
    log(`设置已保存（查询页面）：${changed.map(k => next[k] === undefined ? k + '（删掉）' : k + ' = ' + (typeof next[k] === 'object' && next[k] !== null ? '…' : JSON.stringify(next[k]))).join('，')}${restartNeeded() ? '；model_upstreams 要重启代理才生效' : ''}`);
  }
  if (weights) {                                        // 各分组的权重：另一个文件（key 池），放在配置文件写完以后 —— 它写不成时报错里说明其余设置的情况
    const gs = await saveGroupWeights(weights).catch(e => { throw Error('其余设置' + (changed.length ? '已经保存，' : '没有要改的，') + '各分组的权重没存上：' + e.message); });
    if (gs.length) { changed.push(...gs.map(g => 'group_weights.' + g)); log(`设置已保存（查询页面）：各分组的权重 ${gs.map(g => g + ' = ' + (weights[g] || 1) + (weights[g] ? '' : '（不单设，按 1 算）')).join('，')}`); }
  }
  const restart = restartNeeded() ? ['model_upstreams'] : [];   // model_upstreams 是启动时才读的：文件里的和启动时读的不一样 = 有一份改动还没生效（可能不是这一次改的）
  return { changed, restart };
}
function serveWrite(req, res) {                       // 查询页面上的三个写操作：POST /__relay_proxy_recent?force=1（强制模型，2026-12-16f）| ?note=1（会话备注，2026-12-16h）| ?settings=1（设置，2026-12-16h）。返回 true = 已经回应
  const kind = (/[?&](force|note|settings)=1(?:&|$)/.exec(req.url) || [])[1];
  return serveJsonPost(req, res, kind === 'settings' ? 65536 : 4096, (o, answer) => {
    const id = o && typeof o.session === 'string' ? o.session.trim().toLowerCase() : '', raw = o ? o.model : undefined;
    if (kind === 'note') {                             // {"session":"<12 位会话摘要>","note":"<备注，最长 40 个字符；空字符串 = 删除>"}
      if (!/^[\da-f]{12}$/.test(id)) return answer(400, { ok: false, error: '请求格式不对：要 {"session":"<12 位会话摘要>","note":"<备注>"}' });
      if (typeof o.note !== 'string') return answer(400, { ok: false, error: '要带 note（文字；空字符串 = 删除）' });
      if (String(o.note || '').trim().length > NOTE_LEN) return answer(400, { ok: false, error: `备注最长 ${NOTE_LEN} 个字符` });
      const text = noteText(o.note || ''), was = notes.get(id)?.text || '';
      if (!text && !was) return answer(200, { ok: true, session: id, note: '' });   // 本来就没有备注：删除等于什么都没做
      if (text && !forceEntryOf(id)[1]?.stats) return answer(404, { ok: false, error: '没有这个会话' });   // 备注是写给会话的：会话不在了还能删，不能新建
      setNote(id, text);
      if (was !== text) log(`会话 ${id} ${text ? `备注：${text}` : '删除备注'}`);
      return answer(200, { ok: true, session: id, note: text });
    }
    if (kind === 'settings') {                         // { refreshS?, night?, session?, routing? }（见 saveSettings）：校验、写文件、热加载都在那里，这里只负责回应
      saveSettings(o).then(r => answer(200, { ok: true, ...r, settings: settingsInfo() }), e => answer(e.code ? 500 : 400, { ok: false, error: e.message }));
      return;
    }
    // 强制模型：{"session":"<12 位会话摘要>","model":"<模型名，空字符串 = 取消>"}
    if (!/^[\da-f]{12}$/.test(id)) return answer(400, { ok: false, error: '请求格式不对：要 {"session":"<12 位会话摘要>","model":"<模型名，空字符串 = 取消>"}' });
    if (!FORCE_ON) return answer(409, { ok: false, error: '强制模型在配置里关着（claude_session_force = false）' });
    const [, entry] = forceEntryOf(id);
    if (!entry || !entry.stats) return answer(404, { ok: false, error: '没有这个会话' });
    if (typeof raw !== 'string') return answer(400, { ok: false, error: '要带 model（空字符串 = 取消）' });
    const list = forceModelList().slice(0, FORCE_LIST_MAX), pick = raw ? list.find(m => m.as === raw) || list.find(m => m.model === canon(raw)) : null;   // 空字符串 = 取消
    if (raw && !pick) return answer(400, { ok: false, error: '这个模型不在可选范围里' });
    if (pick) entry.force = { model: pick.model, as: pick.as, at: Date.now() }; else delete entry.force;
    PERSIST.dirty = true;
    log(pick ? `会话 ${id} 强制模型 ${pick.as}${pick.as !== pick.model ? `（归一后 ${pick.model}）` : ''}` : `会话 ${id} 取消强制模型`);
    answer(200, { ok: true, session: id, model: pick ? pick.model : '', as: pick ? pick.as : '', at: entry.force ? entry.force.at : 0 });
  });
}
function serveRecent(req, res) {                        // 返回 true = 这个请求已经由本函数回应；false = 不归这里管，照常转给中转
  if (!recentAllowed(req)) {
    if (!RECENT_USER || !RECENT_HASH) return false;   // 没配口令又不是本机直连：不对外提供
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'www-authenticate': 'Basic realm="relay-retry-proxy", charset="UTF-8"' });
    res.end('需要用户名和口令（relay-proxy.config.json 里的 recent_page_user / recent_page_pass_sha256）');
    return true;
  }
  if (/[?&]save=1(?:&|$)/.test(req.url)) {              // 立刻存一份（发布 / 重启前用）。只认本机直连：经入口进来的即使带着口令也不能触发
    if (!isLocalHost(req)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('save 只接受本机直连'); return true; }
    const r = savePersist('save=1');                   // 200 = 存好了；409 = 没开落盘（或这次没东西可存）；500 = 写失败
    res.writeHead(r.ok ? 200 : r.why === 'off' || r.why === 'skipped' ? 409 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
    res.end(JSON.stringify(r));
    return true;
  }
  if (/[?&]settings=1(?:&|$)/.test(req.url)) {         // 设置对话框里的那一份数据（2026-12-16h）。先看一眼配置文件有没有被手工改过（热加载最多晚 2 秒），免得对话框里显示的还是旧的
    hotReload();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
    res.end(JSON.stringify(settingsInfo()));
    return true;
  }
  const q = req.url, json = /[?&]json=1/.test(q), ajax = !json && /[?&]ajax=1/.test(q), d = recentData(), tab = tabOf((/[?&]tab=(\w*)\b/.exec(q) || [])[1]);   // 页面分四个 tab，tab 放在网址里
  const fl = forceModelList();
  if (json || tab === 'sessions') { d.sessions = sessionList(fl); d.forceModels = fl.slice(0, FORCE_LIST_MAX); }   // 会话 tab / JSON：带上"强制模型"（forceModels = 可选的模型和各自的走法，2026-12-16f）和会话备注（note）
  d.notes = noteMap(d);                                 // 有备注的会话：会话摘要 → 文字（2026-12-16h；"会话"tab、"调用"tab 和整份 JSON 里带着）
  res.writeHead(200, { 'content-type': json || ajax ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-relay-proxy': BUILD });
  res.end(json ? JSON.stringify(d) : ajax ? JSON.stringify({ tab, build: BUILD, refreshS: REFRESH_S, notes: d.notes, ...pageParts(d, tab) }) : recentHtml(d, tab));   // ?json=1 = 数据；?ajax=1 = 页面脚本用的三段 HTML + 当前 build（换版重载用）；其它 = 整页
  return true;
}
// 经正向代理到达时请求行是绝对 URL（GET http://127.0.0.1:6015/path?q），归一成路径形式再比对/转发
function targetPath(url) {
  if (url.startsWith('/') || url === '*') return url;
  try { const u = new URL(url); return (u.pathname || '/') + u.search; } catch { return url; }
}

const server = http.createServer((clientReq, clientRes) => {
  clientReq.url = targetPath(clientReq.url);
  // 健康检查只回答"本机直连"的请求（Host 是 127.0.0.1 / localhost）：经 frp 入口进来时 Host 会被改成上游域名，
  // 这些请求照常转发给中转，不会把进程信息暴露到公网
  if (clientReq.method === 'GET' && clientReq.url === '/__relay_proxy_health' && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(clientReq.headers.host || '').trim())) {
    clientRes.writeHead(200, { 'content-type': 'application/json' });
    const { GROUP_WEIGHTS, GROUP_NOTES, keysOpenNow, allow: ALLOW } = primary.pool;
    const usage = usageData(Date.now());
    clientRes.end(JSON.stringify({ ok: true, build: BUILD, upstream: UP.origin, upstreams: usage.upstreams.map((u, i) => ({ ...u, keys: upstreams[i].pool.keysOpenNow() })), sessionRouting: { enabled: !!selectSession, idleMinutes: SESSION_IDLE_MS / 60000, peak: peakHours(Date.now()), force: FORCE_ON, forced: [...sessions.values()].filter(e => e.force).length }, refreshS: REFRESH_S, night: nightInfo(), modelUpstreams: Object.fromEntries([...routes].map(([id, dest]) => [id, dest.name])), port: PORT, maxConcurrent: Number.isFinite(MAXC) ? MAXC : 'unlimited', inFlight, queued, fallbacks: FALLBACKS, fallbackOpen: fbOpenNow(), recent: { max: RECENT_MAX, count: RECENT.length }, usage: { hours: usage.hours, step_min: usage.step_min, calls: usage.total, failed: usage.failed }, quota: { calls: usage.quota.total, combos: usage.quota.rows.length }, gzip: { level: GZIP_LEVEL, minBytes: GZIP_MIN, pausedUntil: primary.gzipUntil > Date.now() ? new Date(primary.gzipUntil).toISOString() : null }, stream: { on: STREAM, pausedUntil: primary.streamUntil > Date.now() ? new Date(primary.streamUntil).toISOString() : null }, keyPool: { file: cfg.key_pool_file || null, groupWeights: GROUP_WEIGHTS, groupNotes: GROUP_NOTES, keys: keysOpenNow(), allowCount: ALLOW.length, pick: KEY_PICK, holdSeconds: KEY_HOLD_MS / 1000, sticky: KEY_PICK === 'sticky' ? primary.pool.holds() : {} }, persist: persistInfo(), pid: process.pid, started: START.toISOString() }));
    return;
  }
  if (clientReq.method === 'GET' && /^\/__relay_proxy_recent(\?.*)?$/.test(clientReq.url) && serveRecent(clientReq, clientRes)) return;
  if (clientReq.method === 'POST' && /^\/__relay_proxy_recent\?(?:force|note|settings)=1$/.test(clientReq.url) && serveWrite(clientReq, clientRes)) return;   // 强制模型（2026-12-16f）
  const sid = clientReq.headers['x-claude-code-session-id'];
  const session = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sid || '') ? sha256(sid.toLowerCase()) : '';
  clientReq.trace = { session, t0: Date.now(), model: '', via: '', key: '', group: '', switches: 0, reason: '', served: 0, emg: 0, bytes: 0, gzBytes: 0, readMs: 0 };   // 查询页面的原始记录，handle 里往里填
  const controller = new AbortController();
  clientReq.relaySignal = controller.signal;
  clientRes.once('close', () => {
    if (!clientRes.writableEnded) controller.abort();
    noteRecent(clientReq.trace, clientRes);
  });                                    // 响应结束或连接断开时收进最近记录
  const live = streamable(clientReq) ? new StreamBody(clientReq) : null;    // 要 gzip 的大请求：不等收完就开始往上游发（readMs 由 StreamBody 收完时填）
  (live ? Promise.resolve(live) : readReq(clientReq))
    .then(body => { if (!live) clientReq.trace.readMs = Date.now() - clientReq.trace.t0; return handle(clientReq, clientRes, body).catch(e => emergencyForward(clientReq, clientRes, body, e)); })
    .catch(e => {
      log('handler 异常 ' + (e.stack || e.message));
      try { if (!clientRes.headersSent) { clientRes.writeHead(500); clientRes.end('relay-retry-proxy internal error'); } else clientRes.destroy(); } catch { }
    });
});
// 长回合流式响应可能远超默认 300s，全部关掉服务端超时
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.timeout = 0;
server.keepAliveTimeout = 125000;                     // 比 frpc 那头（Go 的 ReverseProxy，空闲连接默认 90 秒就关）长：让对端先关，避免两边同时关、正好撞上一个新请求

loadPersist();                                         // 先把上次存的统计读回来，再开始接请求
server.listen(PORT, HOST, () => { persistOwn = true; log(`relay-retry-proxy 启动 http://${HOST}:${PORT} → ${UP.origin} maxConcurrent=${MAXC} keys=${primary.pool.KEYS.length} pid=${process.pid} build=${BUILD}`); });
server.on('error', e => {
  // 端口已被占用：多半是另一个实例已在运行，本实例安静退出（2026-12-02 日志里那条 EADDRINUSE 堆栈就是重复启动）
  if (e.code === 'EADDRINUSE') { log(`端口 ${HOST}:${PORT} 已被占用，本实例(pid=${process.pid})退出`); process.exit(0); }
  log('server error ' + (e.stack || e.message));
  process.exit(1);
});
process.on('uncaughtException', e => log('uncaughtException ' + (e.stack || e.message)));
// 退出前把统计存下来（配了 persist_file 才有事做）：Ctrl+C / SIGTERM 先走一遍 exit；Windows 上任务被强制结束时收不到信号，
// 靠的是定时落盘（最多丢 persist_interval_s 秒）和发布脚本切换前调一次 ?save=1
process.on('exit', () => {
  // 这一行日志不经过 log()：log() 会把待写内容交给异步写盘，进程马上就退了，等不到。这里直接同步追加
  const r = savePersist('退出', true, true), line = r.ok ? `统计已落盘（退出）：${r.bytes} 字节` : r.why !== 'skipped' && r.why !== 'off' ? `统计落盘失败（退出）：${r.why}` : '';
  if (logPending || line) { try { fs.appendFileSync(logFile, (line ? new Date().toISOString() + ' ' + line + '\n' : '') + logPending); } catch { /* 退出时日志写不进去就算了 */ } }
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
