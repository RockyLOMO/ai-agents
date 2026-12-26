# Shared skill maintenance

- Add, edit or remove shared skills only in `D:\projs\ai-agents\agents\skills\`. Then run `D:\projs\ai-agents\agents\sync.bat` without arguments. The `--rules-only` mode distributes rules and guides but skips skills.
- The master controls the entire directory of every matching skill, including on clients that allow extras. Preserve built-in skills and client metadata.
- User skill sets must match the master unless client rules explicitly allow extra names. Claude Code may keep user skills absent from the master.
