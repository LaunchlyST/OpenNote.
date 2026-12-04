# Going live (cloud-only, £0)

Nothing below runs on your PC. Do each step in the provider's web console or through an SSH session to the VM.

1. **Oracle Cloud Always Free** (the 24/7 production node). Create an Ampere A1 VM (4 OCPU, 24 GB RAM, up to 200 GB disk)
   and do not upgrade the account to Pay As You Go. Copy `Cloud Power/` to the VM, then run
   `CLOUDPOWER_WORKER_TOKEN=... bash Automation/deploy-worker.sh`.
2. **HTTPS**: put the worker behind Caddy (free Let's Encrypt certificate) or a free Cloudflare Tunnel. Plain-HTTP and private IPs are refused by policy.
3. **Control API**: run `python3 -m cloudpower.api.server` as a second systemd service on the same VM, behind HTTPS,
   with `CLOUDPOWER_API_KEYS` and `CLOUDPOWER_ENCRYPTION_KEY` in a `chmod 600` env file. Open the dashboard at `https://<host>/`.
4. Copy `Configuration/cloudpower.example.json` to `Configuration/cloudpower.json` (git-ignored), set the URLs and set `enabled: true`.
5. Optional: **GitHub Actions**. Copy `Automation/cloudpower-runner.yml` into `.github/workflows/` and create a fine-grained token
   with the Actions read/write permission as `CLOUDPOWER_GITHUB_TOKEN`. Use it only for CI-type jobs, as GitHub's terms require.
6. Optional: **Supabase storage**. Create a separate free project with a private bucket `cloudpower`, and set `CLOUDPOWER_SUPABASE_SERVICE_KEY`.
7. GPU and TPU: Kaggle (2× T4, or a TPU VM session with 96 vCPU and about 330 GB RAM) is session-based, not a server.
   Add it later as a batch adapter through the `kaggle kernels push` API. It needs a Kaggle API token.
   Do not run tunnels or workers on Colab Free, because its terms prohibit them.

Secrets live only in environment variables or env files and are never committed (see `.gitignore`).
