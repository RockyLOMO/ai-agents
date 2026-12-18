# relay-retry-proxy：新 key 与 key 池

key 池文件是 `D:\home\.envKeys\relay-retry\keys.json`（明文 key，Syncthing 同步到 AnZhi-PC，保存后 2 秒内热加载，从本机保存到线上生效约 1 分钟）。
完整的 key 清单和历史在 `D:\projs\ai-agents\relay-hub\private\relay-retry-key-pool.md`（含明文，只在本机）。**任何脚本、聊天输出、日志、健康检查里都不要出现 key 本身，只用"序号(末 4 位)"。**

## 入池的门槛（用户 2026-12-08 定的）

> 「这 4 个 key 你需要去验证下 minimax-m4、glm5.4 是否可用，不能用剔除掉」
> 「…看下 minimax-m4 和 glm5.4 是否可用，如果可用也加到 group b 里」

**minimax-m4 和 glm-5.4 直连中转都能用，才加进池子；否则不加，记到"没有入池的"里并告诉用户原因。** 先例：…wZ9n（vip 分组）minimax-m4 能用、glm-5.4 是 503，没加；…o0DB 在 12-11 两个都是 403，没加。

**例外（用户 2026-12-14 定的先例）**：主力模型**中转本身已经不提供**了——池里所有 key 的 `/v1/models` 清单里都没有它、请求一律 503「分组下没有渠道」——就不拿它卡新 key；只要新 key 在其余链上模型上和池里的 key 表现一致（拿 `tools\key-probe.mjs` 同时对照），就可以加。…o0DB 是这么入池的：minimax-m4 是 503，但池里 9 把 key 也都是；glm-5.4、kimi-k3、glm-5.3-flash 都 200。**这种时候先问用户一句**（当时问的是「minimax-m4 这一项过不了门槛，这把 key 怎么处理」，选的是「入池，开 e 组」），不要自己放宽。12-14 的现状：中转对所有 key 都不提供 minimax-m4 了，所以这条例外现在对所有新 key 都适用。

为什么不能"先加进去再说"：池子按组权重平滑加权轮询，一个对主力模型不能用的 key 会固定分到一份流量（权重组里权重 4 大约是五分之一）。现在代理认得「令牌无权访问模型」的 403 会换 key，但轮到它的那个请求要白传一次请求体，每 30 分钟每个模型都会来一次；在 build `2026-12-11c` 之前这种 403 是原样交回客户端的。

## 验证一个新 key

```powershell
# key 写进一个临时文件（%TEMP%\ai\<日期>\<任务>\ 下），不要放在命令行里；用完删掉。
# key 已经在汇总文档里的话（比如复测以前给过的），用 extract_key.mjs 按末 4 位取出来写文件，不用再抄一遍：
node D:\projs\ai-agents\.ai-agents\relay-hub\scripts\extract_key.mjs <末4位> <key文件> [期望长度] [期望开头（sk- 之后的前几个字符）]
node D:\projs\ai-agents\.ai-agents\relay-hub\scripts\newkey_probe.mjs <key文件>
```

直连中转本体（`https://new-api.gaojihealth.cn`，不经代理——经代理会被兜底掩盖 key 自己的问题），输出里只有末 4 位：

1. `GET /v1/models`：令牌能用的模型清单；对照兜底链上的模型（minimax-m4、glm-5.4、glm-5.3-flash、MiniMax-M3.1-Flash、kimi-k3）在不在清单里。
2. 每个链上模型发一个最小的 `/v1/messages`：200 才算能用。403 `This token has no access to model X` = 令牌没开这个模型；503 `No available channel for model X under group Y` = 这个 key 的中转分组没有这个模型（或上游通道下线，报文里的 Y 就是它的中转分组）。
3. 发一个不存在的模型名，从中转的报文里读出这个 key 的中转分组（令牌限定了模型范围时读不到，也是 403）。

minimax-m4 那一列"时通时不通"是正常的（额度随机拒），多试几次再下结论。

**判定**：两个都 200 → 入池。否则告诉用户它实际能用的模型，由用户决定（去中转站给这个令牌开模型，或者换一个 key）。如果是上面说的"中转本身不提供 minimax-m4"，按那条例外处理（先问用户）。

**同时和池里的 key 对照**（`node D:\relay-dashboard\tools\key-probe.mjs --keys <清单文件> --model <模型> --rounds 3 --sequential`，清单文件是 `[{key, group, label}]`，把新 key 一起放进去；输出很长，重定向到文件再看前面十几行）：新 key 的 `/v1/models` 清单、各个模型上的成败，和池里的 key 是不是一样。新 key 单独失败是它的问题，大家一起失败是中转的问题。

## …o0DB（12-11 没加，12-14 入池：#10、e 组、备注 czc）

用户原话（12-11）：「group a 备注 rocky / b 备注 hxj / c 备注 mse / d 备注 zy / e 备注 czc 新增 key …o0DB」。

- **12-11**：令牌只开了 4 个模型（glm-5.2、glm-5.1、minimax-m3、doubao-seed-2.0-code），链上 5 个全是 403，中转分组 `default` → 按门槛没加。
- **12-14 11:38**（「这个key 再试下 group e czc」）：分组变成了 `huyi`，模型范围还是那 4 个 → 还是 403，没加，告诉用户要去中转站放开「模型范围」。
- **12-14 11:41**（「再试下 中转站哪里调整了」）：清单 12 个，glm-5.4 / kimi-k3 / glm-5.3-flash 都 200；minimax-m4 是 503「huyi 下没有渠道」。和池里 9 把 key 对照：所有 key 的清单里都没有 minimax-m4。问过用户，选「入池，开 e 组」→ `add_pool_key.mjs key.txt e 4 czc`，热加载生效，落点实测 30 个请求里 #10 接了 6 个。
- 教训：**令牌的问题要在中转站那边改**（模型范围、分组），代理这边改不了；用户说"再试"之前多半是去改了，重测就是。

## 改 keys.json

格式（2 空格缩进的 JSON；`_comment` 是给人看的说明）：

```json
{
  "group_weights": { "a": 2, "b": 4, "c": 4, "d": 4 },
  "group_notes": { "a": "rocky", "b": "hxj", "c": "mse", "d": "zy" },
  "keys": [ { "key": "sk-…", "group": "a" }, { "key": "sk-…", "group": "b", "weight": 4 } ],
  "allow": []
}
```

- `group_weights`：组间比例（平滑加权轮询）；没写的组按 1 算；`2026-12-17g` 起显式写 `0` 表示「暂停分配（0% 流量）」，仍显示在「分组负载」和「设置」里，但不参与选 key、不发后台 probing、也不算全池耗尽（留空 / `null` 才从 `group_weights` 删掉并回到按 `1` 算）。**同步注意**：`keys.json` 走 Syncthing，AnZhi-PC 还在跑 `17f`（把 `0` 当 `1`）前勿将停用 `d` 组移到 `group_weights.d = 0`，需等 `17g` 上线后再移出 `disabled_groups`。只改组间权重的话，2026-12-16h 起（2026-12-16 23:44 已上线）也可以在查询页面「设置」对话框的「New API 各分组的负载」里改：只写回文件里的这一项，马上生效，而且不重新加载池子（下面"热加载会清空熔断"对它不适用）；加减 key 或修改 `disabled_groups` 仍直接改文件。
- `group_notes`：组的备注，组名 → 文字，最长 20 个字；只用于显示（分组表、用量图的图例、组徽章的 title），不参与选 key；没有 key 的组不出现在页面上。加备注用 `node scripts\add_group_notes.mjs a=rocky b=hxj`（只动这一项，其余一字不改，不打印 key）。
- `keys[].group` / `keys[].weight`：所属组、组内权重（同组都没写就随机）。**新 key 追加在末尾，已有 key 的顺序不要动**——日志、响应头、页面上的序号就是数组下标。
- **加 key 用脚本，不要手工改**：`node scripts\add_pool_key.mjs <key 文件> <组> [组权重，默认 4] [备注]`。它把 key 追加到 `keys` 末尾，组还没有权重才写权重、给了备注且组还没有备注才写备注，其余一字不动；写之前自己再解析一遍，核对原有的 key、`allow`、各组的权重和备注都没变，不对就中止。想先试跑：环境变量 `RELAY_KEYS_FILE` 指到一份副本。key 文件用 `extract_key.mjs` 从汇总文档里取（已经记在文档里的 key），或者自己写进 `%TEMP%\ai\<日期>\<任务>\` 下的一个文件；用完删掉，别留在 RAM 盘上。
- 加完代理会在后台去问这个 key 的中转分组和模型清单（几秒），"分组与权重"里就能看到；原来的 key 不用重问。
- `allow`：额外接受的客户端凭证（能进来，由池子代出 key，本身不参与分担）。

改完怎么确认（约 1 分钟后）：AnZhi-PC 上健康检查的 `keyPool.groupWeights` / `keyPool.groupNotes` / `keyPool.keys`，或日志里「key 池已加载（热加载）：N 个 key —— …；组权重 …；组备注 …」一行，或查询页面的"分组与权重"。

注意：**热加载会清空所有熔断状态**（之后每个 key × 模型会被重新各试一次，那几分钟里个别请求慢几秒）。解析失败时代理沿用旧的 key 并在日志里写「key 池文件解析失败」。

## 改完要同步更新的文档

- `D:\relay-dashboard\README.md`：「key 池」一节的格式示例和「当前池」一行。
- `D:\projs\ai-agents\relay-hub\private\relay-retry-key-pool.md`：第 1（现状）、2（每个 key）、9（时间线）、10（变更记录）节。
- `C:\Users\Xsy\.agents\installed-tools.json` 里 `relay-retry-proxy-keys` 的备注（只记路径和摘要，不记 key）。改这个文件是整段文本替换：新加的文字里不能有裸的双引号和反斜杠，写完 `ConvertFrom-Json` 验证。
- `scripts\verify_page.mjs` 里写死的线上池子：`NOTES`（组备注）、key 的个数（`keyColors.length`）、组的颜色。加组、加 key 之后要改，不然上线后的检查会报 FAIL。
- `scripts\mirror_local.mjs` 里照搬的线上池子样子（9 把假 key：a 5 / b 2 / c 1 / e 1，权重 2 : 4 : 4 : 4，停用的 d）：和上面一样，池子的形状变了要同步改，改完四个变体各跑一遍（应各 46 项 ALL PASS）。
- 预览用的 `scripts\preview_setup.ps1` 是 9 个假 key、4 个组（带组备注 e=czc 是 `preview_shot.ps1` 加的），和生产不一定同步；只是看排版用的。
