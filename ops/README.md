# SERVEROS ops: monitoring a nasazení

Samostatný poštovní uzel Mailcow, propojení se SERVEROS, dočasná odchozí brána
a připravené S3 zálohy: [mailcow/README.md](mailcow/README.md).

Provozní vrstva pro server `vytvorit-web` (Hetzner Cloud, 2.31.25.249, Ubuntu 26.04):
monitoring (Prometheus, Alertmanager, Alloy), nginx vhosty pro
`serveros.cz` a `panel.serveros.cz`, systemd jednotky a skripty
pro instalaci a nasazení. Bez Dockeru: nativní binárky a apt balíčky pod systemd,
každá služba s `MemoryMax`.

Oba skripty jsou ve výchozím stavu **dry run** a nic nemění. Změny dělá až `--apply`.

## Stav nasazení (9. 10. 2026)

| Co | Stav |
| --- | --- |
| `bootstrap-server.sh --apply` | Hotovo: uživatelé `servero` a `servero-panel`, DB `servero_panel`, `/etc/servero-panel/env`, certbot, klíče certifikátů `0600`, ufw |
| ufw | Aktivní: 22, 80, 443/tcp+udp, 8443. Port 8080 a interní porty jsou zvenku zavřené |
| Panel | Běží (`servero-panel.service`), migrace a ceník nahrané, převzaté weby centrumarete.cz a jrmontaze.cz, admin pozván |
| Web serveros.cz | Nasazený v `/home/servero/htdocs/serveros.cz` |
| Monitoring | Prometheus, Alloy, Alertmanager běží; všechny cíle `up` (Grafana a Loki odstraněné v prosinci 2026, viz níže) |
| Certifikáty | Zatím self-signed. `servero-issue-certs.timer` každou hodinu zkusí Let's Encrypt, jakmile DNS ukáže na 2.31.25.249 |

Zbývá:
1. **DNS** u Váš-hosting: `serveros.cz`, `www`, `panel` jako A záznam na `2.31.25.249`. Certifikáty pak naskočí samy do hodiny (nebo hned: `systemctl start servero-issue-certs`).
2. **SMTP relay** (port 587; Hetzner blokuje odchozí 25): doplnit `SMTP_URL` v `/etc/servero-panel/env`, `smtp_*` v `alertmanager.yml` a `/etc/alertmanager/secrets/smtp_password`. Do té doby panel e-maily jen loguje (`journalctl -u servero-panel`).
3. **Telegram** pro alerty: token do `/etc/alertmanager/secrets/telegram_bot_token` (bez koncového nového řádku) a `chat_id` do `alertmanager.yml`.
4. **Platby**: `SUPPLIER_*`, `PAYMENT_ACCOUNT`, `PAYMENT_IBAN`, `VAT_RATE` v `/etc/servero-panel/env`, pak `systemctl restart servero-panel`.
5. **Heslo MySQL root v CloudPanelu** se během nasazení jednou zobrazilo v pracovním logu; doporučeno ho změnit.

## Architektura

```mermaid
flowchart LR
    internet((Internet)) -->|443| nginx[nginx :80/:443]
    nginx -->|serveros.cz| static[/home/servero/htdocs/serveros.cz/]
    nginx -->|panel.serveros.cz| panel[servero-panel<br/>Node 127.0.0.1:3000]
    nginx -->|weby klientů| varnish[Varnish :6081] --> backend[nginx :8080] --> php[PHP-FPM]
    panel -->|Unix socket| broker[vw-dashboard-broker]
    panel -->|probes.json| probes[(/var/lib/servero-panel/probes.json)]
    panel --> mysql[(MySQL 127.0.0.1:3306)]

    subgraph alloy[Grafana Alloy: jediný agent]
        unix[unix exporter<br/>+ systemd + textfile]
        myexp[mysql exporter]
        redisexp[redis exporter]
        bb[blackbox http_2xx + tls]
        scrape[scrape panel /internal/metrics<br/>a self-metriky stacku]
    end

    probes --> bb
    timer[servero-backup-metrics.timer<br/>každých 5 min] -->|servero_backups.prom| unix
    usage[servero-site-usage.timer<br/>denně 04:20] -->|servero_site_usage.prom| unix
    myexp --> mysql
    alloy -->|remote_write| prom[Prometheus<br/>127.0.0.1:9090<br/>100 d / 5 GB]
    prom -->|alerty| am[Alertmanager<br/>127.0.0.1:9093]
    am -->|e-mail| mail[SMTP relay]
    am -->|critical| tg[Telegram]
```

Prometheus sám nic nescrapuje (kromě sebe). Všechny metriky posílá Alloy přes
`remote_write`. Služby monitoringu poslouchají jen na `127.0.0.1` a ven nejde žádná.
Logy se centrálně nesbírají: jsou v journalu (`journalctl -u <služba>`) a v souborech
(`/var/log/nginx/`, `/home/<web>/logs/`).

### Grafana a Loki odstraněny (prosinec 2026)

Dashboardy se nepoužívaly a server potřeboval paměť (Grafana a Loki braly asi 330 až
420 MB ze 3,7 GiB) i místo na disku. Alerty, stránka `/stav` a admin Monitoring v panelu
čtou Prometheus přímo, takže o nic nepřišly. `install-monitoring.sh --apply` je na serveru
odinstaluje (služby, balíček `grafana`, data, uživatele `loki`, vhost `monitor.serveros.cz`
a jeho certifikát) až po spuštění nové konfigurace Alloye a pravidel, takže se při tom
nespustí žádný alert. DNS záznam `monitor` u registrátora lze smazat.

## Soubory

| Cesta v repozitáři | Na serveru | Úloha |
| --- | --- | --- |
| `install-monitoring.sh` | `/opt/servero-ops/` | Idempotentní instalace monitoringu (`--dry-run` / `--apply`) |
| `deploy.sh` | spouští se lokálně | Nasazení webu, panelu a konfigurace (`--dry-run` / `--apply`) |
| `monitoring/prometheus/prometheus.yml` | `/etc/prometheus/` | Prometheus, remote-write receiver, Alertmanager |
| `monitoring/prometheus/rules/servero.rules.yml` | `/etc/prometheus/rules/` | Alerty |
| `monitoring/prometheus/servero.rules.test.yml` | (jen lokálně) | Unit testy alertů pro `promtool test rules` |
| `monitoring/alertmanager/alertmanager.yml` | `/etc/alertmanager/` | Směrování: e-mail, critical i Telegram |
| `monitoring/alloy/config.alloy` | `/etc/alloy/` | Exportery, blackbox, scrape |
| `monitoring/backup-metrics.py` | `/usr/local/sbin/servero-backup-metrics` | Metriky čerstvosti WordPress záloh (textfile) |
| `monitoring/site-usage-metrics.py` | `/usr/local/sbin/servero-site-usage` | Místo na disku pro soubory každého webu z CloudPanelu (textfile, jednou denně; bez databází, odkazy a jiné disky se nepočítají) |
| `nginx/00-servero-common.conf` | `/etc/nginx/sites-enabled/` | Rate-limit zóny a websocket `map` (http kontext) |
| `nginx/servero-acme.conf` | `/etc/nginx/sites-enabled/` | Port 80: ACME http-01 a 301 na HTTPS pro všechny SERVEROS hosty |
| `nginx/serveros.cz.conf` | `/etc/nginx/sites-enabled/` | Statický web, www na apex, gzip, cache, bezpečnostní hlavičky, CSP |
| `nginx/panel.serveros.cz.conf` | `/etc/nginx/sites-enabled/` | Proxy na panel, rate limit `/login` a `/api/orders`, `/internal/` je 404 |
| `nginx/servero/*.conf` | `/etc/nginx/servero/` | Sdílené bezpečnostní hlavičky a proxy hlavičky |
| `systemd/*.service`, `*.timer`, `*.service.d/` | `/etc/systemd/system/` | Jednotky a drop-iny s `MemoryMax` |
| `systemd/journald.conf.d/servero.conf` | `/etc/systemd/journald.conf.d/` | Journal nejvýš 300 MB (jediná historie logů od odstranění Loki) |

## RAM rozpočet

Server má 3,7 GiB RAM, aktuálně je volných asi 1,7 GB (kolega uvolňuje další) a 2 GB swapu.

| Služba | MemoryMax | Očekávané běžné využití | Poznámka |
| --- | ---: | ---: | --- |
| Prometheus | 350M | 120 až 200 MB | Pár tisíc sérií; retence 100 d (90denní historie na /stav) nebo 5 GB disku |
| Alloy | 150M | 70 až 120 MB | `GOMEMLIMIT=120MiB` |
| Alertmanager | 50M | 15 až 25 MB | |
| **Monitoring celkem** | **550M** | **asi 200 až 350 MB** | |
| servero-panel | 300M | 80 až 150 MB | Node 24, SvelteKit |
| **Nové služby celkem** | **850M** | **asi 300 až 500 MB** | |

Běžný provoz se do volné paměti vejde. `install-monitoring.sh` varuje, když je
`MemAvailable` pod 500 MiB. Limit chrání ostatní služby: při překročení systemd zabije jen danou
službu a `Restart=on-failure` ji znovu spustí.

## Instalace monitoringu

1. Nahrát `ops/` na server (bez reloadu čehokoli kromě nginx konfigurace):
   ```sh
   ops/deploy.sh --only ops            # náhled
   ops/deploy.sh --only ops --apply    # /opt/servero-ops + nginx vhosty s existujícím certifikátem
   ```
2. Na serveru projít náhled a pak instalovat:
   ```sh
   ssh root@2.31.25.249 /opt/servero-ops/install-monitoring.sh            # dry run
   ssh root@2.31.25.249 /opt/servero-ops/install-monitoring.sh --apply
   ```
   Skript přidá apt repozitář `apt.grafana.com` kvůli Alloyi (keyring v
   `/etc/apt/keyrings/grafana.gpg`, ověřený otisk klíče, verze připnutá v
   `/etc/apt/preferences.d/servero-monitoring.pref`), stáhne Prometheus a Alertmanager
   z GitHub releases, ověří SHA-256, vytvoří uživatele a adresáře, nakopíruje konfiguraci,
   zvaliduje ji nainstalovanými binárkami (`promtool`, `amtool`, `alloy validate`) a teprve
   potom služby spustí. Nakonec odinstaluje Grafanu a Loki, pokud na serveru ještě jsou.
   Opakované spuštění mění jen to, co se liší.
3. **MySQL uživatel.** Skript vygeneruje heslo a `/etc/servero-monitoring/mysql-users.sql`
   (uživatel `exporter` pro Alloy). Spustit jako MySQL admin:
   ```sh
   clpctl db:show:master-credentials
   mysql -h 127.0.0.1 -u root -p < /etc/servero-monitoring/mysql-users.sql
   systemctl restart alloy
   ```
   Dřívější uživatel `grafana_ro` se už nepoužívá:
   `DROP USER IF EXISTS 'grafana_ro'@'localhost', 'grafana_ro'@'127.0.0.1';`
4. **Tajné údaje** (placeholdery vytvoří skript jednou a nikdy je nepřepíše):
   - `/etc/alertmanager/secrets/smtp_password`, `/etc/alertmanager/secrets/telegram_bot_token`
   - v `monitoring/alertmanager/alertmanager.yml` doplnit `smtp_smarthost`, adresy a `chat_id`

   Nové projekty na Hetzneru mají blokovaný odchozí port 25, proto relay přes 587.

### Certifikáty

TLS vhosty čekají na `/etc/nginx/ssl-certificates/<doména>.crt` a `.key` (konvence
CloudPanelu). `deploy.sh` vhost bez certifikátu přeskočí s varováním. Port 80 všech
SERVEROS hostů obsluhuje `servero-acme.conf`, takže první vydání funguje i bez TLS
vhostu. Výzvy hledá v `/var/www/acme` a potom v kořeni webu `serveros.cz`.

Varianta s certbotem (není nainstalovaný, rozhodnout s kolegou):

```sh
apt-get install certbot
certbot certonly --webroot -w /var/www/acme -d panel.serveros.cz \
  --deploy-hook 'install -m 0600 $RENEWED_LINEAGE/privkey.pem /etc/nginx/ssl-certificates/panel.serveros.cz.key;
                 install -m 0644 $RENEWED_LINEAGE/fullchain.pem /etc/nginx/ssl-certificates/panel.serveros.cz.crt;
                 systemctl reload nginx'
```

Pro `serveros.cz` jde také Let's Encrypt v CloudPanelu, pokud je web založený jako
statický web CloudPanelu (uživatel `servero`).

## Nasazení (`deploy.sh`)

```sh
ops/deploy.sh                          # dry run všeho: web, panel, ops
ops/deploy.sh --only web               # jen statický web
ops/deploy.sh --apply                  # build panelu, záloha, nasazení, health checky
ops/deploy.sh --apply --only panel --migrate
HOST=root@jiny-server SERVER_IP=1.2.3.4 ops/deploy.sh
```

Dry run:
- `rsync -n --itemize-changes` pro `apps/web/`, panel (`build/`, `package.json`,
  `pnpm-lock.yaml`, `drizzle/`, `scripts/`) a `ops/`,
- `diff -u` živých nginx a systemd souborů proti repozitáři,
- `nginx -t` nad dočasnou kopií živé konfigurace v `/tmp` se staged soubory (logy
  i snippety staged souborů míří do dočasného adresáře, živá konfigurace se nemění),
- health check existujících webů.

`--apply` navíc:
- záloha `/etc/nginx` a `/etc/systemd/system` do `/root/servero-deploy-backups/etc-<čas>.tar.gz`,
- web do `/home/servero/htdocs/serveros.cz` (vlastník `servero`),
- panel do `/opt/servero-panel`; po změně `package.json` nebo lockfile spustí na serveru
  `corepack pnpm install --prod --frozen-lockfile` (nativní moduly jako `@node-rs/argon2`
  se musí nainstalovat pro Linux, `node_modules` se z Macu nekopíruje),
- nginx soubory s rollbackem: když `nginx -t` po instalaci selže, vrátí předchozí
  verze a skončí chybou; jinak `systemctl reload nginx`,
- `servero-panel.service`, `daemon-reload`, restart panelu jen při změně kódu nebo jednotky,
- health check `https://centrumarete.cz`, `https://jrmontaze.cz` a nových hostů přes
  `curl --resolve <host>:443:<IP>`, takže funguje i před změnou DNS.

Před prvním spuštěním panelu: `/etc/servero-panel/env` podle `apps/panel/.env.example`,
`chown root:servero-panel`, `chmod 0640`. Bez něj se panel nespustí (deploy varuje).

## Alerty

| Alert | Podmínka | Závažnost |
| --- | --- | --- |
| SiteDown | `probe_success == 0` (http_2xx, timeout 15 s) 5 min; víc webů najednou = jeden e-mail | critical |
| SSLExpiringSoon | certifikát vyprší do 14 dní | warning |
| DomainExpiringSoon / Critical | `servero_domain_expiry_timestamp_seconds` do 30 / 7 dní | warning / critical |
| DiskAlmostFull / DiskCritical | obsazeno přes 85 % po 10 min / přes 95 % po 5 min | warning / critical |
| MemoryHigh | využito přes 90 % po 10 min | warning |
| SystemdUnitFailed / NotActive | nginx, mysql, clp-agent, clp-nginx, vw-dashboard-broker, servero-panel, prometheus, alloy, alertmanager | critical / warning |
| BackupStale | poslední úspěšná záloha WordPressu starší než 26 h (při zapnuté údržbě) | warning |
| BackupMetricsStale | textfile se neaktualizoval 15 min | warning |
| SiteUsageMetricsStale | měření místa webů (`servero-site-usage.timer`) nezapsalo textfile 30 h; po 48 h panel místo nepředává | warning |
| MySQLDown, RedisDown | exporter se nepřipojí (MySQLDown potlačí NotActive pro mysql.service) | critical, warning |
| MonitoringAgentSilent | 5 min bez metrik z Alloye | critical |
| PanelMetricsDown | `/internal/metrics` panelu neodpovídá | warning |

Každý alert pošle e-mail na info@serveros.cz, když vznikne a když se vyřeší. Mezitím
připomínka nejvýš jednou za 12 h (critical) nebo 24 h (ostatní). Telegram zatím zapojený
není (receiver `email-and-telegram` čeká na token a `chat_id`).

## Lokální validace

Bez přístupu na server, jen Docker (verze obrazů připnuté):

```sh
cd ops/monitoring
docker run --rm -v "$PWD/prometheus:/w:ro" -w /w --entrypoint promtool prom/prometheus:v3.15.0 check config prometheus.yml
docker run --rm -v "$PWD/prometheus:/w:ro" -w /w --entrypoint promtool prom/prometheus:v3.15.0 check rules rules/servero.rules.yml
docker run --rm -v "$PWD/prometheus:/w:ro" -w /w --entrypoint promtool prom/prometheus:v3.15.0 test rules servero.rules.test.yml
docker run --rm -v "$PWD/alertmanager:/w:ro" --entrypoint amtool prom/alertmanager:v0.34.1 check-config /w/alertmanager.yml
docker run --rm -v "$PWD/alloy:/w:ro" grafana/alloy:v1.20.1 validate /w/config.alloy
python3 -m py_compile backup-metrics.py site-usage-metrics.py
python3 -m unittest discover -s . -p 'test_*.py'
cd .. && docker run --rm -v "$PWD:/mnt:ro" koalaman/shellcheck:v0.11.0 /mnt/deploy.sh /mnt/install-monitoring.sh
```

`nginx -t` lokálně: obraz `nginx:1.30.0`, minimální `nginx.conf` s `log_format main`
a `include /etc/nginx/sites-enabled/*.conf`, self-signed certifikáty v
`/etc/nginx/ssl-certificates` a `nginx/servero/` připojené do `/etc/nginx/servero`.

## Známá omezení a nejasnosti

- **nginx stub_status se nesbírá.** Alloy nemá nginx exporter a stub_status nevrací
  formát Prometheu. Počty požadavků a 4xx/5xx se nesledují (dřív z access logů v Loki).
  Případně později samostatný `nginx-prometheus-exporter`.
- **BackupStale se rozsvítí hned.** Na serveru zatím nejsou žádné zálohy
  (`/var/backups/vytvorit-web/` je prázdný, S3 není připojené) a `wordpress.json`
  má `enabled: true`. Weby bez zálohy mají `servero_backup_last_success_timestamp_seconds 0`.
  Do připojení S3 lze alert umlčet v Alertmanageru.
- **CloudPanel a `serveros.cz.conf`.** Pokud se `serveros.cz` založí v CloudPanelu, CloudPanel
  zapíše vlastní `/etc/nginx/sites-enabled/serveros.cz.conf`. `deploy.sh` ho přepíše naší
  verzí; úprava vhostu v CloudPanelu nebo jeho Let's Encrypt může soubor znovu přepsat.
  Po takové akci je potřeba `deploy.sh --only ops --apply`.
- **CSP statického webu** povoluje inline skripty (právní stránky je mají). Až se přidá
  Cloudflare Turnstile do objednávky, je potřeba doplnit `https://challenges.cloudflare.com`
  do `script-src` a `frame-src`.
- **Panel deploy na serveru** (corepack, `pnpm install --prod`, migrace) nebyl otestovaný
  proti skutečnému serveru; corepack v Node 24 stahuje pnpm z internetu při prvním použití.
- Grafana Alloy 1.20.1 je nejnovější vydání z konce září 2026.

## Hardening: návrhy

> **Provést až po domluvě s kolegou.** Nic z toho skripty nedělají.

1. **Hetzner Cloud Firewall**: povolit jen 22, 80 a 443 (TCP i UDP; UDP potřebuje reálně
   jen 443 kvůli QUIC), vše ostatní zahodit. Dnes server firewall nemá.
2. **CloudPanel :8443** omezit na allowlist IP správců ve firewallu, nebo ho zavřít a
   používat SSH tunel: `ssh -L 8443:127.0.0.1:8443 root@2.31.25.249`.
3. **Port 8080** (backend vhosty za Varnishem) poslouchá na `0.0.0.0`. Přepnout `listen 8080`
   na `listen 127.0.0.1:8080` ve vhostech (a ověřit, že šablona CloudPanelu změnu nepřepíše),
   nebo ho aspoň zavřít firewallem.
4. **Uklidit `/root`**: volně leží `cert.pem`, `chain.pem`, `database.sql.gz`, `final.sql.gz`,
   `centrumarete-files.tar.gz` (asi 480 MB), `*-migration-access.json` a další dumpy z migrace.
   Přesunout do šifrované zálohy mimo server a smazat.
5. **Privátní klíče certifikátů** v `/etc/nginx/ssl-certificates/*.key` mají práva `0644`.
   Nastavit `0600 root:root` (nginx master běží jako root).
