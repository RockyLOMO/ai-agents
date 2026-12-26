# 共享技能维护

- 仅在 `D:\projs\ai-agents\agents\skills\` 新增、修改或删除共享技能，随后不带参数运行 `D:\projs\ai-agents\agents\sync.bat`。`--rules-only` 只分发规则和按需文档，跳过技能。
- 同名技能整目录以主库为准，允许额外技能的客户端也遵守此规则。保留内置技能和客户端元数据。
- 用户技能清单须与主库一致，除非客户端规则明确允许额外名称。Claude Code 可保留主库没有的用户技能。
