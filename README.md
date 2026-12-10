# NBD cloud PC companion

Portable Node + Python replacement for the Windows-only C# companion in
`../companion`. It talks to the same Worker endpoints (`/internal/pc/*`) with
the same `x-pc-secret` header, registers a node, heartbeats, polls for
`pc_jobs`, runs each Python script in an isolated per-job workspace (cleared
environment, import-blocker sandbox, timeout, output caps), uploads produced
files to the Worker/R2, and completes the job.

## Run locally

```bash
npm install   # no dependencies; present for scripts only
NBD_PC_SECRET=... NBD_API_URL=https://nabd-api.mynewbuisnuse.workers.dev npm start
npm run check # health + Python detection only
npm test
```

## Deploy free — Render (recommended, no card)

Render’s free web service (512 MB) can run the Docker image. Free services
spin down after 15 minutes without inbound HTTP traffic, so keep it warm by
pinging `/health` every few minutes (any external cron / uptime pinger), or
accept that a job waits ~1 minute for spin-up after the pinger wakes it.

1. Push this repo to GitHub (Render deploys from Git).
2. Render dashboard → **New → Web Service** → connect the repo.
   - Runtime: **Docker**
   - Dockerfile path: `./companion-cloud/Dockerfile` (or import the included
     `render.yaml` Blueprint from `companion-cloud/`).
   - Plan: **Free**
   - Health check path: `/health`
3. Environment variables:
   - `NBD_PC_SECRET` — must match the Worker `PC_SECRET` secret.
   - `NBD_API_URL` — `https://nabd-api.mynewbuisnuse.workers.dev`
   - `NBD_NODE_NAME` — `NBD Cloud Companion`
   - `NBD_NODE_ID` — `cloud-render-1`
4. Deploy. Open `https://<service>.onrender.com/health` to confirm
   `registered: true` and a Python version.

## Deploy — Fly.io (needs a card; $5/mo free credit)

```bash
fly apps create nbd-pc-cloud
fly secrets set NBD_PC_SECRET=... --app nbd-pc-cloud
fly deploy --app nbd-pc-cloud   # uses companion-cloud/fly.toml + Dockerfile
```

## Deploy — any Docker host (Oracle Always Free VM, $5 VPS, …)

```bash
docker build -t nbd-pc-cloud .
docker run -d --restart unless-stopped \
  -e NBD_PC_SECRET=... \
  -e NBD_API_URL=https://nabd-api.mynewbuisnuse.workers.dev \
  -p 8080:8080 nbd-pc-cloud
```

## Notes

- The bot’s everyday PDF/DOCX/XLSX generation already happens inside the
  Cloudflare Worker; this cloud companion exists so queued `pc_jobs` also run
  when the owner’s Windows PC is off.
- Job Python libraries installed in the image: reportlab, fpdf2, python-docx,
  openpyxl, Pillow, matplotlib (see `requirements.txt`).
- Secrets are never passed into job workspaces: the runner clears the
  environment except a minimal allow-list.
