---
name: octonomy-logs
description: Read the local Octonomy dev server logs (agent-runtime, backend, dbms, etl, integration, frontend) that the `octonomy` CLI runs in mprocs. Use when checking server logs, finding an error, a stack trace or a `[EXT-API:…]`/`[LLM:…]`/`[JOB:…]` line, or what a service did at a given time.
---

# Octonomy logs

`octonomy <services…>` runs each service as an mprocs pane and copies its output to a file. The panes live in someone's terminal and are out of reach; the files are always readable:

```
~/.octonomy/logs/<service>.log
```

Read the files directly with bounded commands (`tail -n`, `grep`, `sed -n`, `jq`). `octonomy logs <service>` runs `tail -F` and follows forever, which hangs an agent's shell: leave it to humans.

## Facts the files don't tell you

- **One file per service, reset per `octonomy` start.** mprocs runs with `--log-mode truncate`, so starting the CLI again wipes the file. A hot reload (`nest start --watch`) keeps writing to the same file; the `pid` field changes at each reload.
- **Lines are mostly JSON**: `{"level","pid","timestamp","message","tenantId",…}`, `timestamp` in epoch **milliseconds, UTC**. Plain-text lines (Nest banners, stack traces, yarn output) are mixed in, and some lines carry ANSI colour codes. Strip colours before matching: `sed 's/\x1b\[[0-9;]*m//g'`.
- **Log prefixes are the search keys**: `[EXT-API:<name>]`, `[LLM:<name>]`, `[JOB:<name>]`, `[DB:<name>]`, each with a start and a `complete`/`failed … elapsedMs=` line.
- **DB timestamps are UTC too**: a `createdAt` from Postgres lines up with the log's `timestamp` as is.

## Steps

1. **Pick the file.** `ls -lt ~/.octonomy/logs/` lists the services and when each last wrote. A file older than the event you're looking for means the CLI was restarted since, and that history is gone: say so and stop.
2. **Search.** Strip colours, then grep with line numbers and cap the output:
   ```bash
   sed 's/\x1b\[[0-9;]*m//g' ~/.octonomy/logs/agent-runtime.log | grep -n -E 'EXT-API:voice-tool\] failed|ERROR' | tail -n 50
   ```
   Recent activity only: `tail -n 300 ~/.octonomy/logs/<service>.log | sed 's/\x1b\[[0-9;]*m//g'`.
3. **Read around a hit.** With line `N` from step 2: `N=13244; sed -n "$((N-60)),$((N+10))p" ~/.octonomy/logs/<service>.log | sed 's/\x1b\[[0-9;]*m//g'`. Most causes sit in the 60 lines before the failure.
4. **Time window** (when you know the time but not the text): convert to epoch ms, then filter. `fromjson?` skips the lines that aren't JSON:
   ```bash
   from=$(( $(date -j -u -f '%Y-%m-%d %H:%M:%S' '2026-12-22 06:26:00' +%s) * 1000 ))   # GNU: date -u -d '…' +%s
   to=$(( from + 60000 ))
   sed 's/\x1b\[[0-9;]*m//g' ~/.octonomy/logs/agent-runtime.log \
     | jq -Rr --argjson from "$from" --argjson to "$to" \
       'fromjson? | select(type=="object" and .timestamp>=$from and .timestamp<=$to) | "\(.timestamp/1000|floor|todate) \(.level) \(.message)"'
   ```

**Done** when you can quote the lines that answer the question (file, line number, UTC time, message), or you name the file, the pattern and the time window you searched and report that nothing matched.
