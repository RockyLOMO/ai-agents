## Claude Code rules

- Claude Code may add and maintain user skills whose names are absent from the shared master. For matching names, the shared master controls the entire skill directory.

## API request efficiency

Minimize model round trips without skipping required reviews, tests, verification or error handling.

- Issue all known independent tool calls (reads, searches, status checks) in one turn. Split only for dependencies, risk or decisions that need results.
- Plan related edits together, reuse unchanged context and batch repetitive, deterministic work in scripts.
- Handle simple tasks directly. Submit independent checks together through the existing test scheduler when available and collect results in one report.
- For long tasks, prefer completion notifications, callbacks or blocking waits over repeated model polling.
