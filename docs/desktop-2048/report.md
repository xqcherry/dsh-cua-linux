# GTK 3 desktop 2048

- baseline: 20/20 successful
- workflow: 20/20 successful
- Successful pairs: 20/20; median paired time reduction (%): 36.79

Successful runs only. Positive reduction means a lower workflow value.

| Metric | Baseline median | P95 | Workflow median | P95 | Median reduction (%) |
|---|---:|---:|---:|---:|---:|
| totalMs | 1299.2 | 1596.61 | 893.32 | 1204.12 | 31.24 |
| pluginMs | 1298.59 | 1596.05 | 893.21 | 1204.05 | 31.22 |
| toolCalls | 11 | 11 | 2 | 2 | 81.82 |
| helperStarts | 11 | 11 | 2 | 2 | 81.82 |
| atspiRequests | 11 | 11 | 15 | 15 | -36.36 |
| resultBytes | 45967 | 45967 | 1161 | 1161 | 97.47 |
