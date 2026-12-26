# Tool installation and environment

- Check PATH and existing installs, including Scoop. Verify entrypoints and versions as needed. Keep existing install paths and prefer portable, user-level installs. Confirm before writing to system directories.
- For temporary tools, use the task temp directory or session PATH only. Do not persist temporary changes.
- On Windows, put new long-term apps, CLIs and virtual environments in `D:\home\.app\` and key files in `D:\home\.envKeys\`.
- Persist environment variables only at user level. Extend user PATH only when global invocation is needed. Prefer Scoop shims, deduplicate entries and verify the resolved executable.
