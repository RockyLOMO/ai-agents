# Java performance

Apply these checks to Java thread pools, concurrent scheduling, network I/O and protocol handling.

- Balance latency, throughput and memory. Minimize allocations, copies, lock contention, context switches and blocking on hot paths.
- Drop redundant intermediate variables. Keep locals that avoid recomputation, make resource ownership clear or protect concurrent access.
- For executors, check queue bounds, rejection policy and task duration. For network and protocol work, check backpressure, timeouts and connection lifecycle.
- Audit direct buffers for off-heap usage and leaks, including failure and cancellation paths.
- Compare throughput, P99 latency and queue depth under comparable loads. Follow shared test authorization rules and flag any unmeasured results.
