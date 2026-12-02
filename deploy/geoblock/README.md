# Geo-blocking zoventro.com (Nginx + MaxMind GeoIP2)

Blocks the public site for: **Pakistan (PK), Iran (IR), Iraq (IQ), North Korea (KP),
Myanmar (MM), Syria (SY), Cuba (CU)** — they get a `403` and never reach the app.

All steps run **on the live Ubuntu server** (where nginx runs), as root/sudo.
This Mac is the dev box and cannot apply them.

---

## 1. Install the nginx GeoIP2 module

```bash
sudo apt update
sudo apt install -y libnginx-mod-http-geoip2
```

This drops a `load_module` line in `/etc/nginx/modules-enabled/` automatically.

## 2. Get the MaxMind GeoLite2-Country database (free)

The database is what maps an IP → country. It needs a free MaxMind account.

1. Sign up at https://www.maxmind.com/en/geolite2/signup
2. Create a **License Key** (My Account → Manage License Keys).
3. Install the updater and configure it:

```bash
sudo apt install -y geoipupdate
```

Edit `/etc/GeoIP.conf` so it has your credentials and the Country edition:

```
AccountID YOUR_ACCOUNT_ID
LicenseKey YOUR_LICENSE_KEY
EditionIDs GeoLite2-Country
```

Then download the database:

```bash
sudo geoipupdate
```

Confirm it landed here (the path used in geoblock.conf):

```bash
ls -l /usr/share/GeoIP/GeoLite2-Country.mmdb
```

> If it instead lands in `/var/lib/GeoIP/`, either move it or update the path in
> `geoblock.conf`. `geoipupdate` also installs a cron/systemd timer that refreshes
> the DB weekly, so the country data stays current on its own.

## 3. Drop in the two config files (from this folder)

```bash
sudo cp geoblock.conf /etc/nginx/conf.d/geoblock.conf
sudo mkdir -p /etc/nginx/snippets
sudo cp geoblock-server.conf /etc/nginx/snippets/geoblock-server.conf
```

Then add this line inside the `server { }` block(s) that serve zoventro.com
(the main site, and the admin/api server blocks if they are separate):

```
include /etc/nginx/snippets/geoblock-server.conf;
```

(Find the server blocks under `/etc/nginx/sites-enabled/` or `/etc/nginx/conf.d/`.)

## 4. Test, then reload (no downtime)

```bash
sudo nginx -t
```

If it says "syntax is ok / test is successful":

```bash
sudo systemctl reload nginx
```

---

## Verify it works

From a normal location you should still get the site (200). To prove a blocked
country is refused, test with a known Pakistani IP via a geo lookup header the
module reads from the real connection — easiest is to check the variable:

```bash
# Temporarily, add to the server block to see the detected country in a header:
#   add_header X-Country $geoip2_country_code always;
# then:  curl -sI https://zoventro.com | grep -i x-country
```

Or use an online "test from country X" tool / a VPN set to Pakistan — the site
should return **403**. Remove the debug `add_header` afterwards.

## Notes

- Blocking is by **IP geolocation**, which is ~99% accurate but not perfect
  (VPNs/proxies can bypass it, and a few IPs are mis-located). This is the normal
  limitation of any country block short of a full CDN WAF.
- To change the list later, edit the `map` in `geoblock.conf` and reload nginx.
- For a truly blank response (connection closed, no 403 page), change
  `return 403;` to `return 444;` in `geoblock-server.conf`.
