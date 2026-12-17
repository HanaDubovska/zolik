# Žolík na vlastnom serveri

Kontajner obsahuje hru (public/index.html) a malý server v Node.js bez ďalších balíčkov.
Server ukladá online stoly do /data/stoly.json. Stoly, pri ktorých sa 7 dní nehralo, sa zmažú.

## Spustenie

Sieť `cf-proxy` už musí existovať (`docker network ls`).

    docker compose up -d --build

Kontajner sa pripája iba na sieť `cf-proxy` a nemá zverejnený žiadny port.
V Cloudflare tunneli (cloudflared v tej istej sieti) nastav pre hostname službu:

    http://zolik:8080

## Aktualizácia hry

Nahraď súbor public/index.html a spusti znova `docker compose up -d --build`.

## Poznámky

- Online stôl tu funguje bez účtu na claude.ai. Kto pozná adresu, môže založiť stôl alebo sa pripojiť cez kód.
  Ak chceš prístup obmedziť, zapni pre túto adresu Cloudflare Access.
- Hra proti počítaču beží celá v prehliadači.
- Hlasový hovor: zvuk ide cez tento server (WebSocket cez Cloudflare tunel), netreba otvárať ďalšie porty.
  Prehliadač potrebuje HTTPS kvôli mikrofónu. Na hráča je to asi 16 kB/s v každom smere.

## Bezpečnosť

- Kód stola má 6 písmen (vyše 100 miliónov možností) a server obmedzuje skúšanie neexistujúcich stolov, počet požiadaviek aj spojení z jednej adresy.
- Zapisovať sa dá len cez JSON z tej istej stránky, cudzia stránka nemôže zapisovať ani sa pripojiť k hovoru.
- K hovoru sa pripojí iba hráč, ktorý sedí pri stole.
- Hlavičky CSP, X-Frame-Options, Referrer-Policy a Permissions-Policy (mikrofón len pre túto stránku).
- Kontajner beží ako bežný používateľ, iba na čítanie, bez oprávnení, s limitom pamäte a procesov.
- Kto pozná kód stola, vidí technicky aj karty ostatných (napr. cez nástroje prehliadača). Pre hru v rodine to stačí; na prístup len pre vybraných ľudí zapni Cloudflare Access.
