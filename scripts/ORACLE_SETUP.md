# Oracle VPS Pre-Storage & Slot Player Setup

## 1. Directory Setup on Oracle VPS
```bash
mkdir -p /home/ubuntu/news_yatra/queue
chmod 755 /home/ubuntu/news_yatra /home/ubuntu/news_yatra/queue
```

## 2. GitHub Repository Secrets
Add these secrets in **GitHub Repo → Settings → Secrets and variables → Actions**:
- `ORACLE_VPS_HOST`: Public IP or hostname of your Oracle VM
- `ORACLE_VPS_USER`: SSH username (e.g., `ubuntu`)
- `ORACLE_VPS_SSH_KEY`: Private SSH key authorized in `~/.ssh/authorized_keys` on the Oracle VM

When `render-and-schedule.yml` runs on `main` (non-preview), it uploads `live_*.mp4` and `live_queue.json` to `/home/${ORACLE_VPS_USER}/news_yatra/queue/` and verifies non-empty remote files before deleting GitHub Actions artifacts.

## 3. Option A — Run as a `systemd` Service (Recommended)
Create `/etc/systemd/system/oracle-slot-player.service`:

```ini
[Unit]
Description=News Yatra Oracle VPS Exact-Time Slot Player
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/news-yatra-live
Environment=ORACLE_QUEUE_PATH=/home/ubuntu/news_yatra/queue/live_queue.json
ExecStart=/usr/bin/python3 /home/ubuntu/news-yatra-live/scripts/oracle_slot_player.py --interval 60
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Enable and start:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now oracle-slot-player
sudo journalctl -u oracle-slot-player -f
```

## 4. Option B — Run via `cron` (Every Minute)
```cron
* * * * * /usr/bin/python3 /home/ubuntu/news-yatra-live/scripts/oracle_slot_player.py --once >> /home/ubuntu/news_yatra/queue/player.log 2>&1
```
