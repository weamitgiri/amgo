# Account-FREE geo-blocking (nginx `geo` + ipdeny.com)

Blocks zoventro.com for **Pakistan, Iran, Iraq, North Korea, Myanmar, Syria, Cuba**
(they get `403`). **No MaxMind account, no license key, no GeoIP2 module** — uses
nginx's built-in `geo` module + free country IP lists from ipdeny.com.

Cost: **₹0 / $0.** Everything runs on your existing server; no new AWS service.

All steps run on the **live server** terminal, as sudo.

---

## 1. Put the `geo` config in place

```bash
sudo cp /var/www/html/deploy/geoblock/geo-cidr/geoblock-geo.conf /etc/nginx/conf.d/geoblock.conf
```

## 2. Put the server-block `403` snippet in place

```bash
sudo mkdir -p /etc/nginx/snippets
sudo cp /var/www/html/deploy/geoblock/geoblock-server.conf /etc/nginx/snippets/geoblock-server.conf
```

## 3. Download the country IP lists (this also creates the file nginx includes)

```bash
sudo bash /var/www/html/deploy/geoblock/geo-cidr/update-blocked-cidrs.sh
```

This writes `/etc/nginx/geoblock/blocked-cidrs.conf`, runs `nginx -t`, and reloads.
Run it now BEFORE editing the server block, so the `include` in step 1 resolves.

## 4. Turn the block on in the site's server block

Find the server block(s) for the site:

```bash
sudo grep -rl zoventro /etc/nginx/
```

Edit the file it names (e.g. `/etc/nginx/sites-enabled/zoventro`):

```bash
sudo nano /etc/nginx/sites-enabled/zoventro
```

Inside `server { ... }`, near the top, add this ONE line:

```
include /etc/nginx/snippets/geoblock-server.conf;
```

(If frontend / admin / api have separate server blocks, add it to each.)
Save: `Ctrl+O`, Enter, `Ctrl+X`.

## 5. Test and reload

```bash
sudo nginx -t
```

```bash
sudo systemctl reload nginx
```

---

## Keep the lists fresh (weekly, automatic)

Country IP ranges change over time. Add a weekly cron so they refresh on their own:

```bash
echo '0 3 * * 0 root bash /var/www/html/deploy/geoblock/geo-cidr/update-blocked-cidrs.sh >> /var/log/geoblock.log 2>&1' | sudo tee /etc/cron.d/geoblock
```

(Runs every Sunday 3 AM, re-downloads, and reloads nginx.)

---

## Verify

From India you should still get the site. To confirm the rule is active, you can
temporarily add inside a server block:

```
add_header X-Blocked "$blocked_country" always;
```

then `curl -sI https://zoventro.com | grep -i x-blocked` → `0` from India.
Testing an actual blocked country needs a VPN set to e.g. Pakistan → returns 403.
Remove the debug `add_header` after checking.

## Notes

- Blocking is by IP, so VPN/proxy users can still slip through — the normal limit
  of any country block short of a full CDN WAF. Good enough for casual blocking.
- To change the country list: edit `COUNTRIES` in `update-blocked-cidrs.sh` and
  re-run it.
- For a totally blank response instead of a 403 page, change `return 403;` to
  `return 444;` in `/etc/nginx/snippets/geoblock-server.conf`, then reload.
