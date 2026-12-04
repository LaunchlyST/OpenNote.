# Free-resource research summary (Dec 2026)

The full data is in `Configuration/provider_catalogue.json`. Sources: free-for-dev, awesome-free-cloud-notebooks,
the SkyPilot, Ray, rclone, SeaweedFS and BOINC docs, and the providers' own free-tier pages.

| Target | Best legitimate free option | Reachable? |
|---|---|---|
| 96+ cores, 330 GB RAM | Kaggle TPU VM v3-8 sessions (96 vCPU, about 330 GB RAM, about 20 h/week) | Yes, in time-limited sessions only |
| Persistent CPU and RAM | Oracle Always Free A1: 4 OCPU and 24 GB RAM | Yes, 24/7 |
| GPU, 96 GB VRAM | Kaggle 2× T4 (about 30 GB) or P100 16 GB, about 30 h/week | No. The free maximum is about 32 GB. |
| TPU | Kaggle TPU v3-8 | Yes, limited by session |
| 1–2 TB storage | Oracle 200 GB block + 20 GB object, R2/B2/IDrive 10 GB each, Supabase 1 GB, GCS 5 GB, about 255 GB in total | No. 1 TB is not available on permanent free plans. |
| 10 TB/month bandwidth | Oracle Always Free egress of 10 TB/month | Yes |
| Excluded | AWS (credit trial since 2025) and Azure (12-month trial): both are trials. BOINC: you donate compute rather than receive it. Personal drives and GitHub repositories: not allowed as file stores. Colab tunnels: against its terms. | – |

SkyPilot and Ray are orchestration layers and become useful once there is more than one worker VM. rclone and SeaweedFS are useful for bulk sync and for self-hosted S3 on the Oracle disk.
