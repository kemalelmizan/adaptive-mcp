---
"@adaptivemcp/evaluation": patch
---

Workflow-level verdicts are withdrawn when the session just evaluated no longer shows them.

`evaluateWorkflow` wrote `workflow_failure_rate`, `critical_path_bottleneck`, `workflow_fan_out` and `repetition_detected` only while the condition held, and never removed them. The keys belong to the workflow record, so a healthy session afterwards updated `workflow_duration_ms` and `workflow_cost` while the old verdicts stayed:

```
session 1: critical_path_bottleneck,repetition_detected,workflow_failure_rate,workflow_fan_out,...
session 2: critical_path_bottleneck,repetition_detected,workflow_failure_rate,workflow_fan_out,...
  duration now: 10 ms   failure rate still: 0.142857…   bottleneck still: "tool_a"
```

This is the workflow-level version of the tool-record fix: the four keys are cleared before the insights the session asserts are written, so a workflow that recovers stops claiming the failure, the 1.5 s bottleneck and the repetition it no longer has. `workflow_duration_ms` and `workflow_cost` remain measurements and are overwritten, so the last session evaluated decides the verdicts.
