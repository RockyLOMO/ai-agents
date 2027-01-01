---
name: relay-proxy-deploy-needs-notice
description: relay-retry-proxy 的改动只做到本机（母本 + 套件 + builds 快照 + .ai-agents 文档）；发布到 AnZhi-PC 线上要等用户通知；本地测试环境随便用
metadata:
  node_type: memory
  type: feedback
  originSessionId: a4e5e717-3c85-40d7-8a1b-ed28e2070957
  modified: 2026-12-16T03:44:48.028Z
---

relay-retry-proxy 的任何改动先只落在本机：改开发母本 `D:\projs\ai-agents\relay-dashboard\relay-retry-proxy.mjs`、跑套件、存 `D:\projs\ai-agents\.ai-agents\relay-dashboard\builds\` 快照、更新 `.ai-agents` 里的文档。**发布到 AnZhi-PC 线上（暂存 `.mjs.new`、彩排、切换）要等用户通知**；本地测试环境（本地代理副本、假上游、`mock_chain.mjs`）可以随意用。

**Why:** 用户 2026-12-16 原话「生产部署环境发布等我通知，本地测试环境可以随意」。入口 `https://rh.1gh.net`（与共用同一 relay-hub 后端的隧道入口）是全组共用的，重启会打断在途请求，发布时机由用户定。

**How to apply:** 改开发母本 `D:\projs\ai-agents\relay-dashboard\relay-retry-proxy.mjs`，跑套件，存 `.ai-agents\relay-dashboard\builds\` 快照。线上文件只在 AnZhi-PC 的 `D:\relay-dashboard`（与 `D:\rx-mimic` 同级，不在 Syncthing 里）。不要自己 scp `.mjs.new`、不要 ssh 上去彩排或切换，等用户说发布。交接写在 `D:\projs\ai-agents\.ai-agents\handoff.md`。线上只读检查可以直接做。
