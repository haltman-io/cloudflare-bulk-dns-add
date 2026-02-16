# cloudflare-bulk-dns-add
Script used to mass add DNS entries for forward.haltman.io

<img width="1189" height="941" alt="image" src="https://github.com/user-attachments/assets/04fa3078-1c6e-46a8-b464-dea95d824aa7" />

```
Usage: cf-dns-bulk [options]

Options:
  -f, --file <path>  Text file with domains (one per line)
  --dry-run          Simulate only, no changes applied (default: false)
  --concurrency <n>  Concurrency (default: 2) (default: 2)
  --min-time <ms>    Minimum delay between requests in ms (default: 250) (default: 250)
  --timeout <ms>     Timeout per request in ms (default: 15000) (default: 15000)
  --ttl <n>          TTL (1=auto). Default: 1 (default: 1)
  -v, --verbose      Enable DEBUG logs (default: false)
  --no-interactive   Disable interactive menu (useful for automation)
  -h, --help         display help for command
```
